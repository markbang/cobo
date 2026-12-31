# Cobo

[简体中文](./README.zh-CN.md)

Cobo gives each user one personal assistant. The M0 workbench brings streaming replies, decision cards, notifications, recurring tasks (Loops) and editable memory into one conversation. The browser uses only Cobo’s same-origin `/api/*`; the server handles Cohub access.

**Status:** M0 has a local demo. Live Logto and Cohub integration, platform Mod rollout and production release are still pending.

## Run locally without credentials

Use Bun ≥ 1.5.0 and Node.js 24. Run commands from the repository root. The CLI tests also need a Unix environment with `sh`, `bash` and `flock`.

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

## Configure a live integration

### Logto and platform Mod

Choose a bare HTTPS `COBO_ORIGIN` reachable by both browsers and sandboxes. Register `${COBO_ORIGIN}/api/auth/callback` as the redirect URI of a Logto Traditional Web app at `https://auth.neta.art/`. Cobo requests `openid offline_access profile email` and the `https://api.talesofai` resource. Its access token must include `talesofai_uuid`.

Replace the example origin below with that same `COBO_ORIGIN`. The build pins it, so rebuild if the origin changes. Use a fresh, empty staging directory:

```sh
stage=$(mktemp -d)
COBO_ORIGIN=https://cobo.example.org bun packages/cobo-cli/build-mod.ts "$stage"
```

Copy the **contents** of `$stage` to the root of a mountable Cohub Mod Space, including `.cohub/setup.sh` and executable permissions. Set `COBO_PLATFORM_MOD_SPACE_ID` on the server to that Space’s ID. The sandbox needs Node.js 24, `sh`, `flock` and `sha256sum`.

### Single-process server

Set `COBO_AUTH_MODE=logto` (default) and inject `LOGTO_APP_ID`, `LOGTO_APP_SECRET`, a stable random `LOGTO_COOKIE_SECRET` (at least 32 characters) and the platform’s matching `COHUB_EXECUTION_SIGNING_KEY` on the server only. `COHUB_BASE_URL` optionally overrides the SDK endpoint.

The platform supplies short-lived `COHUB_EXECUTION_TOKEN` grants to the CLI and hooks for `POST /api/internal/agent/*`. Do not package secrets in the Mod.

Set `COBO_DB_PATH` to a file in an existing writable, persistent local directory (default file: `cobo.sqlite`). Run `bun run build` then `bun run start`. One Bun process serves the API, SSR and assets on `0.0.0.0:$PORT` (default `3000`). Terminate HTTPS at the proxy and disable buffering for `/api/events` (SSE).

On first use, check that provisioning mounts the Mod at `/mods/cobo`, reads back the turn and file-change hooks under `.cohub/hooks/` and runs `/mods/cobo/bin/cobo probe`. Expect a fresh `.cohub/cobo/probe.json` with `ok: true`, the configured origin and a new `checkedAt`. This checks installation, not delivery: verify a real callback separately.

## Data and workspace layout

- **SQLite** (Drizzle on `bun:sqlite`) migrates at startup. Persist the directory, including WAL sidecars. It holds AES-GCM-encrypted Logto sessions, users, assistant bindings, messages, decisions, notifications, Loops, artifact references and callback deduplication records. The browser gets only an HttpOnly session ID cookie.
- **SpaceFS** owns `AGENTS.md`, `memory/`, `goals/` and `deliverables/`. The server checks file versions and retries conflicts; the sandbox CLI uses `flock` and atomic replacement.

| Path | Responsibility |
| --- | --- |
| `apps/web` · `packages/ui` | TanStack Start / React workbench and shared StyleX components |
| `packages/protocol` · `packages/sdk` | Zod contracts, typed API client and SSE consumption |
| `packages/server` · `server.ts` | Hono routes, authentication, storage, Cohub adapters and Bun entry point |
| `packages/cobo-cli` | Sandbox CLI, Mod packaging and hook callbacks |
