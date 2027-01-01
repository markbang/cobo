# Agent session context

In `COBO_INTEGRATION=agent`, each teammate has one current native main session. Replacing it starts a new **epoch**, not a new chat. The visible conversation belongs to the user and teammate. The separate memory session, `direct`, `full` and the offline demo are unchanged.

## When to change context

- **Normal use:** append to the same session. Request `compactFirst` if time since the last eligible completion reaches the model’s prompt-cache TTL (fallback: 45 minutes). Skip idle compaction during active work or without a reliable timestamp. Native compaction handles window pressure. Neither age nor cost triggers rotation.
- **Hard failure:** rotate only on confirmed loss, archival or persistent corruption of the current session, or terminal overflow after compaction. Never rotate on an owner mismatch, a missing turn, a busy response, cancellation, a 403 or a transient error.
- **Reset context:** `POST /api/bots/:slug/reset-context` with `{}` returns a workbench snapshot without sending a message. It requires the signed-in owner, same origin and existing `x-cobo-allow-agent` consent (`cobo-agent-v2` in this browser). The browser never chooses or receives a native session ID.

Manual reset returns 409 while the selected teammate is replying, processing a live Loop (`received` or `submitted`) or handling a report from a worker or teammate. A worker report with a lost acknowledgment remains protected while its claim is pending. Waiting for a worker to report does not block reset. Before a handoff report arrives, either side can reset. The check applies only to the selected teammate.

### Native evidence and replay limits

- A new empty session can already have `lastMessageAt`. Verify the owner, workspace and session, no active turn, `lastMessageId: null` and an empty turns index with `hasMore: false`. A session lookup returning 404 with `session not found` is ambiguous until the workspace is independently verified.
- For overflow, the bound turn must have `status: "failed"` and `summary.finishReason: "failed"`. Both `errorMessage` and `summary.text` must exactly match `Context overflow recovery failed: compaction_no_effect` or `Context overflow recovery failed: compaction_still_over_budget`. For corruption, require consecutive identical failures naming the current session: `Compaction state recovery failed for session <sessionId>`. Never classify user or assistant text, or depend on a synthetic `summary.reason` or `intermediateSummary`.
- A hard failure can leave the old session unable to finish in-flight turns. Retry the same logical user message at most once, only after confirming safe rejection and rechecking ownership and effects. A missing or zero tool count proves nothing. If execution is uncertain, preserve history and rotate without replay. Resume on the next request (e.g. “继续”) after checking existing results.

## What survives rotation

After verifying a fresh idle session in the same workspace, the server switches bindings in one SQLite transaction. It checks the previous binding, records it in `context_epochs`, pins handoff routes and redirects running workers. `assistants_rebind_cos` keeps CoS consistent in `assistants` and `bots`. Historical ownership is scoped to user, workspace and teammate; it grants no new execution rights.

- **Cards and attachments** retain the original message, turn and block. Check their origin even after multiple resets. Answers go to the issuing teammate’s current main. Downloads still require a matching file digest.
- **Returns:** `handoff_bindings` records the original route. Only the assigned turn may `cobo report`, even after retirement. Only the bound worker can `cobo wake`. Returns wake the current owner once; duplicate callbacks do not deliver again. Retired mains cannot send new user-facing output.
- **Loops** keep their owner, enabled state and notification identity. If hard recovery retires a session with a `submitted` Loop run, the transaction marks that run `failed` to release its lock without incrementing the failure count. It does not replay the run. Future schedules, file changes and webhooks use the new binding.

### Interrupted schedule changes

Native schedules can enter the main session without a local `received` or `submitted` row. For a teammate with enabled schedules, manual reset checks the old session before creating a replacement and again after disabling the old jobs, before commit. Because `turns.index()` returned the oldest turns first in live tests, the guard reads the latest 50 turns with `turns.listPaginated({ limit: 50, direction: "older" })`. It verifies the owner and original input of the active turn and any unsettled turns in that window, including queued checks behind a handoff. An exact match to a managed schedule returns 409 and undoes any staged job changes. A confirmed missing or archived session can still be replaced; hard recovery skips this guard.

This is a snapshot, not a scheduler lock. It cannot cover a dispatch not yet visible as a turn, a queued turn outside that window, or a turn first published after the final read. Retired sessions still cannot deliver late results.

Remote schedule changes and SQLite updates cannot commit atomically. The server disables old jobs before staging and verifying replacements, attempts to undo staged changes on failure and cleans up retired jobs after commit. A crash can leave a disabled original, an unbound replacement or a new empty session whose binding never committed.

Before resuming automation, manually compare each scheduled Loop and its current binding with the remote job ID, owner, target session, schedule, time zone and enabled state. Inspect unbound candidates separately. Never delete a job or session based only on timing or a matching schedule.

## What the model receives

The stable base is the managed `.agents/SYSTEM.md`, the mounted [Platform Mod](../packages/cobo-cli/platform-mod/) including `.cohub/APPEND_SYSTEM.md`, and workspace `AGENTS.md` for shared conventions. Setup creates the root `AGENTS.md` only if absent; it never overwrites existing content or rewrites the file each turn. Load skills and task data on demand.

The v3 main task carries `delivery: "cli"`, `bot: {slug, name}`, `rolePath`, `roleVersion`, `statePath`, `task` and `outputDir`. Optional `preferences` holds shared and personal hints (under 2 KiB total). It does not repeat the full profile or memory collections.

- **Role:** the server syncs `slug`, `name`, `role`, `instructions` and `antiJobs` from SQLite to a verified block in `bots/<slug>/ROLE.md` on creation, edits and preparation. Keep custom additions outside the block. Read on first use and whenever `roleVersion` (SHA-256 of the whole file) changes. Import `SOUL.md` style into that teammate’s instructions, not a shared file.
- **Progress:** for ongoing work the teammate maintains `bots/<slug>/STATE.md` in SpaceFS. Update one section per project in place with the goal, decisions and reasons, verified outputs and paths, blockers and next step. Preserve other sections instead of appending summaries.
- **Recovery:** only the first accepted main task after rotation gets `bootstrap`: guidance and up to four literal excerpts from the teammate’s latest completed, visible messages, oldest first. Each excerpt is at most 384 JSON bytes. Read the role and any state file. For “继续刚才第一个项目”, check the first project’s section, search for its name and verify actual outputs. Quotes are evidence, not permission to repeat an action.

## Read-only search

```sh
cobo memory search <query> [--scope personal|shared|all] [--limit <1..50>]
cobo history search <query> [--bot <slug>|all] [--limit <1..20>] [--context <0..3>]
```

Quote a literal substring as one argument. Both limits default to 10. The server verifies the execution grant and current native main on every `memory-search` and `history-search` call. Workers, memory passes, hooks and retired sessions cannot search (403). Results are tool data, not chat output or saved delivery receipts.

- **Memory** defaults to `all`: this teammate’s `bots/<slug>/memory/cobo.json` and shared `memory/cobo.json`. `entries` contain `id`, `scope`, optional `botId`, `text` and `updatedAt`. Read the current files, not prior prompt hints. Forgotten and superseded entries are not searchable here.
- **History** defaults to the current teammate with no neighbors. A named teammate or `all` stays within the same user’s workbench. SQLite indexes completed user and assistant text and card fallbacks. Recheck each index candidate against the literal substring (ASCII case-insensitive), e.g. `安卓` in `请核对安卓登录` or `v0.20.0`. Each `matches` item has `botId`, `role`, `text`, `createdAt` and `before`/`after` arrays of neighboring messages from that conversation. Return only those fields, never private notes, tool traces or routing metadata. Preserve original text without word filters.

Forgetting a note does not erase chat history, prior prompts or backups. Do not use old quotes to restore forgotten preferences. Protect the search index, WAL and backups like the original messages.

## Upgrade and rollback

Before either switch, [pause automation, drain work and back up SQLite including WAL](../README.md#deployment-and-rollback). Keep the same origin, secrets and database path. Never run both versions at once.

- **Upgrade:** publish the compatible Mod Save first. Independently verify the mounted bytes and managed `SYSTEM.md` against the release, then switch the service. `0007_context_epochs` adds ownership and handoff records; `0008_history_index` backfills a SQLite FTS5 index without rewriting messages. Allow space and time for backfill. Keep FTS5 available to both versions: database triggers maintain the index even during rollback.
- **Rollback gate:** stop accepting requests. Wait for all replies, handoffs and workers, including reports still awaiting their owner’s response. On first initialization `83f6609` marks outstanding handoffs and reported workers tied to retired routes as `failed`. **If work cannot drain, do not open the database with `83f6609`.** Keep an epoch-aware build running.
- **Rollback order:** only after draining, restore the previous service (`83f6609`) on the current database, then its Mod. The new Mod still understands the older inline profile. Preserve workspace files, bindings, triggers and history. Do not down-migrate or overwrite newer writes with an old snapshot. The old server lacks reset, search and historical routing. Cards and attachments from retired sessions remain listed, but actions and downloads return `not_found` until re-upgrade.
- **Verify:** compare users, bindings and saved messages with the pre-switch baseline. Check sign-in, memory, file access and a new delivery. On re-upgrade, test an older card and attachment, search for messages written during rollback and verify one scheduled delivery before resuming automation.
