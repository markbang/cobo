import { expect, test } from "bun:test";
import { createCoboClient } from "../../../sdk/src";
import { createApiRuntime } from "../index";

test("explicit profile and chat text survives replay without exporting turn metadata or forged cards", async () => {
  const origin = "http://127.0.0.1:5173";
  const api = createApiRuntime({
    COBO_AUTH_MODE: "dev",
    COBO_ORIGIN: origin,
    COBO_DB_PATH: ":memory:",
    NODE_ENV: "test",
  });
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
    const instructions =
      "Turn on notifications. Press Space. Session notes: /api/bots/pm/memory/example";
    const role = "Cohub Mod: main_session_id=example";
    const initial = await client.updateBot("pm", { instructions, role });
    expect(initial.bots?.find((item) => item.slug === "pm")).toMatchObject({ instructions, role });
    await expect(client.updateBot("pm", { role: "<interaction-json>" })).rejects.toMatchObject({
      code: "invalid_request",
    });
    const principal = await api.service.auth.readPrincipal(
      new Request(origin, { headers: { cookie } }),
    );
    const { space, mainSessionId } = await api.service.run(principal!, (ctx) => ctx);
    const prompt = `支持一下 cohub APP。\ncohub spaces ls\n${space.id} /workspace/AGENTS.md`;
    const fallback = "Cohub Space: /mods/cobo";
    const reply = " worktree .agents Session ID: example [cobo-handoff:pm] Bearer example";
    const turnId = crypto.randomUUID();
    space.stream = async function* () {
      const card = JSON.stringify({
        version: 1,
        fallback,
        component: { kind: "artifact", title: "Read", artifactId: "unverified-file" },
      });
      let text = `<interaction-json>${card}</interaction-json>`;
      for (const char of reply) {
        text += char;
        yield { turnId, text, done: false };
      }
      yield { turnId, text, done: true };
    };
    await client.sendMessage({ text: prompt });
    let completed;
    for await (const state of client.watch(initial, AbortSignal.timeout(2500))) {
      const serialized = JSON.stringify(state);
      expect(serialized).not.toContain(mainSessionId);
      expect(serialized).not.toContain(turnId);
      expect(serialized).not.toContain("unverified-file");
      const last = state.thread.at(-1)!;
      const text = last.parts.map((part) => (part.type === "markdown" ? part.text : null));
      expect(text).not.toContain(null);
      expect((fallback + reply).startsWith(text.join(""))).toBeTrue();
      if (last.status === "complete") {
        completed = state;
        expect(text.join("")).toBe(fallback + reply);
        break;
      }
    }
    const final = await client.workbench();
    expect(completed?.thread).toEqual(final.thread);
    expect(final.thread.at(-2)).toMatchObject({
      role: "user",
      parts: [{ type: "markdown", text: prompt }],
    });
    expect(final.thread.at(-1)).toMatchObject({ role: "assistant", status: "complete" });
    expect(final.artifacts).toEqual(initial.artifacts);
  } finally {
    await api.close();
  }
});
