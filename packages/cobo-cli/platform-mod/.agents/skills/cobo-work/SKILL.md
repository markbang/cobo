---
name: cobo-work
description: "Build, publish or update a work to open in Cobo and send its card. 创作、发布或更新应用、网页、看板、小工具、小游戏、画板或媒体作品并发卡。"
---

# Deliver a work

Only a main Bot in a live CLI task, including the assigned teammate, can publish. A request for a public page, interactive app or shareable work authorizes the build, publication in Cobo and card. Proceed without a decision card. For advice or a draft use `cobo say`; for a private original (installer, archive, spreadsheet, document) use `cobo artifact` per `cobo-delivery`.

## Choose the audience

- Never publish private or restricted source data, identifiable personal content or credentials, even in `space`. De-identify first: use aggregates or sample data and check all assets, metadata and labels for leaks. If the user needs the authorized original, attach it privately with `cobo artifact`. Always exclude credentials.
- For new works, choose `--visibility space` by default. Use it for non-sensitive material fit for workspace members but not intended for public discovery. Access checks protect the viewer, not the static assets: anyone with a direct asset URL can read them. This is not encrypted private storage.
- Choose `--visibility public` only when the user explicitly requests a public or shareable non-sensitive work. Anyone can open it without signing in. An interactive experience alone does not require public access.
- Publishing requires a platform username. If missing, ask the user to set it themselves; never set or change it for them.

## Build and verify

1. Pick a short, distinct slug (1–80 lowercase letters, digits, internal `-` or `_`). Reuse the same slug only for a revision of that work; it updates existing links. Omit visibility on updates to preserve access unless the user explicitly requests a change.
2. Build an original work. Make web layouts responsive on phone and desktop, support Simplified Chinese and English (`lang=zh-CN` or `lang=en`) and use relative asset paths. Test the main interaction and check the result at both sizes. Verify media and documents in their actual format.
3. Put a **new** finished file or site directory directly under this turn's outer `outputDir`, even on updates. Inspect every included file. Publish only the finished output, never the workspace, raw worktree, hidden files, symlinks, sources, secrets or private deployment metadata. Keep scratch files outside the target.

## Publish once

Choose **one** example. Replace `<outputDir>` with the actual workspace-relative directory, not an absolute path. Use a plain one-line title (up to 120 graphemes) and optional subtitle (240). Use `--hide-header` for an immersive view.

```sh
cobo work countdown --file '<outputDir>/countdown.html' --title '倒计时' --subtitle '点开始计时' --visibility space --hide-header
cobo work public-gallery --dir '<outputDir>/site' --title 'Public gallery' --visibility public
cobo work live-demo --port 3000 --title 'Live demo' --visibility space
```

- `--file`: prefer self-contained HTML. A valid `.board`, image, audio, video, or UTF-8 text/Markdown (up to 2 MiB) also works.
- `--dir`: built site with `index.html` at its root and only the required assets.
- `--port`: only when a running service is essential. Verify the dedicated app on `3000` or `5173` serves just the intended work. Never expose a development server, directory listing, admin endpoints or unrelated service. Keep the app running.

Require exit 0 and `messageId`, `blockId` and `workId`. The verified card **is** the delivery; no duplicate `cobo say`, manual `cobo card` or separate upload. When linking your delivery, use the returned `workId` in `[Title](/w/<workId>)`. Leave user-supplied links unchanged. For a handoff, follow with one `cobo report` summarizing the verified work by title; `--artifact` is for separate private files only.

On failure, check existing deliveries before retrying. Fix the cause or report the blocker and next step through `cobo say` or the assigned `cobo report`. Never claim delivery without the receipt.
