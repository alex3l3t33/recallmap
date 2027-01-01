import {
  ItemView,
  MarkdownRenderer,
  Notice,
  Plugin,
  PluginSettingTab,
  TFile,
  WorkspaceLeaf,
  setIcon,
  type SettingDefinition,
  type SettingDefinitionItem,
} from "obsidian";

import {
  COMPLEXITY_LABELS,
  COMPLEXITY_LEVELS,
  DEFAULT_COMPLEXITY_MULTIPLIERS,
  FILTER_LABELS,
  applyReview,
  calculateRecall,
  clamp,
  countWords,
  estimateWordCountFromBytes,
  estimateReviewSeconds,
  formatCompactDuration,
  formatDuration,
  formatReviewInterval,
  getRecallTone,
  scheduledReviewAt,
  isVaultPathExcluded,
  matchesDashboardFilter,
  normalizeExcludedFolders,
  previewReview,
  type ComplexityMultipliers,
  type DashboardFilter,
  type MemoryRecord,
  type NoteComplexity,
  type ReviewRating,
} from "./ui-model";

import supportCoffeeUrl from "./assets/support-coffee.svg";
import { planReviewSession } from "./session-plan";

const VIEW_TYPE_RECALLMAP = "recallmap-dashboard";
const KO_FI_URL = "https://ko-fi.com/alexandre42682";
const SUPPORT_MESSAGE =
  "If RecallMap has earned a place in your workflow, thank you — your appreciation means a lot and helps support its continued development.";

interface RecallMapSettings {
  excludedFolders: string[];
  defaultComplexity: NoteComplexity;
  complexityMultipliers: ComplexityMultipliers;
  readingWordsPerMinute: number;
  activeRecallSeconds: number;
  ratingSeconds: number;
  initialStabilityDays: number;
  reviewThreshold: number;
}

interface RecallMapStore {
  settings: RecallMapSettings;
  records: Record<string, MemoryRecord>;
}

interface NoteMetric {
  file: TFile;
  wordCount: number;
  wordCountIsEstimate: boolean;
  recall: number;
  record: MemoryRecord;
  complexity: NoteComplexity;
  estimatedSeconds: number;
}

interface StatusCardDefinition {
  filter: DashboardFilter;
  icon: string;
  hint: string;
  tone: string;
}

const DEFAULT_SETTINGS: RecallMapSettings = {
  excludedFolders: [],
  defaultComplexity: "normal",
  complexityMultipliers: { ...DEFAULT_COMPLEXITY_MULTIPLIERS },
  readingWordsPerMinute: 200,
  activeRecallSeconds: 30,
  ratingSeconds: 15,
  initialStabilityDays: 7,
  reviewThreshold: 60,
};

const PRECISE_SCAN_LIMIT = 600;
const QUEUE_PAGE_SIZE = 40;

const STATUS_CARDS: readonly StatusCardDefinition[] = [
  {
    filter: "needs-review",
    icon: "alarm-clock",
    hint: "Ready for active recall",
    tone: "review",
  },
  {
    filter: "forgotten",
    icon: "circle-alert",
    hint: "Below 12% estimated recall",
    tone: "forgotten",
  },
  {
    filter: "weakening",
    icon: "trending-down",
    hint: "Memory is fading",
    tone: "weakening",
  },
  {
    filter: "growing",
    icon: "sprout",
    hint: "Building stability",
    tone: "growing",
  },
  {
    filter: "strong",
    icon: "shield-check",
    hint: "Healthy recall",
    tone: "strong",
  },
  {
    filter: "mastered",
    icon: "star",
    hint: "Durable knowledge",
    tone: "mastered",
  },
  {
    filter: "learned",
    icon: "library",
    hint: "Every tracked note",
    tone: "learned",
  },
];

const REVIEW_RATINGS: readonly {
  rating: ReviewRating;
  label: string;
  hint: string;
  icon: string;
}[] = [
  {
    rating: "forgotten",
    label: "Forgotten",
    hint: "Could not recall",
    icon: "x",
  },
  {
    rating: "difficult",
    label: "Difficult",
    hint: "Recalled with effort",
    icon: "brain",
  },
  {
    rating: "good",
    label: "Good",
    hint: "Recalled correctly",
    icon: "check",
  },
  {
    rating: "easy",
    label: "Easy",
    hint: "Immediate recall",
    icon: "zap",
  },
];

export default class RecallMapPlugin extends Plugin {
  settings: RecallMapSettings = { ...DEFAULT_SETTINGS };
  records: Record<string, MemoryRecord> = {};

  async onload(): Promise<void> {
    await this.loadStore();

    this.registerView(
      VIEW_TYPE_RECALLMAP,
      (leaf) => new RecallMapView(leaf, this),
    );

    this.addRibbonIcon("brain-circuit", "Open RecallMap", () => {
      void this.activateView();
    });

    this.addCommand({
      id: "open-dashboard",
      name: "Open memory dashboard",
      callback: () => {
        void this.activateView();
      },
    });

    this.addSettingTab(new RecallMapSettingTab(this));
  }

  async activateView(): Promise<void> {
    const existingLeaf = this.app.workspace.getLeavesOfType(VIEW_TYPE_RECALLMAP)[0];
    const leaf = existingLeaf ?? this.app.workspace.getLeaf(true);

    if (!existingLeaf) {
      await leaf.setViewState({
        type: VIEW_TYPE_RECALLMAP,
        active: true,
      });
    }

    await this.app.workspace.revealLeaf(leaf);
  }

  getRecord(file: TFile): MemoryRecord {
    const stored = this.records[file.path];

    if (stored) {
      return normalizeRecord(stored, this.settings);
    }

    return {
      lastReviewed: 0,
      stabilityDays: this.settings.initialStabilityDays,
      reviewCount: 0,
      lapseCount: 0,
      history: [],
    };
  }

  async setComplexity(
    file: TFile,
    complexityOverride: NoteComplexity | undefined,
  ): Promise<void> {
    const previous = this.records[file.path];
    const record = this.getRecord(file);
    if (complexityOverride) {
      record.complexityOverride = complexityOverride;
    } else {
      delete record.complexityOverride;
    }

    this.records[file.path] = record;
    try {
      await this.saveStore();
    } catch (error) {
      if (this.records[file.path] === record) {
        if (previous) this.records[file.path] = previous;
        else delete this.records[file.path];
      }
      throw error;
    }
  }

  async recordReview(
    file: TFile,
    rating: ReviewRating,
  ): Promise<MemoryRecord & { nextReviewAt: number }> {
    const previous = this.records[file.path];
    const record = applyReview(this.getRecord(file), rating, this.settings.reviewThreshold);
    this.records[file.path] = record;
    try {
      await this.saveStore();
    } catch (error) {
      // Preserve the last saved record if this write fails.
      if (this.records[file.path] === record) {
        if (previous) this.records[file.path] = previous;
        else delete this.records[file.path];
      }
      throw error;
    }
    return record;
  }

  async saveStore(): Promise<void> {
    await this.saveData({
      settings: this.settings,
      records: this.records,
    } satisfies RecallMapStore);
  }

  private async loadStore(): Promise<void> {
    const stored = (await this.loadData()) as Partial<RecallMapStore> | null;
    this.settings = normalizeSettings(stored?.settings);
    this.records =
      stored?.records && typeof stored.records === "object" ? stored.records : {};
  }
}

class RecallMapView extends ItemView {
  private readonly plugin: RecallMapPlugin;
  private notes: NoteMetric[] = [];
  private currentFilter: DashboardFilter = "needs-review";
  private currentQueue: NoteMetric[] = [];
  private currentQueueIndex = 0;
  private sessionBudgetMinutes: number | null = null;
  private refreshSequence = 0;
  private queuePage = 1;
  private updateSessionEstimate?: () => void;
  private returnPoint?: { scrollTop: number; selector: string; path?: string; rowIndex: number };

  constructor(leaf: WorkspaceLeaf, plugin: RecallMapPlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType(): string {
    return VIEW_TYPE_RECALLMAP;
  }

  getDisplayText(): string {
    return "RecallMap";
  }

  getIcon(): string {
    return "brain-circuit";
  }

  async onOpen(): Promise<void> {
    this.contentEl.classList.add("recallmap-content");
    await this.refresh();
  }

  async onClose(): Promise<void> {
    this.contentEl.classList.remove("recallmap-content");
  }

  private async refresh(showLoading = true): Promise<void> {
    const sequence = ++this.refreshSequence;
    if (showLoading) this.renderLoading();

    try {
      const notes = await this.loadNoteMetrics();
      if (sequence !== this.refreshSequence) return;

      this.notes = notes;
      if (
        this.currentFilter === "needs-review" &&
        !notes.some((note) => this.matchesFilter(note, "needs-review"))
      ) {
        this.currentFilter = "learned";
        this.queuePage = 1;
      }
      this.renderDashboard();
      this.restoreDashboardFocus();
    } catch (error) {
      if (sequence !== this.refreshSequence) return;
      console.error("RecallMap could not map the vault.", error);
      this.renderLoadError();
    }
  }

  private async loadNoteMetrics(): Promise<NoteMetric[]> {
    const files = this.app.vault
      .getMarkdownFiles()
      .filter(
        (file) =>
          !isVaultPathExcluded(file.path, this.plugin.settings.excludedFolders),
      );
    const useFastEstimates = files.length > PRECISE_SCAN_LIMIT;
    if (useFastEstimates) {
      return files
        .map((file) =>
          this.createNoteMetric(
            file,
            estimateWordCountFromBytes(file.stat.size),
            true,
          ),
        )
        .sort((left, right) => left.recall - right.recall);
    }

    const metrics = await Promise.all(
      files.map(async (file): Promise<NoteMetric> => {
        try {
          const content = await this.app.vault.cachedRead(file);
          return this.createNoteMetric(file, countWords(content), false);
        } catch (error) {
          console.warn(`RecallMap used a size estimate for ${file.path}.`, error);
          return this.createNoteMetric(
            file,
            estimateWordCountFromBytes(file.stat.size),
            true,
          );
        }
      }),
    );

    return metrics.sort((left, right) => left.recall - right.recall);
  }

  private createNoteMetric(
    file: TFile,
    wordCount: number,
    wordCountIsEstimate: boolean,
  ): NoteMetric {
    const record = this.plugin.getRecord(file);
    const complexity =
      record.complexityOverride ?? this.plugin.settings.defaultComplexity;

    return {
      file,
      wordCount,
      wordCountIsEstimate,
      record,
      complexity,
      recall:
        record.lastReviewed > 0
          ? calculateRecall(record.lastReviewed, record.stabilityDays)
          : 100,
      estimatedSeconds: estimateReviewSeconds(
        wordCount,
        this.plugin.settings.readingWordsPerMinute,
        this.plugin.settings.activeRecallSeconds,
        this.plugin.settings.ratingSeconds,
        complexity,
        this.plugin.settings.complexityMultipliers,
      ),
    };
  }

  private recalculateNoteTime(note: NoteMetric): void {
    note.estimatedSeconds = estimateReviewSeconds(
      note.wordCount,
      this.plugin.settings.readingWordsPerMinute,
      this.plugin.settings.activeRecallSeconds,
      this.plugin.settings.ratingSeconds,
      note.complexity,
      this.plugin.settings.complexityMultipliers,
    );
  }

  private renderLoading(): void {
    const root = this.createRoot();
    this.renderHeader(root, "Memory dashboard");

    const loading = root.createDiv({ cls: "recallmap-loading" });
    const mark = loading.createDiv({ cls: "recallmap-loading__mark" });
    appendIcon(mark, "brain-circuit");
    loading.createEl("h2", { text: "Mapping your memory…" });
    loading.createEl("p", {
      text: "Estimating recall and review time across your vault.",
    });

    const skeleton = loading.createDiv({ cls: "recallmap-loading__skeleton" });
    for (let index = 0; index < 3; index += 1) {
      skeleton.createSpan();
    }
  }

  private renderLoadError(): void {
    const root = this.createRoot();
    this.renderHeader(root, "Memory dashboard");
    const error = root.createDiv({ cls: "recallmap-empty-state" });
    const illustration = error.createDiv({ cls: "recallmap-empty-state__illustration" });
    appendIcon(illustration, "triangle-alert");
    error.createEl("h3", { text: "The memory map could not be completed" });
    error.createEl("p", {
      text: "Check that your vault files are available, adjust excluded folders if needed, then try again.",
    });
    const retry = error.createEl("button", {
      cls: "recallmap-button recallmap-button--primary",
      attr: { type: "button" },
    });
    appendIcon(retry, "refresh-cw");
    retry.createSpan({ text: "Try again" });
    retry.addEventListener("click", () => {
      void this.refresh();
    });
  }

  private renderDashboard(): void {
    const root = this.createRoot();
    this.renderHeader(root, "Memory dashboard");

    const reviewed = this.notes.filter((note) => note.record.lastReviewed > 0);
    const due = reviewed.filter((note) => this.matchesFilter(note, "needs-review"));
    const firstNew = this.notes.find((note) => !note.record.lastReviewed);
    const hero = root.createDiv({ cls: "recallmap-hero-grid" });
    this.renderHealthCard(hero, reviewed);
    this.renderMissionCard(hero, due, firstNew);

    const statusSection = root.createEl("section", {
      cls: "recallmap-section recallmap-status-section",
      attr: { "aria-labelledby": "recallmap-status-title" },
    });
    const statusHeading = statusSection.createDiv({ cls: "recallmap-section-heading" });
    const statusHeadingCopy = statusHeading.createDiv();
    statusHeadingCopy.createEl("p", {
      cls: "recallmap-eyebrow",
      text: "Vault signals",
    });
    statusHeadingCopy.createEl("h2", {
      text: "Memory states",
      attr: { id: "recallmap-status-title" },
    });
    statusHeading.createEl("p", {
      cls: "recallmap-section-heading__hint",
      text: "Select any tile to inspect its notes",
    });

    const statusGrid = statusSection.createDiv({ cls: "recallmap-status-grid" });
    for (const definition of STATUS_CARDS) {
      this.renderStatusTile(statusGrid, definition);
    }

    this.renderQueue(root);
  }

  private renderHeader(
    root: HTMLElement,
    context: string,
    onBack?: () => void,
  ): void {
    const header = root.createEl("header", { cls: "recallmap-app-header" });
    const brand = header.createDiv({ cls: "recallmap-brand" });

    if (onBack) {
      const back = brand.createEl("button", {
        cls: "recallmap-icon-button",
        attr: { type: "button", "aria-label": "Back to dashboard" },
      });
      appendIcon(back, "arrow-left");
      back.addEventListener("click", onBack);
    } else {
      const mark = brand.createDiv({ cls: "recallmap-brand__mark" });
      appendIcon(mark, "brain-circuit");
    }

    const copy = brand.createDiv({ cls: "recallmap-brand__copy" });
    copy.createEl("p", { text: context });
    copy.createEl("h1", { text: "RecallMap" });

    if (!onBack) {
      header.classList.add("recallmap-app-header--dashboard");
      const support = header.createEl("a", {
        cls: "recallmap-coffee-link",
        href: KO_FI_URL,
        attr: { target: "_blank", rel: "noopener noreferrer" },
      });
      support.createEl("img", { attr: { src: supportCoffeeUrl, alt: "", width: "34", height: "34" } });
      support.createSpan({ text: "Buy me a coffee on Ko-fi" });

      const refresh = header.createEl("button", {
        cls: "recallmap-icon-button",
        attr: { type: "button", "aria-label": "Refresh memory map" },
      });
      appendIcon(refresh, "refresh-cw");
      refresh.addEventListener("click", () => {
        void this.refresh();
      });
    }
  }

  private renderHealthCard(parent: HTMLElement, reviewed: NoteMetric[]): void {
    const health = reviewed.length
      ? sum(reviewed.map((note) => note.recall)) / reviewed.length
      : null;
    const card = parent.createEl("section", {
      cls: "recallmap-card recallmap-health-card",
      attr: {
        "aria-label": "Estimated recall for reviewed notes",
      },
    });
    card.dataset.health = health === null ? "new" : getHealthTone(health);

    const glow = card.createDiv({ cls: "recallmap-health-card__glow" });
    glow.setAttribute("aria-hidden", "true");

    const body = card.createDiv({ cls: "recallmap-health-card__body" });
    const copy = body.createDiv({ cls: "recallmap-health-card__copy" });
    copy.createEl("p", {
      cls: "recallmap-eyebrow",
      text: health === null ? "Notes reviewed" : "Estimated recall",
    });
    const scoreRow = copy.createDiv({ cls: "recallmap-health-card__score-row" });
    scoreRow.createEl("strong", { text: health === null ? "0" : `${Math.round(health)}%` });
    scoreRow.createSpan({
      cls: "recallmap-pill recallmap-pill--health",
      text: health === null ? `of ${this.notes.length} notes` : getHealthLabel(health),
    });
    copy.createEl("p", {
      cls: "recallmap-health-card__description",
      text: reviewed.length
        ? `Based on ${reviewed.length} of ${this.notes.length} ${this.notes.length === 1 ? "note" : "notes"} with a recorded review.`
        : this.notes.length ? "Rate your first note to see a recall estimate here." : "Your first review will appear here.",
    });

    const ring = body.createDiv({ cls: "recallmap-health-ring" });
    ring.style.setProperty("--rm-progress", `${clamp(health ?? 0, 0, 100) * 3.6}deg`);
    const ringInner = ring.createDiv({ cls: "recallmap-health-ring__inner" });
    appendIcon(ringInner, "activity");
    ring.setAttribute("aria-hidden", "true");
    if (!reviewed.length) return;

    const breakdown = card.createDiv({ cls: "recallmap-health-breakdown" });
    breakdown.setAttribute("aria-label", "Memory state distribution");
    const toneCounts = ["forgotten", "weakening", "growing", "strong", "mastered"].map(
      (tone) => ({
        tone,
        count: reviewed.filter(
          (note) =>
            getRecallTone(
              note.recall,
              note.record.reviewCount,
              this.plugin.settings.reviewThreshold,
            ) === tone,
        ).length,
      }),
    );

    for (const entry of toneCounts.filter((item) => item.count > 0)) {
      const segment = breakdown.createSpan();
      segment.dataset.tone = entry.tone;
      segment.style.flexGrow = String(entry.count);
      segment.setAttribute("title", `${capitalize(entry.tone)}: ${entry.count}`);
    }
  }

  private renderMissionCard(
    parent: HTMLElement,
    queue: NoteMetric[],
    firstNew?: NoteMetric,
  ): void {
    const card = parent.createEl("section", {
      cls: "recallmap-card recallmap-mission-card",
      attr: { "aria-labelledby": "recallmap-mission-title" },
    });
    const first = queue[0] ?? firstNew;
    const top = card.createDiv({ cls: "recallmap-mission-card__top" });
    const title = top.createDiv();
    title.createEl("p", { cls: "recallmap-eyebrow", text: "Today's review" });
    title.createEl("h2", {
      text: queue.length ? "Review what’s due" : firstNew ? "Start with one note" : this.notes.length ? "You’re caught up" : "Add your first note",
      attr: { id: "recallmap-mission-title" },
    });

    if (first) {
      const session = queue.length ? queue : [first];
      const metrics = card.createDiv({ cls: "recallmap-mission-metrics" });
      renderMissionMetric(metrics, "layers", "Notes", String(session.length));
      renderMissionMetric(metrics, "clock-3", "Est. time", formatDuration(sum(session.map((note) => note.estimatedSeconds))));
      card.createEl("p", {
        cls: "recallmap-mission-card__description",
        text: `First up · ${first.file.basename}`,
      });
      const action = card.createEl("button", {
        cls: "recallmap-button recallmap-button--primary recallmap-button--wide",
        attr: { type: "button" },
      });
      appendIcon(action, "play");
      action.createSpan({ text: queue.length ? "Start recall session" : "Review one new note" });
      action.addEventListener("click", () => this.beginReview(first, session, action));
      if (queue.length > 1 && sum(queue.map((note) => note.estimatedSeconds)) > 300) {
        const plan = card.createEl("button", {
          cls: "recallmap-button recallmap-button--secondary recallmap-plan-shortcut",
          text: "Choose session length",
          attr: { type: "button" },
        });
        plan.addEventListener("click", () => {
          this.sessionBudgetMinutes ??= 5;
          this.showQueue("needs-review");
          this.contentEl.querySelector<HTMLSelectElement>(".recallmap-session-plan select")?.focus();
        });
      }
      return;
    }

    if (!this.notes.length) {
      card.createEl("p", {
        cls: "recallmap-mission-card__description",
        text: "Create a Markdown note outside your excluded folders, then refresh this dashboard.",
      });
      return;
    }

    const dueAt = this.notes.reduce((earliest, note) =>
      Math.min(earliest, scheduledReviewAt(note.record, this.plugin.settings.reviewThreshold)), Infinity);
    const dateLine = card.createEl("p", {
      cls: "recallmap-mission-card__description",
      text: "Next scheduled review · ",
    });
    renderScheduleDate(dateLine, dueAt);
    const browse = card.createEl("button", {
      cls: "recallmap-button recallmap-button--secondary",
      attr: { type: "button" },
      text: "Browse all notes",
    });
    browse.addEventListener("click", () => {
      this.showQueue("learned");
      this.scrollQueueIntoView();
    });
  }

  private renderStatusTile(
    parent: HTMLElement,
    definition: StatusCardDefinition,
  ): void {
    const matchingNotes = this.notes.filter((note) =>
      this.matchesFilter(note, definition.filter),
    );
    const tile = parent.createEl("button", {
      cls: "recallmap-status-tile",
      attr: {
        type: "button",
        "aria-pressed": String(this.currentFilter === definition.filter),
        "aria-label": `${FILTER_LABELS[definition.filter]}: ${matchingNotes.length} notes`,
      },
    });
    tile.dataset.tone = definition.tone;
    tile.dataset.filter = definition.filter;
    if (this.currentFilter === definition.filter) tile.classList.add("is-selected");

    const top = tile.createDiv({ cls: "recallmap-status-tile__top" });
    const icon = top.createSpan({ cls: "recallmap-status-tile__icon" });
    appendIcon(icon, definition.icon);
    top.createSpan({ cls: "recallmap-status-tile__arrow" }).append(createIconElement("arrow-up-right"));

    tile.createEl("strong", {
      cls: "recallmap-status-tile__value",
      text: String(matchingNotes.length),
    });
    tile.createSpan({
      cls: "recallmap-status-tile__label",
      text: FILTER_LABELS[definition.filter],
    });
    tile.createSpan({
      cls: "recallmap-status-tile__hint",
      text: definition.hint,
    });

    tile.addEventListener("click", () => {
      this.showQueue(definition.filter);
      this.scrollQueueIntoView();
    });
  }

  private showQueue(filter: DashboardFilter): void {
    if (this.currentFilter !== filter) this.queuePage = 1;
    this.currentFilter = filter;
    const root = this.contentEl.querySelector<HTMLElement>(".recallmap-view");
    if (!root) return;
    root.querySelectorAll<HTMLElement>(".recallmap-status-tile").forEach((tile) => {
      const selected = tile.dataset.filter === filter;
      tile.classList.toggle("is-selected", selected);
      tile.setAttribute("aria-pressed", String(selected));
    });
    root.querySelector(".recallmap-queue-section")?.remove();
    this.renderQueue(root);
  }

  private renderQueue(root: HTMLElement): void {
    this.updateSessionEstimate = undefined;
    const filtered = this.notes.filter((note) =>
      this.matchesFilter(note, this.currentFilter),
    );
    const section = root.createEl("section", {
      cls: "recallmap-section recallmap-queue-section",
      attr: { "aria-labelledby": "recallmap-queue-title" },
    });

    const heading = section.createDiv({ cls: "recallmap-queue-heading" });
    const headingCopy = heading.createDiv({ cls: "recallmap-queue-heading__copy" });
    headingCopy.createEl("p", { cls: "recallmap-eyebrow", text: "Selected view" });
    const titleRow = headingCopy.createDiv({ cls: "recallmap-queue-heading__title-row" });
    titleRow.createEl("h2", {
      text: FILTER_LABELS[this.currentFilter],
      attr: { id: "recallmap-queue-title" },
    });
    titleRow.createSpan({
      cls: "recallmap-count-badge",
      text: String(filtered.length),
    });
    headingCopy.createEl("p", {
      text: getFilterDescription(this.currentFilter),
    });

    if (!filtered.length) {
      this.renderEmptyState(section);
      return;
    }
    this.renderSessionPlan(section, filtered);

    const pages = Math.ceil(filtered.length / QUEUE_PAGE_SIZE);
    this.queuePage = Math.min(this.queuePage, pages);
    const pager = pages > 1 ? section.createEl("form", {
      cls: "recallmap-queue-pages", attr: { "aria-label": "Queue pages" },
    }) : undefined;
    const list = section.createDiv({ cls: "recallmap-note-list" });
    list.setAttribute("role", "list");
    const renderRows = (): void => {
      const start = (this.queuePage - 1) * QUEUE_PAGE_SIZE;
      list.empty();
      for (const note of filtered.slice(start, start + QUEUE_PAGE_SIZE)) this.renderNoteRow(list, note);
    };
    renderRows();
    if (!pager) return;

    const range = pager.createSpan({ cls: "recallmap-page-range", attr: { "aria-live": "polite", "aria-atomic": "true" } });
    const previous = pager.createEl("button", { text: "Previous", attr: { type: "button", "aria-label": "Previous page" } });
    const label = pager.createEl("label", { text: "Page " });
    const page = label.createEl("input", { type: "number", attr: { min: "1", max: String(pages), step: "1", required: "", "aria-label": "Page number" } });
    label.createSpan({ text: ` of ${pages}` });
    pager.createEl("button", { text: "Go", attr: { type: "submit", "aria-label": "Go to page" } });
    const next = pager.createEl("button", { text: "Next", attr: { type: "button", "aria-label": "Next page" } });
    const updateControls = (): void => {
      page.value = String(this.queuePage);
      previous.disabled = this.queuePage === 1;
      next.disabled = this.queuePage === pages;
      const first = (this.queuePage - 1) * QUEUE_PAGE_SIZE + 1;
      const last = Math.min(this.queuePage * QUEUE_PAGE_SIZE, filtered.length);
      range.setText(`Notes ${first}–${last} of ${filtered.length}`);
    };
    const go = (requested: number): void => {
      const focused = pager.ownerDocument.activeElement;
      this.queuePage = requested;
      renderRows();
      updateControls();
      if ((focused === previous && previous.disabled) || (focused === next && next.disabled)) {
        page.focus({ preventScroll: true });
      }
    };
    previous.addEventListener("click", () => go(this.queuePage - 1));
    next.addEventListener("click", () => go(this.queuePage + 1));
    pager.addEventListener("submit", (event) => {
      event.preventDefault();
      if (page.reportValidity()) go(page.valueAsNumber);
    });
    updateControls();
  }

  private renderSessionPlan(parent: HTMLElement, queue: NoteMetric[]): void {
    const panel = parent.createDiv({ cls: "recallmap-session-plan" });
    const field = panel.createEl("label");
    field.createSpan({ text: "Session length" });
    const budget = field.createEl("select");
    budget.createEl("option", { value: "all", text: "Full queue" });
    for (const minutes of [5, 10, 20]) {
      budget.createEl("option", { value: String(minutes), text: `${minutes} minutes` });
    }
    budget.value = this.sessionBudgetMinutes?.toString() ?? "all";

    const preview = panel.createDiv({ cls: "recallmap-session-estimate", attr: { "aria-live": "polite", "aria-atomic": "true" } });
    const count = preview.createEl("strong");
    const detail = preview.createSpan();
    const start = panel.createEl("button", {
      cls: "recallmap-button recallmap-button--primary",
      attr: { type: "button" },
    });
    const included = panel.createEl("details", { cls: "recallmap-plan-notes" });
    included.createEl("summary", { text: "See session notes" });
    const titles = included.createEl("ol");
    let planned: NoteMetric[] = [];
    const update = (): void => {
      const seconds = this.sessionBudgetMinutes === null ? null : this.sessionBudgetMinutes * 60;
      const plan = planReviewSession(queue, seconds);
      planned = plan.notes;
      const countPlanned = planned.length;
      const remaining = queue.length - countPlanned;
      if (countPlanned) {
        const unit = countPlanned === 1 ? "note" : "notes";
        count.setText(`${countPlanned} ${unit} · about ${formatDuration(plan.estimatedSeconds)}`);
        const firstUp = `First up · ${planned[0].file.basename}`;
        detail.setText(remaining ? `${remaining} left for later · ${firstUp}` : firstUp);
      } else {
        count.setText("No notes fit this time");
        detail.setText("Choose a longer session or review one note below.");
      }
      included.hidden = !(seconds !== null && countPlanned > 1 && remaining > 0);
      included.open = false;
      titles.empty();
      if (!included.hidden) {
        for (const note of planned) titles.createEl("li", { text: note.file.basename, attr: { title: note.file.path } });
      }
      start.setText(this.sessionBudgetMinutes === null ? "Review all" : "Start session");
      start.disabled = !countPlanned;
    };
    this.updateSessionEstimate = update;
    budget.addEventListener("change", () => {
      this.sessionBudgetMinutes = budget.value === "all" ? null : Number(budget.value);
      update();
    });
    start.addEventListener("click", () => {
      if (planned.length) this.beginReview(planned[0], planned, start);
    });
    update();
  }

  private renderNoteRow(parent: HTMLElement, note: NoteMetric): void {
    const tone = getRecallTone(
      note.recall,
      note.record.reviewCount,
      this.plugin.settings.reviewThreshold,
    );
    const row = parent.createEl("article", {
      cls: "recallmap-note-row",
      attr: { role: "listitem" },
    });
    const reviewed = note.record.lastReviewed > 0;
    row.dataset.tone = reviewed ? tone : "learned";
    row.dataset.path = note.file.path;

    const main = row.createDiv({ cls: "recallmap-note-row__main" });
    const recall = main.createDiv({ cls: "recallmap-note-recall" });
    recall.style.setProperty("--rm-note-progress", `${(reviewed ? clamp(note.recall, 0, 100) : 0) * 3.6}deg`);
    recall.createEl("strong", { text: reviewed ? `${Math.round(note.recall)}%` : "New" });
    if (reviewed) recall.createSpan({ text: "recall" });

    const copy = main.createDiv({ cls: "recallmap-note-row__copy" });
    const title = copy.createEl("button", {
      cls: "recallmap-note-row__title",
      text: note.file.basename,
      attr: { type: "button", title: `Open ${note.file.path}` },
    });
    title.addEventListener("click", () => {
      void this.app.workspace.getLeaf(false).openFile(note.file);
    });

    const meta = copy.createDiv({ cls: "recallmap-note-row__meta" });
    renderMetaItem(meta, "folder", note.file.parent?.path || "Vault root");
    renderMetaItem(
      meta,
      "file-text",
      `${note.wordCountIsEstimate ? "~" : ""}${note.wordCount.toLocaleString()} words`,
    );
    if (reviewed) renderMetaItem(meta, "history", `${formatDays(note.record.stabilityDays)} stability`);

    if (note.record.lastReviewed > 0) {
      const reviewed = meta.createSpan({
        cls: "recallmap-reviewed-chip",
        attr: {
          title: `Last reviewed ${formatReviewedTimestamp(note.record.lastReviewed)}`,
        },
      });
      appendIcon(reviewed, "check-circle-2");
      reviewed.createSpan({
        text: `Reviewed ${formatReviewedTimestamp(note.record.lastReviewed)}`,
      });
    }

    if (reviewed) {
      const progress = copy.createDiv({ cls: "recallmap-note-progress" });
      progress.setAttribute("role", "progressbar");
      progress.setAttribute("aria-label", `Estimated recall ${Math.round(note.recall)} percent`);
      progress.setAttribute("aria-valuemin", "0");
      progress.setAttribute("aria-valuemax", "100");
      progress.setAttribute("aria-valuenow", String(Math.round(note.recall)));
      const progressFill = progress.createSpan();
      progressFill.style.width = `${clamp(note.recall, 0, 100)}%`;
    }

    const controls = row.createDiv({ cls: "recallmap-note-row__controls" });
    const time = controls.createDiv({ cls: "recallmap-note-time" });
    time.createSpan({ text: "Review time" });
    time.createEl("strong", { text: formatCompactDuration(note.estimatedSeconds) });

    const complexityWrap = controls.createEl("label", {
      cls: "recallmap-complexity-control",
    });
    complexityWrap.createSpan({ text: "Complexity" });
    const select = complexityWrap.createEl("select", {
      attr: { "aria-label": `Complexity for ${note.file.basename}` },
    });
    select.createEl("option", {
      text: `Default · ${COMPLEXITY_LABELS[this.plugin.settings.defaultComplexity]}`,
      attr: { value: "default" },
    });
    for (const complexity of COMPLEXITY_LEVELS) {
      select.createEl("option", {
        text: COMPLEXITY_LABELS[complexity],
        attr: { value: complexity },
      });
    }
    select.value = note.record.complexityOverride ?? "default";
    select.addEventListener("change", () => {
      const nextValue = select.value;
      const override = nextValue === "default" ? undefined : (nextValue as NoteComplexity);
      void this.updateNoteComplexity(note, override).catch((error: unknown) => {
        console.error("RecallMap could not save the note complexity.", error);
        select.value = note.record.complexityOverride ?? "default";
        new Notice("Your complexity change could not be saved.");
      });
    });

    const review = controls.createEl("button", {
      cls: "recallmap-button recallmap-button--review",
      attr: { type: "button" },
    });
    appendIcon(review, "brain");
    review.createSpan({ text: "Review" });
    review.addEventListener("click", () => this.beginReview(note, [note], review));
  }

  private renderEmptyState(parent: HTMLElement): void {
    const empty = parent.createDiv({ cls: "recallmap-empty-state" });
    const illustration = empty.createDiv({ cls: "recallmap-empty-state__illustration" });
    appendIcon(illustration, this.notes.length ? "check-circle-2" : "notebook-pen");
    empty.createEl("h3", {
      text: this.notes.length ? "Nothing in this state" : "Your map is ready for notes",
    });
    empty.createEl("p", {
      text: this.notes.length
        ? "Choose another memory tile, or enjoy the space you have already strengthened."
        : "Create Markdown notes in your vault and RecallMap will estimate their memory health automatically.",
    });

    if (this.notes.length) {
      const browse = empty.createEl("button", {
        cls: "recallmap-button recallmap-button--secondary",
        attr: { type: "button" },
      });
      appendIcon(browse, "library");
      browse.createSpan({ text: "Browse all notes" });
      browse.addEventListener("click", () => {
        this.showQueue("learned");
        this.scrollQueueIntoView();
      });
    }
  }

  private async updateNoteComplexity(
    note: NoteMetric,
    override: NoteComplexity | undefined,
  ): Promise<void> {
    await this.plugin.setComplexity(note.file, override);
    note.record = this.plugin.getRecord(note.file);
    note.complexity = note.record.complexityOverride ?? this.plugin.settings.defaultComplexity;
    this.recalculateNoteTime(note);
    const row = this.contentEl.querySelector(`.recallmap-note-row[data-path="${CSS.escape(note.file.path)}"]`);
    row?.querySelector(".recallmap-note-time strong")?.setText(formatCompactDuration(note.estimatedSeconds));
    this.updateSessionEstimate?.();
    const hero = this.contentEl.querySelector<HTMLElement>(".recallmap-hero-grid");
    if (hero) {
      hero.querySelector(".recallmap-mission-card")?.remove();
      const due = this.notes.filter((item) => this.matchesFilter(item, "needs-review"));
      this.renderMissionCard(hero, due, this.notes.find((item) => !item.record.lastReviewed));
    }
  }

  private restoreDashboardFocus(): void {
    const point = this.returnPoint;
    this.returnPoint = undefined;
    if (!point) return;
    let target: HTMLElement | null;
    if (point.path) {
      const rows = Array.from(this.contentEl.querySelectorAll<HTMLElement>(".recallmap-note-row"));
      const row = rows.find((item) => item.dataset.path === point.path) ?? rows[Math.min(point.rowIndex, rows.length - 1)];
      target = row?.querySelector<HTMLElement>(point.selector) ?? null;
    } else {
      target = this.contentEl.querySelector<HTMLElement>(point.selector);
    }
    target ??= this.contentEl.querySelector<HTMLElement>(".recallmap-status-tile.is-selected");
    target?.focus({ preventScroll: true });
    this.contentEl.scrollTop = point.scrollTop;
  }

  private beginReview(note: NoteMetric, queue: NoteMetric[], trigger: HTMLButtonElement): void {
    const row = trigger.closest<HTMLElement>(".recallmap-note-row");
    this.returnPoint = {
      scrollTop: this.contentEl.scrollTop,
      selector: row ? ".recallmap-button--review" : trigger.closest(".recallmap-session-plan") ? ".recallmap-session-plan button" : ".recallmap-mission-card button",
      path: row?.dataset.path,
      rowIndex: row?.parentElement ? Array.from(row.parentElement.children).indexOf(row) : 0,
    };
    this.currentQueue = queue;
    this.currentQueueIndex = Math.max(0, queue.findIndex((item) => item.file.path === note.file.path));
    this.renderRecallStage(note);
  }

  private renderRecallStage(note: NoteMetric): void {
    const root = this.createRoot("recallmap-view--review");
    this.renderHeader(root, "Active recall", () => {
      void this.refresh(false);
    });

    this.renderSessionProgress(root);
    const shell = root.createDiv({ cls: "recallmap-review-shell" });
    const stage = shell.createDiv({ cls: "recallmap-review-stage" });

    const heading = stage.createDiv({ cls: "recallmap-review-heading" });
    heading.createEl("p", { cls: "recallmap-eyebrow", text: "Recall before you reveal" });
    const title = heading.createEl("h2", { text: note.file.basename, attr: { tabindex: "-1" } });
    this.contentEl.scrollTop = 0;
    title.focus({ preventScroll: true });
    heading.createEl("p", {
      text: "Pause, reconstruct the key idea in your own words, then reveal the note to check yourself.",
    });

    const prompt = stage.createDiv({ cls: "recallmap-recall-prompt" });
    const promptIcon = prompt.createDiv({ cls: "recallmap-recall-prompt__icon" });
    appendIcon(promptIcon, "brain-circuit");
    prompt.createEl("p", { text: "What can you recall?" });
    prompt.createEl("strong", { text: note.file.basename });
    prompt.createSpan({
      text: "Think about the definition, connections, examples, and anything that surprised you.",
    });

    const metrics = stage.createDiv({ cls: "recallmap-review-snapshot" });
    renderSnapshotMetric(metrics, "activity", "Before review", note.record.lastReviewed > 0 ? `${Math.round(note.recall)}% estimated` : "First review");
    renderSnapshotMetric(
      metrics,
      "shield",
      note.record.lastReviewed > 0 ? "Current stability" : "Starting stability",
      formatDays(note.record.stabilityDays),
    );
    renderSnapshotMetric(
      metrics,
      "clock-3",
      "Estimated time",
      formatDuration(note.estimatedSeconds),
    );

    const reveal = stage.createEl("button", {
      cls: "recallmap-button recallmap-button--primary recallmap-button--reveal",
      attr: { type: "button" },
    });
    appendIcon(reveal, "eye");
    reveal.createSpan({ text: "Reveal note" });
    reveal.addEventListener("click", () => {
      void this.renderAnswerStage(stage, note);
    });

    stage.createEl("p", {
      cls: "recallmap-review-footnote",
      text: "Opening a note does not count as a review. Only a rating updates memory stability.",
    });
  }

  private async renderAnswerStage(stage: HTMLElement, note: NoteMetric): Promise<void> {
    stage.empty();
    const heading = stage.createDiv({ cls: "recallmap-review-heading" });
    heading.createEl("p", { cls: "recallmap-eyebrow", text: "Answer revealed" });
    heading.createEl("h2", { text: note.file.basename });
    heading.createEl("p", {
      text: "Compare the note with what you reconstructed, then rate the quality of your recall.",
    });

    const answer = stage.createDiv({ cls: "recallmap-answer-card" });
    const answerBar = answer.createDiv({ cls: "recallmap-answer-card__bar" });
    const answerLabel = answerBar.createDiv();
    appendIcon(answerLabel, "file-text");
    answerLabel.createSpan({ text: "Source note" });
    const open = answerBar.createEl("button", {
      cls: "recallmap-text-button",
      attr: { type: "button" },
    });
    open.createSpan({ text: "Open note" });
    appendIcon(open.createSpan({ attr: { "aria-hidden": "true" } }), "arrow-up-right");
    open.addEventListener("click", () => {
      void this.app.workspace.getLeaf(false).openFile(note.file);
    });

    const content = answer.createDiv({ cls: "recallmap-answer-card__content markdown-rendered" });
    try {
      const markdown = await this.app.vault.cachedRead(note.file);
      note.wordCount = countWords(markdown);
      note.wordCountIsEstimate = false;
      this.recalculateNoteTime(note);
      await MarkdownRenderer.render(this.app, markdown, content, note.file.path, this);
    } catch (error) {
      console.error(`RecallMap could not reveal ${note.file.path}.`, error);
      content.createEl("p", {
        text: "This note could not be loaded. Open the source note and make sure it is available locally before rating your recall.",
      });
      new Notice(`RecallMap could not load “${note.file.basename}”.`);
    }

    const ratingPanel = stage.createDiv({ cls: "recallmap-rating-panel" });
    ratingPanel.createEl("h3", { text: "How easy was the recall?" });
    ratingPanel.createEl("p", {
      text: "Choose the result that best reflects your memory before revealing the note.",
    });
    const ratings = ratingPanel.createDiv({ cls: "recallmap-rating-grid" });
    const now = Date.now();
    const record = this.plugin.getRecord(note.file);
    for (const definition of REVIEW_RATINGS) {
      const button = ratings.createEl("button", {
        cls: "recallmap-rating-button",
        attr: { type: "button" },
      });
      button.dataset.rating = definition.rating;
      const icon = button.createSpan({ cls: "recallmap-rating-button__icon" });
      appendIcon(icon, definition.icon);
      const copy = button.createSpan({ cls: "recallmap-rating-button__copy" });
      copy.createEl("strong", { text: definition.label });
      copy.createSpan({ text: definition.hint });
      const preview = previewReview(record, definition.rating, this.plugin.settings.reviewThreshold, now);
      button.createSpan({
        cls: "recallmap-rating-interval",
        text: formatReviewInterval(preview.nextReviewAt, now),
      });
      button.addEventListener("click", () => {
        const choices = Array.from(ratings.querySelectorAll("button"));
        for (const choice of choices) choice.disabled = true;
        void this.plugin.recordReview(note.file, definition.rating).then((reviewed) => {
          note.record = reviewed;
          note.recall = 100;
          if (stage.isConnected) this.renderReviewResult(note, definition.rating, reviewed.nextReviewAt);
        }).catch((error: unknown) => {
          console.error("RecallMap could not save the review.", error);
          new Notice("Your review could not be saved. Try rating this note again.");
          for (const choice of choices) choice.disabled = false;
          button.focus();
        });
      });
    }
  }

  private renderReviewResult(note: NoteMetric, rating: ReviewRating, dueAt: number): void {
    const root = this.createRoot("recallmap-view--review");
    this.renderHeader(root, "Review complete", () => {
      void this.refresh(false);
    });
    this.renderSessionProgress(root);

    const resultCard = root.createEl("section", {
      cls: "recallmap-result-card",
      attr: { "aria-live": "polite" },
    });
    resultCard.dataset.rating = rating;
    const mark = resultCard.createDiv({ cls: "recallmap-result-card__celebration" });
    appendIcon(mark, "calendar-check");
    resultCard.createEl("p", {
      cls: "recallmap-eyebrow",
      text: `Rated ${capitalize(rating)}`,
    });
    const title = resultCard.createEl("h2", {
      text: note.file.basename,
      attr: { tabindex: "-1" },
    });

    const schedule = resultCard.createDiv({ cls: "recallmap-review-receipt" });
    schedule.createSpan({ text: "Next scheduled review" });
    renderScheduleDate(schedule, dueAt);
    const details = schedule.createEl("details");
    details.createEl("summary", { text: "Why this date?" });
    details.createEl("p", {
      text: `Your rating sets this note’s stability to ${formatDays(note.record.stabilityDays)}. RecallMap schedules the next review when estimated recall falls to your ${this.plugin.settings.reviewThreshold}% threshold, with at least six hours between scheduled reviews.`,
    });
    title.focus({ preventScroll: true });

    const actions = resultCard.createDiv({ cls: "recallmap-result-actions" });
    const hasNext = this.currentQueueIndex + 1 < this.currentQueue.length;
    if (hasNext) {
      const dashboard = actions.createEl("button", {
        cls: "recallmap-button recallmap-button--secondary",
        attr: { type: "button" },
        text: "Back to dashboard",
      });
      dashboard.addEventListener("click", () => { void this.refresh(false); });
    }
    const next = actions.createEl("button", {
      cls: "recallmap-button recallmap-button--primary",
      attr: { type: "button" },
    });
    appendIcon(next, hasNext ? "arrow-right" : "check");
    next.createSpan({ text: hasNext ? "Next note" : "Finish session" });
    next.addEventListener("click", () => {
      if (hasNext) {
        this.currentQueueIndex += 1;
        this.renderRecallStage(this.currentQueue[this.currentQueueIndex]);
      } else {
        void this.refresh(false);
      }
    });
  }

  private renderSessionProgress(parent: HTMLElement): void {
    const total = Math.max(1, this.currentQueue.length);
    const current = Math.min(this.currentQueueIndex + 1, total);
    const session = parent.createDiv({ cls: "recallmap-session-progress" });
    const labels = session.createDiv({ cls: "recallmap-session-progress__labels" });
    labels.createSpan({ text: "Recall session" });
    labels.createEl("strong", { text: `${current} of ${total}` });
    const track = session.createDiv({ cls: "recallmap-session-progress__track" });
    const fill = track.createSpan();
    fill.style.width = `${(current / total) * 100}%`;
  }

  private matchesFilter(note: NoteMetric, filter: DashboardFilter): boolean {
    return matchesDashboardFilter(
      { recall: note.recall, record: note.record },
      filter,
      this.plugin.settings.reviewThreshold,
    );
  }

  private scrollQueueIntoView(): void {
    window.setTimeout(() => {
      this.contentEl.querySelector(".recallmap-queue-section")?.scrollIntoView({
        block: "start",
      });
    }, 0);
  }

  private createRoot(additionalClass?: string): HTMLDivElement {
    this.updateSessionEstimate = undefined;
    this.contentEl.empty();
    const classes = ["recallmap-view", additionalClass].filter(Boolean).join(" ");
    return this.contentEl.createDiv({ cls: classes });
  }
}

class RecallMapSettingTab extends PluginSettingTab {
  private readonly plugin: RecallMapPlugin;
  private previewUpdater: (() => void) | null = null;

  constructor(plugin: RecallMapPlugin) {
    super(plugin.app, plugin);
    this.plugin = plugin;
  }

  getSettingDefinitions(): SettingDefinitionItem[] {
    const numericSetting = (
      name: string,
      desc: string,
      key: string,
      min: number,
      max: number,
      step: number,
    ): SettingDefinition => ({
      name,
      desc,
      control: {
        type: "number",
        key,
        min,
        max,
        step,
        validate: (value: number) =>
          Number.isFinite(value) && value >= min && value <= max
            ? undefined
            : `Enter a value between ${min} and ${max}.`,
      },
    });

    return [
      {
        name: "Interactive review-time preview",
        desc: "Estimate review duration for a sample 500-word note.",
        searchable: false,
        render: (setting) => {
          const container = setting.settingEl;
          container.classList.add("recallmap-settings-preview");

          const preview = container.createDiv({
            cls: "recallmap-preview-grid",
          });

          const sample = preview.createDiv({
            cls: "recallmap-sample-note",
          });

          const sampleTop = sample.createDiv({
            cls: "recallmap-sample-note__top",
          });

          const sampleIcon = sampleTop.createSpan({
            cls: "recallmap-sample-note__icon",
          });
          appendIcon(sampleIcon, "network");

          const sampleTitle = sampleTop.createDiv();
          sampleTitle.createSpan({ text: "Sample note" });
          sampleTitle.createEl("strong", {
            text: "Kafka Connect Architecture",
          });

          const sampleMeta = sample.createDiv({
            cls: "recallmap-sample-note__meta",
          });

          renderMetaItem(sampleMeta, "file-text", "500 words");

          const result = preview.createDiv({
            cls: "recallmap-preview-result",
          });

          const label = result.createEl("label", {
            cls: "recallmap-preview-result__control",
          });
          label.createSpan({ text: "Preview complexity" });

          const select = label.createEl("select");

          for (const level of COMPLEXITY_LEVELS) {
            select.createEl("option", {
              text: COMPLEXITY_LABELS[level],
              attr: { value: level },
            });
          }

          select.value = this.plugin.settings.defaultComplexity;

          const estimateLabel = result.createSpan({
            text: "Estimated review",
          });
          estimateLabel.classList.add(
            "recallmap-preview-result__label",
          );

          const estimateValue = result.createEl("strong", {
            cls: "recallmap-preview-result__value",
          });

          const formula = result.createDiv({
            cls: "recallmap-preview-formula",
          });

          const baseValue = formula.createSpan();
          formula.createSpan({ text: "×" });
          const multiplierValue = formula.createSpan();

          const updatePreview = (): void => {
            const settings = this.plugin.settings;
            const complexity = select.value as NoteComplexity;

            const baseSeconds = estimateReviewSeconds(
              500,
              settings.readingWordsPerMinute,
              settings.activeRecallSeconds,
              settings.ratingSeconds,
              "normal",
              { ...settings.complexityMultipliers, normal: 1 },
            );

            const estimate = estimateReviewSeconds(
              500,
              settings.readingWordsPerMinute,
              settings.activeRecallSeconds,
              settings.ratingSeconds,
              complexity,
              settings.complexityMultipliers,
            );

            estimateValue.setText(formatDuration(estimate));
            baseValue.setText(
              `${formatDuration(baseSeconds)} base`,
            );
            multiplierValue.setText(
              `${settings.complexityMultipliers[complexity].toFixed(1)}× complexity`,
            );
          };

          select.addEventListener("change", updatePreview);
          updatePreview();

          this.previewUpdater = updatePreview;

          return () => {
            select.removeEventListener("change", updatePreview);
            if (this.previewUpdater === updatePreview) {
              this.previewUpdater = null;
            }
          };
        },
      },
      {
        type: "group",
        heading: "Vault scope",
        items: [
          {
            name: "Excluded folders",
            desc: "Enter vault-relative folder paths, one per line.",
            control: {
              type: "textarea",
              key: "excludedFolders",
              rows: 5,
              placeholder: "Templates\nArchive\n00 Inbox/Imports",
            },
          },
        ],
      },
      {
        type: "group",
        heading: "Timing model",
        items: [
          numericSetting(
            "Reading speed",
            "Average words read per minute.",
            "readingWordsPerMinute",
            50, 1000, 10,
          ),
          numericSetting(
            "Active recall time",
            "Thinking time before revealing a note.",
            "activeRecallSeconds",
            0, 600, 5,
          ),
          numericSetting(
            "Rating time",
            "Time allowed to rate a review.",
            "ratingSeconds",
            0, 300, 5,
          ),
        ],
      },
      {
        type: "group",
        heading: "Memory model",
        items: [
          numericSetting(
            "Review threshold",
            "Recall percentage below which a note needs review.",
            "reviewThreshold",
            20, 90, 5,
          ),
          numericSetting(
            "Initial stability",
            "Initial memory stability in days.",
            "initialStabilityDays",
            1, 365, 1,
          ),
          {
            name: "Default note complexity",
            desc: "Default complexity assigned to notes.",
            control: {
              type: "dropdown",
              key: "defaultComplexity",
              options: {
                "very-easy": COMPLEXITY_LABELS["very-easy"],
                easy: COMPLEXITY_LABELS.easy,
                normal: COMPLEXITY_LABELS.normal,
                complex: COMPLEXITY_LABELS.complex,
                "very-complex": COMPLEXITY_LABELS["very-complex"],
              },
            },
          },
        ],
      },
      {
        type: "group",
        heading: "Complexity multipliers",
        items: [
          ...COMPLEXITY_LEVELS.map((level) =>
            numericSetting(
              COMPLEXITY_LABELS[level],
              getComplexityDescription(level),
              `complexityMultipliers.${level}`,
              0.1, 5, 0.1,
            ),
          ),
          {
            name: "Restore recommended multipliers",
            desc: "Reset complexity multipliers to RecallMap defaults.",
            action: () => {
              this.plugin.settings.complexityMultipliers = {
                ...DEFAULT_COMPLEXITY_MULTIPLIERS,
              };
              void this.plugin.saveStore()
                .then(() => {
                  new Notice("RecallMap complexity multipliers restored.");
                  this.update();
                })
                .catch((error: unknown) => {
                  console.error("RecallMap: Failed to restore multipliers", error);
                  new Notice("Could not save RecallMap settings.");
                });
            },
          },
        ],
      },
      {
        type: "group",
        heading: "Support RecallMap",
        items: [
          {
            name: "Support RecallMap",
            desc: SUPPORT_MESSAGE,
            render: (setting) => {
              setting
                .setName("Support RecallMap")
                .setDesc(SUPPORT_MESSAGE)
                .addButton((button) =>
                  button
                    .setButtonText("Support on Ko-fi")
                    .setCta()
                    .onClick(() => {
                      window.open(KO_FI_URL, "_blank", "noopener,noreferrer");
                    }),
                );
            },
          },
        ],
      },
    ];
  }

  getControlValue(key: string): unknown {
    if (key === "excludedFolders") {
      return this.plugin.settings.excludedFolders.join("\n");
    }

    if (key.startsWith("complexityMultipliers.")) {
      const level = key.split(".")[1] as NoteComplexity;
      return COMPLEXITY_LEVELS.includes(level)
        ? this.plugin.settings.complexityMultipliers[level]
        : undefined;
    }

    if (key in this.plugin.settings) {
      return this.plugin.settings[key as keyof RecallMapSettings];
    }

    return undefined;
  }

  async setControlValue(key: string, value: unknown): Promise<void> {
    const settings = this.plugin.settings;

    if (key === "excludedFolders") {
      if (typeof value !== "string") return;
      settings.excludedFolders = normalizeExcludedFolders(value);
    } else if (key.startsWith("complexityMultipliers.")) {
      const level = key.split(".")[1] as NoteComplexity;
      if (!COMPLEXITY_LEVELS.includes(level)) return;
      if (typeof value !== "number" || !Number.isFinite(value)) return;
      if (value < 0.1 || value > 5) return;
      settings.complexityMultipliers[level] = value;
    } else if (key === "defaultComplexity") {
      if (!COMPLEXITY_LEVELS.includes(value as NoteComplexity)) return;
      settings.defaultComplexity = value as NoteComplexity;
    } else {
      const ranges: Record<string, [number, number]> = {
        readingWordsPerMinute: [50, 1000],
        activeRecallSeconds: [0, 600],
        ratingSeconds: [0, 300],
        reviewThreshold: [20, 90],
        initialStabilityDays: [1, 365],
      };

      const range = ranges[key];
      if (!range || typeof value !== "number") return;
      if (!Number.isFinite(value)) return;
      if (value < range[0] || value > range[1]) return;

      switch (key) {
        case "readingWordsPerMinute":
          settings.readingWordsPerMinute = value;
          break;
        case "activeRecallSeconds":
          settings.activeRecallSeconds = value;
          break;
        case "ratingSeconds":
          settings.ratingSeconds = value;
          break;
        case "reviewThreshold":
          settings.reviewThreshold = value;
          break;
        case "initialStabilityDays":
          settings.initialStabilityDays = value;
          break;
      }
    }

    await this.plugin.saveStore();
    this.previewUpdater?.();
  }


}

function formatReviewedTimestamp(timestamp: number, now = Date.now()): string {
  const elapsed = Math.max(0, now - timestamp);
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;

  if (elapsed < minute) return "just now";

  if (elapsed < hour) {
    const minutes = Math.floor(elapsed / minute);
    return `${minutes} min ago`;
  }

  const reviewed = new Date(timestamp);
  const current = new Date(now);

  const reviewedDay = new Date(
    reviewed.getFullYear(),
    reviewed.getMonth(),
    reviewed.getDate(),
  ).getTime();

  const currentDay = new Date(
    current.getFullYear(),
    current.getMonth(),
    current.getDate(),
  ).getTime();

  const dayDifference = Math.round((currentDay - reviewedDay) / day);

  const time = reviewed.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });

  if (dayDifference === 0) return `today at ${time}`;
  if (dayDifference === 1) return `yesterday at ${time}`;

  return reviewed.toLocaleDateString([], {
    month: "short",
    day: "numeric",
  });
}

function normalizeRecord(
  record: MemoryRecord,
  settings: RecallMapSettings,
): MemoryRecord {
  const rawLastReviewed = Number(record.lastReviewed);
  const lastReviewed =
    Number.isFinite(rawLastReviewed) && rawLastReviewed > 0
      ? rawLastReviewed
      : 0;

  const complexityOverride = COMPLEXITY_LEVELS.includes(
    record.complexityOverride as NoteComplexity,
  )
    ? record.complexityOverride
    : undefined;

  const firstLearnedAt =
    typeof record.firstLearnedAt === "number" &&
    Number.isFinite(record.firstLearnedAt) &&
    record.firstLearnedAt > 0
      ? record.firstLearnedAt
      : lastReviewed > 0
        ? lastReviewed
        : undefined;

  const nextReviewAt =
    typeof record.nextReviewAt === "number" &&
    Number.isFinite(record.nextReviewAt) &&
    record.nextReviewAt > 0
      ? record.nextReviewAt
      : undefined;

  const history = Array.isArray(record.history)
    ? record.history
    : [];

  return {
    lastReviewed,
    stabilityDays: positiveNumber(
      record.stabilityDays,
      settings.initialStabilityDays,
    ),
    reviewCount: Math.max(
      0,
      Math.floor(positiveNumber(record.reviewCount, 0)),
    ),
    lapseCount: Math.max(
      0,
      Math.floor(positiveNumber(record.lapseCount ?? 0, 0)),
    ),
    history,
    ...(firstLearnedAt ? { firstLearnedAt } : {}),
    ...(nextReviewAt ? { nextReviewAt } : {}),
    ...(complexityOverride ? { complexityOverride } : {}),
  };
}

function normalizeSettings(
  stored: Partial<RecallMapSettings> | undefined,
): RecallMapSettings {
  const defaultComplexity = COMPLEXITY_LEVELS.includes(
    stored?.defaultComplexity as NoteComplexity,
  )
    ? (stored?.defaultComplexity as NoteComplexity)
    : DEFAULT_SETTINGS.defaultComplexity;
  const multipliers = { ...DEFAULT_COMPLEXITY_MULTIPLIERS };

  for (const level of COMPLEXITY_LEVELS) {
    multipliers[level] = boundedNumber(
      stored?.complexityMultipliers?.[level],
      DEFAULT_COMPLEXITY_MULTIPLIERS[level],
      0.1,
      5,
    );
  }

  return {
    excludedFolders: normalizeExcludedFolders(stored?.excludedFolders),
    defaultComplexity,
    complexityMultipliers: multipliers,
    readingWordsPerMinute: boundedNumber(
      stored?.readingWordsPerMinute,
      DEFAULT_SETTINGS.readingWordsPerMinute,
      50,
      1000,
    ),
    activeRecallSeconds: boundedNumber(
      stored?.activeRecallSeconds,
      DEFAULT_SETTINGS.activeRecallSeconds,
      0,
      600,
    ),
    ratingSeconds: boundedNumber(
      stored?.ratingSeconds,
      DEFAULT_SETTINGS.ratingSeconds,
      0,
      300,
    ),
    initialStabilityDays: boundedNumber(
      stored?.initialStabilityDays,
      DEFAULT_SETTINGS.initialStabilityDays,
      1,
      365,
    ),
    reviewThreshold: boundedNumber(
      stored?.reviewThreshold,
      DEFAULT_SETTINGS.reviewThreshold,
      20,
      90,
    ),
  };
}

function positiveNumber(value: number, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : fallback;
}

function boundedNumber(
  value: unknown,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  return typeof value === "number" &&
    Number.isFinite(value) &&
    value >= minimum &&
    value <= maximum
    ? value
    : fallback;
}

function createIconElement(iconName: string): HTMLSpanElement {
  const icon = createSpan({ cls: "recallmap-inline-icon" });
  setIcon(icon, iconName);
  return icon;
}

function appendIcon(parent: HTMLElement, iconName: string): void {
  setIcon(parent, iconName);
}

function renderMissionMetric(
  parent: HTMLElement,
  iconName: string,
  label: string,
  value: string,
): void {
  const metric = parent.createDiv({ cls: "recallmap-mission-metric" });
  const icon = metric.createSpan({ cls: "recallmap-mission-metric__icon" });
  appendIcon(icon, iconName);
  const copy = metric.createDiv();
  copy.createSpan({ text: label });
  copy.createEl("strong", { text: value });
}

function renderMetaItem(
  parent: HTMLElement,
  iconName: string,
  text: string,
): HTMLSpanElement {
  const item = parent.createSpan({ cls: "recallmap-meta-item" });
  appendIcon(item.createSpan({ cls: "recallmap-meta-item__icon" }), iconName);
  return item.createSpan({ text });
}

function renderSnapshotMetric(
  parent: HTMLElement,
  iconName: string,
  label: string,
  value: string,
): void {
  const metric = parent.createDiv({ cls: "recallmap-snapshot-metric" });
  const icon = metric.createSpan({ cls: "recallmap-snapshot-metric__icon" });
  appendIcon(icon, iconName);
  const copy = metric.createDiv();
  copy.createSpan({ text: label });
  copy.createEl("strong", { text: value });
}

function sum(values: number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function formatDays(days: number): string {
  const rounded = Math.round(days * 10) / 10;
  return `${rounded} ${rounded === 1 ? "day" : "days"}`;
}

function getHealthTone(health: number): string {
  if (health < 40) return "critical";
  if (health < 65) return "warning";
  if (health < 85) return "healthy";
  return "excellent";
}

function getHealthLabel(health: number): string {
  if (health < 40) return "At risk";
  if (health < 65) return "Rebuilding";
  if (health < 85) return "Stable";
  return "Thriving";
}

function renderScheduleDate(parent: HTMLElement, timestamp: number): void {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) {
    parent.createEl("strong", { text: "Beyond the calendar range" });
    return;
  }
  parent.createEl("time", {
    text: date.toLocaleString([], {
      weekday: "short", month: "short", day: "numeric", year: "numeric",
      hour: "numeric", minute: "2-digit",
    }),
    attr: { datetime: date.toISOString() },
  });
}

function getFilterDescription(filter: DashboardFilter): string {
  const descriptions: Record<DashboardFilter, string> = {
    "needs-review": "Scheduled notes due at your current threshold, ordered by estimated recall.",
    forgotten: "Critical notes with less than 12% estimated recall.",
    weakening: "Knowledge that is fading but still recoverable with a timely review.",
    growing: "Recent or lightly reviewed notes that are still building stability.",
    strong: "Healthy notes with reliable recall and room to become mastered.",
    mastered: "Notes with at least 92% estimated recall and eight recorded reviews.",
    learned: "Every Markdown note tracked by RecallMap in this vault.",
  };
  return descriptions[filter];
}

function getComplexityDescription(complexity: NoteComplexity): string {
  const descriptions: Record<NoteComplexity, string> = {
    "very-easy": "Short definitions and simple facts.",
    easy: "Vocabulary, brief notes and familiar concepts.",
    normal: "The recommended default for most notes.",
    complex: "Technical explanations, code and connected concepts.",
    "very-complex": "Dense mathematics, architecture or advanced theory.",
  };
  return descriptions[complexity];
}
