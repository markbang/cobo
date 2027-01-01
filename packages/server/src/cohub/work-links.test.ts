import { expect, test } from "bun:test";
import { contentRejection } from "../cli/content";
import { assistants, openDatabase, users } from "../db";
import { normalizeWorkLinks, outputFilter } from "./output";

const origin = "https://demo.cohub.live";
const id = "0193764f-8739-73f2-81f2-ec20ce12d514";
const work = `/w/${id}`;
const named = "/w/alice-1/art_studio/today-2";

test("only exact-origin work paths are made portable; prose and Markdown survive unchanged", () => {
  const db = openDatabase(":memory:");
  try {
    const clean = outputFilter(db, "fixture");
    const text = (prefix: string) =>
      `查看：${prefix}${work}，或[**图表**](${prefix}${named}?lang=zh-CN&title=%E6%98%9F+map#details)。\n\n` +
      `（${prefix}${named}） [Details](${prefix}${work} "Open") <${prefix}${work}>. [Docs](https://example.org/docs/${id})`;
    for (const site of [origin, "http://127.0.0.1:5173", "https://app.example.org"]) {
      const normalized = normalizeWorkLinks(text(site), site);
      expect(normalized).toBe(text(""));
      expect(normalizeWorkLinks(normalized, site)).toBe(normalized);
      expect(contentRejection(normalized, clean)).toBeUndefined();
      expect(clean(normalized)).toBe(normalized);
    }
  } finally {
    db.$client.close();
  }
});

test("ordinary third-party /w/ links remain external while work identities stay local", () => {
  const db = openDatabase(":memory:");
  try {
    const bound = crypto.randomUUID();
    const clean = outputFilter(db, "fixture", bound);
    const site = "https://app.example.org";
    const wiki = "https://en.wikipedia.org/w/index.php?title=World_Wide_Web";
    const docs = `https://docs.example.org/w/document/${id}?ref=${id}`;
    const text = `[Wiki](${wiki}) ${docs}.`;
    expect(normalizeWorkLinks(text, site)).toBe(text);
    expect(contentRejection(text, clean)).toBeUndefined();
    expect(clean(text)).toBe(text);
    for (const value of [
      `/w/index.php`,
      `https://other.example.org${work}.`,
      `https://other.example.org${named}?lang=en`,
      `https://cohub.live/w/index.php`,
      `https://user:pass@example.org/w/index.php`,
      `${wiki}&id=${bound}`,
    ])
      expect(contentRejection(value, clean), value).toBeDefined();
    expect(() => normalizeWorkLinks(`${site}/w/index.php`, site)).toThrow("invalid_request");
  } finally {
    db.$client.close();
  }
});

test("work links do not grant exceptions to other URLs, commands, query IDs or private bindings", () => {
  const db = openDatabase(":memory:");
  try {
    const userId = "alice";
    const cohubSpaceId = crypto.randomUUID();
    const mainSessionId = crypto.randomUUID();
    const memorySessionId = crypto.randomUUID();
    const turnId = crypto.randomUUID();
    db.insert(users)
      .values({ id: userId, displayName: "Alice", logtoSub: "alice", cohubUserId: "actor" })
      .run();
    db.insert(assistants).values({ userId, cohubSpaceId, mainSessionId, memorySessionId }).run();
    const clean = outputFilter(db, userId, turnId);
    for (const value of [
      `${work}/extra`,
      `${work}/../api/help`,
      `${work}\\extra`,
      `/w/${id.toUpperCase()}`,
      `//w/${id}`,
      `/api/view?work=${id}`,
      `javascript:${work}`,
      `data:${work}`,
      `vbscript:${work}`,
      `https://other.example.org${work}`,
      `https://app.example.org.fake.test${named}`,
      `${origin}:444${named}`,
      `${origin}@example.org${work}`,
      `${origin}/api/help`,
      `https://api.cohub.live${work}`,
      `https://cohub.live/apps/${id}`,
      `${work}?to=%2Fapi%2Fhelp`,
      `${work}?next=%2F%2Fexample.org`,
      `${named}?to=javascript:alert`,
      `${work}?password=secret`,
      `${work}?q=cobo+work`,
      `cobo work foo`,
      `${work}#${id}`,
      `${work}?extra=${id}`,
      `${named}#${id}`,
      `/w/${id}/art/example`,
      `/w/a/art/${id}`,
      `${work} ${id}`,
    ]) {
      const text = normalizeWorkLinks(`[参考](${value})`, origin);
      expect(contentRejection(text, clean), value).toBeDefined();
    }
    for (const bound of [cohubSpaceId, mainSessionId, memorySessionId, turnId]) {
      for (const path of [
        `/w/${bound}`,
        `${named}?x=${bound}`,
        `${work}#${bound.replaceAll("-", "%252D")}`,
        `${work}?ref=${bound.replaceAll("-", "")}`,
      ]) {
        const text = normalizeWorkLinks(`See ${origin}${path}`, origin);
        expect(contentRejection(text, clean)).toBe("internal_id");
        expect(clean(text)).not.toContain(bound);
      }
    }
  } finally {
    db.$client.close();
  }
});
