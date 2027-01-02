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
  const holds = new Map<string, PromiseWithResolvers<"send" | "interrupt">>();
  const proxyErrors: Error[] = [];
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
    const held = holds.get(path);
    let cancelled = false;
    function fail(error: NodeJS.ErrnoException) {
      if (cancelled && (error.code === "ECONNRESET" || error.code === "ERR_STREAM_PREMATURE_CLOSE"))
        return;
      proxyErrors.push(error);
      res.destroy();
    }
    res.on("error", fail);
    const request = get(origin + path, { headers }, (upstream) => {
      res.writeHead(upstream.statusCode!, upstream.headers);
      if (!held) return upstream.on("error", fail).pipe(res);
      void buffer(upstream)
        .then(async (bytes) => {
          if (res.destroyed) return;
          const split = req.headers.range ? 1024 : 32;
          res.write(bytes.subarray(0, split));
          if ((await held.promise) === "interrupt") res.destroy();
          else if (!res.destroyed) res.end(bytes.subarray(split));
        })
        .catch(fail);
    }).on("error", fail);
    res.once("close", () => {
      if (res.writableFinished) return;
      cancelled = true;
      request.destroy();
      if (held && holds.get(path) === held) {
        holds.delete(path);
        held.resolve("interrupt");
      }
    });
  });
  const page = await driver.context().newPage();
  const cdp = await page.context().newCDPSession(page);
  // Disable Chromium's memory cache so node recreation cannot hide duplicate downloads.
  await page.route("**/api/avatars/*", (route) => route.continue());
  await page.addInitScript(watchPlayback);
  const requests: { id: string; type: string; range?: string }[] = [];
  const failures: { id: string; error: string }[] = [];
  page.on("requestfailed", (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith("/api/avatars/"))
      failures.push({ id: path.split("/").at(-1)!, error: request.failure()!.errorText });
  });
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
    failures,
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
      if (holds.has(key)) throw new Error(`Already holding ${key}`);
      holds.set(key, gate);
      return (outcome: "send" | "interrupt" = "send") => {
        if (holds.get(key) === gate) holds.delete(key);
        gate.resolve(outcome);
      };
    },
    async close() {
      for (const held of holds.values()) held.resolve("interrupt");
      holds.clear();
      try {
        await writeFile(
          test.info().outputPath("requests.json"),
          JSON.stringify({ ids, requests, failures }),
        );
        expect(await page.pageErrors()).toEqual([]);
      } finally {
        const closed = new Promise<void>((resolve) => server.close(() => resolve()));
        server.closeAllConnections();
        await Promise.all([closed, page.close()]);
      }
      if (proxyErrors.length) throw new AggregateError(proxyErrors, "Avatar proxy failed");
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
