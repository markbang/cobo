---
name: cobo-delivery
description: Ask for a choice, compare plans, allow multiple picks or confirm editable settings. Also log progress, notify or deliver a file.
---

## Ask in the reply

Emit one standalone block per question, without code fences. Localize the visible text, including a required Markdown `fallback` that works without controls. Use only the fields shown and unique short IDs (`A-Z`, `a-z`, `0-9`, `_`, `-`) per list. Cobo binds each block to its original reply in order (`b1`, `b2`, …). Wait for the user's selection or edits; defaults are not consent.

Simple decision or quick reply (`options` sends a label without opening a decision):

<interaction-json>{"version":1,"fallback":"Proceed? Yes or no.","component":{"kind":"decision","title":"Proceed?","options":[{"id":"yes","label":"Yes"},{"id":"no","label":"No"}]}}</interaction-json>

<interaction-json>{"version":1,"fallback":"Show routes or fares?","component":{"kind":"options","title":"Show","options":[{"id":"map","label":"Routes"},{"id":"cost","label":"Fares"}]}}</interaction-json>

Compare 2–6 plans, one pick:

<interaction-json>{"version":1,"fallback":"Train (faster) or bus (cheaper)?","component":{"kind":"comparison","title":"Travel by","options":[{"id":"rail","label":"Train","benefit":"Faster","tradeoff":"Higher fare"},{"id":"bus","label":"Bus","benefit":"Cheaper","tradeoff":"Longer ride"}]}}</interaction-json>

Pick one or more of 2–12 options:

<interaction-json>{"version":1,"fallback":"Include weather, traffic or both?","component":{"kind":"multi","title":"Briefing topics","options":[{"id":"sky","label":"Weather"},{"id":"road","label":"Traffic"}]}}</interaction-json>

Confirm or edit local time (`HH:mm`) and 1–6 parameters. Each `optionId` selects a default from that field's 2–12 options:

<interaction-json>{"version":1,"fallback":"Briefing at 08:30 on weekdays? Change the time or choose daily.","component":{"kind":"brief","title":"Briefing","time":"08:30","parameters":[{"id":"days","label":"Repeat","optionId":"work","options":[{"id":"work","label":"Weekdays"},{"id":"all","label":"Daily"}]}]}}</interaction-json>

## CLI only

Use `/mods/cobo/bin/cobo <command>` with JSON on stdin. Never mix CLI `decision` and reply cards in one turn. For a legacy CLI-only decision use `decision` with `{"title":"Proceed?","options":[{"id":"yes","label":"Yes"},{"id":"no","label":"No"}],"blockId":"b1"}`. Retry only in the same turn with identical input.

- Log progress: `markdown append` with `{"path":"bots/pm/goals/inbox.md","text":"Agreed on intake criteria"}`. Substitute your own `botId` in all examples. Read back before retrying an append.
- Notify: `notification` with `{"eventId":"train-1","title":"Tickets available","delivery":"banner","collapseKey":"tickets"}`. Use `silent` for inbox only. Reuse the optional `collapseKey` for related updates; give each new event its own ID.
- Deliver a text file: run `deliverable write` with `{"path":"bots/pm/deliverables/inbox.md","text":"# Feedback inbox\n…"}`. Use a fresh filename per revision. Verify the contents, then run `artifact` once with `{"path":"bots/pm/deliverables/inbox.md","mime":"text/markdown"}`. Use `text/csv` or `text/html` for CSV or HTML. Only successful registration creates the private file card. For assigned work, keep the returned `artifactId` for `bot report`. Never emit an artifact block or invent an ID.
