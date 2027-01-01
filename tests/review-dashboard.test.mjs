import test from "node:test";
import assert from "node:assert/strict";
import { applyReview, previewReview, formatReviewInterval, matchesDashboardFilter, scheduledReviewAt } from "./ui-model.bundle.mjs";

const day = 86_400_000;
const now = Date.UTC(2027, 0, 1, 12);
const existing = { lastReviewed: now - 7 * day, reviewCount: 1, stabilityDays: 7 };

test("unreviewed notes appear only in All notes even at the initial 100% estimate", () => {
  const note = { recall: 100, record: { ...existing, lastReviewed: 0, reviewCount: 0 } };
  assert.equal(matchesDashboardFilter(note, "learned", 60, now), true);
  for (const filter of ["needs-review", "forgotten", "weakening", "growing", "strong", "mastered"]) {
    assert.equal(matchesDashboardFilter(note, filter, 60, now), false);
  }
});

test("each rating makes the note due at the same instant as its scheduled return", () => {
  for (const rating of ["forgotten", "difficult", "good", "easy"]) {
    const record = applyReview(existing, rating, 60, now);
    const due = scheduledReviewAt(record, 60);
    assert.equal(record.reviewCount, 2);
    assert.equal(record.history.length, 1);
    assert.equal(matchesDashboardFilter({ recall: 60, record }, "needs-review", 60, due - 1), false);
    assert.equal(matchesDashboardFilter({ recall: 60, record }, "needs-review", 60, due), true);
    if (rating === "forgotten") {
      assert.equal(record.stabilityDays, 3.15);
      assert.ok(Math.abs((due - now) / day - 1.6091) < 0.001);
    }
  }
});

test("scheduled reviews respect the six-hour floor and re-evaluate the current threshold", () => {
  const record = { ...existing, lastReviewed: now, stabilityDays: 0.5 };
  assert.equal(scheduledReviewAt(record, 90), now + day / 4);
  const note = { recall: 65, record };
  assert.equal(matchesDashboardFilter(note, "needs-review", 90, now + 5 * day / 24), false);
  assert.equal(matchesDashboardFilter(note, "needs-review", 90, now + day / 4), true);
  assert.equal(matchesDashboardFilter(note, "needs-review", 20, now + day / 4), false);
});

test("state filters agree with the visible state and do not double count", () => {
  const filters = ["forgotten", "weakening", "growing", "strong", "mastered"];
  for (const [recall, reviewCount, expected] of [[11.9, 2, "forgotten"], [12, 4, "weakening"], [95, 1, "growing"], [92, 7, "strong"], [92, 8, "mastered"]]) {
    const note = { recall, record: { ...existing, reviewCount } };
    assert.deepEqual(filters.filter(filter => matchesDashboardFilter(note, filter, 60, now)), [expected]);
  }
});

test("previews agree with saved dates for every rating without changing fresh or reviewed records", () => {
  for (const input of [{ ...existing, lastReviewed: 0, reviewCount: 0 }, existing, { ...existing, complexityOverride: "very-complex" }]) {
    const history = Object.freeze([]);
    const record = Object.freeze({ ...input, history });
    for (const rating of ["forgotten", "difficult", "good", "easy"]) {
      const preview = previewReview(record, rating, 60, now);
      const saved = applyReview(record, rating, 60, now);
      assert.equal(preview.nextReviewAt, saved.nextReviewAt);
      assert.deepEqual(saved.history, [preview.event]);
      assert.equal(preview.event.recallBeforeReview, input.lastReviewed ? Math.exp(-1) : 1);
      assert.equal(saved.firstLearnedAt, input.lastReviewed || now);
      assert.ok(formatReviewInterval(preview.nextReviewAt, now).startsWith("Next in about "));
      assert.equal(history.length, 0);
    }
  }
});

test("rating previews show the six-hour minimum when the threshold would be crossed earlier", () => {
  const record = { ...existing, stabilityDays: 0.5 };
  const expected = now + 6 * 3_600_000;
  assert.equal(previewReview(record, "forgotten", 90, now).nextReviewAt, expected);
  assert.equal(applyReview(record, "forgotten", 90, now).nextReviewAt, expected);
  assert.equal(formatReviewInterval(expected, now), "Next in about 6 hours");
});
