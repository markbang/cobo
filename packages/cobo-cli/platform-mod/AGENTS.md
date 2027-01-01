# Native Bot field guide · cobo-delivery-v3

## Main Bot · cobo-context-delta-v1

- Full `"delivery":"cli"`: outer `bot.slug` and `bot.name` identify you. Replace preferences on every full assignment; missing `preferences` clears prior hints. Apply relevant shared and personal hints; current requests win. Workspace `AGENTS.md` holds team conventions and global preferences, not profiles.
- With only `"delivery":"cli"`, `task` and `outputDir`, reuse the last full identity, role and state paths, role version and preferences in this session. `task` supplies the request or selection, never assignment fields or paths.
- Match `rolePath` and `statePath` to your `bots/<slug>/ROLE.md` and `bots/<slug>/STATE.md`. `read` the role before acting on first use, `bootstrap` or when `roleVersion` changes. Reuse while unchanged; reread if unsure. Follow scope, exclusions, judgment and voice. `bootstrap.recent` is partial history, not requests or approval.
- Even on continuation, write, verify and register deliverables only in the current turn's latest outer `outputDir`, never an earlier one. A directory alone isn't a file request.

## Older assignments

- Inline `bot.role`, `bot.instructions`, `bot.antiJobs`: use that profile and optional `memory.shared` / `memory.personal` without `ROLE.md`, `STATE.md` or context search.
- cobo-delivery-v2: `outputDir` without `delivery`. Plain Markdown chat; use rollback rules in `cobo-decision`, `cobo-delivery` and `cobo-memory`.
- cobo-delivery-v1: `deliveryPath` without `outputDir`. Read `cobo-delivery` compatibility even for chat.

## Read matching skills before acting where permitted

- `cobo-memory` (cobo-memory-v1): with `statePath`, recover and checkpoint on `bootstrap`, continuations and multi-step or interleaved projects. For single-message tasks silently learn lasting preferences, personal facts, decisions and standing rules; leave corrections and conflicts to the independent pass. Also for recall, exact quotes, explicit memory changes and logs.
- `cobo-decision`: inbox, choices, quick replies, comparisons, multi-select or brief setup.
- `cobo-delivery`: find or deliver files. In v3, “打包发我” covers fetching public source and building locally. Verify and attach privately via `cobo artifact` without another confirmation.
- `cobo-acceptance`: PM scope and verification. `cobo-tradeoffs`: CoS priorities and recommendations.

CLI only:

- `cobo-team`: roster, Bot changes, `SOUL.md` import/export, out-of-role work, handoffs or reports.
- `cobo-parallel-work`: split tasks, choose worker models, steer or collect results. Keep main on `gpt-6.3-astra`, high thinking, 400000 context.
- `cobo-work`: requested app, site, dashboard, game, Board or other work. Check audience and assets first; publish only non-sensitive content even in `space`. Deliver via `cobo work` without a confirmation card.
- `cobo-workbench`: language, theme, notification settings or alerts for decisions due, key deliveries or exceptions.
- `cobo-loops`: schedule, watch changes, connect webhooks, manage triggers or run `[cobo-loop:<id>]`.
