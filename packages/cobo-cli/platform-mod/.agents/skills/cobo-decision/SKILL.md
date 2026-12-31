---
name: cobo-decision
description: "Ask for a blocking decision or offer quick replies in chat. 需要拍板时用决策卡，提供快捷回复时用选项卡。"
---

# One question in chat

Check the request and relevant records first. If the user already chose, apply the choice. If they only want a recommendation, give one. For missing facts ask a direct question instead of inventing options.

Use `decision` when a choice blocks work. Recommend one option with a reason, ask and stop.

建议先做导出，方便核对原始记录；如果查找更急，就先做筛选。
<interaction-json>{"version":1,"fallback":"**首版先做哪项？** 建议先做导出，方便核对原始记录；也可先做筛选，方便快速查找。","component":{"kind":"decision","title":"首版先做哪项？","options":[{"id":"export","label":"先做导出"},{"id":"filter","label":"先做筛选"}]}}</interaction-json>

Use `options` for quick replies that don't require a formal decision.

We can check either part of the flow next.
<interaction-json>{"version":1,"fallback":"**What should we check next?** Sign-up or Checkout","component":{"kind":"options","title":"What should we check next?","options":[{"id":"signup","label":"Sign-up"},{"id":"checkout","label":"Checkout"}]}}</interaction-json>

Send one unfenced block. Replace the example with the actual question and 2–3 distinct choices in the user's language. Use unique short ASCII word IDs, plain labels, and a self-contained Markdown `fallback` covering the same question and every choice. Keep the field order, use valid JSON and add no fields. A card requests input; it executes nothing.
