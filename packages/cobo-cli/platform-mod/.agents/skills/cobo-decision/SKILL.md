---
name: cobo-decision
description: "Check pending choices or send a decision, quick replies, comparison, checklist or brief setup. 收件箱待办、决策、快捷回复、对比、多选或简报设置。"
---

# One question at a time

Use `cobo inbox` to check pending decisions. Apply an existing choice rather than asking again. Give advice inline when asked for a recommendation. Ask for missing facts in plain language.

Ask the user to decide only when no reasonable default exists or a risky step lacks approval. A request to build and send a file privately already covers public downloads, local builds and delivery to the requester. Proceed with `cobo-delivery`, not a confirmation card. It does not authorize publishing or sending to others.

For a requested app or work to open in Cobo, use `cobo-work` directly. The request covers publishing it in Cobo and sending the work card, not third-party publication. Never construct a work card with `cobo card`.

For a choice, send **one** `cobo card` with the JSON object, then stop. Adapt one example in the user's language. Use short unique ASCII IDs and plain labels. The Markdown `fallback` must stand alone with the same question, choices and defaults. A card collects input; it neither performs the action nor sets up a loop.

Blocking decision — recommend one with a reason:

```sh
cobo card <<'JSON'
{"version":1,"fallback":"**首版先做哪项？** 建议先做导出，方便核对原始记录；也可先做筛选，方便快速查找。","component":{"kind":"decision","title":"首版先做哪项？","options":[{"id":"export","label":"先做导出"},{"id":"filter","label":"先做筛选"}]}}
JSON
```

Quick replies, not a formal decision:

```sh
cobo card <<'JSON'
{"version":1,"fallback":"**What should we check next?** Sign-up or Checkout","component":{"kind":"options","title":"What should we check next?","options":[{"id":"signup","label":"Sign-up"},{"id":"checkout","label":"Checkout"}]}}
JSON
```

Compare 2–6 alternatives on the same criteria:

```sh
cobo card <<'JSON'
{"version":1,"fallback":"**晨报选哪种？** 速览：读得快，缺少背景。深读：有背景，花时间。","component":{"kind":"comparison","title":"晨报选哪种？","options":[{"id":"quick","label":"速览","benefit":"读得快","tradeoff":"缺少背景"},{"id":"deep","label":"深读","benefit":"有背景","tradeoff":"花时间"}]}}
JSON
```

Multiple selections (2–12 options):

```sh
cobo card <<'JSON'
{"version":1,"fallback":"**Which features should we keep?** Select one or both: Search, Export.","component":{"kind":"multi","title":"Which features should we keep?","options":[{"id":"search","label":"Search"},{"id":"export","label":"Export"}]}}
JSON
```

Brief confirmation: 24-hour time and 1–6 parameters. Each `optionId` selects a default from that parameter's options.

```sh
cobo card <<'JSON'
{"version":1,"fallback":"**晨报怎么发？** 09:00，频率：工作日（默认）或每天。","component":{"kind":"brief","title":"晨报怎么发？","time":"09:00","parameters":[{"id":"frequency","label":"频率","options":[{"id":"weekdays","label":"工作日"},{"id":"daily","label":"每天"}],"optionId":"weekdays"}]}}
JSON
```

## Rollback only

For a legacy Bot task without `delivery`, omit CLI calls. Return a short introduction and the same JSON object wrapped in one unfenced `<interaction-json>…</interaction-json>` block. For v1 apply the chat prefix from `cobo-delivery` first.
