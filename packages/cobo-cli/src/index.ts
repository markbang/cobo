#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { z } from "zod";
import { bot } from "./agent.ts";
import { callback, sendHook } from "./callbacks.ts";
import { CliError } from "./config.ts";
import { setup } from "./install.ts";
import { appendMarkdown, probe, updateMemory, writeDeliverable } from "./workspace.ts";

function input(allowEmpty = false): unknown {
  const raw = process.stdin.isTTY ? "" : readFileSync(0, "utf8");
  if (!raw.trim()) {
    if (allowEmpty) return {};
    throw new CliError("expected_json_on_stdin");
  }
  return JSON.parse(raw);
}

function run(command: string) {
  switch (command) {
    case "setup":
      return setup();
    case "probe":
      return probe();
    case "bot list":
    case "bot tell":
    case "bot report":
      return bot(command, input(command === "bot list"));
    case "memory upsert":
    case "memory forget":
      return updateMemory(command, input());
    case "deliverable write":
      return writeDeliverable(input());
    case "markdown append":
      return appendMarkdown(input());
    case "decision":
    case "notification":
    case "artifact":
      return callback(command, input());
    case "hook turn-settled":
      return sendHook("turn-settled");
    case "hook fs-sync":
      return sendHook("fs-sync");
    case "hook webhook":
      return sendHook("webhook");
    default:
      throw new CliError("unknown_command");
  }
}

try {
  const result = await run(process.argv.slice(2).join(" "));
  console.log(JSON.stringify({ ok: true, ...result }));
} catch (error) {
  const code =
    error instanceof CliError
      ? error.message
      : error instanceof SyntaxError
        ? "invalid_json"
        : error instanceof z.ZodError
          ? "invalid_payload"
          : "workspace_io_failed";
  console.log(JSON.stringify({ ok: false, error: code }));
  process.exitCode = 1;
}
