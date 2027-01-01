import { expect, test } from "bun:test";
import {
  InteractionParser,
  InteractionSpec,
  isWorkPath,
  ThreadItem,
  WorkCard,
  workLabel,
  workPath,
  workSlug,
} from "./index";

const workId = "0193764f-8739-73f2-81f2-ec20ce12d514";
const component = {
  kind: "work",
  workId,
  title: "星图",
  workType: "web",
  visibility: "public",
} satisfies WorkCard;
const spec = { version: 1, fallback: `[星图](/w/${workId})`, component } satisfies InteractionSpec;

test("verified work is a complete assistant interaction; the same streamed block is only Markdown", () => {
  const message: ThreadItem = {
    id: "m",
    role: "assistant",
    status: "complete",
    createdAt: 1,
    parts: [{ type: "interaction", blockId: "b1", spec }],
  };
  expect(ThreadItem.parse(message)).toEqual(message);
  expect(ThreadItem.safeParse({ ...message, role: "user" }).success).toBeFalse();
  expect(InteractionSpec.safeParse({ ...spec, fallback: " " }).success).toBeFalse();
  const parser = new InteractionParser("en");
  const block = `<interaction-json>${JSON.stringify(spec)}</interaction-json>`;
  expect([...block].flatMap((char) => parser.push(char))).toEqual([
    { type: "markdown", text: spec.fallback },
  ]);
  expect(parser.finish()).toEqual([]);
});

test("work cards keep only identity and a bounded single-line summary", () => {
  const title = "👩🏽‍🎨".repeat(120);
  const subtitle = "图".repeat(240);
  const formats: WorkCard["workType"][] = [
    "web",
    "board",
    "text",
    "image",
    "audio",
    "video",
    "file",
  ];
  for (const workType of formats) {
    const card: WorkCard = { ...component, workType, title, subtitle, visibility: "space" };
    expect(WorkCard.parse(card)).toEqual(card);
  }
  for (const patch of [
    { title: " " },
    { title: `${title}!` },
    { subtitle: `${subtitle}!` },
    { subtitle: "a\nb" },
    { title: "a\0b" },
    { subtitle: "\ud800" },
    { subtitle: "<interaction-json>" },
    { visibility: "private" },
    { workType: "directory" },
    { url: workPath(workId) },
  ]) {
    expect(WorkCard.safeParse({ ...component, ...patch }).success).toBeFalse();
  }
});

test("work labels preserve literal examples and URLs without supplying the card destination", () => {
  const card = {
    ...component,
    title: `Bearer example · https://${workId}/`,
    subtitle: `参考 http://docs.example.org/guide · https://app.example.org/w/${workId}`,
  };
  expect(WorkCard.parse(card)).toEqual(card);
  expect(WorkCard.safeParse({ ...card, url: "https://example.org" }).success).toBeFalse();
});

test("label truncation counts the ellipsis and keeps combining marks and emoji intact", () => {
  const text = "e\u0301👩🏽‍🎨🇮🇹";
  expect(workLabel("  图\r\n\t片\u2028预览  ", 6)).toBe("图 片 预览");
  expect(workLabel(text, 3)).toBe(text);
  expect(workLabel(`${text}图`, 3)).toBe("e\u0301👩🏽‍🎨…");
  expect(workLabel(text, 1)).toBe("…");
  expect(workLabel(text, 0)).toBe("");
});

test("durable links and cards require the same canonical UUID", () => {
  expect(workPath(workId)).toBe(`/w/${workId}`);
  expect(isWorkPath(workPath(workId))).toBeTrue();
  for (const id of [workId.toUpperCase(), workId.replaceAll("-", ""), `${workId}?x`, "../x", "a"]) {
    expect(() => workPath(id)).toThrow();
    expect(isWorkPath(`/w/${id}`)).toBeFalse();
    expect(WorkCard.safeParse({ ...component, workId: id }).success).toBeFalse();
  }
});

test("named paths require exactly three literal segments, with stricter owner syntax", () => {
  expect(isWorkPath("/w/1/2/3")).toBeTrue();
  expect(isWorkPath("/w/a-9/a--b/1_2")).toBeTrue();
  const max = "a".repeat(80);
  expect(isWorkPath(`/w/${"a".repeat(39)}/${max}/${max}`)).toBeTrue();
  for (const owner of ["A", "a_b", "a--b", "-x", "x-", "a".repeat(40)]) {
    expect(isWorkPath(`/w/${owner}/a/b`)).toBeFalse();
  }
  for (const slug of ["", "A", "-a", "b_", "..", "%61", "a\\b", `${max}a`]) {
    expect(workSlug.safeParse(slug).success).toBeFalse();
    expect(isWorkPath(`/w/a/${slug}/b`)).toBeFalse();
    expect(isWorkPath(`/w/a/b/${slug}`)).toBeFalse();
  }
  for (const path of ["//w/a/b/c", "/w/a/b", "/w/a/b/c/", "/w/a/b/c?x", "/w/a/b/c#x"]) {
    expect(isWorkPath(path)).toBeFalse();
  }
});
