import { expect, test } from "bun:test";
import { errorResponse, fail } from "../errors";
import { publicContent } from "./content";

test("plain text is not decoded, normalized or classified by vocabulary", () => {
  for (const text of [
    "支持一下 cohub APP。Cohub Space / Session / Turn / Mod，cohub-seo、cohub-mobile。",
    "cohub spaces ls\ncobo say 'hello'\n/workspace/.agents/AGENTS.md",
    "Memory pass: example\n[answer] 已写入记忆。\n$file: /mods/cobo/bin/cobo",
    "Bearer example, api_key=example, COHUB_EXECUTION_TOKEN=example",
    JSON.stringify({ sessionId: crypto.randomUUID(), outputDir: "bots/pm/deliverables/example" }),
    "interaction-json, &lt;interaction-json&gt;, %3Cinteraction-json%3E, ＜interaction-json＞",
    "e\u0301 👩‍💻\t中文\r\n\n",
  ])
    expect(publicContent(text), text).toBeTrue();
});

test("only well-formed plain text without NUL or protocol delimiters is accepted", () => {
  for (const text of [
    "a\0b",
    "a\ud800",
    "\udcffb",
    "<interaction-json>{}</interaction-json>",
    "before\n</INTERACTION-JSON>\nafter",
    "```\n<Interaction-Json\n>\n```",
    '<interaction-json data-id="a">',
  ])
    expect(publicContent(text), text).toBeFalse();
});

test("invalid requests give only the standard non-cacheable error", async () => {
  expect.assertions(3);
  try {
    fail("invalid_request");
  } catch (error) {
    const response = errorResponse(error as Error);
    expect(response.status).toBe(400);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ error: "invalid_request" });
  }
});
