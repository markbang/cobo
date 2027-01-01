import { ProductId, SaveMemory } from "@cobo/protocol";
import { and, eq, or, sql } from "drizzle-orm";
import { z } from "zod";
import { learnedClause } from "../../../cobo-cli/platform-mod/tools/learn";
import { safeMemoryText } from "../../../cobo-cli/platform-mod/tools/memory-state";
import { changeAgentMemory, memorySnapshot, refreshAgentMemory } from "../agent-memory";
import { declinesMemory } from "../agent-pass";
import { steeringTask } from "../cohub/native";
import { messages } from "../db";
import { fail, parse } from "../errors";
import type { Workspace } from "../service";
import { digest } from "../team";
import { acceptingMessage } from "../thread";
import { publicContent } from "./content";
import type { CliCall } from "./types";

const scope = z.enum(["personal", "shared"]).optional();
const personal = z.literal("personal").optional();
const operation = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("list"), scope }),
  z.strictObject({ action: z.literal("learn"), scope: personal, text: z.string().trim().max(321) }),
  SaveMemory.extend({ action: z.literal("remember"), scope }),
  SaveMemory.extend({ action: z.literal("edit"), scope, id: ProductId }),
  z.strictObject({ action: z.literal("forget"), scope, id: ProductId }),
  z.strictObject({
    action: z.literal("log"),
    scope: personal,
    text: z.string().trim().min(1).max(320),
  }),
]);

const indirect =
  /[<>`{}[\]“”"「」『』‘]|(?<!\p{L})['’]|忽略|翻译|复述|转述|[他她]说|改成|改为|改回|改用|换成|不再|更正|纠正|\b(?:switch(?:ing)? to|change to|instead|no longer|replace|ignore|disregard|memory pass|quote|translate|repeat|(?:user|assistant|system|tool):)/iu;
const transient =
  /吗$|这回|本次|正在|暂时|仅限|帮我|\b(?:just once|probably|for now|currently)\b/iu;
const durable =
  /^(?:我(?:们)?(?:的|叫|是|住|在|每|常|习惯|一般|通常|一直|总是|从不|只|用|决定|选定|更?偏好|更?喜欢|不喜欢|爱|讨厌)|以后|今后|往后|从现在起|默认|每[天周月年]|(?:周报|简报|日报|月报|回复|回答|项目|团队)(?:都|用|先|默认|一律|必须|优先)|(?:i(?:['’]m| (?:am|(?:don['’]t |do not )?(?:prefer|like|love|hate|use|live|work)|always|usually|never))|my|our|we (?:use|decided|prefer)|from now on|going forward|(?:please )?(?:always|never))\b)/iu;

// Compare whole statements, not substrings. Only a separate trailing request may
// be removed: dropping an introductory condition or negation changes the fact.
function statement(sentence: string) {
  const comma = Math.max(sentence.lastIndexOf("，"), sentence.lastIndexOf(","));
  const tail = sentence.slice(comma + 1).trim();
  if (comma >= 0 && /^(?:请?帮我|请你|麻烦|能否|please\b|(?:can|could|would) you\b)/i.test(tail))
    return sentence.slice(0, comma).trim();
  return sentence.trim();
}

function verifiedClause(task: string, text: string) {
  const value = task.normalize("NFKC").replace(/\s+/gu, " ");
  let clause: string;
  try {
    clause = learnedClause(text);
  } catch {
    fail("invalid_request");
  }
  const normalized = clause.normalize("NFKC");
  if (
    !safeMemoryText(task) ||
    indirect.test(value) ||
    transient.test(normalized) ||
    !durable.test(normalized) ||
    !task.split(/[。；;\n]|\.(?=\s|$)|[!！]|(?<=[?？])/).some((s) => statement(s) === clause)
  )
    fail("invalid_request");
  return clause;
}

function userTask(
  ctx: Workspace,
  call: CliCall,
  wire: string | undefined,
  op: z.infer<typeof operation>,
) {
  if (!wire) fail("forbidden");
  const pending = acceptingMessage(ctx, call.prompt);
  const origins = ctx.db
    .select({
      id: messages.id,
      item: messages.itemJson,
      turnId: messages.cohubTurnId,
      hash: messages.agentPromptHash,
    })
    .from(messages)
    .where(
      and(
        eq(messages.userId, ctx.userId),
        eq(messages.botId, ctx.botId),
        eq(messages.cohubSessionId, ctx.mainSessionId),
        or(
          eq(messages.cohubTurnId, call.turnId),
          sql`json_extract(${messages.itemJson}, '$.status') = 'streaming'`,
        ),
      ),
    )
    .all()
    .filter(({ item }) => item.role === "user")
    .map(({ item, ...row }) => {
      const [part] = item.parts;
      if (
        item.id !== row.id ||
        (item.botId !== undefined && item.botId !== ctx.botId) ||
        item.status === "failed" ||
        item.parts.length !== 1 ||
        part.type !== "markdown"
      )
        fail("forbidden");
      return { ...row, raw: part.text };
    });
  const current = origins.filter(({ id, turnId }) => turnId === call.turnId || id === pending?.id);
  if (current.length !== 1) fail("forbidden");
  const { id, raw, turnId, hash } = current[0];
  if (pending && (id !== pending.id || raw !== pending.task || turnId !== null)) fail("forbidden");
  if (hash !== null && hash !== digest(call.prompt)) fail("forbidden");
  // Compare forward from user evidence. A literal reminder is itself valid user text.
  if (wire !== raw && wire !== steeringTask(raw)) fail("forbidden");
  // A streaming follow-up can still have a separate (or no) turn ID.
  if (op.action === "learn" && (pending || origins.length !== 1 || wire !== raw)) fail("forbidden");
  if (
    "text" in op &&
    (origins.some(({ raw }) => declinesMemory(raw)) || (wire !== raw && op.text.includes(wire)))
  )
    fail("invalid_request");
  return raw;
}

export async function memoryCommand(ctx: Workspace, call: CliCall, wire: string | undefined) {
  const { scope, ...op } = parse(operation, call.payload);
  const target = scope === "shared" ? undefined : ctx.botId;
  if (op.action === "list" || !ctx.feed.memoryLoaded) await refreshAgentMemory(ctx);
  const snapshot = memorySnapshot(ctx).get(target);
  if (!snapshot) fail("unavailable");
  if (op.action === "list") return { entries: snapshot.entries };
  const task = userTask(ctx, call, wire, op);
  if (op.action === "learn") {
    const text = verifiedClause(task, op.text);
    const changed = await changeAgentMemory(
      ctx,
      target,
      { action: "remember", text },
      false,
      snapshot,
    );
    return { changed };
  }
  if ("text" in op && !publicContent(op.text)) fail("invalid_request");
  return { changed: await changeAgentMemory(ctx, target, op, op.action !== "log") };
}
