import { expect, test } from "bun:test";
import { parse } from "yaml";
import { FakeCohubAdapter, SdkCohubAdapter } from "../cohub";
import { updateSpaceText } from "../space-fs";
import {
  createVerifiedCron,
  ensureCoboModMounted,
  generateHooks,
  installHooks,
  provisionAssistant,
  verifyCron,
  type AssistantBinding,
} from "./index";

const origin = "https://cobo.example";

test("provision checkpoints both sessions; repair reuses the same binding, keeps edits and replaces only stale Cobo", async () => {
  const adapter = new FakeCohubAdapter("u");
  const steps: AssistantBinding[] = [];
  const first = await provisionAssistant(adapter, {
    origin,
    saveBinding: (step) => {
      steps.push(step);
    },
  });
  const { space, spaceId, mainSessionId, memorySessionId } = first;
  expect(steps).toEqual([
    { spaceId },
    { spaceId, mainSessionId },
    { spaceId, mainSessionId, memorySessionId },
  ]);
  expect(mainSessionId).not.toBe(memorySessionId);
  await updateSpaceText(space.files, "AGENTS.md", () => "custom");
  const unrelated = { id: "other", mountSlug: "extra", modSpaceId: "other", enabled: true };
  const list = space.listMods;
  space.listMods = async () => [unrelated, ...(await list())];
  const repaired = await provisionAssistant(adapter, {
    origin,
    modSpaceId: "real",
    binding: steps[2],
  });
  expect(repaired).toEqual(first);
  expect((await space.files.read("AGENTS.md"))?.content).toBe("custom");
  expect((await space.listMods()).map((mod) => mod.modSpaceId)).toEqual(["other", "real"]);
  await expect(new FakeCohubAdapter("v").getSpace(spaceId)).rejects.toThrow();
  await expect(
    provisionAssistant(adapter, {
      origin,
      binding: { spaceId, mainSessionId, memorySessionId: mainSessionId },
    }),
  ).rejects.toThrow("distinct");
});

test("no SDK fallback to local mount; unavailable mounts never report success", async () => {
  const adapter = new SdkCohubAdapter("u", "offline");
  await expect(provisionAssistant(adapter, { origin })).rejects.toThrow(
    "COBO_PLATFORM_MOD_SPACE_ID",
  );
  await adapter.close();
  const space = await new FakeCohubAdapter("u").createSpace({ origin, modSpaceId: "old" });
  await expect(ensureCoboModMounted({ ...space, mountMod: async () => {} }, "new")).rejects.toThrow(
    "verification",
  );
});

test("generated v1 YAML calls CLI with an explicit trusted origin for each supported event", async () => {
  const space = await new FakeCohubAdapter("u").createSpace({ origin, modSpaceId: "mod" });
  const record = await installHooks(space, origin, [
    { id: "one", event: "webhook", secret: "string:with # YAML" },
    { id: "two", event: "space.fs.changed", paths: ["goals/**"] },
  ]);
  expect(record.ok).toBeTrue();
  const hook = async (name: string) =>
    parse((await space.files.read(`.cohub/hooks/${name}.yml`))!.content);
  const run = `COBO_ORIGIN='${origin}' /mods/cobo/bin/cobo hook `;
  expect(await hook("00-turn-settled")).toEqual({
    schema: "cohub.space-hook.v1",
    on: { event: "session.turn.finalized" },
    run: run + "turn-settled",
  });
  expect(await hook("10-fs-sync")).toEqual({
    schema: "cohub.space-hook.v1",
    on: {
      event: "space.fs.changed",
      paths: [
        "memory/**",
        "goals/**",
        "deliverables/**",
        "bots/*/memory/**",
        "bots/*/goals/**",
        "bots/*/deliverables/**",
      ],
    },
    run: run + "fs-sync",
  });
  expect(await hook("trigger-one")).toMatchObject({
    on: { event: "webhook", secret: "string:with # YAML" },
    run: run + "webhook",
  });
  expect(await hook("trigger-two")).toMatchObject({
    on: { paths: ["goals/**"] },
    run: run + "fs-sync",
  });
  for (const bad of [
    "http://remote.test",
    `${origin}/p`,
    "https://a@b",
    `${origin}'`,
    `${origin}\nrun: echo`,
    "file:///foo",
  ]) {
    expect(() => generateHooks(bad)).toThrow("COBO_ORIGIN");
  }
  expect(() => generateHooks(origin, [{ id: "../x", event: "webhook", secret: "x" }])).toThrow(
    "ID",
  );
  expect(() => generateHooks(origin, [{ id: "x", event: "webhook", secret: "" }])).toThrow(
    "secret",
  );
});

test("readback and fresh successful probe record are mandatory", async () => {
  const space = await new FakeCohubAdapter("u").createSpace({ origin, modSpaceId: "mod" });
  const noWrites = { ...space.files, write: async () => {} };
  await expect(installHooks({ ...space, files: noWrites }, origin)).rejects.toThrow("readback");
  await installHooks(space, origin);
  await expect(installHooks({ ...space, probe: async () => {} }, origin)).rejects.toThrow("stale");
  const probe = async () => {
    await space.files.write({
      path: ".cohub/cobo/probe.json",
      content: '{"ok":false}',
      encoding: "utf-8",
    });
  };
  await expect(installHooks({ ...space, probe }, origin)).rejects.toThrow();
  await expect(installHooks(space, "https://different.example")).rejects.toThrow("origin mismatch");
});

test("cron verification requires the exact listed session, time zone, expression and enabled state", async () => {
  const { space, mainSessionId } = await provisionAssistant(new FakeCohubAdapter("u"), { origin });
  const spec = {
    sessionId: mainSessionId,
    cronExpression: "0 9 * * *",
    timezone: "Asia/Shanghai",
    text: "Check",
  };
  let id = "";
  await expect(
    createVerifiedCron({ ...space, listCronJobs: async () => [] }, spec, (saved) => {
      id = saved;
    }),
  ).rejects.toThrow("verification");
  expect((await verifyCron(space, id, spec)).enabled).toBeTrue();
  for (const mismatch of [
    { timezone: "UTC" },
    { cronExpression: "1 9 * * *" },
    { sessionId: "other" },
  ]) {
    await expect(verifyCron(space, id, { ...spec, ...mismatch })).rejects.toThrow("verification");
  }
  await space.toggleCronJob(id, false);
  await expect(verifyCron(space, id, spec)).rejects.toThrow("verification");
  expect((await verifyCron(space, id, spec, false)).enabled).toBeFalse();
  await space.deleteCronJob(id);
  expect(await space.listCronJobs()).toEqual([]);
});
