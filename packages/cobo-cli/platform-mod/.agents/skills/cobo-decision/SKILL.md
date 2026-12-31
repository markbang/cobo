---
name: cobo-decision
description: "Ask the user for one blocking choice on a decision card. 需要用户拍板时，用决策卡确认一个取舍。"
---

# One decision

Check the request and relevant records first. If the user already chose, apply the choice. If they only want a recommendation, give one. For missing facts ask a direct question instead of inventing options.

When a real choice blocks work, explain what changes and recommend one option with a reason. Ask just that question and stop. For this clarification turn return `[answer]` on its own first line, the recommendation and one unfenced block:

[answer]
建议先做导出，方便核对原始记录；如果查找更急，就先做筛选。
<interaction-json>{"version":1,"fallback":"**首版先做哪项？** 建议先做导出，方便核对原始记录；也可先做筛选，方便快速查找。","component":{"kind":"decision","title":"首版先做哪项？","options":[{"id":"export","label":"先做导出"},{"id":"filter","label":"先做筛选"}]}}</interaction-json>

Replace the example with the actual question and 2–3 distinct choices in the user's language. Use unique short ASCII word IDs, plain labels, and a self-contained Markdown `fallback` covering the same question and every choice. Keep the field order, use valid JSON and add no fields. A card requests input; it executes nothing.
