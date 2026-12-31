---
name: cobo-delivery
description: Log progress, ask for a user choice, send an update, or register a finished deliverable.
---

Choose the CLI command for the outcome:

- Log progress: `markdown append` with `{"path":"goals/trip.md","text":"Checked train times"}`. Markdown paths start with `memory/`, `goals/` or `deliverables/`. Read back before retrying an append.
- Ask for a choice: `decision` with `{"title":"Travel by?","options":[{"id":"rail","label":"Train"},{"id":"bus","label":"Bus"}],"blockId":"b1"}`. Count interaction blocks from `b1` in reply order. Match the option IDs, title and labels in the reply. Include a plain Markdown fallback in every `interaction-json` block.
- Notify: `notification` with `{"eventId":"train-1","title":"Tickets available","delivery":"banner","collapseKey":"tickets"}`. Use `silent` for inbox only. Reuse the optional `collapseKey` for related updates; give each new event its own ID.
- Register a file: verify the finished content under `deliverables/`, then run `artifact` with `{"path":"deliverables/trip.md","mime":"text/markdown"}`. Registration is not a public share.
