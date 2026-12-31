import { expect, test } from "bun:test";
import { FakeCohubAdapter, type SpaceFiles } from "../cohub";
import {
  isDeliverablePath,
  memoryPath,
  readMemory,
  updateDeliverable,
  updateGoal,
  updateMemory,
} from "./index";

async function fixture() {
  return (
    await new FakeCohubAdapter("u").createSpace({ origin: "http://localhost", modSpaceId: "mod" })
  ).files;
}

const entry = { id: "style", text: "shared", updatedAt: 1 };

test("shared, CoS and specialist memory can reuse IDs without sharing contents", async () => {
  const files = await fixture();
  expect(memoryPath()).toBe("memory/entries.json");
  expect(memoryPath("cos")).toBe("bots/cos/memory/entries.json");
  expect(memoryPath("qa-1")).toBe("bots/qa-1/memory/entries.json");
  for (const scope of [undefined, "cos", "pm", "qa-1"]) {
    expect((await readMemory(files, scope))._unsafeUnwrap()).toEqual([]);
    const items = [{ ...entry, text: scope ?? "shared" }];
    expect((await updateMemory(files, () => items, scope))._unsafeUnwrap()).toEqual(items);
  }
  for (const scope of [undefined, "cos", "pm", "qa-1"]) {
    expect((await readMemory(files, scope))._unsafeUnwrap()).toEqual([
      { ...entry, text: scope ?? "shared" },
    ]);
  }
});

test("scoped memory retries on concurrent writes and rejects invalid on-disk attribution", async () => {
  const files = await fixture();
  const path = memoryPath("pm");
  await updateMemory(files, () => [], "pm");
  let attempts = 0;
  const view: SpaceFiles = {
    read: files.read,
    async write(input) {
      if (++attempts === 1) {
        await files.write({ path, content: JSON.stringify([entry]), encoding: "utf-8" });
      }
      await files.write(input);
    },
  };
  const second = { ...entry, id: "scope" };
  const result = await updateMemory(view, (items) => [...items, second], "pm");
  expect(result._unsafeUnwrap()).toEqual([entry, second]);
  expect(attempts).toBe(2);
  const content = JSON.stringify([{ ...entry, botId: "cos" }]);
  await files.write({ path, content, encoding: "utf-8" });
  expect((await readMemory(files, "pm"))._unsafeUnwrapErr().kind).toBe("invalid_data");
  expect((await updateMemory(files, () => [], "pm"))._unsafeUnwrapErr().kind).toBe("invalid_data");
  expect((await files.read(path))?.content).toBe(content);
});

test("CoS keeps legacy roots and every bot can use its own goals and deliverables", async () => {
  const files = await fixture();
  for (const [botId, prefix] of [
    ["cos", ""],
    ["cos", "bots/cos/"],
    ["pm", "bots/pm/"],
    ["qa-1", "bots/qa-1/"],
  ]) {
    const goal = `${prefix}goals/q1/scope.md`;
    const output = `${prefix}deliverables/q1/验收.csv`;
    expect(isDeliverablePath(output, botId)).toBeTrue();
    expect((await updateGoal(files, goal, () => botId, botId)).isOk()).toBeTrue();
    expect((await updateDeliverable(files, output, () => botId, botId)).isOk()).toBeTrue();
    expect((await files.read(goal))?.content).toBe(botId);
    expect((await files.read(output))?.content).toBe(botId);
  }
});

test("invalid scopes and cross-bot paths fail before I/O", async () => {
  let calls = 0;
  const files: SpaceFiles = {
    async read() {
      calls++;
      return null;
    },
    async write() {
      calls++;
    },
  };
  const denied = async (botId: string | undefined, prefix: string, tail = "a.md") => {
    const goal = `${prefix}goals/${tail}`;
    const output = `${prefix}deliverables/${tail}`;
    expect(isDeliverablePath(output, botId)).toBeFalse();
    expect((await updateGoal(files, goal, () => "", botId))._unsafeUnwrapErr().kind).toBe(
      "invalid_path",
    );
    expect((await updateDeliverable(files, output, () => "", botId))._unsafeUnwrapErr().kind).toBe(
      "invalid_path",
    );
  };
  for (const id of ["", "p", "PM", "pm/../cos", "pm-", "constructor", "system", "a".repeat(33)]) {
    expect(() => memoryPath(id)).toThrow();
    expect((await readMemory(files, id))._unsafeUnwrapErr().kind).toBe("invalid_path");
    expect((await updateMemory(files, () => [], id))._unsafeUnwrapErr().kind).toBe("invalid_path");
    await denied(id, `bots/${id}/`);
  }
  await denied(undefined, "bots/cos/");
  await denied("pm", "");
  await denied("pm", "bots/cos/");
  await denied("cos", "bots/pm/");
  await denied("pm", "bots/pm-a/");
  for (const tail of ["../x.md", ".hidden/x.md", "x//y.md", "%2e/x.md", "x.flock/y.md"]) {
    await denied("pm", "bots/pm/", tail);
  }
  expect(
    (await updateGoal(files, "bots/pm/goals/a.txt", () => "", "pm"))._unsafeUnwrapErr().kind,
  ).toBe("invalid_path");
  expect(calls).toBe(0);
});
