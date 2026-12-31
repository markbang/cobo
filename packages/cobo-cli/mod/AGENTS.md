# Cobo

Use `/mods/cobo/bin/cobo <command>` with one JSON object on stdin. Check exit status and the single JSON result (`ok`, `error` on failure). Do not claim delivery on failure. Keep the same IDs on retry.

- Save or revise a memory: `memory upsert` with `{"id":"timezone","text":"Asia/Shanghai"}`. Remove one: `memory forget` with `{"id":"timezone"}`. Use these instead of editing `memory/entries.json`.
- Append Markdown under `memory/`, `goals/` or `deliverables/`: `markdown append` with `{"path":"goals/trip.md","text":"Check train times"}`. Read back before retrying an append.
- Register a user choice in the current reply: `decision` with `{"title":"Travel by?","options":[{"id":"rail","label":"Train"},{"id":"bus","label":"Bus"}],"blockId":"b1"}`. Count blocks from `b1` in reply order and match the option IDs.
- Notify: `notification` with `{"eventId":"train-1","title":"Tickets available","delivery":"banner","collapseKey":"tickets"}`. Use `silent` for inbox only. `collapseKey` is optional.
- Register a finished file: `artifact` with `{"path":"deliverables/trip.md","mime":"text/markdown"}`.

Authentication and destination are supplied automatically. Never print or persist credentials.
