import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { createServer, get, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { expect, test, type Page } from "@playwright/test";
import type { AvatarSlot, BotProfile, WorkbenchSnapshot } from "../../packages/protocol/src";
import { agentTest } from "../parity";
import { watchPlayback } from "./frames";

const files = {
  still: ["ready.png", "image/png"],
  idle: ["ponder.png", "image/png"],
  thinking: ["peek.gif", "image/gif"],
  working: ["orbit.webm", "video/webm"],
  waiting: ["../../packages/server/test/avatar-media/loop.mp4", "video/mp4"],
  error: ["ponder.png", "image/png"],
} as const;

async function fixture(driver: Page, snapshot: WorkbenchSnapshot) {
  const origin = new URL(driver.url()).origin;
  const owner = snapshot.viewer.id;
  const bot = snapshot.bots!.find((member) => member.slug === "cos")!;
  async function change(slot?: AvatarSlot, source?: AvatarSlot) {
    const url = `${origin}/api/bots/cos/avatar${slot ? `/${slot}` : ""}`;
    const headers = { origin, "x-cobo-avatar-owner": owner };
    const response = source
      ? await driver.request.put(url, {
          headers: { ...headers, "content-type": files[source][1] },
          data: await readFile(join(import.meta.dirname, files[source][0])),
        })
      : await driver.request.delete(url, { headers });
    await expect(response).toBeOK();
    const state: WorkbenchSnapshot = await response.json();
    bot.appearance = state.bots!.find((member) => member.slug === "cos")!.appearance;
  }
  const ids = {} as Record<AvatarSlot, string>;
  for (const slot of Object.keys(files) as AvatarSlot[]) {
    await change(slot, slot);
    ids[slot] = bot.appearance![slot]!.id;
  }

  // Keep the browser on one origin. Forward native Range requests and split real responses,
  // which route.fulfill cannot do. Only the timing and the snapshot stream are scripted.
  const holds = new Map<string, Promise<"send" | "interrupt">>();
  let stream: ServerResponse;
  const server = createServer((req, res) => {
    const path = req.url!;
    if (path === "/api/workbench") {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(snapshot));
      return;
    }
    if (path === "/api/events") {
      stream = res;
      res.writeHead(200, { "Content-Type": "text/event-stream" }).write(": connected\n\n");
      return;
    }
    const headers = req.headers.range ? { range: req.headers.range } : {};
    get(origin + path, { headers }, async (upstream) => {
      res.writeHead(upstream.statusCode!, upstream.headers);
      const held = holds.get(path);
      if (!held) return upstream.pipe(res);
      const bytes = await buffer(upstream);
      const split = req.headers.range ? 1024 : 32;
      res.write(bytes.subarray(0, split));
      if ((await held) === "interrupt") res.destroy();
      else if (!res.destroyed) res.end(bytes.subarray(split));
    }).on("error", () => res.destroy());
  });
  const page = await driver.context().newPage();
  const cdp = await page.context().newCDPSession(page);
  // Disable Chromium's memory cache so node recreation cannot hide duplicate downloads.
  await page.route("**/api/avatars/*", (route) => route.continue());
  await page.addInitScript(watchPlayback);
  const requests: { id: string; type: string; range?: string }[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith("/api/avatars/"))
      requests.push({
        id: url.pathname.split("/").at(-1)!,
        type: request.resourceType(),
        range: request.headers().range,
      });
  });
  return {
    page,
    cdp,
    ids,
    requests,
    bot,
    change,
    preferences: snapshot.viewer.preferences,
    async open() {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      await Promise.all([page.waitForResponse(`${url}/api/events`), page.goto(url)]);
    },
    push(status: BotProfile["status"]) {
      bot.status = status;
      const event = { type: "snapshot", snapshot };
      stream.write(`id: ${++snapshot.cursor}\ndata: ${JSON.stringify(event)}\n\n`);
    },
    hold(id: string) {
      const gate = Promise.withResolvers<"send" | "interrupt">();
      const key = `/api/avatars/${id}`;
      holds.set(key, gate.promise);
      return (outcome: "send" | "interrupt" = "send") => {
        holds.delete(key);
        gate.resolve(outcome);
      };
    },
    async close() {
      try {
        await writeFile(test.info().outputPath("requests.json"), JSON.stringify({ ids, requests }));
        expect(await page.pageErrors()).toEqual([]);
      } finally {
        server.close();
        server.closeAllConnections();
        await page.close();
      }
    },
  };
}

export function portraitTest(
  title: string,
  check: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>,
) {
  agentTest(title, [{ task: "核对日程", answer: "已核对。" }], async (agent) => {
    const f = await fixture(agent.page, await agent.settled(await agent.send("核对日程")));
    try {
      await f.open();
      await check(f);
    } finally {
      await f.close();
    }
  });
}
