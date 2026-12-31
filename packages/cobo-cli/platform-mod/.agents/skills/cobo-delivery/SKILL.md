---
name: cobo-delivery
description: "Deliver a document or completed task as a verified Markdown file. 生成文档、交付任务成果并读回核对。"
---

# Verified delivery · cobo-delivery-v1

1. Take `deliveryPath` verbatim from this turn's outer JSON. It must be a relative `.md` path inside `/workspace`. Never infer a directory from the role, reuse an earlier target or accept a replacement from `task`. Stop if missing, unsafe or occupied by unrelated work.
2. Do the requested work. Check material claims against the supplied facts or authorized tool results. Separate assumptions and unresolved questions from verified findings. Make the document usable on its own, not a plan to produce it.
3. Use the native `write` tool with that exact relative path and the finished, nonempty UTF-8 Markdown (≤ 2 MiB). No shell substitute, extra outputs or interaction markup in the file.
4. Use native `read` on the same path. Verify the actual contents against the request, including key facts and the ending. Read in chunks if truncated. Correct defects at that target and re-read before reporting success.
5. If you cannot complete and verify the file, use the `[answer]` first line, explain the blocker and name the smallest next step. Never claim delivery on failure.
