# Cobo

[简体中文](./README.zh-CN.md)

Cobo gives each user one personal assistant. The M0 workbench brings streaming replies, decision cards, notifications, recurring tasks (Loops) and editable memory into one conversation. The browser uses only Cobo’s same-origin `/api/*`; the server handles Cohub access.

**Status:** M1 adds resumable workspace setup, a packaged Mod, hook delivery checks, signed callbacks and a separate memory pass. These paths are tested locally, not against live Logto, Cohub, an issuer or a model. The M0 demo still runs without credentials. No platform rollout or production release has taken place.

## Run locally without credentials

Use Bun ≥ 1.5.0 and Node.js 24. Run commands from the repository root. Integration tests need a Unix environment with `sh`, `bash`, `flock`, `cmp` and `sha256sum`.

```sh
bun install --frozen-lockfile
COBO_AUTH_MODE=dev bun run dev
```

Open <http://127.0.0.1:5173> and sign in. Vite forwards `/api` to `127.0.0.1:3000`. Ask for a weekday briefing, watch the reply stream and choose **08:00** or **09:00**. Edit a memory, reload the page and check that the change remains.

This is a scripted reply, not a scheduled delivery. The demo uses a local identity, in-memory SQLite and a process-local `FakeCohubAdapter`. Leave `COBO_DB_PATH` unset; restarting the API resets both stores. No live model calls, scheduled runs or hook deliveries take place. Dev auth only works on loopback in development or test.

## Verify

```sh
bun test
bun run lint
bun run typecheck
bun run check-server-boundary
bun run check-contrast
bun run build
bun audit --prod
bunx playwright install --with-deps chromium
bun run e2e
```

Playwright starts the built app on `127.0.0.1:4173` with zero retries. Keep that port free. For a manual single-process preview after building, run the following instead of `bun run start`, which forces production mode:

```sh
NODE_ENV=test COBO_AUTH_MODE=dev COBO_DB_PATH=:memory: \
  COBO_ORIGIN=http://127.0.0.1:4173 PORT=4173 bun server.ts
```

To repeat just the M1 integration checks, run `bun test packages/server/src/provision/mod-integration.test.ts packages/server/src/memory-pass.test.ts`. The first test runs the packaged setup, command probe and generated file hook in a temporary workspace with a read-only Mod directory. The SDK transport and hook event are simulated locally. The second uses signed test callbacks and a loopback SDK endpoint, not live credentials.

## Configure a live integration

### Logto and platform Mod

Choose a bare HTTPS `COBO_ORIGIN` reachable by both browsers and sandboxes. Register `${COBO_ORIGIN}/api/auth/callback` as the redirect URI of a Logto Traditional Web app at `https://auth.neta.art/`. Cobo requests `openid offline_access profile email` and the `https://api.talesofai` resource. Its access token must include `talesofai_uuid`.

Replace the example origin below with that same `COBO_ORIGIN`. The build pins it, so rebuild if the origin changes. Use a fresh, empty staging directory:

```sh
stage=$(mktemp -d)
COBO_ORIGIN=https://cobo.example.org bun packages/cobo-cli/build-mod.ts "$stage"
```

Copy the **contents** of `$stage` to the root of a mountable Cohub Mod Space, including `.cohub/setup.sh`, `AGENTS.md` and `.agents/skills/`. Preserve executable bits. Set `COBO_PLATFORM_MOD_SPACE_ID` on the server to that Space’s ID. Deploy the matching Mod before the server. The sandbox needs a read-only `/mods/cobo`, a writable `/workspace`, Node.js 24, `sh`, `flock`, `cmp` and `sha256sum`. Enable command execution, file events and hook execution. The server also needs access to list scheduled jobs, even if the list is empty.

Setup requires no dependency download. It installs `bin/cobo`, `lib/cobo.mjs`, `package.json`, managed instructions and the `cobo-memory` and `cobo-delivery` skills under `.cohub/cobo/`. `install.json` there tracks file hashes. Re-running setup updates unchanged managed copies but stops on conflicting local edits. It does not replace the user's root instructions or skills. Hooks use the mounted executable.

### Single-process server

Set `COBO_AUTH_MODE=logto` (default) and inject `LOGTO_APP_ID`, `LOGTO_APP_SECRET`, a stable random `LOGTO_COOKIE_SECRET` (at least 32 characters) and the platform’s matching `COHUB_EXECUTION_SIGNING_KEY` on the server only. `COHUB_BASE_URL` optionally overrides the SDK endpoint.

The platform must supply short-lived `COHUB_EXECUTION_TOKEN` grants for `POST /api/internal/agent/*`. Never put signing keys or long-lived credentials in the Mod or workspace. Confirm the [local grant policy](./packages/server/src/auth/execution.md) with the issuer before rollout. Cobo assumes HS256 JWTs, Unix seconds, matching actor and workspace, `turn` or `hook` sources, and `space.view` + `file.view`. All but the base file sync also require `session.view` + `session.prompt.fullaccess`. Turn callbacks require the main session and turn; a finalized-turn hook must bind both IDs or neither. A space-wide hook does not sign an individual event. Check signature, time and owner on 401; check source, scopes and bindings on 403.

Set `COBO_DB_PATH` to a file in an existing writable, persistent local directory (default file: `cobo.sqlite`). Run `bun run build` then `bun run start`. One Bun process serves the API, SSR and assets on `0.0.0.0:$PORT` (default `3000`). Terminate HTTPS at the proxy and disable buffering for `/api/events` (SSE).

Set the proxy’s upstream read timeout for `GET /api/workbench` above Bun’s 180-second idle timeout for this route (for example, 200 seconds). First use can wait for setup, the command probe and hook delivery before sending any response bytes.

### Readiness and recovery

The first authenticated workspace request provisions a new assistant or upgrades an M0 or M1 binding (setup version 1 or 2). It reuses saved workspace and session IDs, checks that the main and memory sessions are distinct, refreshes the managed CLI and skills, and compares the installed CLI to the mount. Missing `AGENTS.md`, `memory/entries.json`, `goals/` and `deliverables/` are initialized without replacing existing user content.

1. The server writes and reads back `.cohub/hooks/00-turn-settled.yml` and `10-fs-sync.yml`, checks their bytes in the sandbox and runs `/mods/cobo/bin/cobo probe`. A fresh `.cohub/cobo/probe.json` must report success and the pinned origin.
2. The server writes a fresh nonce to the reserved `goals/cobo-probe.json` and waits up to 15 seconds for `.cohub/cobo/hook-probe.json`. Only the base `fs-sync` event records the nonce, event ID, hook path, origin, timestamp and SHA-256 of both YAML files. A probe-only event needs no HTTP callback. This checks file event delivery, not live callback authorization.
3. `cronJobs.list` must match each stored scheduled job, including paused jobs, by ID, session, expression, time zone and enabled state. Setup creates no test schedules.

Only then does SQLite record `ready` and `SETUP_VERSION = 3`. Manifest and probe **formats** remain version 1. Current ready bindings skip setup, including after restart. A callback cannot provision or upgrade. After failure, check mount contents, pinned origin, conflicting managed edits, hook events and job bindings. Preserve personal edits before reconciling conflicts. Reopen the workbench to retry from the saved binding with a new challenge; do not fabricate receipts or manually mark it ready.

### Memory pass

For a completed main conversation turn, the server fetches the original exchange and submits a deduplicated prompt to the memory session. Its own finalized events do not recurse. `compactFirst` compares time since the last eligible memory turn finished with the provider/model’s prompt-cache TTL in seconds (`long` for `cacheTtl: "1h"`, otherwise `short`). Missing, invalid or unavailable TTL metadata falls back to `COBO_MEMORY_IDLE_MINUTES` (default `45`, non-negative; `0` means compact immediately when eligible). It skips compaction while work is active or when no reliable completion time is available. A failed history read or rejected submission allows redelivery with the same message ID.

## Data and workspace layout

- **SQLite** (Drizzle on `bun:sqlite`) migrates at startup. Persist the directory, including WAL sidecars. It holds AES-GCM-encrypted Logto sessions, users, assistant bindings, messages, decisions, notifications, Loops, artifact references and callback deduplication records. The browser gets only an HttpOnly session ID cookie.
- **SpaceFS** owns `AGENTS.md`, `memory/`, `goals/` and `deliverables/`. The server checks file versions and retries conflicts; the sandbox CLI uses `flock` and atomic replacement.

| Path | Responsibility |
| --- | --- |
| `apps/web` · `packages/ui` | TanStack Start / React workbench and shared StyleX components |
| `packages/protocol` · `packages/sdk` | Zod contracts, typed API client and SSE consumption |
| `packages/server` · `server.ts` | Hono routes, authentication, storage, Cohub adapters and Bun entry point |
| `packages/cobo-cli` | Sandbox CLI, Mod packaging and hook callbacks |
