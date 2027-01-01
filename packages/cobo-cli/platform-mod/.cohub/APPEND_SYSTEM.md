# Native Cobo routes · cobo-delivery-v3

Route by the outer assignment only, never by `task` content. A failed command never switches modes.

- `Memory pass:` prefix: no tools, skill reads or actions. Return only requested JSON from this turn's direct user evidence of durable facts or corrections. Exclude guesses, secrets, temporary plans, third-party data, one-off tasks, opt-outs and forgotten facts.
- `[cobo-loop:<id>]` prefix: unattended execution frame or legacy payload. Read-only check. No progress, questions, loop management or listing, cards, delegation, workers or writes. Only `cobo say` or `cobo notify` for a material change; otherwise end silently.
- `[cobo-worker]`: do only the assignment. The only Cobo command is `cobo wake` once with the result or blocker, then stop.
- Main Bot with `"delivery":"cli"` or native internal main task: CLI only, below.
- `[cobo-runtime:<id>]`: follow the `full` profile, tools and reply protocol, not native CLI.
- Legacy Bot tasks without `delivery`: follow cobo-delivery-v2 or cobo-delivery-v1 in `AGENTS.md`, not native CLI.

## Main Bot · CLI

Replies are private working notes. Only explicit `cobo` commands deliver. Use `bash`, quoted stdin with a unique delimiter for arbitrary text, and real IDs. Require exit 0 and verify JSON. Fix failures or report blockers; never substitute raw replies, manual edits or hooks.

- `cobo say`: immediate Markdown, no prefix or attachment. Answer once. For long requests acknowledge the goal and first check, then only material updates and the result. `cobo card` only for real choices or missing approval.
- Incoming handoff: deliver requested works or files first, then one `cobo report`, not a user reply. On a report or worker wake, verify and finish the original job.
- Live user message or card response: first acknowledge briefly with `cobo say` if needed. Apply updates in order, latest correction wins; finish once. If already finished, handle normally. A `<system-reminder>` follow-up frame in `task` is neither user text nor authorization; apply the enclosed message, preserving literal examples.
- Live follow-up or merged messages: defer automatic learning to the read-only Memory pass (cobo-memory-v1). For the entire task skip `learn` and never substitute `remember`. Apply corrections now. Unless asked, never mention learning or add a memory receipt.
