import { expect, test } from "bun:test";
import { HttpError } from "@neta-art/cohub";
import { FakeCohubAdapter, type SpaceFiles } from "../cohub";
import {
  readMemory,
  updateDeliverable,
  updateGoal,
  updateHook,
  updateMemory,
  updateSpaceJson,
  updateSpaceText,
} from "./index";

async function fixture() {
  return (
    await new FakeCohubAdapter("a").createSpace({ origin: "http://localhost", modSpaceId: "mod" })
  ).files;
}

const path = "goals/test.md";

test("create omits expected, no-op skips write and concurrent edits reread the current byte version", async () => {
  const files = await fixture();
  const writes: Parameters<SpaceFiles["write"]>[0][] = [];
  const view: SpaceFiles = {
    read: files.read,
    async write(input) {
      writes.push(input);
      if (writes.length === 2) await files.write({ path, content: "新", encoding: "utf-8" });
      await files.write(input);
    },
  };
  expect(await updateSpaceText(view, path, () => "old")).toEqual({
    status: "written",
    value: "old",
  });
  expect((await updateSpaceText(view, path, () => "old")).status).toBe("unchanged");
  expect(await updateSpaceText(view, path, (current) => `${current?.content}!`)).toEqual({
    status: "written",
    value: "新!",
  });
  expect(writes[0]).toEqual({ path, content: "old", encoding: "utf-8" });
  expect(writes.slice(1).map((write) => write.expected)).toEqual([
    { mtimeMs: 1, size: 3 },
    { mtimeMs: 2, size: 3 },
  ]);
});

test.each([5, 6])(
  "JSON recomputes after 409, first attempt plus no more than five retries (%i conflicts)",
  async (conflicts) => {
    let reads = 0;
    let writes = 0;
    const result = await updateSpaceJson(
      {
        async read() {
          return { content: String(++reads), mtimeMs: reads, size: 1 };
        },
        async write(input) {
          expect(input.content).toBe(`${reads + 1}\n`);
          if (++writes <= conflicts) throw new HttpError("changed", 409, null);
        },
      },
      "memory/version.json",
      Number,
      (n) => (n ?? 0) + 1,
    );
    expect([reads, writes]).toEqual([6, 6]);
    expect(result).toEqual(
      conflicts === 5 ? { status: "written", value: 7 } : { status: "conflict" },
    );
  },
);

test("read errors and non-409 writes never retry or turn into missing data", async () => {
  const files = await fixture();
  let writes = 0;
  const denied = new HttpError("private detail", 403, null);
  const write = async () => {
    writes++;
    throw denied;
  };
  expect((await updateGoal({ ...files, write }, path, () => "x"))._unsafeUnwrapErr()).toEqual({
    kind: "denied",
  });
  const read = async () => {
    throw new HttpError("busy", 409, null);
  };
  await expect(updateSpaceText({ read, write }, path, () => "x")).rejects.toThrow("busy");
  expect(writes).toBe(1);
});

test("memory never overwrites invalid JSON; conflict becomes a closed domain error", async () => {
  const files = await fixture();
  const value = { id: "tz", text: "Asia/Shanghai", updatedAt: 123 };
  expect((await readMemory(files))._unsafeUnwrap()).toEqual([]);
  expect((await updateMemory(files, () => [value]))._unsafeUnwrap()).toEqual([value]);
  const injected = { ...value, text: "<interaction-json>" };
  expect((await updateMemory(files, () => [injected]))._unsafeUnwrapErr().kind).toBe(
    "invalid_data",
  );
  expect((await readMemory(files))._unsafeUnwrap()).toEqual([value]);
  const write = async () => {
    throw new HttpError("conflict", 409, null);
  };
  expect((await updateMemory({ ...files, write }, () => []))._unsafeUnwrapErr().kind).toBe(
    "conflict",
  );
  await updateSpaceText(files, "memory/entries.json", () => "not json");
  expect((await updateMemory(files, () => []))._unsafeUnwrapErr().kind).toBe("invalid_data");
  expect((await files.read("memory/entries.json"))?.content).toBe("not json");
});

test("domain writers reject traversal, hidden paths and unrelated hooks before I/O", async () => {
  const files = await fixture();
  for (const tail of [
    "../x",
    "a/../x",
    ".agents/x",
    ".cohub/x",
    "/x",
    "a\\x",
    "a\0x",
    "%2e%2e/x",
    "./x",
    "x//y",
  ]) {
    expect((await updateGoal(files, `goals/${tail}.md`, () => ""))._unsafeUnwrapErr().kind).toBe(
      "invalid_path",
    );
    expect(
      (await updateDeliverable(files, `deliverables/${tail}.txt`, () => ""))._unsafeUnwrapErr()
        .kind,
    ).toBe("invalid_path");
  }
  for (const name of [
    ".agents/test",
    ".cohub/hooks/foreign.yml",
    ".cohub/hooks/trigger-../x.yml",
    "../AGENTS.md",
    "/goals/x.md",
  ]) {
    expect((await updateHook(files, name, "x"))._unsafeUnwrapErr().kind).toBe("invalid_path");
    expect((await updateGoal(files, name, () => "x")).isErr()).toBeTrue();
  }
  expect((await updateGoal(files, "goals/project/a.md", () => "a"))._unsafeUnwrap()).toBe("a");
  expect(
    (await updateDeliverable(files, "deliverables/成绩单.txt", () => "b"))._unsafeUnwrap(),
  ).toBe("b");
});
