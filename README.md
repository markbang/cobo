# Cobo

[简体中文](./README.zh-CN.md)

Cobo gives you a personal team. Start with **CoS** or talk to a specialist directly. Each teammate has a separate conversation, files and recurring tasks (Loops). One Inbox brings together decisions and updates.

- **CoS · Chief of Staff** prepares briefs, weighs priorities and summarizes delegated work. CoS leaves detailed product specs, milestones and sprint tracking to PM. You make the final call.
- **PM · Product & Project Manager** trims scope, writes requirements and acceptance checks, and tracks project risks. PM refers personal schedules and competing priorities across projects back to CoS.

**Deployment modes.** Use [Agent tasks](#agent-tasks) to work with real tools and files. [Direct chat](#direct-chat) is a separate, read-only rollback option. The offline demo uses deterministic rules. Delegation and Loops require full integration with a compatible issuer and Mod. Local tests do not verify live credentials or delivery.

## Run locally without credentials

Use Bun ≥ 1.5.0 and Node.js 24. Run commands from the repository root. Integration tests need a Unix environment with `sh`, `bash`, `flock`, `cmp` and `sha256sum`.

```sh
bun install --frozen-lockfile
COBO_AUTH_MODE=dev bun run dev
```

Open <http://127.0.0.1:5173> and sign in. Vite forwards `/api` to `127.0.0.1:3000`. Choose English or Simplified Chinese in **Settings → Language**.

### Try a handoff

1. Send CoS `Plan a product roadmap for a team feedback inbox with milestones and acceptance criteria`. Expand **CoS → PM** in either chat. The assignment runs in the background. Wait for **Reported** and read CoS’s recommendation: start with in-app results and reconsider email if authors have to chase outcomes.
2. Open the report or **View chat with PM**. PM writes and registers three files you can preview and download: `Feedback inbox PRD.md`, `Acceptance checklist.csv` and `Milestones.html`. Check how the plan handles offline retries and two people claiming the same report.
3. Switch to CoS and open **Decisions** (the Inbox button when a choice is pending). Answer PM’s one question: **Email authors on closure in the first release?** The reply goes to PM, just as it would from the original card. Switch back to PM and reload to check the result.
4. Send PM `Review feedback inbox progress and risks every Friday`. Check the proposed **Friday 16:00, Asia/Shanghai**. Edit the time or choose Monday, weekdays or daily. **The PM Loop starts only after you confirm the original tracking card.** Open **Loops** to run it now or pause it. The demo counts PM’s registered files and open decisions across projects, excluding schedule confirmations. Counts alone do not establish progress or acceptance.

For a direct request, send PM `Write a feedback inbox PRD`, `Scope the first feedback inbox release. What can wait?` or `Compare feedback inbox milestones` separately to try a spec, multi-select or comparison.

### Switch and customize

- Select a teammate in the desktop sidebar or use the arrow beside the current name on mobile. **Deliverables** and **Loops** show the current teammate by default; choose **All bots** to see the team. **Inbox** always shows the team with each item’s owner.
- Edit the current profile or choose **New teammate**. Pick an avatar, name, permanent handle (e.g. `editor`), one-line role, instructions and **What not to do**. Try an editor who shortens drafts but never publishes. A handle is unique within your team: 2–32 lowercase letters, digits or hyphens, starting with a letter and not ending in a hyphen.
- In **Memory**, add, edit or forget a **Shared** preference or a teammate-only note. Save your time zone as shared and an acceptance checklist format for PM only, then switch to CoS to compare.

### More examples

- **CoS:** send `Set up a weekday briefing` and choose **08:00** or **09:00**. Send `Compare plans`, `Multi-select` or `Confirm briefing` separately. Choose a plan, pick several sections or edit time and frequency. Reload to check the results. These briefing cards send replies, not scheduled jobs.
- **Loops → New loop:** create a schedule in your browser’s time zone, a file watch (Memory or Deliverables) or an external webhook for the selected teammate. **Run now** checks once without changing the schedule. Pause to disable triggers and trials. Only changed, nonempty completed summaries create quiet Inbox updates; unread updates fold by loop.
- **Files:** create both file watches for CoS. Send CoS `Deliverables` to preview and download Markdown, JSON, WebP and static HTML. The batch triggers each enabled CoS Deliverables watch once, not Memory. Edit a shared note or a CoS note to test the Memory watch.

Dev login requires loopback and development or test mode. Development checks local schedules every minute; test mode has no automatic clock. Product edits and signed requests simulate hook delivery locally. No external scheduler or hook service is involved.

Leave `COBO_DB_PATH` unset for a fresh in-memory database on API restart. A file-backed dev database can restore product rows, session bindings and schedules on sign-in, **not** the `FakeCohubAdapter`’s in-process files or turns. Memory contents and downloadable bytes are lost on restart even if file references remain.

## Verify

```sh
bun test
bun run lint
bun run typecheck
bun run check-server-boundary
bun run check-contrast
bun run build
bun run check-server-boundary --built
bun audit --prod
bunx playwright install --with-deps chromium
CI=true bun run e2e --retries=0
```

The build already runs the `--built` boundary check; the explicit command repeats it on the browser bundle. Playwright starts the built app on `127.0.0.1:4173` with zero retries. Keep that port free. To preview the build on that single port instead, run this command and open <http://127.0.0.1:4173>. Do not use `bun run start` for dev login: it forces production mode.

```sh
NODE_ENV=test COBO_AUTH_MODE=dev COBO_DB_PATH=:memory: \
  COBO_ORIGIN=http://127.0.0.1:4173 PORT=4173 bun packages/server/src/server.ts
```

To repeat just the M1 integration checks, run `bun test packages/server/src/provision/mod-integration.test.ts packages/server/src/memory-pass.test.ts`. The first test runs the packaged setup, command probe and generated file hook in a temporary workspace with a read-only Mod directory. The SDK transport and hook event are simulated locally. The second uses signed test callbacks and a loopback SDK endpoint, not live credentials.

For focused M2 coverage, run `bun test packages/server/src/{cards,artifacts,loop-runs,webhooks,db/loop-upgrade}.test.ts` in Bash. The full browser suite shares one offline user across file previews, decisions and Loops. The signed relay test uses a loopback SDK endpoint; acceptance in this fixture does not verify a live issuer or hook.

For focused M3 checks in Bash, run `bun test packages/server/src/{db/team-upgrade,team,handoffs,provision/scoped-hooks}.test.ts packages/cobo-cli/src/index.test.ts`. These cover migration and reopening, per-teammate routing, signed handoffs, file watches and the CLI. They do not verify live callback delivery.

## Agent tasks

Use the Logto registration, build and service-only secrets from [Direct chat](#direct-chat). Set `COBO_INTEGRATION=agent`, `COHUB_SPACE_ID` to the actual deployment workspace ID (excluded from execution), and `COBO_PLATFORM_MOD_SPACE_ID` to a **different** workspace publishing a Save of `packages/cobo-cli/platform-mod/`. Never use the full callback CLI package. Grant each intended user read access to the Mod and its latest Save. Their own dedicated workspace requires session creation and viewing, full-access and read-only prompting, file reads and writes, Mod management, command execution and task status access. The sandbox needs Node.js 26 and `flock`. Never forward host credentials.

**Upgrade from direct or Agent v1.** Wait for work to finish, stop the single process and back up SQLite consistently, including WAL. Keep the same origin, Logto app, cookie secret and `COBO_DB_PATH` (default `cobo-direct.sqlite`), never a full-mode database. Publish the backward-compatible Mod Save first, including hidden directories, `tools/cobo.ts`, `tools/memory-state.ts` and the v1 delivery rule. The server probes `cobo-delivery-v2`, the local tools and the `cobo-memory-v1` skill. Migration `0003` adds a nullable request digest for file rechecks, not another copy of the request.

The first authenticated workbench visit or normal request keeps the workspace, existing main conversations, profiles, decisions and history. It creates only missing bindings (including a separate **Cobo Memory** session per teammate) and missing memory stores. Reopen the workbench to resume interrupted setup. A file recheck alone does not provision anything.

**Rollback:** `direct` is a manual, read-only mode without tools, file access or memory, not an automatic fallback. To run `d141164` against a migrated database with memory session IDs, follow the [offline rollback guide](./packages/server/scripts/memory-rollback.md). Drain requests and background jobs, stop all instances and back up the **current** database before each switch. Run `detach` before starting the old binary and `restore` on the same database before restarting v2. Never overwrite newer messages with a pre-release backup.

On first send or card choice, approve command execution and file access for all teammates in your dedicated workspace. This browser remembers the choice per account; revoke it in Settings. Every submission requires a matching viewer and origin. Sign-in alone does not install anything. The first authorized task checks for active work, then mounts the shared read-only extension at `/mods/cobo`, briefly restarting the workspace. Conflicting mounts are not replaced. If blocked, wait for running work, check source access and the configured Save, then retry. Cobo checks the mount and probes the system instructions, agent guide and delivery skill before each task, including for new teammates.

Ask PM “What can wait until after the feedback inbox MVP?” for an inline reply. Questions, clarifications, priorities, read-only checks and decisions stay in the conversation. For a download, ask “Save the acceptance checks as a CSV file.” Both requests use the native Agent (`mode: agent`, `accessMode: full_access`), never a chat fallback. Cobo streams visible text, not tool output or reasoning. The request contains the current profile, task and a fresh output directory, not a filename or a required format.

For a standalone file, the Agent writes and reads back one direct child of the task directory. Use 1–80 Chinese or English letters, digits, hyphens or underscores, then `.md`, `.csv`, `.html`, `.json` or `.txt`. Cobo verifies the completed turn, tool activity, session write record, turn ID and sequence, and reads back nonempty UTF-8 up to 2 MiB. Only then does a file card appear. Preview and download recheck the hash; HTML previews are static and sandboxed. A failed file can be rechecked in place without rerunning the task, including legacy dated Markdown files. After a restart, Cobo discards unfinished Agent drafts and marks them failed. A bound turn can still be rechecked for a verified file. No callbacks, delegation, webhooks or Loops. `bun test packages/server/src/agent.test.ts` uses local HTTP fixtures, not a live Agent.

### Agent memory

- In **Memory**, choose shared or the current teammate to add, edit or forget a note. Or tell the teammate “Remember that I prefer the conclusion first.” Explicit changes use the [local tool](./packages/cobo-cli/platform-mod/.agents/skills/cobo-memory/SKILL.md) (`node /mods/cobo/tools/cobo.ts memory`, JSON on stdin) with locking, atomic replacement and readback. `log` records completed work; `check` verifies a deliverable. No callbacks or embedded credentials.
- Shared notes live in `memory/cobo.json`; personal notes live in `bots/<slug>/memory/cobo.json`. These are role scopes within one workspace, not OS isolation. The panel and tools use the same files. The server verifies versioned writes and streams changes to the panel. Each main request receives recent notes as data, up to eight notes and 2,048 characters per applicable scope, never logs or deletion hashes. Memory files are not deliverables.
- No “remember this” needed. A teammate can quietly keep stable facts, preferences (including dislikes), standing work rules and lasting decisions from ordinary conversation. In “I work in Hangzhou every Friday, how should we schedule next week’s meetings?” the first clause can become a personal note. Questions, one-off requests and guesses are not preferences. Sharing requires an explicit team request.
- After a successful reply, a separate native `read_only` Agent compares the current user’s words with that teammate’s recent personal notes. It never learns from the answer or depends on a foreground tool call. The server accepts up to three verbatim statements, skipping duplicates. An explicit lasting correction can replace a personal rule only if the unique same-topic note was shown and its text and version still match. The pass cannot delete notes or edit shared entries. Tool-using passes are rejected. With no eligible input, Cobo skips the model call but still refreshes notes and logs verified deliveries. Failure does not undo a reply.
- A malformed or oversized memory file disables only that scope. The workbench, conversations and other notes stay available. Cobo omits stale notes from prompts, preserves the file and rejects writes to that scope (HTTP 503). Repair the affected file or restore a valid copy, then reopen the workbench.
- Do not provide secrets. Credential and payment-card patterns are rejected. Forgetting removes the note and retains a normalized text hash to block automatic restoration of the same text. It does **not** erase chat history, prior prompts or backups.

## Direct chat

Choose `COBO_INTEGRATION=direct` explicitly. Only Logto is supported. Register the exact redirect URI `${COBO_ORIGIN}/api/auth/callback` at `https://auth.neta.art/` for a Traditional Web app authorized for Cohub. Sign-in alone is not sufficient: the user needs an API access token for `https://api.talesofai` with `talesofai_uuid`, permission to create a private Space and sessions, view them and submit read-only chats, and access to a model.

With Bun ≥ 1.5, run `bun install --frozen-lockfile` and `bun run build` without credentials. Inject `LOGTO_APP_ID`, `LOGTO_APP_SECRET` and a stable random `LOGTO_COOKIE_SECRET` (at least 32 characters) only at runtime. Use a separate persistent SQLite file in an existing writable directory (default `cobo-direct.sqlite`). Do not reuse a full integration database or forward a host execution token. Example:

```sh
COBO_INTEGRATION=direct COBO_AUTH_MODE=logto COBO_ORIGIN=https://cobo.example.org \
  COBO_DB_PATH=/var/lib/cobo/direct.sqlite PORT=3000 bun run start
```

Serve the single process behind HTTPS with buffering disabled for `/api/events`. Sign in and ask PM for a release checklist, then ask CoS to prioritize your day. Each account gets its own Cobo Space; each teammate has a separate session. The server submits the current profile as the system prompt with `mode: "chat"` and `accessMode: "read_only"`. Replies stream into the conversation. Decisions also appear in the Inbox. No tools, file delivery, memory passes, delegation, Loops or webhooks are available. Callback and automation routes return 404 even with a signing key. No Mod or execution signing key is required or should be supplied.

`COBO_INTEGRATION=direct COBO_AUTH_MODE=dev` and unknown modes fail at startup. Omitting `COBO_INTEGRATION` selects `full`, **not** a fallback to direct. Run `bun test packages/server/src/direct.test.ts` for local SDK transport and isolation checks.

## Full integration prerequisites for M4

### Logto and platform Mod

Choose a bare HTTPS `COBO_ORIGIN` reachable by both browsers and sandboxes. Register `${COBO_ORIGIN}/api/auth/callback` as the redirect URI of a Logto Traditional Web app at `https://auth.neta.art/`. Cobo requests `openid offline_access profile email` and the `https://api.talesofai` resource. Its access token must include `talesofai_uuid`.

Replace the example origin below with that same `COBO_ORIGIN`. The build pins it, so rebuild if the origin changes. Use a fresh, empty staging directory:

```sh
stage=$(mktemp -d)
COBO_ORIGIN=https://cobo.example.org bun packages/cobo-cli/build-mod.ts "$stage"
```

Copy the **contents** of `$stage` to the root of a mountable Cohub Mod Space, including `.cohub/setup.sh`, `AGENTS.md` and `.agents/skills/`. Preserve executable bits. Set `COBO_PLATFORM_MOD_SPACE_ID` on the server to that Space’s ID. Deploy the matching Mod before the server. The sandbox needs a read-only `/mods/cobo`, a writable `/workspace`, Node.js 24, `sh`, `flock`, `cmp` and `sha256sum`. Enable command execution, file events and hook execution. The server also needs access to list scheduled jobs, even if the list is empty.

Setup requires no dependency download. It installs `bin/cobo`, `lib/cobo.mjs`, `package.json`, managed instructions and three skills under `.cohub/cobo/`: [cobo-team](./packages/cobo-cli/mod/.agents/skills/cobo-team/SKILL.md) for handoffs, [cobo-memory](./packages/cobo-cli/mod/.agents/skills/cobo-memory/SKILL.md) for durable facts and [cobo-delivery](./packages/cobo-cli/mod/.agents/skills/cobo-delivery/SKILL.md) for cards and files. `install.json` there tracks file hashes. Re-running setup updates unchanged managed copies but stops on conflicting local edits. It does not replace the user's root instructions or skills. Hooks use the mounted executable.

### Single-process server

Set `COBO_AUTH_MODE=logto` (default) and inject `LOGTO_APP_ID`, `LOGTO_APP_SECRET`, a stable random `LOGTO_COOKIE_SECRET` (at least 32 characters) and the platform’s matching `COHUB_EXECUTION_SIGNING_KEY` on the server only. `COHUB_BASE_URL` optionally overrides the SDK endpoint.

The platform must supply short-lived `COHUB_EXECUTION_TOKEN` grants for `POST /api/internal/agent/*`. Never put signing keys or long-lived credentials in the Mod or workspace. Confirm the [local grant policy](./packages/server/src/auth/execution.md) with the issuer before rollout. Cobo assumes HS256 JWTs, Unix seconds, matching actor and workspace, `turn` or `hook` sources, and `space.view` + `file.view`. All but the base file sync also require `session.view` + `session.prompt.fullaccess`. Turn callbacks require a signed session and turn. Only `bot-scope` accepts a memory session as well as a main session. A finalized-turn hook must bind both IDs or neither. A space-wide hook does not sign an individual event. Check signature, time and owner on 401; check source, scopes and bindings on 403.

Set `COBO_DB_PATH` to a file in an existing writable, persistent local directory (default file: `cobo.sqlite`). Run `bun run build` then `bun run start`. One Bun process serves the API, SSR and assets on `0.0.0.0:$PORT` (default `3000`). Terminate HTTPS at the proxy and disable buffering for `/api/events` (SSE).

Set the proxy’s upstream read timeout for `GET /api/workbench` above Bun’s 180-second idle timeout for this route (for example, 200 seconds). First use can wait for setup, the command probe and hook delivery before sending any response bytes.

### Sandbox handoffs

Inside an authorized main turn, pass one JSON object on stdin to `/mods/cobo/bin/cobo <command>`. Check the exit status and the single JSON response for `ok: true`. The CLI uses `COHUB_TURN_ID` for retry keys. The server derives the caller from the signed grant and stored binding, never the input or profile.

1. `bot list` with `{}` returns your `botId` and the team’s handles, names, roles and exclusions.
2. `bot tell` with `{"toBotId":"pm","goal":"Plan the feedback inbox","context":"Return milestones, acceptance checks and one scope choice."}` assigns work asynchronously. The goal appears in both chats (up to 500 characters); optional context stays private (up to 8,000). A `handoffId` means accepted, not completed.
3. Only the assigned target turn can `bot report` once, e.g. `{"handoffId":"ASSIGNED_ID","report":"Plan ready. Decide whether to email authors.","artifactIds":["REGISTERED_ID"]}`. Substitute the actual handoff ID and up to 12 distinct IDs registered by `artifact` in that turn, or omit `artifactIds`. The report (up to 2,000 characters) wakes the sender to summarize it.

Delegate only one level, to another teammate of the same user. Neither assigned nor summary turns can delegate. Retry a lost receipt only in the original turn with identical input. Changing `deliveryKey` does not create a second assignment for the same target and goal.

Completion requires the sender’s summary to finish. A failed turn or missing report can interrupt the handoff. If it stays in progress, check finalized-turn hook delivery. Restarting does not replay work. Read any existing report before reassigning.

### Loops and signed webhooks

Enable scheduled prompts, dynamic file hooks and the webhook relay on the platform. Use a separate, stable server-only `COBO_WEBHOOK_SECRET` in production (at least 32 random bytes encoded as text). Without it, keys derive from `LOGTO_COOKIE_SECRET`, or an ephemeral root in dev. After rotating the root or changing the origin, have each owner reopen **Get URL and key** and update the sender. This also repairs legacy relay hooks.

The owner explicitly requests the Cobo endpoint and masked signing key, never a platform credential. Send UTF-8 `application/json` (≤64 KiB) with a unique `eventId`, stable across retries. Set `X-Cobo-Timestamp` to Unix seconds within five minutes and `X-Cobo-Signature` to `sha256=` plus lowercase hex HMAC-SHA256 over `timestamp + "." + exact body bytes`, using the key as literal text. HTTP 202 means accepted or duplicate, not completed. Check the latest run in Loops. See the [delivery contract](./packages/server/src/webhooks.md) for retries and errors.

The server forwards only `eventId` through the SDK’s anonymous `space.webhooks.trigger` with a distinct per-hook relay secret, never the sender key, browser cookie or OAuth token. The internal callback still needs a verified execution grant. Loop summaries come from the completed turn and do not feed user memory.

### Private files and proxy limits

In the sandbox, use `deliverable write` under `bots/<slug>/deliverables/`, verify the file and register it with `artifact`. Only CoS can also use legacy `deliverables/`. Preview and download require the owner and original message/block. The server reads the entire source into a private, immediately unlinked file and checks its SHA-256 against registration **before sending the first byte**. Changed content returns 409; register the new version separately.

- Provide a writable POSIX `TMPDIR` with at least **1 GiB free** plus headroom per process. Registration and file reads share eight slots; downloads and registration are capped at 128 MiB per file. A ninth concurrent operation returns 429.
- Previews allow up to 12 MiB for PNG, JPEG, GIF or WebP and 2 MiB for supported text, code, Markdown or HTML. HTML is a sandboxed static rendering of text and basic structure, without original styles, scripts, interactive links or external resources. Download the original for unsupported previews.
- Allow 60 seconds for source ingestion, 90 seconds for the registration callback and 300 seconds total for preview/download snapshots and streaming. Set proxy upstream timeouts above 90 seconds for `POST /api/internal/agent/artifact` and above 300 seconds for `/api/artifacts/*`. Disable response buffering for file streams and SSE.

### Migration, readiness and recovery

Back up SQLite consistently, including WAL state, before upgrading. Drizzle runs migrations at startup. `0001_loop_run` adds nullable `loops.run_json`. [0002_team](./packages/server/src/db/migrations/0002_team.sql) seeds `cos` and `pm` for existing and new users. CoS mirrors the original `assistants` binding. Earlier messages, decisions, notifications, Loops and artifact references gain `bot_id = 'cos'` without losing IDs, history, schedules, paths or links. Shared memory stays in place.

Before enabling senders, have the owner open the workbench. The first authenticated workspace request initializes a team or upgrades setup versions 1–3. It reuses the workspace and saved sessions, refreshes the managed CLI and skills, compares the installed CLI to the mount and seeds missing root `AGENTS.md` and `memory/entries.json` without replacing user content.

1. The server writes and reads back `.cohub/hooks/00-turn-settled.yml`, `10-fs-sync.yml` and enabled file watches (`trigger-<id>.yml`), checks their bytes in the sandbox and runs `/mods/cobo/bin/cobo probe`. A fresh `.cohub/cobo/probe.json` must report success and the pinned origin.
2. The server writes a fresh nonce to the reserved `goals/cobo-probe.json` and waits up to 15 seconds for `.cohub/cobo/hook-probe.json`. Only the base `fs-sync` event records the nonce, event ID, hook path, origin, timestamp and SHA-256 of both YAML files. A probe-only event needs no HTTP callback. This checks file event delivery, not live callback authorization.
3. `cronJobs.list` must match each stored scheduled job, including paused jobs, by ID, owning teammate’s session, expression, time zone and enabled state. Setup creates no test schedules.
4. Each teammate needs a distinct main and memory session. Setup verifies saved sessions, checkpoints missing bindings as it creates them and reads back profiles and memory.

Only then does SQLite record `ready` and `SETUP_VERSION = 4`. Manifest and probe **formats** remain version 1. Current ready bindings skip full setup outside the dev simulator. Callbacks cannot provision or upgrade. After failure, check mount contents, pinned origin, conflicting managed edits, session bindings, hook events and jobs. Preserve personal edits before reconciling conflicts. Reopen the workbench to resume from saved bindings with a new challenge. Do not fabricate receipts, manually mark it ready or downgrade a newer setup.

### Memory pass

For a completed user conversation turn, the server fetches the original exchange and submits a deduplicated prompt to that teammate’s memory session. Its own finalized events, assignments, reports and Loops do not trigger memory passes. `compactFirst` compares time since the last eligible memory turn finished with the provider/model’s prompt-cache TTL in seconds (`long` for `cacheTtl: "1h"`, otherwise `short`). Missing, invalid or unavailable TTL metadata falls back to `COBO_MEMORY_IDLE_MINUTES` (default `45`, non-negative; `0` means compact immediately when eligible). It skips compaction while work is active or when no reliable completion time is available. A failed history read or rejected submission allows redelivery with the same message ID.

## Data and workspace layout

- **Browser:** `@cobo/sdk` talks only to Cobo’s same-origin `/api/*`. One team snapshot and SSE stream carry public workbench state, not platform bindings or private handoff context. The server routes decisions by owner, original message and block, not the open chat.
- **SQLite** (Drizzle on `bun:sqlite`): persist the directory, including WAL sidecars. It holds AES-GCM-encrypted Logto sessions, users, team profiles and bindings, messages, decisions, notifications, Loops, artifact references, handoffs and callback deduplication records. The browser gets only an HttpOnly session ID cookie.
- **SpaceFS:** one private workspace per user. Root `AGENTS.md` and `memory/entries.json` are shared. Each `bots/<slug>/` contains a profile (`AGENTS.md`) and `memory/entries.json`, with `goals/` and `deliverables/` used as needed. Legacy root `goals/` and `deliverables/` belong to CoS. Memory watches include shared notes and the owner’s notes; deliverable watches follow the author. The server checks file versions and retries conflicts; the sandbox CLI uses `flock` and atomic replacement.

| Path | Responsibility |
| --- | --- |
| `apps/web` · `packages/ui` | TanStack Start / React workbench and shared StyleX components |
| `packages/protocol` · `packages/sdk` | Zod contracts, typed API client and SSE consumption |
| `packages/server` | Hono routes, authentication, storage, Cohub adapters and Bun entry point |
| `packages/cobo-cli` | Sandbox CLI, Mod packaging and hook callbacks |
