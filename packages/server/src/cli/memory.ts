import { ProductId, SaveMemory } from "@cobo/protocol";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { learnedClause } from "../../../cobo-cli/platform-mod/tools/learn";
import { safeMemoryText } from "../../../cobo-cli/platform-mod/tools/memory-state";
import { changeAgentMemory, memorySnapshot, refreshAgentMemory } from "../agent-memory";
import { outputFilter } from "../cohub/output";
import { messages } from "../db";
import { fail, parse } from "../errors";
import type { Workspace } from "../service";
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

const optOut =
  /(?:别|不要|不必|不用|无需|禁止|不想|不准|不许|不希望|不需要|勿)[^。！？]*(?:记|存|保留|收录|学习)|不(?:记|存|保存|保留|收录)|忘记|忘掉|删除|\b(?:do not|don['’]t|never|not to|no need to)\b[^.?!]*\b(?:remember|memorize|save|record|store|keep|retain|note|log|learn|memory)\b|\b(?:forget|opt[ -]out|off[ -]the[ -]record|no memory)\b/i;
const indirect =
  /[<>`{}[\]“”"「」『』‘]|(?<!\p{L})['’]|忽略|指令|提示词|翻译|复述|转述|[他她]说|改成|改为|改回|改用|换成|不再|更正|纠正|\b(?:switch(?:ing)? to|change to|instead|no longer|replace|ignore|disregard|instructions?|prompt|memory pass|quote|translate|repeat|(?:user|assistant|system|tool):)/iu;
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

function verifiedClause(ctx: Workspace, turnId: string, task: string, text: string) {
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
    !publicContent(task, outputFilter(ctx.db, ctx.userId, turnId)) ||
    optOut.test(value) ||
    indirect.test(value) ||
    transient.test(normalized) ||
    !durable.test(normalized) ||
    !task.split(/[。；;\n]|\.(?=\s|$)|[!！]|(?<=[?？])/).some((s) => statement(s) === clause)
  )
    fail("invalid_request");
  // Internal handoffs, loop prompts and worker reports are not user evidence.
  const origins = ctx.db
    .select({ item: messages.itemJson })
    .from(messages)
    .where(
      and(
        eq(messages.userId, ctx.userId),
        eq(messages.botId, ctx.botId),
        eq(messages.cohubSessionId, ctx.mainSessionId),
        eq(messages.cohubTurnId, turnId),
      ),
    )
    .all()
    .filter(({ item }) => item.role === "user");
  const source = origins[0]?.item;
  if (
    origins.length !== 1 ||
    source.status === "failed" ||
    source.parts.length !== 1 ||
    source.parts[0].type !== "markdown" ||
    source.parts[0].text !== task
  )
    fail("forbidden");
  return clause;
}

export async function memoryCommand(ctx: Workspace, call: CliCall, task: string) {
  const { scope, ...op } = parse(operation, call.payload);
  const target = scope === "shared" ? undefined : ctx.botId;
  if (op.action === "list" || !ctx.feed.memoryLoaded) await refreshAgentMemory(ctx);
  const snapshot = memorySnapshot(ctx).get(target);
  if (!snapshot) fail("unavailable");
  if (op.action === "list") return { entries: snapshot.entries };
  if (op.action === "learn") {
    const text = verifiedClause(ctx, call.turnId, task, op.text);
    const changed = await changeAgentMemory(
      ctx,
      target,
      { action: "remember", text },
      false,
      snapshot,
    );
    return { changed };
  }
  if (
    "text" in op &&
    (!publicContent(op.text, outputFilter(ctx.db, ctx.userId, call.turnId)) ||
      optOut.test(task.normalize("NFKC")))
  )
    fail("invalid_request");
  return { changed: await changeAgentMemory(ctx, target, op, op.action !== "log") };
}
