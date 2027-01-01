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

const contentHints = new Map([
  ["internal_id", "Remove internal IDs, including those in links."],
  ["infrastructure", "Remove infrastructure details and commands. Describe the result instead."],
  ["local_path", "Remove local paths. Use cobo artifact to attach a file privately."],
  ["credential", "Remove credentials, tokens and secrets, including those in links."],
  ["unsafe_content", "Rewrite the message or card using only user-facing content."],
]);

async function failureHint(action: string, response: Response) {
  if (response.status === 400 && (action === "say" || action === "card")) {
    const reply: unknown = await response.json().catch(() => null);
    if (
      reply &&
      typeof reply === "object" &&
      "error" in reply &&
      reply.error === "invalid_request" &&
      "reason" in reply &&
      typeof reply.reason === "string"
    ) {
      const hint = contentHints.get(reply.reason);
      if (hint) return `${reply.reason}: ${hint}`;
    }
  }
  return hints[response.status] ?? "Check service availability.";
}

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
      signal: AbortSignal.timeout(action === "artifact" || action === "work" ? 300_000 : 90_000),
    }).catch(() => undefined);
  let response = await send();
  if (!response || [502, 503, 504].includes(response.status)) {
    await response?.body?.cancel();
    response = await send();
  }
  if (!response) throw new CliError("callback_failed");
  if (!response.ok)
    throw new CliError(`callback_http_${response.status}: ${await failureHint(action, response)}`);
  const reply: unknown = await response.json().catch(() => null);
  if (
    !reply ||
    typeof reply !== "object" ||
    Array.isArray(reply) ||
    "error" in reply ||
    ("ok" in reply && reply.ok !== true)
  )
    throw new CliError("invalid_callback_response");
  if (action === "work") {
    const { messageId, blockId, workId } = reply as Record<string, unknown>;
    if (
      ![messageId, blockId].every(
        (id) => typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id),
      ) ||
      typeof workId !== "string" ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(workId)
    )
      throw new CliError("invalid_work_receipt");
    return JSON.stringify({ messageId, blockId, workId });
  }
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
