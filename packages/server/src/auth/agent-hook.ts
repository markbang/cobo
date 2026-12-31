import { isDeepStrictEqual } from "node:util";
import { ProductId } from "@cobo/protocol";
import type { CohubClient, TaskRunRecord } from "@neta-art/cohub";
import { z } from "zod";
import type { CliCall } from "../cli/types";
import { loopSettlementPath } from "../provision/hooks";
import type { ExecutionGrant } from "./execution";

export type HookCall = Pick<CliCall, "action" | "deliveryKey" | "payload">;

export const hookCommandId = z
  .string()
  .regex(
    /^space-hook-[A-Za-z0-9]{24}__\.cohub_hooks_(?:cobo-loop-settled|trigger-[\w-]{1,128})\.yml$/,
  );

const id = z.string().max(128).regex(/^\S+$/);
const hookTask = z.object({
  userId: id,
  data: z.object({
    event: z.object({
      id,
      type: z.string(),
      spaceId: id,
      sessionId: id.nullish(),
      timestamp: z.int().positive(),
      payload: z.unknown(),
    }),
    matchedHooks: z.array(z.object({ path: z.string() })),
  }),
});
const finalized = z.object({ turn: z.object({ id, sessionId: id.optional() }) });
const webhook = z.object({
  name: z
    .string()
    .max(128)
    .regex(/^trigger-[\w-]+$/),
  body: z.strictObject({ eventId: ProductId }),
});
const changed = z.object({
  changes: z
    .array(
      z.object({ path: z.string().min(1), kind: z.enum(["create", "modify", "delete", "rename"]) }),
    )
    .min(1),
});

function matchesEvent(event: z.infer<typeof hookTask>["data"]["event"], call: HookCall) {
  const { timestamp, sessionId, type, spaceId } = event;
  const { hookPath, occurredAt } = call.payload;
  const age = Date.now() - timestamp;
  if (
    age < -60_000 ||
    age > 300_000 ||
    typeof occurredAt !== "string" ||
    Date.parse(occurredAt) !== timestamp
  )
    return false;
  const common = { eventId: event.id, eventType: type, spaceId, hookPath, occurredAt };
  if (call.action === "hook-settled" && type === "session.turn.finalized") {
    const parsed = finalized.safeParse(event.payload);
    if (!parsed.success || !sessionId || hookPath !== loopSettlementPath) return false;
    const { turn } = parsed.data;
    if (turn.sessionId && turn.sessionId !== sessionId) return false;
    return isDeepStrictEqual(call.payload, { ...common, sessionId, turnId: turn.id });
  }
  if (call.action === "hook-webhook" && type === "webhook" && !sessionId) {
    const parsed = webhook.safeParse(event.payload);
    if (!parsed.success || hookPath !== `.cohub/hooks/${parsed.data.name}.yml`) return false;
    const { name: webhookName, body } = parsed.data;
    return isDeepStrictEqual(call.payload, { ...common, webhookName, body });
  }
  if (call.action === "hook-fs" && type === "space.fs.changed") {
    const parsed = changed.safeParse(event.payload);
    if (
      !parsed.success ||
      typeof hookPath !== "string" ||
      !/^\.cohub\/hooks\/trigger-[\w-]+\.yml$/.test(hookPath)
    )
      return false;
    const { changes } = parsed.data;
    return isDeepStrictEqual(call.payload, {
      ...common,
      paths: [...new Set(changes.map(({ path }) => path))],
      kinds: [...new Set(changes.map(({ kind }) => kind))],
      changeCount: changes.length,
    });
  }
  return false;
}

function matchesRun(run: TaskRunRecord, grant: ExecutionGrant, call: HookCall, taskRunId: string) {
  if (
    !/^space-hook-[A-Za-z0-9]{24}$/.test(run.jobId) ||
    run.taskType !== "space_hook" ||
    run.status !== "running" ||
    run.finishedAt != null ||
    run.spaceId !== grant.spaceId ||
    run.userUuid !== grant.actorUserId ||
    (run.turnId != null && run.turnId !== call.payload.turnId)
  )
    return false;
  const parsed = hookTask.safeParse(run.payload);
  if (!parsed.success || parsed.data.userId !== grant.actorUserId) return false;
  const { event, matchedHooks } = parsed.data.data;
  const issued = matchedHooks.filter(
    ({ path }) => `${run.jobId}__${path.replaceAll("/", "_")}` === taskRunId,
  );
  return (
    event.id === call.deliveryKey &&
    event.spaceId === grant.spaceId &&
    (run.sessionId == null || run.sessionId === event.sessionId) &&
    issued.length === 1 &&
    issued[0].path === call.payload.hookPath &&
    matchesEvent(event, call)
  );
}

const runId = z.uuid();
const eventIdentity = z.object({ data: z.object({ event: z.object({ id }) }) });

export async function verifyAgentHook(
  client: CohubClient,
  grant: ExecutionGrant,
  call: HookCall,
  taskRunId: string,
) {
  const { spaceId, actorUserId, sessionId } = grant;
  const { action, payload, deliveryKey } = call;
  if (
    (action !== "hook-settled" && action !== "hook-fs" && action !== "hook-webhook") ||
    (action !== "hook-settled" && sessionId) ||
    payload.spaceId !== spaceId ||
    payload.eventId !== deliveryKey ||
    (sessionId && sessionId !== payload.sessionId)
  )
    return false;
  const owner = await client.space(spaceId).get();
  if (owner?.id !== spaceId || owner.userUuid !== actorUserId) return false;
  const limit = 50;
  const { runs, pageInfo } = await client.tasks.list({
    spaceId,
    taskType: "space_hook",
    status: "running",
    limit,
  });
  if (pageInfo?.hasMore || (!pageInfo && runs.length >= limit)) return false;
  const matches = runs.filter(
    (run) =>
      run.spaceId === spaceId &&
      run.taskType === "space_hook" &&
      run.status === "running" &&
      eventIdentity.safeParse(run.payload).data?.data.event.id === deliveryKey,
  );
  if (matches.length !== 1) return false;
  const [listed] = matches;
  if (!runId.safeParse(listed.id).success || !matchesRun(listed, grant, call, taskRunId))
    return false;

  // Only the UUID returned by Cohub belongs in the task detail URL.
  const { run } = await client.tasks.get(listed.id);
  return (
    run?.id === listed.id && run.jobId === listed.jobId && matchesRun(run, grant, call, taskRunId)
  );
}
