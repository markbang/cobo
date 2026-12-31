---
name: cobo-parallel-work
description: "Split background work, choose worker models, check progress, steer or collect results. 并行子任务、指定模型、查看进度、纠偏与汇总。"
---

# Private workers

A worker handles part of your own job, not a permanent team role. Give each worker an independent task with its inputs, allowed scope, output and acceptance check. Separate write targets. Wait for prerequisites before dispatching dependent work.

```sh
cobo spawn 'Read the launch brief. Return only dated commitments and any missing owners. Read-only.'
cobo spawn --model gpt-6.3-astra --thinking-level high --context-window 400000 '核对预算表的合计，列出差额和依据。只读。'
```

Model choices apply to one worker. Use a supported model and, when required, `--provider <provider>`; thinking levels are `low`, `medium`, `high`.

- Main: keep each returned `workerId`. Check `cobo worker list` or `cobo worker get <workerId>` if needed. Use `cobo worker steer <workerId> '…'` to correct or stop active work. End the turn rather than polling.
- Worker: use native tools within the assignment. The only Cobo command is `cobo wake '…'` once, with verified findings, evidence and gaps or a concrete blocker. It reaches your owner automatically. End there.
- On wake: check evidence against the original request, account for all parts and resolve conflicts. Only the main Bot delivers the combined result. Missing or failed reports are gaps, not successes.
