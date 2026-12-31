import type { InteractionSpec, Preferences } from "@cobo/protocol";
import { and, eq } from "drizzle-orm";
import { registerArtifact, registeredArtifactId } from "./artifacts";
import { decisions } from "./db";
import { block, label } from "./demo-chief";
import { filesChanged } from "./demo-loops";
import { review } from "./demo-review";
import { productSpec } from "./demo-spec";
import { fail, unwrap } from "./errors";
import { finishOfflineHandoff, reportBot, tellBot } from "./handoffs";
import type { Workspace } from "./service";
import { updateDeliverable } from "./space-fs";
import { botProfiles, forBot } from "./team";

function projectLead(ctx: Workspace) {
  const pm = botProfiles(ctx.db, ctx.userId).find((bot) => bot.slug === "pm")!;
  return label(pm.name) || "PM";
}

const inbox = /反馈箱|\bfeedback[ -]inbox\b/i;
const spec = /验收|产品文档|规格|\b(prds?|acceptance|specs?|specifications?)\b/i;
const requirements = /需求|\brequirements?\b/i;
const milestone = /里程碑|排期|工期|\b(milestones?|timelines?)\b/i;
const scope = /范围|裁剪|精简|砍掉|先不做|\b(scope|prune|cut|can wait|defer)\b/i;
const tracking =
  /进度|进展|跟进|跟踪|追踪|盯办|复盘|风险|阻塞|\b(progress|status|tracking|track|risks?|blockers?|reviews?|check[ -]?ins?|follow[ -]?up)\b/i;
const plan =
  /规划|路线图|迭代|项目计划|产品计划|拆解任务|拆任务|\b(road[ -]?maps?|sprints?|mvp|backlog|planning)\b|\b(?:project|product|release) plan\b|\bplan\b.{0,64}\b(?:product|project|app|release|feature|tool)\b/i;
const unrelated =
  /跨项目|多个项目|两个项目|项目之间|人手分配|资源冲突|个人优先|私人|家务|日程|日历|订票|订餐|订酒店|机票|生活|晨报|\b(personal|calendar|errands?|flights?|dinner|hotel|cross[ -]project|(?:across|between|two|multiple) (?:\w+ )?projects|morning brief)\b/i;

export function isProject(text: string) {
  if (unrelated.test(text)) return false;
  return (
    inbox.test(text) ||
    spec.test(text) ||
    requirements.test(text) ||
    milestone.test(text) ||
    scope.test(text) ||
    plan.test(text) ||
    (tracking.test(text) &&
      /项目|产品|研发|开发|上线|发布|\b(project|product|development|launch|release)\b/i.test(
        text,
      )) ||
    /(?:交给|委托|请|找|让)\s*PM|\b(?:ask|have|tell|delegate to) (?:the )?pm\b/i.test(text)
  );
}

type Plan = {
  goal: string;
  intro: string;
  card?: InteractionSpec;
  files: ReturnType<typeof productSpec>["files"];
  report: string;
  synthesis: string;
};

function assignment(ctx: Workspace, text: string, locale: Preferences["locale"]): Plan {
  const zh = locale === "zh-CN";
  const feedback = inbox.test(text);
  if (tracking.test(text) && !spec.test(text) && (!plan.test(text) || /迭代|sprint/i.test(text)))
    return review(ctx, text, feedback, zh);
  const product = productSpec(text, locale);
  const goal = feedback
    ? zh
      ? "反馈箱首版：里程碑与验收标准"
      : "Feedback inbox: milestones and acceptance criteria"
    : zh
      ? "首版范围、里程碑与验收标准"
      : "First release: scope, milestones and acceptance criteria";
  return { ...product, goal, card: product.decision };
}

async function deliver(ctx: Workspace, turnId: string, files: Plan["files"]) {
  if (!files.length) return [];
  const dir = `bots/${ctx.botId}/deliverables/${crypto.randomUUID()}`;
  const paths: string[] = [];
  const commits: Array<() => void> = [];
  for (const { name, content, mime } of files) {
    const path = `${dir}/${name}`;
    unwrap(await updateDeliverable(ctx.space.files, path, () => content, ctx.botId));
    const stream = await ctx.space.openFile(path, ctx.signal);
    if (!stream || !Buffer.from(content).equals(await new Response(stream).bytes()))
      fail("conflict");
    paths.push(path);
    commits.push(await registerArtifact(ctx, turnId, path, mime));
  }
  const ids = ctx.db.transaction(() => {
    for (const commit of commits) commit();
    return paths.map((path, i) => registeredArtifactId(ctx, turnId, path, files[i].mime));
  });
  await filesChanged(ctx, paths);
  return ids;
}

export async function direct(
  ctx: Workspace,
  turnId: string,
  text: string,
  locale: Preferences["locale"],
) {
  const zh = locale === "zh-CN";
  if (unrelated.test(text) || (!isProject(text) && /优先级|先做什么|priorit/i.test(text)))
    return [
      zh
        ? "这件事请找 CoS 统筹。把冲突的安排、最晚时间和谁在等结果告诉 CoS。我只负责项目范围、验收和进度。"
        : "Please take this to CoS with the conflicting commitments, deadlines and who is waiting. I handle project scope, acceptance and progress.",
    ];
  if (/^(?:开启盯办：|Start tracking:)/i.test(text))
    return [
      zh
        ? "请在原盯办卡片上确认时间和频率。复制选项不会启动盯办。"
        : "Use the original tracking card to confirm the schedule. Pasting a choice won’t start it.",
    ];
  if (!isProject(text) && !tracking.test(text))
    return [
      zh
        ? "先说一位使用者和他卡住的那一步。我可以帮你定首版范围、写 PRD 或跟进项目风险。个人安排请找 CoS。"
        : "Tell me who got stuck and at which step. I can narrow scope, write a PRD or track project risks. For personal tasks, ask CoS.",
    ];
  if (!tracking.test(text) && !spec.test(text)) {
    if (milestone.test(text) || /对比|取舍|比较|compar|trade[ -]?off/i.test(text)) {
      const product = productSpec(text, locale);
      return [product.synthesis, block(product.comparison)];
    }
    if (scope.test(text)) {
      const product = productSpec(text, locale);
      return [product.intro, block(product.scope)];
    }
  }
  const job = assignment(ctx, text, locale);
  await deliver(ctx, turnId, job.files);
  return [job.intro, ...(job.card ? [block(job.card)] : [])];
}

type Dispatch = Awaited<ReturnType<typeof tellBot>>;
async function complete(ctx: Workspace, pm: Workspace, task: Dispatch, job: Plan, zh: boolean) {
  const { handoffId, targetTurnId } = task;
  let synthesis: string | undefined;
  try {
    await Bun.sleep(700);
    ctx.signal.throwIfAborted();
    const artifactIds = await deliver(pm, targetTurnId, job.files);
    const result = await reportBot(pm, targetTurnId, "project-result", {
      handoffId,
      artifactIds,
      report: job.report,
    });
    synthesis = result.reportTurnId;
    await finishOfflineHandoff(pm, targetTurnId, job.intro + (job.card ? block(job.card) : ""));
    const decision = pm.db
      .select({ title: decisions.title, status: decisions.status })
      .from(decisions)
      .where(
        and(
          eq(decisions.userId, pm.userId),
          eq(decisions.botId, pm.botId),
          eq(decisions.cohubSessionId, pm.mainSessionId),
          eq(decisions.cohubTurnId, targetTurnId),
        ),
      )
      .get();
    if (job.card && decision?.title !== job.card.component.title) fail("conflict");
    const name = projectLead(ctx);
    const next =
      decision?.status === "pending"
        ? zh
          ? `\n\n待拍板 · 到 ${name} 对话确认「${decision.title}」`
          : `\n\nOpen decision in ${name}’s chat: ${decision.title}`
        : "";
    await finishOfflineHandoff(ctx, synthesis, job.synthesis + next);
  } catch {
    if (synthesis) await finishOfflineHandoff(ctx, synthesis, null);
    else await finishOfflineHandoff(pm, targetTurnId, null);
  }
}

export async function delegate(
  ctx: Workspace,
  turnId: string,
  text: string,
  locale: Preferences["locale"],
) {
  const zh = locale === "zh-CN";
  const pm = forBot(ctx, "pm");
  const job = assignment(pm, text, locale);
  const task = await tellBot(ctx, turnId, "project", {
    toBotId: pm.botId,
    goal: job.goal,
    context: text.slice(0, 8000),
  });
  if (task.submitted) {
    if (ctx.signal.aborted) await finishOfflineHandoff(pm, task.targetTurnId, null);
    else ctx.background(complete(ctx, pm, task, job, zh));
  }
  const name = projectLead(ctx);
  return [
    zh
      ? `${name} 已接手。我会汇总建议和需要你确认的事。`
      : `${name} has the assignment. I’ll bring back a recommendation and any open choices.`,
  ];
}
