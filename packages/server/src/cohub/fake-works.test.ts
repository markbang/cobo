import { expect, test } from "bun:test";
import { workPath } from "@cobo/protocol";
import { fakeCanonical, fakePublish, fakeResolve } from "./fake-works";
import type { WorkInput } from "./types";

const input: WorkInput = {
  slug: "river-bank",
  title: "The river\nbank",
  targetType: "file",
  targetRef: "notes.txt",
};

test("offline publishing exposes the same preview by ID, current name and former name", () => {
  const card = fakePublish({ ...input, visibility: "public" });
  expect(card).toEqual({
    kind: "work",
    title: "The river bank",
    workId: expect.any(String),
    workType: "text",
    visibility: "public",
  });
  const current = "/w/alex/studio/river-bank";
  for (const path of [workPath(card.workId), current, "/w/alex/sketchbook/river-bank"]) {
    expect(fakeCanonical(path)).toBe(current);
    expect(fakeResolve(path, false)).toEqual({
      status: 200,
      title: card.title,
      hideHeader: false,
      body: { kind: "text", text: expect.stringContaining("桥下"), markdown: false },
    });
  }
  for (const path of [
    "/w/other/studio/river-bank",
    "/w/alex/other/river-bank",
    "/w/alex/studio/unpublished",
    current + "/",
    current + "?lang=en",
    "/w/00000000-0000-4000-8000-000000000000",
  ]) {
    expect(fakeCanonical(path)).toBeUndefined();
    expect(fakeResolve(path, true)).toEqual({ status: 404 });
  }
});

test("updating an offline work preserves its identity and privacy until explicitly changed", () => {
  const draft = { ...input, slug: "river-notes" };
  const original = fakePublish({ ...draft, hideHeader: true });
  expect(original.visibility).toBe("space");
  expect(fakeResolve(workPath(original.workId), false)).toEqual({ status: 401 });
  const updated = fakePublish({ ...draft, title: "河边笔记", subtitle: "日出" });
  expect(updated).toEqual({ ...original, title: "河边笔记", subtitle: "日出" });
  for (const path of [
    workPath(original.workId),
    "/w/alex/studio/river-notes",
    "/w/alex/sketchbook/river-notes",
  ]) {
    expect(fakeResolve(path, false)).toEqual({ status: 401 });
    expect(fakeResolve(path, true)).toMatchObject({
      status: 200,
      title: "河边笔记",
      hideHeader: true,
    });
  }
  fakePublish({ ...draft, visibility: "public", hideHeader: false });
  expect(fakePublish(draft).visibility).toBe("public");
  expect(fakeResolve(workPath(original.workId), false)).toMatchObject({
    status: 200,
    hideHeader: false,
  });
});
