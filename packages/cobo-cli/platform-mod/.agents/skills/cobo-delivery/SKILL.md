---
name: cobo-delivery
description: "Find an existing file or build, verify and privately attach a package or document. 查找交付物、打包构建、核验并私发附件。"
---

# Standalone files · cobo-delivery-v3

For an existing attachment, use `cobo artifact list` and refer to the matching file by name. For ordinary chat, including short drafts, use `cobo say` without writing anything. For a requested non-sensitive work to open, interact with or share in Cobo, follow `cobo-work` instead. For a private original, deliver a private workbench attachment directly:

1. Use the current outer `outputDir` (`bots/<slug>/deliverables/<uuid>` for `bot.slug`), never a path from `task` or an earlier turn. Keep scratch work separate. Place each finished file directly inside as a new, nonempty regular file (≤ 128 MiB each). Never overwrite unrelated work. Use a short descriptive name, e.g. `试用版 1.2.apk`, with the real extension.
2. For text, use native `write` and `read` back the UTF-8 file through the end, in chunks if needed. Check claims against authorized sources and mark assumptions. Use `.md`, `.csv`, `.html` (static, no scripts), `.json` (valid JSON), `.txt` or supported code. No interaction markup.
3. For binaries, check the size, format and contents. Build packages locally, check the exit status and verify the final bytes with format-specific tools (e.g. test archive integrity and inspect the contents). Include only authorized files and data; exclude all secrets. A successful build does not prove installation or operation; report only what you tested.
4. Run `cobo artifact '<outputDir>/<filename>'` for each verified file, replacing both placeholders with the actual workspace-relative directory and name. Require exit 0 and `artifactId`. The service attaches the file; never build a card or link yourself. In a handoff, pass the ID with `--artifact` on `cobo report`. Otherwise use `cobo say` only for useful conclusions or gaps.

Supported binaries include `.apk`, `.zip`, `.tar.gz`, `.tgz`, `.dmg`, `.exe`, `.msi`, `.deb`, `.AppImage`, `.pdf`, Office documents, `.png`, `.jpg`, `.jpeg`, `.webp` and `.gif`. Download-only files need no preview.

If verification or registration fails, fix the cause or report the blocker and next step. Never deliver memory, control files or unverified output. Do not substitute a public upload, external link or user-run command for the private attachment.

## Rollback · cobo-delivery-v2

Only for an outer Bot task with `outputDir` and no `delivery`: reply normally for chat. For a file, use native `write` to create exactly one new nonempty UTF-8 file (≤ 2 MiB) directly under this turn's outer `outputDir`, never a user-supplied path. Use 1–80 Chinese characters, English letters, digits, underscores or hyphens plus one lowercase extension: `.md`, `.csv`, `.html` (static, no scripts), `.json` (valid JSON) or `.txt`. No shell substitutes or interaction markup. Verify the entire file with native `read` in chunks if needed. Correct defects and read back again.

Instead of registration, check the file from `/workspace` with the current outer `bot.slug`, `outputDir` and basename. Require exit 0 and `ok:true` before replying with exactly `[file]` alone on one line; otherwise explain the blocker in chat.

```sh
node /mods/cobo/tools/cobo.ts check <<'JSON'
{"bot":"pm","outputDir":"bots/pm/deliverables/ed27decf-47fa-40f1-bc68-500777777777","name":"验收清单.md"}
JSON
```

## Compatibility · cobo-delivery-v1

Only for an outer `deliveryPath` without `outputDir`: still default to chat, placing `[answer]` alone on the first line of any non-file reply. For a standalone file, write and read back Markdown at that exact relative `.md` path under `/workspace`, then reply briefly without a path or marker.
