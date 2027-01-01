import { expect, test } from "bun:test";
import { createCoboClient } from "../../../sdk/src";
import { assistants, messages, openDatabase, users } from "../db";
import { createApiRuntime } from "../index";
import { agentText } from "./inline";
import { outputFilter } from "./output";

test("public product names survive both prose and Markdown at every boundary", () => {
  const db = openDatabase(":memory:");
  try {
    const clean = outputFilter(db, "fixture");
    const input = "# Cohub\n\n介绍Cohub的功能。Use Cohub for planning. The Cohub app and Cobo app.";
    expect(clean(input)).toBe(input);
    for (let i = 1; i < input.length; i++)
      expect(input.startsWith(clean(input.slice(0, i), true))).toBeTrue();
  } finally {
    db.$client.close();
  }
});

test("public memory IDs bypass only generic UUID masking, never known workspace bindings", () => {
  const db = openDatabase(":memory:");
  try {
    const userId = "alice";
    db.insert(users)
      .values({ id: userId, displayName: "Alice", logtoSub: "alice", cohubUserId: "actor" })
      .run();
    const cohubSpaceId = crypto.randomUUID(),
      mainSessionId = crypto.randomUUID(),
      memorySessionId = crypto.randomUUID(),
      cohubTurnId = crypto.randomUUID();
    db.insert(assistants).values({ userId, cohubSpaceId, mainSessionId, memorySessionId }).run();
    db.insert(messages)
      .values({
        id: "reply",
        userId,
        cohubTurnId,
        itemJson: { id: "reply", role: "assistant", status: "complete", parts: [], createdAt: 1 },
      })
      .run();
    const clean = outputFilter(db, userId);
    const productId = crypto.randomUUID();
    expect(clean(productId, "product-id")).toBe(productId);
    expect(clean(productId)).toBe("[private]");
    for (const id of [cohubSpaceId, mainSessionId, memorySessionId, cohubTurnId]) {
      expect(clean(id, "product-id")).toBe("[private]");
      const link = `Look: [ref](https://example.org/?id=${id})`;
      for (let i = 1; i <= link.length; i++)
        expect(clean(link.slice(0, i), true)).not.toContain(id);
      expect(clean(link)).not.toContain(id);
    }
    const data = JSON.stringify({
      shared: ["Books"],
      personal: ["Music"],
      instructions: "Review",
      bot: "PM",
    });
    expect(clean(data)).toBe(data);
  } finally {
    db.$client.close();
  }
});

test("UUIDs survive only inside external HTTP links, including encoded paths, queries and fragments", () => {
  const db = openDatabase(":memory:");
  try {
    const clean = outputFilter(db, "fixture");
    const id = crypto.randomUUID();
    for (const url of [
      `https://example.org/r/${id}?tab=doc#files`,
      `http://docs.example.org/search?q=${id}&lang=zh`,
      `HTTPS://example.org:8443/hello%20world/#${id}`,
      `https://example.org/#/r/${id}`,
    ]) {
      const input = `查看[说明](${url}) 或 ${url}。`;
      expect(clean(input)).toBe(input);
      expect(clean(`${input} ${id}`)).toBe(`${input} [private]`);
      for (let i = 1; i <= input.length; i++)
        expect(input.startsWith(clean(input.slice(0, i), true))).toBeTrue();
    }
    for (const input of [
      `/${id}`,
      `ftp://example.org/${id}`,
      `thinghttps://example.org/${id}`,
      `https:///${id}`,
      `http://127.0.0.1/${id}`,
      `http://localhost:8080/${id}`,
      `https://edge.cohub.live/${id}`,
      `https://example.org/api/internal/cli/${id}`,
      `https://bad:port/${id}`,
      `https://example.org/?token=${id}`,
      `javascript:https://example.org/${id}`,
      `[${id}](https://example.org/)`,
      `[details](https://example.org/)${id}`,
    ])
      expect(clean(input), input).not.toContain(id);
  } finally {
    db.$client.close();
  }
});

test("agent frames expose prose but never envelope fragments or unverified receipts", () => {
  const db = openDatabase(":memory:");
  try {
    const clean = outputFilter(db, "fixture");
    const frame = (text: string, task = "") => agentText(clean(text, true), true, task);
    for (const [prose, task] of [
      ["已写入记忆，下次会用中文。", "记住我喜欢中文。"],
      ["文件里有三行，已核对。"],
      ["文件已生成是什么意思？"],
      ["已保存你的偏好。", "保存我的偏好：用中文。"],
      ["The document is not ready yet. "],
    ]) {
      expect(frame(prose, task)).toBe(prose);
      expect(frame(prose + "还需确认。", task)).toBe(prose + "还需确认。");
    }
    const nonce = crypto.randomUUID();
    const memory = { shared: ["PRIVATE"], personal: ["PRIVATE"] };
    const envelope = JSON.stringify({
      bot: { slug: "pm", instructions: "PRIVATE" },
      task: "PRIVATE",
      outputDir: `bots/pm/deliverables/${nonce}`,
      memory,
    });
    for (const ref of [
      envelope,
      JSON.stringify(envelope),
      JSON.stringify({ memory }),
      "Memory pass: PRIVATE",
      `outputDir=bots/pm/deliverables/${nonce}`,
      nonce,
      "[answer]",
      "[file]",
      "已交付，请查收。",
      "已写入 plan.md",
      "已生成 文件。",
      "文件已生成。",
      "File created!",
      "I saved the file.",
    ]) {
      for (let i = 1; i <= ref.length; i++) {
        const partial = frame(`先确认。${ref.slice(0, i)}`);
        expect(partial, ref).not.toMatch(
          /PRIVATE|outputDir|instructions|personal|shared|Memory pass|\[answer|\[file|已交付|已写入|已生成|文件已生成|File created|saved the file|\{|bots\//i,
        );
        expect(partial).not.toContain(nonce);
      }
    }
    for (const source of [
      envelope,
      JSON.stringify(envelope),
      JSON.stringify({ memory }),
      nonce,
      "Memory pass: PRIVATE",
    ]) {
      expect(clean(source)).not.toMatch(
        /PRIVATE|outputDir|instructions|personal|shared|Memory pass/,
      );
      expect(clean(source)).not.toContain(nonce);
    }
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
      "cohub publish",
      "cohub apps",
      "Cohub CLI",
      "Cobo 空间",
      "cobo artifact",
      "cobo say",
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
