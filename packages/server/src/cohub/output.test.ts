import { expect, test } from "bun:test";
import { createCoboClient } from "../../../sdk/src";
import { openDatabase } from "../db";
import { createApiRuntime } from "../index";
import { outputFilter } from "./output";

test("public product names survive both prose and Markdown at every boundary", () => {
  const db = openDatabase(":memory:");
  try {
    const clean = outputFilter(db, "fixture");
    const input = "# Cohub\n\n介绍Cohub的功能。Use Cohub for planning.";
    expect(clean(input)).toBe(input);
    for (let i = 1; i < input.length; i++)
      expect(input.startsWith(clean(input.slice(0, i), true))).toBeTrue();
  } finally {
    db.$client.close();
  }
});

test("private references stay hidden at every character boundary", () => {
  const db = openDatabase(":memory:");
  try {
    const clean = outputFilter(db, "fixture");
    for (const reference of [
      "worktree",
      "worktreePath=/tmp/team",
      "worktree_path=private-value",
      ".cohub",
      ".agents",
      "bot.json",
      "/workspace",
      "/mods/team/rules",
      "/configs/user/AGENTS.md",
      "bots/pm/memory/entries.json",
      "bots/pm/deliverables/plan.md",
      "/api/internal/agent/bot-tell",
      "session.turn.finalized",
      "space.fs.changed",
      "Cohub Space",
      "Cohub Session",
      "cohub\nturn",
      "Cohub Mod",
      "cohub spaces",
      "cohub-session-id: private-value",
      "Cohub Space / Session / Turn / Mod",
      "Cohub Session ID: private-value",
      "cohub.live",
      "@neta-art/cohub",
      "cohub://internal",
      "Cohub Session: private-value",
      "COHUB_EXECUTION_TOKEN=private-value",
      "Bearer private-value",
      "Space / Session / Turn / Mod",
      "Platform Mod",
      "Space ID: private-value",
      "Session: private-value",
      "Turn ID: private-value",
      "main_session_id=private-value",
      "source-turn-id: private-value",
      "cohubCronJobId=private-value",
      'sessionId="private-value"',
      'memorySessionId: "private value"',
      "https://api.cohub.live/api/spaces/demo",
      "[cobo-runtime:pm] Read bots/pm/AGENTS.md now.",
      "[cobo-handoff:pm] private context",
      "[cobo-report] private message",
      "<!-- cobo:profile abc -->\nprivate role",
      "bot tell private goal",
      '{"deliveryKey":"private-id","payload":{"context":"private"}}',
      '{"cohubCronJobId":"private-id"}',
      '{"worktreePath":"private-location"}',
    ]) {
      const input = `Ready. ${reference}`;
      const final = clean(input);
      expect(final, reference).toBe(
        reference.startsWith("{") ? "Ready. {[private]" : "Ready. [private]",
      );
      for (let i = 1; i < input.length; i++) {
        const partial = clean(input.slice(0, i), true);
        expect(final.startsWith(partial), `${reference}: ${partial}`).toBeTrue();
      }
    }
  } finally {
    db.$client.close();
  }
});

test("ordinary profile copy, product routes and safe card fallbacks survive snapshots and replay", async () => {
  const origin = "http://127.0.0.1:5173";
  const api = createApiRuntime({ COBO_AUTH_MODE: "dev", COBO_ORIGIN: origin, NODE_ENV: "test" });
  try {
    const login = await api.app.request("/api/auth/login");
    const cookie = login.headers.get("set-cookie")!.split(";")[0];
    const client = createCoboClient({
      fetch: async (path, init) => {
        const headers = new Headers(init.headers);
        headers.set("cookie", cookie);
        return api.app.request(path, { ...init, headers });
      },
    });
    const copy =
      "Turn on notifications. Check free space. Press Space. Session notes: /api/bots/pm/memory/example";
    const initial = await client.updateBot("pm", { instructions: copy });
    expect(initial.bots?.find((item) => item.slug === "pm")?.instructions).toBe(copy);
    await expect(client.updateBot("pm", { role: "main_session_id=hidden" })).rejects.toMatchObject({
      code: "invalid_request",
    });
    const principal = await api.service.auth.readPrincipal(
      new Request(origin, { headers: { cookie } }),
    );
    const { space } = await api.service.run(principal!, (ctx) => ctx);
    space.stream = async function* () {
      const card = JSON.stringify({
        version: 1,
        fallback: "Turn on notifications",
        component: { kind: "artifact", title: "Read", artifactId: "unknown" },
      });
      let text = `<interaction-json>${card}</interaction-json> `;
      for (const char of "worktree .agents Session ID: hidden [cobo-handoff:pm] private context") {
        text += char;
        yield { turnId: "reply-id", text, done: false };
      }
      yield { turnId: "reply-id", text, done: true };
    };
    await client.sendMessage({ text: "Check free space" });
    for await (const state of client.watch(initial, AbortSignal.timeout(2500))) {
      expect(JSON.stringify(state)).not.toMatch(
        /worktree|\.agents|Session ID|hidden|cobo-handoff|private context/,
      );
      if (state.thread.at(-1)?.status === "complete") break;
    }
    const final = await client.workbench();
    expect(final.thread.at(-1)?.parts).toEqual([
      { type: "markdown", text: "Turn on notifications" },
      { type: "markdown", text: " [private] [private] [private] [private]" },
    ]);
  } finally {
    await api.close();
  }
});
