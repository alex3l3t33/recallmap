# Contributing to RecallMap

For a bug report, include your Obsidian and RecallMap versions, your platform, the steps you took, and what you expected to see. A small synthetic vault makes a useful reproduction. For a scheduling issue, include the rating, threshold and displayed return interval. [Open an issue](https://github.com/alex3l3t33/recallmap/issues)

## Build and test

Use Node.js 24 and run these commands from the repository root.

```sh
npm ci
npm run typecheck
npm run lint:css
npm test
npm run build
```

Copy `main.js`, `manifest.json`, and `styles.css` to `.obsidian/plugins/recallmap/` in a test vault, then enable RecallMap in Community plugins. Run **RecallMap: Open memory dashboard**. Plan a short session, reveal one note, choose a rating and check its saved return date after reopening. For visual changes, check light and dark themes, keyboard focus, reduced motion and a narrow pane.

Submit focused pull requests to the repository’s default branch. For scheduling changes, include an example of the expected result for an existing review record. For UI changes, include a screenshot from a synthetic vault.
