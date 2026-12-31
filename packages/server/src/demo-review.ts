import type { InteractionAction, InteractionSpec } from "@cobo/protocol";
import { and, count, eq, ne } from "drizzle-orm";
import { readViewer } from "./auth";
import type { Prompt } from "./cohub";
import { artifacts, bots, decisions, loops, type CoboDatabase } from "./db";
import { createLoop } from "./loops";
import type { Workspace } from "./service";

const reviewTitles = {
  feedback: { "zh-CN": "反馈箱进度与风险", en: "Feedback inbox progress and risks" },
  project: { "zh-CN": "项目进度与风险", en: "Project progress and risks" },
};
const titles = Object.values(reviewTitles).flatMap((entry) => Object.values(entry));
const heading = (title: string, zh: boolean) =>
  zh ? `开启盯办：${title}（上海时间）` : `Start tracking: ${title} (Shanghai time)`;
const timezone = "Asia/Shanghai";
const days = { friday: "5", monday: "1", weekdays: "1-5", daily: "*" };

function progress(db: CoboDatabase, userId: string, zh: boolean) {
  const files = db
    .select({ n: count() })
    .from(artifacts)
    .where(and(eq(artifacts.userId, userId), eq(artifacts.botId, "pm")))
    .get()!.n;
  const open = db
    .select({ n: count() })
    .from(decisions)
    .where(
      and(
        eq(decisions.userId, userId),
        eq(decisions.botId, "pm"),
        ne(decisions.kind, "brief"),
        eq(decisions.status, "pending"),
      ),
    )
    .get()!.n;
  return zh
    ? `PM 共登记 ${files} 份文件，${open} 项待拍板。还不能据此判断进度。请补充最近一次验收结果和卡住的步骤。`
    : `PM has ${files} files on record and ${open} open decisions. That does not establish progress. Share the latest test result and the first blocked step.`;
}

// Only submit(), never a chat stream, runs an automated check.
export function demoCheck(db: CoboDatabase, userId: string, input: Prompt) {
  const id = /^\[cobo-loop:([\w-]+)\]\n/.exec(input.text)?.[1];
  if (!id) return [];
  const zh = readViewer(db, userId).preferences.locale === "zh-CN";
  const title = input.text.split("\n")[1];
  if (
    titles.includes(title) &&
    db
      .select({ id: loops.id })
      .from(loops)
      .innerJoin(bots, and(eq(loops.userId, bots.userId), eq(loops.botId, bots.slug)))
      .where(
        and(
          eq(loops.userId, userId),
          eq(loops.botId, "pm"),
          eq(loops.id, id),
          eq(bots.mainSessionId, input.sessionId),
        ),
      )
      .get()
  )
    return [`${title} · ${progress(db, userId, zh)}`];
  return [
    zh ? `${title}：已检查，没有待处理事项。` : `${title}: Checked, nothing needs attention.`,
  ];
}

export function review(ctx: Workspace, text: string, inbox: boolean, zh: boolean) {
  const title = reviewTitles[inbox ? "feedback" : "project"][zh ? "zh-CN" : "en"];
  const goal = zh ? `复盘${title}` : `Review ${title}`;
  const summary = progress(ctx.db, ctx.userId, zh);
  const recurring =
    /定期|周期|每[日天周个]|工作日|盯办|持续|\b(daily|weekly|every|weekdays|recurring|regularly|fridays|mondays|loop)\b/i.test(
      text,
    );
  const frequency = /工作日|weekdays?/i.test(text)
    ? "weekdays"
    : /每天|每日|daily|every day/i.test(text)
      ? "daily"
      : /周一|monday/i.test(text)
        ? "monday"
        : "friday";
  const time = /\b(?:[01]\d|2[0-3]):[0-5]\d\b/.exec(text)?.[0] ?? "16:00";
  const card: InteractionSpec | undefined = recurring
    ? {
        version: 1,
        fallback: zh
          ? `确认后按所选频率和时间盯办：${title}（上海时间）。`
          : `Confirm the time and frequency to start tracking: ${title} (Shanghai time).`,
        component: {
          kind: "brief",
          title: heading(title, zh),
          time,
          parameters: [
            {
              id: "pm-review",
              label: zh ? "频率" : "Frequency",
              optionId: frequency,
              options: [
                { id: "friday", label: zh ? "每周五" : "Every Friday" },
                { id: "monday", label: zh ? "每周一" : "Every Monday" },
                { id: "weekdays", label: zh ? "工作日" : "Weekdays" },
                { id: "daily", label: zh ? "每天" : "Daily" },
              ],
            },
          ],
        },
      }
    : undefined;
  const intro = recurring
    ? zh
      ? "确认后，我会定期核对 PM 的交付记录和待拍板事项。没有验收结果，不把交付当作完成。"
      : "Confirm to start checking PM files and open decisions. I won’t count a delivery as completion without test results."
    : summary;
  const report = recurring
    ? zh
      ? "复盘安排已拟好，确认前不会启动。"
      : "The review schedule is ready but will not start without confirmation."
    : summary;
  const synthesis = zh
    ? "建议先核实验收证据，再决定是否调整工期。"
    : "Check the test evidence before moving the deadline.";
  return { goal, intro, report, card, synthesis, files: [] };
}

export async function confirmReview(
  ctx: Workspace,
  card: InteractionSpec["component"],
  action: InteractionAction,
  zh: boolean,
) {
  if (
    ctx.botId !== "pm" ||
    card.kind !== "brief" ||
    action.type !== "brief.confirm" ||
    card.parameters[0].id !== "pm-review"
  )
    return;
  const title = titles.find(
    (name) => card.title === heading(name, true) || card.title === heading(name, false),
  );
  const frequency = action.parameters[0].optionId;
  if (!title || !Object.hasOwn(days, frequency)) return;
  const [hour, minute] = action.time.split(":").map(Number);
  const cron = `${minute} ${hour} * * ${days[frequency as keyof typeof days]}`;
  await createLoop(ctx, { botId: ctx.botId, title, trigger: { kind: "schedule", cron, timezone } });
  const label = card.parameters[0].options.find((item) => item.id === frequency)!.label;
  return zh
    ? `已开启盯办：${title}。${label} ${action.time}（上海时间），可在「盯办」里暂停。`
    : `Tracking ${title}. ${label} at ${action.time} (Shanghai time). Pause it in Loops.`;
}
