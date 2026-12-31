import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const temp = mkdtempSync(join(tmpdir(), "cobo-platform-cli-"));
const cli = join(temp, "mods/cobo/tools/cobo");
const native = join(temp, "native/tools/cobo");
const model = "image-v2";
const prompt = '山间湖水\n"blue"; $(echo ignored) --async';
const request = { model, prompt };
const models = [
  { model, category: "image", title: "画笔" },
  { model: "music", category: "audio" },
  { model: "film", category: "video" },
  { model: "mesh", category: "3d" },
];
const declaration = {
  model,
  schema: "neta.generation.model.v1",
  category: "image",
  content: { input: [{ type: "text" }, { type: "image", required: false }] },
};
const ls = ["models", "ls", "--model-type", "multimodal", "--json"];
const show = ["models", "show", model, "--json"];
const estimate = ["generate", prompt, "-m", model, "--estimate", "--json"];

beforeAll(() => {
  const node = Bun.which("node");
  if (!node) throw new Error("Node is required to run the Platform CLI");
  symlinkSync(node, join(temp, "node"));
  writeFileSync(
    join(temp, "cohub"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync("calls", JSON.stringify(args) + "\\n");
const index = ${JSON.stringify([ls, show, estimate])}.findIndex(a => JSON.stringify(a) === JSON.stringify(args));
if (index < 0) process.exit(2);
const value = JSON.parse(process.env.FIXTURES)[index];
console.error("private stderr");
if (value === "failed") { console.log("private stdout"); process.exit(1); }
if (value === "overflow") console.log(" ".repeat(1024 * 1024) + "[]");
else console.log(typeof value === "string" ? value : JSON.stringify(value));
`,
    { mode: 0o755 },
  );
  for (const flags of [["mods/cobo"], ["native", "--compile"]]) {
    const built = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, "../build-platform-cli.ts"), ...flags],
      {
        cwd: temp,
        env: { HOME: temp, PATH: temp },
      },
    );
    expect(built.stderr.toString()).toBe("");
    expect(built.exitCode).toBe(0);
  }
});

afterAll(() => rmSync(temp, { recursive: true, force: true }));

type Fixtures = {
  input?: unknown;
  catalog?: unknown;
  details?: unknown;
  quote?: unknown;
  executable?: string;
};

function invoke(
  args: string[],
  calls: string[][],
  expected: string | object,
  {
    input = request,
    catalog = { models },
    details = declaration,
    quote = { amountUsd: 0.012, listAmountUsd: 0.04 },
    executable = cli,
  }: Fixtures = {},
) {
  writeFileSync(join(temp, "calls"), "");
  const result = Bun.spawnSync([executable, ...args], {
    cwd: temp,
    env: { PATH: temp, HOME: temp, FIXTURES: JSON.stringify([catalog, details, quote]) },
    stdin: Buffer.from(typeof input === "string" ? input : JSON.stringify(input)),
    timeout: 5000,
  });
  const stdout = result.stdout.toString();
  expect(result.stderr.toString()).toBe("");
  expect(stdout).toMatch(/^[^\n]+\n$/);
  expect(JSON.parse(stdout)).toEqual(
    typeof expected === "string"
      ? { ok: false, version: 1, error: expected }
      : { ok: true, version: 1, ...expected },
  );
  expect(result.exitCode).toBe(typeof expected === "string" ? 1 : 0);
  expect(readFileSync(join(temp, "calls"), "utf8")).toBe(
    calls.map((a) => JSON.stringify(a) + "\n").join(""),
  );
}

const propose = ["image", "propose"];

test("both executable builds quote one text request, never start generation or pass shell options", () => {
  expect(statSync(cli).size).toBeLessThan(32_768);
  for (const executable of [cli, native]) {
    expect(statSync(executable).mode & 0o777).toBe(0o755);
    invoke(["version"], [], {}, { executable });
    invoke(
      propose,
      [ls, show, estimate],
      { kind: "image", ...request, amountUsd: 0.012 },
      { executable },
    );
  }
});

test("the live catalog is reduced to model, category and title; both list shapes work", () => {
  invoke(
    ["models"],
    [ls],
    { models },
    { catalog: models.map((item) => ({ ...item, pricing: {}, description: "omit" })) },
  );
  for (const item of models) invoke(["models", item.category], [ls], { models: [item] });
  invoke(["models"], [ls], "catalog_unavailable", { catalog: "failed" });
  invoke(["models"], [ls], "catalog_unavailable", { catalog: "overflow" });
});

test("unknown commands, extra switches and malformed or non-text requests never call Cohub", () => {
  for (const args of [
    ["generate"],
    ["models", "llm"],
    ["image propose"],
    [...propose, "--async"],
    ["bot", "tell"],
  ]) {
    invoke(args, [], "unknown_command");
  }
  invoke(propose, [], "invalid_json", { input: "not json" });
  invoke(propose, [], "input_too_large", { input: " ".repeat(16385) });
  for (const input of [
    null,
    [],
    { model },
    { ...request, image: "file" },
    { ...request, url: "https://invalid.example" },
    { ...request, parameters: { count: 2 } },
    { model: "--output", prompt },
    { model, prompt: "--image=local" },
    { model, prompt: "a\0b" },
    { model, prompt: " " },
    { model, prompt: "a".repeat(4001) },
  ]) {
    invoke(propose, [], "invalid_payload", { input });
  }
});

test("both catalog and declaration must allow this model and a single unlabelled text block", () => {
  for (const id of ["missing", "film"]) {
    invoke(propose, [ls], "unknown_image_model", { input: { model: id, prompt } });
  }
  invoke(propose, [ls, show], "declaration_unavailable", { details: "private invalid json" });
  for (const change of [
    { model: "other" },
    { category: "video" },
    { content: { input: [{ type: "image" }] } },
    { content: { input: [{ type: "text" }, { type: "image", required: true }] } },
    { content: { input: [{ type: "text", roleRequired: true }] } },
    { content: { input: [{ type: "text", min: 2 }] } },
    { content: { input: [{ type: "text", maxChars: 2 }] } },
  ]) {
    invoke(propose, [ls, show], "unsupported_image_request", {
      details: { ...declaration, ...change },
    });
  }
});

test("a zero price is valid but missing, invalid or failed estimates never become a quote", () => {
  invoke(
    propose,
    [ls, show, estimate],
    { kind: "image", ...request, amountUsd: 0 },
    { quote: { amountUsd: 0 } },
  );
  for (const quote of [
    { amountUsd: null, listAmountUsd: 1 },
    { amountUsd: -1 },
    { amountUsd: "0.1" },
    {},
    "failed",
  ]) {
    invoke(propose, [ls, show, estimate], "estimate_unavailable", { quote });
  }
});
