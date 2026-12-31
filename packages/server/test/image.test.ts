import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ImageAction, ThreadItem, WorkbenchSnapshot } from "@cobo/protocol";
import { imageOrders } from "../src/db";
import { imageFixture, png, proposal } from "./image-fixture";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});
const last = (state: WorkbenchSnapshot) => state.thread.at(-1)!;
function actions(item: ThreadItem) {
  const { quoteId, amountUsd } = item.image!;
  const origin = { messageId: item.id, botId: item.botId!, quoteId };
  return {
    generate: { ...origin, type: "image.generateOne", amountUsd: amountUsd! },
    cancel: { ...origin, type: "image.cancel" },
    estimate: { ...origin, type: "image.estimate" },
    check: { ...origin, type: "image.check" },
  } as const;
}
async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "image-test-"));
  const fixture = imageFixture(join(dir, "test.sqlite"));
  let running = await fixture.start();
  cleanup.push(async () => {
    await running.close();
    await fixture.close();
    rmSync(dir, { recursive: true });
  });
  const owner = (await running.client().workbench()).viewer.id;
  const run = async (action: ImageAction) => running.client().image(action, owner);
  async function propose() {
    const client = running.client();
    const start = await client.sendMessage({ text: "画一支蓝色铅笔", botId: "pm" }, owner);
    for await (const state of client.watch(start, AbortSignal.timeout(2000))) {
      const item = last(state);
      if (item.status !== "streaming") return item;
    }
    throw new Error("No reply");
  }
  return {
    ...running,
    owner,
    run,
    propose,
    state: fixture.state,
    restart: async () => {
      await running.close();
      running = await fixture.start();
      return running.client();
    },
  };
}

test("only an exact successful proposal in this completed Agent turn can request a quote", async () => {
  const { state, propose } = await setup();
  for (const fault of ["mismatch", "stale", "tool", "marker"]) {
    state.fault = fault;
    expect((await propose()).image, fault).toBeUndefined();
  }
  state.fault = "";
  const command = state.command;
  for (const raw of [
    command + "; echo 1",
    command.replace("{", "{\n"),
    "echo " + command,
    command.replace("propose", "propose --other"),
  ]) {
    state.command = raw;
    expect((await propose()).image).toBeUndefined();
  }
  state.command = command;
  state.proposal.prompt = "mismatched output";
  expect((await propose()).image).toBeUndefined();
  state.proposal.prompt = "/workspace/private";
  state.command = command.replace(JSON.stringify(proposal), JSON.stringify(state.proposal));
  expect((await propose()).image).toBeUndefined();
  expect(state.estimates).toBeEmpty();
  expect(state.creates).toBeEmpty();
});

test("a quote is not consent; check origin, viewer, card, bot and exact amount; cancellation is terminal", async () => {
  const { state, client, propose, run, owner, app, origin } = await setup();
  const item = await propose();
  expect(item.image).toMatchObject({ ...proposal, amountUsd: 0.033602, status: "quoted" });
  const { generate, cancel, check } = actions(item);
  const bob = client("bob");
  const other = (await bob.workbench()).viewer.id;
  await expect(client("anonymous").image(generate, owner)).rejects.toMatchObject({ status: 401 });
  await expect(bob.image(generate, other)).rejects.toMatchObject({ status: 404 });
  for (const from of ["", "https://other.invalid"])
    await expect(client("alice", from).image(generate, owner)).rejects.toMatchObject({
      status: 403,
    });
  for (const id of [undefined, other])
    await expect(client().image(generate, id)).rejects.toMatchObject({ status: 403 });
  await expect(run(check)).rejects.toThrow();
  for (const patch of [
    { amountUsd: 0 },
    { botId: "cos" },
    { messageId: "other" },
    { quoteId: crypto.randomUUID() },
  ])
    await expect(run({ ...generate, ...patch })).rejects.toThrow();
  for (const path of ["images", "interactions"]) {
    const response = await app.request(`/api/${path}`, {
      method: "POST",
      headers: { origin, "Content-Type": "application/json", "x-cobo-allow-agent": owner },
      body: JSON.stringify({ ...generate, prompt: "replace" }),
    });
    expect(response.status).toBe(400);
  }
  expect(last(await run(cancel)).image?.status).toBe("cancelled");
  await expect(run(generate)).rejects.toThrow();
  expect(state.creates).toBeEmpty();
});

test("unsupported models, missing estimates, expiry and changed prices never place an order", async () => {
  const { state, propose, run, db } = await setup();
  state.fault = "video";
  const invalid = await propose();
  expect(invalid.image?.status).toBe("unavailable");
  expect(state.estimates).toBeEmpty();
  state.fault = "";
  state.amount = null;
  const missing = last(await run(actions(invalid).estimate));
  expect(missing.image?.amountUsd).toBeNull();
  await expect(run({ ...actions(missing).generate, amountUsd: 0 })).rejects.toThrow();
  state.amount = 0;
  const free = last(await run(actions(missing).estimate));
  db.update(imageOrders)
    .set({ card: { ...free.image!, expiresAt: 1 } })
    .run();
  const expired = last(await run(actions(free).generate));
  expect(expired.image?.status).toBe("changed");
  state.amount = 0.52;
  const changed = last(await run(actions(expired).generate));
  expect(changed.image).toMatchObject({ amountUsd: 0.52, status: "changed" });
  await expect(run(actions(expired).generate)).rejects.toThrow();
  state.amount = null;
  expect(last(await run(actions(changed).generate)).image?.status).toBe("unavailable");
  expect(state.creates).toBeEmpty();
});

test("one durable claim, one standalone SDK create; restart recovers the same task and protected artifact", async () => {
  const { state, propose, run, restart } = await setup();
  const item = await propose();
  const { generate, check } = actions(item);
  const replies = await Promise.allSettled([run(generate), run(generate)]);
  expect(replies.filter((entry) => entry.status === "fulfilled")).toHaveLength(1);
  const request = {
    model: proposal.model,
    spaceId: "personal-alice",
    count: 1,
    content: [{ type: "text", text: proposal.prompt }],
  };
  expect(state.estimates).toEqual([request, request]);
  expect(state.creates).toEqual([request]);
  state.task = { status: "running" };
  expect(last(await run(check)).image?.status).toBe("pending");
  const alice = await restart();
  expect(last(await alice.workbench()).image?.status).toBe("pending");
  await expect(run(generate)).rejects.toThrow();
  for (const patch of [
    { id: "other" },
    { userUuid: "bob" },
    { spaceId: "other" },
    { taskType: "command" },
    { sessionId: "unexpected" },
    { turnId: "unexpected" },
    { payload: { data: { ...request, count: 2 } } },
    { payload: { data: { ...request, content: [{ type: "text", text: "different" }] } } },
    { result: { model: "wrong", output: state.output } },
  ]) {
    state.task = patch;
    await expect(run(check)).rejects.toThrow();
  }
  state.task = {};
  const complete = await run(check);
  expect(last(complete).image).toMatchObject({
    status: "complete",
    billing: { amountUsd: 0.01, status: "recorded" },
  });
  expect(JSON.stringify(complete)).not.toMatch(
    /personal-alice|private-|fixture-alice|"cost":|"amountUsd":999[,}]|data:image/,
  );
  const [file] = complete.artifacts;
  expect(file).toMatchObject({ mime: "image/png", botId: "pm" });
  const input = {
    type: "artifact.open",
    messageId: item.id,
    artifactId: file.id,
    blockId: `file-${file.id}`,
  } as const;
  const preview = await alice.previewArtifact(input);
  expect(preview.headers.get("x-cobo-preview")).toBe("image");
  expect(Buffer.from(await preview.arrayBuffer())).toEqual(png);
  expect(Buffer.from(await (await alice.downloadArtifact(input)).arrayBuffer())).toEqual(png);
  await expect(alice.downloadArtifact({ ...input, messageId: "other" })).rejects.toThrow();
  await expect(run(generate)).rejects.toThrow();
  expect(state.creates).toHaveLength(1);
  expect(state.writes).toBe(1);
});

test("an uncertain creation is never retried, including on SDK 401 and after restart", async () => {
  const { state, propose, run, restart } = await setup();
  for (const fault of ["lost", "multiple", "redirect"]) {
    state.fault = fault;
    const { generate } = actions(await propose());
    expect(last(await run(generate)).image?.status).toBe("unknown");
    await restart();
    await expect(run(generate)).rejects.toThrow();
  }
  expect(state.creates).toHaveLength(3);
});

test("failed and non-image tasks never create attachments or return to the purchase state", async () => {
  const { state, propose, run } = await setup();
  for (const task of [
    { status: "failed" },
    { result: { model: proposal.model, output: [{ type: "text", text: "no image" }] } },
    { result: { model: proposal.model, output: [...state.output, ...state.output] } },
  ]) {
    state.task = task;
    const { generate, check } = actions(await propose());
    await run(generate);
    const response = await run(check);
    expect(last(response).image?.status).toBe("failed");
    expect(response.artifacts).toBeEmpty();
    await expect(run(generate)).rejects.toThrow();
  }
  expect(state.creates).toHaveLength(3);
  expect(state.writes).toBe(0);
});

test("invalid output cannot attach; only retry the original import through the official upload endpoint", async () => {
  const { state, propose, run } = await setup();
  const { generate, check } = actions(await propose());
  await run(generate);
  const [valid] = state.output;
  const remote = {
    type: "image",
    source: { type: "url", url: "https://media.invalid/private-file" },
  };
  const meta = { size: png.length, mimeType: "image/png" };
  for (const output of [
    [remote],
    [{ ...remote, meta, source: { type: "url", url: "http://media.invalid/image" } }],
    [{ ...remote, meta: { ...meta, size: 13 * 1024 * 1024 } }],
    [
      {
        type: "image",
        source: { type: "base64", mediaType: "image/jpeg", data: png.toString("base64") },
      },
    ],
    [{ type: "image", source: { type: "base64", mediaType: "image/png", data: "dGV4dA==" } }],
  ]) {
    state.output = output;
    const response = await run(check);
    expect(last(response).image?.status).toBe("importFailed");
    expect(response.artifacts).toBeEmpty();
    expect(JSON.stringify(response)).not.toContain("media.invalid");
  }
  expect(state.writes).toBe(0);
  expect(state.imports).toBe(0);
  state.output = [valid];
  state.fault = "changed";
  expect(last(await run(check)).image?.status).toBe("importFailed");
  state.output = [{ ...remote, meta }];
  state.fault = "denied";
  expect(last(await run(check)).image?.status).toBe("importFailed");
  state.fault = "";
  const final = await run(check);
  expect(last(final).image?.status).toBe("complete");
  expect(final.artifacts).toHaveLength(1);
  expect(state.creates).toHaveLength(1);
  expect(state.imports).toBe(2);
});
