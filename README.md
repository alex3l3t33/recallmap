# RecallMap

Review a note from its title before revealing what you wrote. Rate how much you remembered, then use RecallMap’s queue and time estimates to choose what to practice next. Your review history stays in the vault.

[Install RecallMap from the Obsidian directory](https://community.obsidian.md/plugins/recallmap)

<a href="https://ko-fi.com/alexandre42682"><img src="src/assets/support-coffee.svg" alt="" width="42" height="42" align="middle"> <strong>Buy me a coffee on Ko-fi</strong></a>

![RecallMap showing the due queue, estimated time and Ko-fi link](docs/images/dashboard.png)

## What’s new in 0.4.1

Large review queues now display 40 notes per page. The session planner still uses the entire filtered queue, so you can start a full review from any page. [See the measured dashboard and note-selection times](docs/releases/0.4.1.md).

## What’s new in 0.4.0

Choose a 5-, 10-, or 20-minute review, preview the notes that fit, and see each rating’s return interval before choosing it. New vaults start with one note to try. [Read the 0.4.0 release notes](docs/releases/0.4.0.md).

## Try one review

1. In Obsidian 1.13 or later, open **Settings → Community plugins → Browse**. Search for **RecallMap**, install it, and enable it.
2. Pick a note whose title asks a question. For example, name it *What makes a useful project handoff* and put your answer in the body.
3. Run **RecallMap: Open memory dashboard** from the command palette. To practice a specific note, select **All notes**, find its title, and choose **Review**.
4. Say what you remember, choose **Reveal note**, and compare your answer with the text. Each rating previews its estimated return interval. Pick **Forgotten**, **Difficult**, **Good**, or **Easy**. The result shows the scheduled return and saves the rating in the note’s review history.

## Using the dashboard

- Select a status card to see the notes behind its count. **Needs review** collects previously reviewed notes due under your current threshold and minimum interval.
- Under **Session length**, pick **5 minutes**, **10 minutes**, or **20 minutes**. You can see how many notes fit, their estimated duration, and which one comes first. The plan follows the current list and skips notes that exceed the remaining time. Choose **Full queue** to review them all.
- Review times are estimates. You can override the default complexity for an individual note.
- Exclude folders such as templates or daily logs in **Settings → RecallMap → Excluded folders**. Enter each vault-relative path on its own line.
- Recall percentages are estimates based on elapsed time and review history. Rate each attempt from what you actually remembered.

## Vault access

RecallMap lists Markdown files to build the review queue. It skips your excluded folders when calculating review metrics, and reads eligible notes locally to estimate review time and reveal their content. Your settings and review history are stored in the plugin’s vault data.

## Support

The steaming coffee cup on the dashboard opens Ko-fi in your browser.

If RecallMap has earned a place in your workflow, thank you — your appreciation means a lot and helps support its continued development. You can [support the project on Ko-fi](https://ko-fi.com/alexandre42682).

## Development

```bash
npm install
npm run build
```

Copy `main.js`, `manifest.json`, and `styles.css` into `.obsidian/plugins/recallmap/`.

See [Contributing to RecallMap](CONTRIBUTING.md) for the test workflow and bug-report details.
