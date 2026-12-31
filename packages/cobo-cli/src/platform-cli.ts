#!/usr/bin/env node
import { spawnSync } from "node:child_process";

const version = 1;
const categories = ["image", "audio", "video", "3d"];
class CliError extends Error {}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function modelId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value);
}

function cohub(args: string[], error: string): unknown {
  const result = spawnSync("cohub", [...args, "--json"], {
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 10_000,
    killSignal: "SIGKILL",
    maxBuffer: 1024 * 1024,
  });
  if (result.error || result.status !== 0) throw new CliError(error);
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(result.stdout));
  } catch {
    throw new CliError(error);
  }
}

function catalog() {
  const data = cohub(["models", "ls", "--model-type", "multimodal"], "catalog_unavailable");
  const models = record(data) ? data.models : data;
  if (!Array.isArray(models)) throw new CliError("catalog_unavailable");
  return models.flatMap((entry: unknown) => {
    if (!record(entry) || !modelId(entry.model)) return [];
    const { model, category, title } = entry;
    if (typeof category !== "string" || !categories.includes(category)) return [];
    return [{ model, category, ...(typeof title === "string" ? { title } : {}) }];
  });
}

async function request() {
  const chunks: Buffer[] = [];
  let size = 0;
  const timer = setTimeout(() => process.stdin.destroy(new CliError("stdin_timeout")), 5000);
  let data: unknown;
  try {
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > 16_384) throw new CliError("input_too_large");
      chunks.push(chunk);
    }
    data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError("invalid_json");
  } finally {
    clearTimeout(timer);
  }
  if (!record(data) || Object.keys(data).length !== 2) throw new CliError("invalid_payload");
  const { model, prompt } = data;
  if (
    !modelId(model) ||
    typeof prompt !== "string" ||
    !prompt.trim() ||
    prompt.length > 4000 ||
    !prompt.isWellFormed() ||
    prompt.includes("\0") ||
    prompt.trimStart().startsWith("-")
  ) {
    throw new CliError("invalid_payload");
  }
  return { model, prompt };
}

function supportsPrompt(data: unknown, model: string, prompt: string) {
  if (
    !record(data) ||
    data.schema !== "neta.generation.model.v1" ||
    data.model !== model ||
    data.category !== "image" ||
    !record(data.content) ||
    !Array.isArray(data.content.input)
  )
    return false;
  const inputs: unknown[] = data.content.input;
  const text = inputs.filter((input) => record(input) && input.type === "text");
  if (text.length !== 1 || !record(text[0])) return false;
  const [spec] = text;
  return (
    !spec.roleRequired &&
    (spec.min === undefined || (typeof spec.min === "number" && spec.min <= 1)) &&
    (spec.max === undefined || (typeof spec.max === "number" && spec.max >= 1)) &&
    (spec.maxChars === undefined ||
      (typeof spec.maxChars === "number" && spec.maxChars >= prompt.length)) &&
    inputs.every((input) => input === spec || (record(input) && input.required === false))
  );
}

async function propose() {
  const { model, prompt } = await request();
  if (!catalog().some((entry) => entry.category === "image" && entry.model === model)) {
    throw new CliError("unknown_image_model");
  }
  const declaration = cohub(["models", "show", model], "declaration_unavailable");
  if (!supportsPrompt(declaration, model, prompt)) throw new CliError("unsupported_image_request");
  const quote = cohub(["generate", prompt, "-m", model, "--estimate"], "estimate_unavailable");
  const amountUsd = record(quote) ? quote.amountUsd : null;
  if (typeof amountUsd !== "number" || !Number.isFinite(amountUsd) || amountUsd < 0) {
    throw new CliError("estimate_unavailable");
  }
  return { kind: "image", model, prompt, amountUsd };
}

function run(args: string[]) {
  const [command, option] = args;
  if (command === "version" && args.length === 1) return {};
  if (
    command === "models" &&
    args.length <= 2 &&
    (option === undefined || categories.includes(option))
  ) {
    return { models: catalog().filter((entry) => !option || entry.category === option) };
  }
  if (command === "image" && option === "propose" && args.length === 2) return propose();
  throw new CliError("unknown_command");
}

try {
  const result = await run(process.argv.slice(2));
  console.log(JSON.stringify({ ok: true, version, ...result }));
} catch (error) {
  const code = error instanceof CliError ? error.message : "cli_failed";
  console.log(JSON.stringify({ ok: false, version, error: code }));
  process.exitCode = 1;
}
