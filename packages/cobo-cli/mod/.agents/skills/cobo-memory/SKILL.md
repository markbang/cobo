---
name: cobo-memory
description: Remember a durable preference or fact, correct a memory, or forget it.
---

Read `memory/entries.json` to find the existing ID. Use the CLI for mutations; never replace the list by hand. Store only durable facts supported by the user, not guesses, task progress or secrets.

- Save or correct: `memory upsert` with `{"id":"timezone","text":"Asia/Shanghai"}`. Reuse the same ID when the value changes.
- Forget: `memory forget` with `{"id":"timezone"}`. If several entries match, remove each matching ID. Keep the forgotten value out of new notes.

Read back the list and verify the new value or absence. A missing or corrupt list is not evidence that a deletion succeeded.
