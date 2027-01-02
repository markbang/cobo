import { randomUUID } from "node:crypto";
import { avatarBotId, CliError, command, help } from "./commands.ts";
import { origin } from "./origin.ts";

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
  if (!response.ok) throw new CliError(`callback_http_${response.status}`);
  const reply: unknown = await response.json().catch(() => null);
  if (
    !reply ||
    typeof reply !== "object" ||
    Array.isArray(reply) ||
    "error" in reply ||
    ("ok" in reply && reply.ok !== true) ||
    (action === "memory-search" && !("entries" in reply && Array.isArray(reply.entries))) ||
    (action === "history-search" && !("matches" in reply && Array.isArray(reply.matches)))
  )
    throw new CliError("invalid_callback_response");
  if (action === "avatar-set" || action === "avatar-reset") {
    const { ok, botId } = reply as Record<string, unknown>;
    if (
      ok !== true ||
      !avatarBotId(botId) ||
      Object.keys(reply).length !== 2 ||
      (action === "avatar-set" &&
        (!("path" in payload) ||
          typeof payload.path !== "string" ||
          !payload.path.startsWith(`bots/${botId}/`)))
    )
      throw new CliError("invalid_avatar_receipt");
    return JSON.stringify({ ok, botId });
  }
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
