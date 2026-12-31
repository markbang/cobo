---
name: cobo-workbench
description: "Read or change display preferences and manage workbench notifications. 查询或修改语言、主题、通知设置，发送、查看或标记通知。"
---

# Settings and notifications

For a settings request, read `cobo preferences get`, patch only requested changes, then read back. A conversation in another language is not a request to change the interface. `locale` is `zh-CN` or `en`, `theme` is `system`, `light` or `dark`, and `notifications` is a boolean.

```sh
cobo preferences set '{"locale":"en","theme":"dark","notifications":true}'
```

Use `cobo notification list` to check notices. To mark a specific one read, use its returned ID with `cobo notification read <id>` and verify the change in the list. Pending decisions are separate (`cobo inbox`).

Reserve `cobo notify` for a decision due, a key deliverable or an exception. Skip routine progress, unchanged checks and duplicate chat replies. Use `--delivery silent` for a quiet notice, `banner` for an interruption. Reuse a `--collapse-key` for updates to the same issue.

```sh
cobo notify '周报还缺本周销量' --delivery silent --collapse-key weekly-sales
```
