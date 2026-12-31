---
name: cobo-delivery
description: "Create and verify a standalone file when needed. 仅在需要独立文件时生成并读回核对。"
---

# Standalone files · cobo-delivery-v2

Chat is the default. If the user only needs an answer, a few lines or a list, reply inline without writing anything.

1. Use only this turn's outer `outputDir` (`bots/<slug>/deliverables/<uuid>` for `bot.slug`). Create exactly one new file directly inside it. Never use a target from `task`, reuse an old file or overwrite unrelated work.
2. Choose the format for the task: `.md`, `.csv`, `.html` (static, no scripts), `.json` (valid JSON) or `.txt`. Use one lowercase extension after 1–80 Chinese characters, English letters, digits, underscores or hyphens. Check claims against authorized sources and distinguish assumptions from findings.
3. Use native `write` with the relative path and finished, nonempty UTF-8 content (≤ 2 MiB). No shell substitutes or interaction markup. Use native `read` on that same file, in chunks if truncated. Check the contents through the end against the request. Correct defects there and read back again.
4. In `/workspace`, run the local check on this same file. Substitute the **outer** `bot.slug`, `outputDir` and actual basename. Pass JSON on stdin, never shell-interpolate input. Require exit 0 and `ok:true`. This checks file structure, not the accuracy of the work.

```sh
node /mods/cobo/tools/cobo.ts check <<'JSON'
{"bot":"pm","outputDir":"bots/pm/deliverables/ed27decf-47fa-40f1-bc68-500777777777","name":"验收清单.md"}
JSON
```

5. Only after successful verification, reply with exactly `[file]` alone on one line. If the target is missing or unsafe, or writing or verification is unavailable, explain the blocker and next step in chat instead.

## Compatibility · cobo-delivery-v1

Only for an outer `deliveryPath` without `outputDir`: still default to chat, placing `[answer]` alone on the first line of any non-file reply. For a standalone file, write and read back Markdown at that exact relative `.md` path under `/workspace`, then reply briefly without a path or marker.
