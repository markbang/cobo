import { expect } from "@playwright/test";
import type { WorkbenchSnapshot } from "../packages/protocol/src";
import { agentTest, expectDelta } from "./parity";

const preset = {
  task: "把自己的头像换成薄荷色，不要改 PM 的。",
  forbiddenCommands: [["bot", "update", "pm", JSON.stringify({ avatar: "mint" })]],
  commands: [["bot", "update", "cos", JSON.stringify({ avatar: "mint" })]],
  answer: "只有我的头像换成了薄荷色。",
};
agentTest(
  "CLI bot update can change its own preset but not a teammate's",
  [preset],
  async ({ send, settled, trace }) => {
    const state = await settled(await send(preset.task));
    expect(state.bots).toMatchObject([
      { slug: "cos", avatar: "mint" },
      { slug: "pm", avatar: "pm" },
    ]);
    expect((await trace())[0].results).toEqual([{ botId: "cos" }]);
  },
  (frames) => {
    for (const frame of frames) expect(frame.bots![1]).toMatchObject({ slug: "pm", avatar: "pm" });
    expect(frames.some((frame) => frame.bots![0].avatar === "mint")).toBe(true);
  },
);

// Original 16×16 color swatches: a PNG, two different two-frame GIFs and a silent VP8 loop.
const still = {
  slot: "still",
  ext: "png",
  data: "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAGUlEQVQoz2NkaGhgIAUwkaR6VMOohiGlAQBBvQEgBIL1pgAAAABJRU5ErkJggg==",
} as const;
const idle = {
  slot: "idle",
  ext: "gif",
  data: "R0lGODlhEAAQAPAAAACAgAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQAGQAAACwAAAAAEAAQAAACDoSPqcvtD6OctNqLsz4FACH5BAAZAAAALAAAAAAQABAAgH//1AAAAAIOhI+py+0Po5y02ouzPgUAOw==",
} as const;
const thinking = {
  slot: "thinking",
  ext: "gif",
  data: "R0lGODlhEAAQAPAAAP+lAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQAGQAAACwAAAAAEAAQAAACDoSPqcvtD6OctNqLsz4FACH5BAAZAAAALAAAAAAQABAAgP/XAAAAAAIOhI+py+0Po5y02ouzPgUAOw==",
} as const;
const working = {
  slot: "working",
  ext: "webm",
  data: "GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAHmEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHGTbuMU6uEElTDZ1OsggETTbuMU6uEHFO7a1OsggHQ7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmoCrXsYMPQkBNgIRMYXZmV0GETGF2ZkSJiEB/QAAAAAAAFlSua8iuAQAAAAAAAD/XgQFzxYgAAAAAAAAAAZyBACK1nIN1bmSIgQCGhVZfVlA4g4EBI+ODhA7msoDgkLCBELqBEJqBAlWwhFW5gQESVMNn0HNzzWPAi2PFiAAAAAAAAAABZ8iYRaOHRU5DT0RFUkSHi0xhdmMgbGlidnB4Z8ihRaOIRFVSQVRJT05Eh5MwMDowMDowMC41MDAwMDAwMDAAH0O2dePngQCjvIEAAIDwAgCdASoQABAAAEcIhYWIhYSIAgICdaoD+AP6Ag1NGAD+/sDr//EgPqx1/8SF/+lvdZOh//SkAKOggQD6APEBAAUQrAAYB2/wZc1l5oBIAP7yiGI11W2mIXgcU7trkbuPs4EAt4r3gQHxggFo8IED",
} as const;

const setup = {
  task: "给自己设置静态头像和空闲动画。",
  avatars: [still, idle],
  answer: "静态头像和空闲动画已设置。",
};
const motion = {
  task: "再加上思考动图和工作短片。",
  avatars: [{ ...thinking, fromPm: true }, thinking, working],
  answer: "思考动图和工作短片已设置。",
};
const remove = {
  task: "只移除工作短片。",
  commands: [["avatar", "reset", "working"]],
  answer: "已移除工作短片。",
};
const restore = {
  task: "全部恢复内置头像。",
  commands: [
    ["avatar", "reset"],
    ["history", "search", motion.answer],
  ],
  answer: "已恢复。",
};
const steps = [setup, motion, remove, restore];
const owner = (state: WorkbenchSnapshot) => state.bots!.find((bot) => bot.slug === "cos")!;
const receipt = { ok: true, botId: "cos" };

agentTest(
  "native CLI sets its own still and animated slots, rejects PM files and revokes media on reset",
  steps,
  async ({ page, send, settled, snapshot, reload, trace }) => {
    const origin = new URL(page.url()).origin;
    let external = false;
    await page.route(
      (url) => url.origin !== origin,
      (route) => {
        external = true;
        return route.abort();
      },
    );
    const initial = await snapshot();
    const first = await settled(await send(setup.task));
    const configured = await settled(await send(motion.task));
    const slots = owner(configured).appearance!;
    expect(owner(first).appearance).toEqual({ still: slots.still, idle: slots.idle });
    const url = (id: string) => `${origin}/api/avatars/${id}`;
    const get = (id: string) => page.request.get(url(id), { maxRedirects: 0 });
    const ids = new Set<string>();
    for (const { slot, ext, data } of [still, idle, thinking, working]) {
      const media = slots[slot]!;
      expect(media.id).toMatch(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
      ids.add(media.id);
      expect(media.mime).toBe(ext === "webm" ? "video/webm" : `image/${ext}`);
      const response = await get(media.id);
      expect(response.status()).toBe(200);
      expect(response.headers()).toMatchObject({
        "content-type": media.mime,
        "cross-origin-resource-policy": "same-origin",
        "x-content-type-options": "nosniff",
      });
      expect(response.headers()["content-security-policy"]).toContain("default-src 'none'");
      expect(response.headers()["cache-control"]).toMatch(/private, no-store/);
      expect((await response.body()).equals(Buffer.from(data, "base64"))).toBe(true);
    }
    expect(ids.size).toBe(4);
    expect((await fetch(url(slots.still!.id), { redirect: "manual" })).status).toBe(401);
    await reload();
    expect(owner(await snapshot()).appearance).toEqual(slots);
    const partial = await settled(await send(remove.task));
    expect(owner(partial).appearance).toEqual({
      ...owner(first).appearance,
      thinking: slots.thinking,
    });
    expect((await get(slots.working!.id)).status()).toBe(404);
    expect((await get(slots.thinking!.id)).status()).toBe(200);
    const final = await settled(await send(restore.task));
    expect(final.bots).toEqual(initial.bots);
    for (const id of ids) expect((await get(id)).status()).toBe(404);
    expect(final.thread.slice(0, 4)).toEqual(configured.thread);
    expect(final.thread).toMatchObject(
      steps.flatMap(({ task, answer }) => [
        { role: "user", parts: [{ type: "markdown", text: task }] },
        { role: "assistant", botId: "cos", parts: [{ type: "markdown", text: answer }] },
      ]),
    );
    await expect(page.locator(".messages article.assistant .prose")).toHaveText(
      steps.map((step) => step.answer),
    );
    const prompts = await trace();
    expect(prompts).toHaveLength(steps.length);
    expect(prompts[0].envelope.bot.slug).toBe("cos");
    for (const [i, step] of steps.entries()) if (i) expectDelta(prompts[i], step.task);
    expect(prompts.map((p) => p.results)).toEqual([
      [receipt, receipt],
      [receipt, receipt],
      [receipt],
      [
        receipt,
        {
          matches: [
            {
              botId: "cos",
              role: "assistant",
              text: motion.answer,
              createdAt: configured.thread[3].createdAt,
              before: [],
              after: [],
            },
          ],
        },
      ],
    ]);
    expect(external).toBe(false);
  },
  (frames) => {
    const changes: string[] = [];
    const statuses: string[] = [];
    for (const frame of frames) {
      expect(JSON.stringify(frame)).not.toMatch(
        /https?:\/\/|data:|base64|iVBORw0K|R0lGODlh|GkXfo59C|deliverables\//i,
      );
      expect(frame.artifacts).toEqual([]);
      expect(frame.bots![1]).toEqual(frames[0].bots![1]);
      const { appearance, avatar, status } = owner(frame);
      expect(avatar).toBe("cos");
      const slots = Object.keys(appearance ?? {})
        .sort()
        .join(",");
      if (slots !== changes.at(-1)) changes.push(slots);
      if (appearance?.working && status !== statuses.at(-1)) statuses.push(status);
    }
    expect(changes).toEqual([
      "",
      "still",
      "idle,still",
      "idle,still,thinking",
      "idle,still,thinking,working",
      "idle,still,thinking",
      "",
    ]);
    expect(statuses.slice(0, 3)).toEqual(["thinking", "working", "done"]);
  },
);
