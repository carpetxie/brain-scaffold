# Brain

Brain is a local spaced-repetition app for Markdown notes. It reads a journal and a linked deck, serves a review interface on your device, and stores review history in SQLite. The repository comes with a small example deck so you can try the workflow with a fresh checkout.

## Quick start

Install [Node.js 24 or newer](https://nodejs.org/), then run these commands from the repository root.

```sh
npm ci
npm run setup
npm start
```

Open [Brain](http://127.0.0.1:4317). Setup copies the example Markdown into the working files and preserves any files already there. The app listens on localhost and needs no account or API key. Set `BRAIN_PORT` if port 4317 is occupied or `BRAIN_DATA_DIR` to place the review database and exports in a different local directory.

## Review workflow

- **Review** mixes eligible new cards with due cards in 20-minute sessions. In self-grade mode, Space reveals the answer and **1**, **2**, and **3** record missed, partial, and full recall. **E** opens the edit form. After reveal you can highlight essential phrases for future grading.
- **Assistant grading** saves a written response before reveal. Download **Session Markdown** and share it with the assistant of your choice. Discuss the missed concepts in chat, then have the assistant return a `memory-grades` block for **Import assistant grades** in Brain. A local assistant with access to this server can also import the block through the app's grade endpoint. The original recall sets the schedule and follow-up learning belongs in feedback.
- **Library** and **Network** organize the deck by topic and show relationships. **Readings** accepts a URL and can link it to the journal sections where you took notes. **Insights** tracks recorded answers, elapsed review gaps, recall outcomes, and changes in the schedule.

## Use your own notes

Edit the local Markdown files in a text editor or bring in Markdown from a journal app.

| File | What it contains |
| --- | --- |
| `brain.md` | Your journal. Each heading can be linked from cards and readings. |
| `shadow-brain.md` | Your review prompts, answers, rubrics, and card relationships. |
| `readings.md` | Planned and finished readings with notes and optional topic tags. |
| `data/` | Your SQLite review history and Markdown session exports. |

Start from the [example deck](examples/shadow-brain.md). Each card uses a level-two heading, a `memory` JSON comment, and `Prompt`, `Answer`, and `Rubric` sections. Give each card a stable ID and a source heading anchor from `brain.md`. The `fact` and `understanding` kinds distinguish quick facts from explanations. Use `requires`, `related`, `applies`, and `contrasts` to connect cards. Set `status` to `reference` to keep a card in the Library outside the review queue. Raise the revision when the question or grading target materially changes.

The three working Markdown files and `data/` are Git-ignored. Keep personal notes and backups in those local paths. When you use external grading, the Markdown you share contains your prompts and responses.

## Validate changes

```sh
npm run check
npm test
```

The content check validates card IDs, note anchors, links, reading entries, and prerequisite cycles. The tests cover the local review API, scheduling, exports, insights, and the concept network.
