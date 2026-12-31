import { randomUUID } from "node:crypto";
import { CliError, command, help } from "./commands.ts";
import { origin } from "./origin.ts";

const hints: Record<number, string> = {
  400: "Check the input and the command's --help.",
  401: "A current execution is required.",
  403: "Only the main chat can deliver or manage the workspace. Workers can only wake their owner.",
  404: "Check the target ID.",
  409: "Check the current state before retrying.",
  429: "Wait before retrying.",
};

async function run(args: string[]) {
  const usage = help(args);
  if (usage) return usage;
  const { action, payload, deliveryKey = randomUUID() } = await command(args);
  const token = process.env.COHUB_EXECUTION_TOKEN;
  if (!token) throw new CliError("missing_execution_token");
  const body = JSON.stringify({ deliveryKey, payload });
  const send = () =>
    fetch(`${origin}/api/internal/cli/${action}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(90_000),
    }).catch(() => undefined);
  let response = await send();
  if (!response || [502, 503, 504].includes(response.status)) {
    await response?.body?.cancel();
    response = await send();
  }
  if (!response) throw new CliError("callback_failed");
  if (!response.ok) {
    const { status } = response;
    throw new CliError(
      `callback_http_${status}: ${hints[status] ?? "Check service availability."}`,
    );
  }
  const reply: unknown = await response.json().catch(() => null);
  if (
    !reply ||
    typeof reply !== "object" ||
    Array.isArray(reply) ||
    "error" in reply ||
    ("ok" in reply && reply.ok !== true)
  )
    throw new CliError("invalid_callback_response");
  return JSON.stringify(reply);
}

try {
  console.log(await run(process.argv.slice(2)));
} catch (error) {
  console.error(
    JSON.stringify({
      error: error instanceof CliError ? error.message : "command_failed",
      help: "cobo --help",
    }),
  );
  process.exitCode = 1;
}
