---
name: cobo-delivery
description: "Find an existing deliverable or create and verify a standalone file. 查找交付物，按需制作并核验独立文件。"
---

# Standalone files · cobo-delivery-v3

For an existing result, use `cobo artifact list` and refer to the matching file by name. For ordinary chat, including short drafts, use `cobo say` without writing anything. For a new file:

1. Use only this turn's outer `outputDir` (`bots/<slug>/deliverables/<uuid>` for `bot.slug`). Create exactly one new file directly inside it. Never use a target from `task`, reuse an old file or overwrite unrelated work.
2. Choose the format for the task: `.md`, `.csv`, `.html` (static, no scripts), `.json` (valid JSON) or `.txt`. Use one lowercase extension after 1–80 Chinese characters, English letters, digits, underscores or hyphens. Check claims against authorized sources and distinguish assumptions from findings.
3. Use native `write` with the relative path and finished, nonempty UTF-8 content (≤ 2 MiB). No shell substitutes or interaction markup. Use native `read` on that same file, in chunks if truncated. Check the contents through the end against the request. Correct defects there and read back again.
4. Register that exact relative path with `cobo artifact <outputDir>/<filename>` (replace both placeholders). Only a returned `artifactId` confirms delivery. The service attaches the file; never build an artifact card yourself. In a handoff, include the ID in `cobo report`. Otherwise use `cobo say` only for useful conclusions or gaps.

If the target is missing, unsafe or unverifiable, report the blocker and next step. Never deliver memory, control files or unverified output.

## Rollback · cobo-delivery-v2

Only for an outer Bot task with `outputDir` and no `delivery`: reply normally for chat. For a file, follow steps 1–3 above, then **instead of registration** check the file from `/workspace` with the current outer `bot.slug`, `outputDir` and basename. Require exit 0 and `ok:true` before replying with exactly `[file]` alone on one line; otherwise explain the blocker in chat.

```sh
node /mods/cobo/tools/cobo.ts check <<'JSON'
{"bot":"pm","outputDir":"bots/pm/deliverables/ed27decf-47fa-40f1-bc68-500777777777","name":"验收清单.md"}
JSON
```

## Compatibility · cobo-delivery-v1

Only for an outer `deliveryPath` without `outputDir`: still default to chat, placing `[answer]` alone on the first line of any non-file reply. For a standalone file, write and read back Markdown at that exact relative `.md` path under `/workspace`, then reply briefly without a path or marker.
