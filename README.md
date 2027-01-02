# Cobo

[简体中文](./README.zh-CN.md)

Cobo gives you a personal team. Start with **CoS** or talk to a specialist directly. Each teammate has a separate conversation, files and recurring tasks (Loops). One Inbox brings together decisions and updates.

- **CoS · Chief of Staff** prepares briefs, weighs priorities and summarizes delegated work. CoS leaves detailed product specs, milestones and sprint tracking to PM. You make the final call.
- **PM · Product & Project Manager** trims scope, writes requirements and acceptance checks, and tracks project risks. PM refers personal schedules and competing priorities across projects back to CoS.

**Deployment modes.** [Agent tasks](#agent-tasks) run native tools, handoffs and Loops in each user’s workspace. [Direct chat](#direct-chat) is read-only. `full` uses a separate signed callback protocol and Mod; its offline demo uses deterministic rules. Local tests do not verify live credentials or delivery.

**Personal Agent instructions.** Agent setup and `full` provisioning install the same [SYSTEM.md](./packages/cobo-cli/platform-mod/.agents/SYSTEM.md) at `/workspace/.agents/SYSTEM.md`. This replaces the platform fallback with Cobo’s teammate roles, tools and verification rules; each mode keeps its own delivery protocol. Mounting a Mod alone does not load this file. Preparation installs missing files, leaves identical copies alone and upgrades only managed copies whose `system-v1` SHA-256 matches every byte after the first LF. A custom, empty, edited or symlinked file stops setup. Have the owner review and move it aside before retrying.

If the server logs `cobo.agent_preflight_failed setup`, verify the mounted Mod and CLI, then ask the owner to check `.agents` and `SYSTEM.md` for links or manual edits. The event alone does not confirm a file conflict.

## Run locally without credentials

Use Bun ≥ 1.5.0 and Node.js 24. Run commands from the repository root. Integration tests need a Unix environment with `sh`, `bash`, `flock`, `cmp` and `sha256sum`.

```sh
bun install --frozen-lockfile
COBO_AUTH_MODE=dev bun run dev
```

Open <http://127.0.0.1:5173> and sign in. Vite forwards `/api` and `/w` to `127.0.0.1:3000`. Choose English or Simplified Chinese in **Settings → Language**.

### Try a work card

In `COBO_AUTH_MODE=dev`, send any teammate exactly `Work` or `作品` for a public demo (`morning-walk`), then `Private work` or `私密作品` for a restricted one (`private-walk`). Preview each card in chat and in **Deliverables**, then copy its link and open it in a signed-out browser. The public work opens immediately; the restricted work asks you to sign in. These simulated works do not publish anything online.

### Try a handoff

1. Send CoS `Plan a product roadmap for a team feedback inbox with milestones and acceptance criteria`. Expand **CoS → PM** in either chat. The assignment runs in the background. Wait for **Reported** and read CoS’s recommendation: start with in-app results and reconsider email if authors have to chase outcomes.
2. Open the report or **View chat with PM**. PM writes and registers three files you can preview and download: `Feedback inbox PRD.md`, `Acceptance checklist.csv` and `Milestones.html`. Check how the plan handles offline retries and two people claiming the same report.
3. Switch to CoS and open **Decisions** (the Inbox button when a choice is pending). Answer PM’s one question: **Email authors on closure in the first release?** The reply goes to PM, just as it would from the original card. Switch back to PM and reload to check the result.
4. Send PM `Review feedback inbox progress and risks every Friday`. Check the proposed **Friday 16:00, Asia/Shanghai**. Edit the time or choose Monday, weekdays or daily. **The PM Loop starts only after you confirm the original tracking card.** Open **Loops** to run it now or pause it. The demo counts PM’s registered files and open decisions across projects, excluding schedule confirmations. Counts alone do not establish progress or acceptance.

For a direct request, send PM `Write a feedback inbox PRD`, `Scope the first feedback inbox release. What can wait?` or `Compare feedback inbox milestones` separately to try a spec, multi-select or comparison.

### Switch and customize

- Select a teammate in the desktop sidebar or use the arrow beside the current name on mobile. **Deliverables** and **Loops** show the current teammate by default; choose **All bots** to see the team. **Inbox** always shows the team with each item’s owner.
- Edit the current profile or choose **New teammate**. Pick an avatar, name, permanent handle (e.g. `editor`), one-line role, instructions and **What not to do**. Try an editor who shortens drafts but never publishes. A handle is unique within your team: 2–32 lowercase letters, digits or hyphens, starting with a letter and not ending in a hyphen.
- You can customize each teammate’s avatar in their profile. Without custom media, the built-in preset stays unchanged. `still` accepts one static image. `idle` (also used for `done`), `thinking`, `working`, `waiting` and `error` accept stills, animations or looping clips. When state media is unavailable or reduced motion is on, Cobo shows `still` if available, otherwise the preset.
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

## Write retries and reloads

- Messages, card actions, Loop creation and manual runs, new memory entries and new teammates accept an optional SDK `WriteKey`. Send `Idempotency-Key` and `X-Cobo-Viewer` together or omit both. Keys are scoped to the signed-in user. Replaying a committed write returns the latest snapshot without repeating the action. Reusing its key for a different operation, target or normalized payload returns 409. A new send gets a new key even for identical text.
- The browser queues messages in order per teammate. When available, per-account `sessionStorage` holds only the pending message key, teammate ID, text and timestamp, not credentials. On reload, the tab checks messages less than 15 minutes old against the first snapshot and retries only missing ones once with their original keys. Agent retries require existing task approval. Without storage, the queue survives only in memory.
- The SDK defaults to a 30-second timeout (`timeoutMs`) through JSON reads, not the lifetime of SSE or file streams. It does not retry writes automatically. A timeout does not prove failure. If Cobo cannot confirm remote session creation, schedule creation or a manual Loop submission, same-key retries can return 503 rather than repeat the operation. Check the remote state before using a new key.

## Agent tasks

### Tasks and approval

On the first message, card response or Loop operation, the browser asks whether **all teammates** may run commands and read and write files in your dedicated workspace. This includes delegation. Sign-in alone does not install anything. The first authorized task mounts the shared read-only Mod at `/mods/cobo` and briefly restarts the workspace. If blocked, wait for active work to finish and check the mount and Save permissions. **Settings → Revoke task access in this browser** clears this account’s choice here. Pause enabled Loops separately.

Ask PM “What can wait until after the feedback inbox MVP?” for an inline reply, or “Save the acceptance checks as CSV” for a download. To try delegation, ask CoS to have PM review scope and report back. Expand the handoff in either chat. Answer a decision on the original card or via **Decisions** in the Inbox; the answer returns to the issuing teammate. A card collects input; it does not authorize other actions or schedule a job.

**Agent v3** uses native `agent` / `full_access`, never a chat fallback. Main turns, including handoffs and worker wake-ups, default to `gpt-6.3-astra`, `high`, `400000` context. Eligible idle sessions request compaction after the prompt cache expires (45 minutes if TTL is unavailable).

With task access enabled, select a teammate, open **Settings** from your avatar and click **Reset context** once. Wait for **Context reset.** before closing. This resets only that teammate’s context without sending a message or asking for task access again. Chats, files, works, memory and pending choices stay available. Try “Continue the Android project” to pick up earlier work using project notes and your original words.

Reset is unavailable while that teammate is replying, running a Loop or handling a report from a worker or teammate. You can reset while waiting for a worker’s result. Either side of a handoff can reset before the report arrives. If the old context becomes unavailable, work already running there may fail. When recovery interrupts a submitted Loop, the run shows as failed but does not count toward automatic suspension. Future checks use the new context without replaying that run. See [how context works](./docs/session-context.md).

You can keep sending messages and answering cards while a teammate works, even during handoffs, background tasks or Loops. Try adding “Only include launch blockers” while PM prepares a checklist. If the update joins the current request, PM acknowledges it briefly and delivers one revised result. If the turn has already finished, the update starts the next turn. You don’t need to resend it.

Ordinary model text is **private working notes**. In a v3 task (`"delivery":"cli"`), only the main conversation sends messages (`cobo say`), choices (`cobo card`), works (`cobo work`), files (`cobo artifact`) and notices (`cobo notify`). Team updates arrive over SSE. A long task can send several messages; a successful check with nothing to report leaves no assistant bubble. An interrupted request shows an error, not private output. Check existing deliveries before retrying.

### Works you can open and share

Ask any teammate, “Make a countdown timer I can start and pause.” With task access granted, the teammate builds it, publishes it in Cobo and sends a work card without a second approval. Publishing requires a platform username. If you don’t have one, set it yourself; teammates won’t set or change it for you.

- New works default to **workspace members** (`space`). Use this for non-sensitive works you don’t want publicly listed. Preview in chat or **Deliverables**, open in a new tab or click **Copy link**. Copying or sending a link does not change visibility: viewers still need to sign in with workspace access.
- For a non-sensitive work anyone can open without signing in, ask explicitly for a public page or shareable link (`public`), then copy and share the Cobo link on the card. Updates keep the existing audience unless you request a change.

**`space` is not encrypted private storage.** Both Cobo viewer routes check access, but anyone with a direct static asset URL can read that asset without signing in. Never publish private or restricted raw data, identifiable personal content or credentials as a work, even in `space`. De-identify the content first or request a private attachment for an authorized original. Always remove credentials.

Cards store a work ID and summary, not an upstream URL. Cobo resolves the current version at `/w/:workId` and redirects to `/w/:username/:worldSlug/:workSlug` when available. Web apps and Boards run in a sandboxed frame; images, audio, video and UTF-8 text or Markdown (up to 2 MiB) open directly in the viewer.

### Private files and links

“Build this public project and send it to me to try” authorizes the public download, local build and private delivery. After task access is granted, there’s no additional confirmation card for those steps. A teammate asks when there’s no reasonable default or a risky action needs approval. This request doesn’t authorize sending to others, publishing, pushing to a remote, spending money or deleting your data. A successful build doesn’t prove the package was installed or tested on a device.

Download the original from its attachment in the workbench, on desktop or mobile. Only the owner has access. Supported text and code preview up to 2 MiB (HTML is static and sandboxed); PNG, JPEG, WebP and GIF preview up to 12 MiB. Larger files, installers, archives and PDFs are download-only.

Messages and cards preserve examples such as `/workspace`, `cobo say`, UUIDs and HTTP(S) links as written. Quoting a path or command neither attaches a file nor grants access.

### Sandbox CLI

Run `command -v cobo`, `cobo --help` or `cobo spawn --help` in the user sandbox. The examples below are separate actions for authorized main turns. Quote text or JSON as one argument, or supply it on UTF-8 stdin. Replace placeholders such as `<id>` with returned values. Check the exit status and JSON result; never substitute a plain reply for a failed command. HTTP failures report `callback_http_<status>` without the response body.

```sh
cobo say 'I’ll check the release scope first.'
cobo card '{"version":1,"fallback":"First release: search or export?","component":{"kind":"decision","title":"First release?","options":[{"id":"search","label":"Search"},{"id":"export","label":"Export"}]}}'
cobo inbox
cobo preferences set '{"locale":"en","theme":"system","notifications":true}'
cobo bot list
cobo bot create '{"slug":"editor","name":"Editor","role":"Copy editing","instructions":"Shorten drafts.","antiJobs":"Do not publish. Refer approvals to CoS.","avatar":"mint"}'
cobo bot update '<own-slug>' '{"avatar":"indigo"}'
cobo memory list --scope shared
cobo memory search 'time zone' --scope shared
cobo history search 'v0.20.0' --bot pm --context 2
cobo artifact list
cobo notify 'Review needed' --delivery silent
cobo notification list
```

- **Avatars:** a teammate can change only its own avatar, including the preset in `cobo bot update`. `cobo avatar set <slot> <path>` and `cobo avatar reset [slot]` require an active workbench turn in that teammate’s main Agent session. Use a regular file directly under this turn’s `outputDir`, e.g. `'<outputDir>/portrait.png'`. Reset without a slot restores the preset. Require exit 0, `ok:true` and the caller’s `botId`.
- [Cards](./packages/cobo-cli/platform-mod/.agents/skills/cobo-decision/SKILL.md) require a Markdown `fallback`. Use `decision`, `comparison`, `multi` or `brief` for pending choices; `options` gives quick replies. `cobo preferences get` reads settings; `cobo notification read <id>` marks a notice read.
- [Works](./packages/cobo-cli/platform-mod/.agents/skills/cobo-work/SKILL.md): `cobo work countdown --file '<outputDir>/timer.html' --title 'Countdown' --visibility space`. Substitute this turn’s actual workspace-relative `outputDir`. Use exactly one new file, `--dir '<outputDir>/site'` with a built `index.html`, or a dedicated running app on `--port 3000` or `--port 5173`. Optional: `--subtitle 'Start or pause'`, `--hide-header`. Choose `--visibility space` on creation unless public sharing was explicitly requested (`--visibility public`). Reuse the slug for an update; omit visibility to preserve access. Exit 0 with `messageId`, `blockId` and `workId` confirms the card was sent. In a handoff, report the title, not an artifact ID. To link a verified work, use `[Countdown](/w/<workId>)` with its returned ID.
- [Files](./packages/cobo-cli/platform-mod/.agents/skills/cobo-delivery/SKILL.md): in v3, verify each new file directly under the current turn’s `outputDir` and register it only with `cobo artifact '<outputDir>/Trial 1.2.apk'` (substitute the actual workspace-relative path). Require exit 0 and `artifactId`. Never substitute a public upload or send the user a command. Each file can be up to **128 MiB**, including APK, ZIP, tar.gz, desktop installers, Office documents, images and UTF-8 text. Preview and download recheck SHA-256 before sending any bytes. In-place recheck is for eligible legacy failures, not v3 private turns.
- [Handoffs](./packages/cobo-cli/platform-mod/.agents/skills/cobo-team/SKILL.md): check the roster and exclusions first. `cobo tell pm 'Review scope' --context 'One week, two engineers'` wakes PM. The goal and report are visible; context is private. `handoffId` means accepted, not finished. The sender can correct active work with `cobo steer <handoffId> 'Focus on retries'`. Only the assigned turn can `cobo report <handoffId> 'Defer export'` once, optionally adding `--artifact <artifactId>` per file registered in that turn. The sender wakes to verify and, if useful, `cobo say` the conclusion. One level only, **at most 8 handoffs per originating turn**, including failed reservations. No self-assignment; an identical retry reuses its slot. Assigned, report and worker-return turns cannot delegate or spawn.
- [Parallel work](./packages/cobo-cli/platform-mod/.agents/skills/cobo-parallel-work/SKILL.md): split independent tasks across private sessions, e.g. `cobo spawn --model deepseek-flash 'Check dates'` and `cobo spawn --model gpt-6.3-astra --thinking-level high --context-window 400000 'Check totals'`. Choose available models and optionally `--provider`; overrides apply to one worker. Use `cobo worker list`, `cobo worker get <workerId>` or `cobo worker steer <workerId> 'Check March only'`. Workers are not teammates. Their only Cobo action is one `cobo wake 'Result or blocker'` back to their bound owner. A missing report counts as failure.
- [Loops](./packages/cobo-cli/platform-mod/.agents/skills/cobo-loops/SKILL.md): agree on the owner, trigger and notification criteria first. In **Loops → New loop** or the owning Bot’s turn, choose a schedule, file change (memory or deliverables) or signed webhook. Example: `cobo loop create '{"title":"Check open decisions","trigger":{"kind":"schedule","cron":"0 9 * * 1-5","timezone":"Asia/Shanghai"}}'`. Check `cobo loop list`; use `cobo loop run <id>`, `disable` or `enable`. `cobo loop webhook <id>` omits the secret; use **Get URL and key** in the workbench. Check the latest run, not just submission. Three consecutive failures pause the Loop and notify its owner. Investigate before resuming. Routine checks never turn private text into a public summary.

### Deployment and rollback

Use the Logto registration, build and runtime secrets from [Direct chat](#direct-chat), with `COBO_INTEGRATION=agent`. Set `COHUB_SPACE_ID` to the actual service host and `COBO_PLATFORM_MOD_SPACE_ID` to a separate private Mod workspace. Neither runs user tasks. Give users read access to the latest Save and permissions in their own workspace for sessions, native prompts, commands, task status, files, mounts, app publishing and the required cron jobs and hooks. Route `/w/*` to the same Cobo server, including for anonymous visitors. For webhooks, use a stable server-only `COBO_WEBHOOK_SECRET` and the [signed delivery contract](./packages/server/src/webhooks.md).

**Pin the destination before publishing.** The CLI uses the trusted release URL in [`tools/origin.ts`](./packages/cobo-cli/platform-mod/tools/origin.ts). For another deployment, edit that file to the exact HTTPS `COBO_ORIGIN` reachable by browsers and sandboxes, then publish a separate matching Save. No runtime URL override or redirect is accepted. Publish the contents of [`platform-mod/`](./packages/cobo-cli/platform-mod/) including hidden directories and compatibility tools, **not** the `full` CLI build. The sandbox needs Node.js 26, Bash, `flock` and a writable `/home/node/.local/bin` on `PATH`. Setup installs `/home/node/.local/bin/cobo`; idle task preparation repeats setup and checks the path and help. Follow-ups during active work require the correct Mod to be mounted and skip setup. Move conflicting unmanaged commands first.

Agent-only `POST /api/internal/cli/:action` uses the platform’s short-lived `COHUB_EXECUTION_TOKEN`, not browser credentials, host credentials or a local signing key. The server checks the actual Cohub user and ready workspace binding, verifies the session and active turn for turn calls, and separately checks hook source and event binding. Callbacks cannot provision a workspace. Memory sessions cannot use the CLI.

1. **Before either switch**, pause Loops and external senders, block new work and drain turns, handoffs, workers, memory passes and callbacks. Stop the single process and make a consistent SQLite backup including WAL. Keep the same origin, Logto app, secrets and local `COBO_DB_PATH` (default `cobo-direct.sqlite`, never NFS or a `full` database).
2. **Upgrade in place** from `direct` or earlier Agent versions: publish the v2/v3-compatible Save first. Verify the mounted files and managed `SYSTEM.md` against the release before starting the new build. Startup migrations include `0003` (legacy request digest), [`0004_workers`](./packages/server/src/db/migrations/0004_workers.sql), [`0005_artifact_size`](./packages/server/src/db/migrations/0005_artifact_size.sql) (nullable `artifacts.size` in bytes), `0006_message_work`, `0007_context_epochs` and `0008_history_index`. Allow time and disk space to index existing messages. [`0009_write_receipts`](./packages/server/src/db/migrations/0009_write_receipts.sql) adds a receipt table and index without rewriting messages. [`0010_bot_avatars`](./packages/server/src/db/migrations/0010_bot_avatars.sql) stores media separately by user, teammate and slot without changing presets. Reopen the workbench to resume setup; it reuses existing bindings and fills missing ones.
3. **Do not roll back if work cannot drain.** After step 1, restore the previous service (`abd1fe8`) on the **current database**, then its Mod. Keep `bot_avatars` intact. The old service shows presets and ignores the media until you upgrade again.

   **Earlier rollback to `8a29142` only:** keep the receipts; that service ignores them and cannot deduplicate retries. Do not replay pending writes across the switch.

   **Earlier rollback to `83f6609` only:** initialization can mark handoffs and reported workers awaiting a reply across a rotation as `failed`. Keep the added tables, index, triggers, bindings and workspace files. Cards and attachments from retired sessions stay visible, but answering or opening them requires [upgrading again](./docs/session-context.md#upgrade-and-rollback).

4. **Earlier v3 → v2 transition only:** after step 1, restore the `558b592` Agent service and a v2-compatible Mod on the **current database**. Leave `workers`, `artifacts.size` and all main/memory bindings intact. Do not detach sessions, down-migrate, mix running versions or overwrite newer data with an old snapshot. Leave v3 automations paused on v2. **v2 file delivery only:** one nonempty UTF-8 file (≤2 MiB) with a 1–80 character stem (Chinese characters, English letters, digits, hyphens or underscores) and `.md`, `.csv`, `.html`, `.json` or `.txt`. Use the offline check, not v3 registration.
5. **Verify before reopening**: check the original URL, sign-in, user and message counts, saved conversations and bindings, memory, a file download and a new reply. On v3 also verify `PATH`, explicit and silent delivery and a handoff in an isolated test workspace before resuming Loops. If a crash interrupted a context change, [check schedule ownership and enabled states](./docs/session-context.md#interrupted-schedule-changes) first.

`direct` remains a manual read-only choice, not a fallback. The [offline detach/restore guide](./packages/server/scripts/memory-rollback.md) applies only to the older **v2 ↔ `d141164`** transition, not this release.

### Agent memory

- Use **Memory** or the [memory commands](./packages/cobo-cli/platform-mod/.agents/skills/cobo-memory/SKILL.md): `cobo memory list`, `remember`, `edit <id>` or `forget <id>` for personal notes (default) or `--scope shared`. `learn` quietly records a verified personal statement; `log` appends a personal work entry. The separate read-only memory pass uses `low` and `100000` context.
- Shared notes live in `memory/cobo.json`; personal notes live in `bots/<slug>/memory/cobo.json`. These are role scopes within one workspace, not OS isolation. The panel and tools use the same files. The server verifies versioned writes and streams changes to the panel. Main tasks can carry brief preference hints (under 2 KiB in total), not the full notes. `cobo memory search` reads current notes only; `cobo history search` reads visible chat, including earlier mentions of a forgotten note. Memory files are not deliverables.
- No “remember this” needed. A teammate can quietly keep stable facts, preferences (including dislikes), standing work rules and lasting decisions from ordinary conversation. In “I work in Hangzhou every Friday, how should we schedule next week’s meetings?” the first clause can become a personal note. Questions, one-off requests and guesses are not preferences. Sharing requires an explicit team request.
- After a successful user turn, a separate native `read_only` Agent compares the current user’s words with that teammate’s recent personal notes. It never learns from the answer or depends on a foreground tool call. The server accepts up to three verbatim statements, skipping duplicates. An explicit lasting correction can replace a personal rule only if the unique same-topic note was shown and its text and version still match. The pass cannot delete notes or edit shared entries. Tool-using passes are rejected. With no eligible input, Cobo skips the model call but still refreshes notes and logs verified deliveries. Failure does not undo a reply.
- A malformed or oversized memory file disables only that scope. The workbench, conversations and other notes stay available. Cobo omits stale notes from prompts, preserves the file and rejects writes to that scope (HTTP 503). Repair the affected file or restore a valid copy, then reopen the workbench.
- Memory does not mask text. Use examples instead of real secrets. Forgetting removes the note and retains a normalized text hash to block automatic restoration of the same text. It does **not** erase chat history, prior prompts or backups.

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
- **Avatars:** `BotProfile.avatar` stays a preset. Optional `BotProfile.appearance` (`AvatarSet`) maps configured `AvatarSlot` keys to `AvatarMedia` (`{id, mime}`), never bytes, paths or URLs. `avatarUrl(id)` points to `GET /api/avatars/:id` for the signed-in owner only (byte ranges, restrictive CSP, same-origin CORP, `nosniff`, `private, no-store`). Replacing or clearing a slot invalidates its old ID.
- **Avatar writes:** `setAvatar(slug, slot, file, viewerId)` sends a raw `Blob` to `PUT /api/bots/:slug/avatar/:slot`. `resetAvatar(slug, viewerId, slot?)` uses `DELETE /api/bots/:slug/avatar[/:slot]`. Both send `X-Cobo-Avatar-Owner` matching the signed-in user and return a `WorkbenchSnapshot`. The server checks the declared `AvatarMime` against the file contents. Limit: **5 MiB per file** (`AVATAR_MAX_BYTES`). Images: PNG, APNG, JPEG, WebP or GIF. Video: WebM or MP4, ≤10 seconds, no audio track.
- **SQLite** (Drizzle on `bun:sqlite`): persist the directory, including WAL sidecars. It holds AES-GCM-encrypted Logto sessions, users, team profiles and bindings, messages, decisions, notifications, Loops, artifact references, handoffs and callback deduplication records. The browser gets only an HttpOnly session ID cookie.
- **SpaceFS:** one private workspace per user. Agent memory uses `cobo.json` as described above. Each teammate’s `bots/<slug>/ROLE.md` reflects the profile; `STATE.md` tracks ongoing projects when needed. In `full`, root `AGENTS.md` and `memory/entries.json` are shared. Each `bots/<slug>/` contains a profile (`AGENTS.md`) and `memory/entries.json`, with `goals/` and `deliverables/` used as needed. Legacy root `goals/` and `deliverables/` belong to CoS. Memory watches include shared notes and the owner’s notes; deliverable watches follow the author. The server checks file versions and retries conflicts; the `full` sandbox CLI uses `flock` and atomic replacement.

| Path                                 | Responsibility                                                                  |
| ------------------------------------ | ------------------------------------------------------------------------------- |
| `apps/web` · `packages/ui`           | TanStack Start / React workbench and shared StyleX components                   |
| `packages/protocol` · `packages/sdk` | Zod contracts, typed API client and SSE consumption                             |
| `packages/server`                    | Hono API, `/w/*` work viewer, auth, storage, Cohub adapters and Bun entry point |
| `packages/cobo-cli`                  | Sandbox commands, work delivery skill, Mod packaging and hook callbacks         |
