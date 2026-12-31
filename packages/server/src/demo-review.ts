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

const frequencies: [keyof typeof days, RegExp][] = [
  ["friday", /(?:每个?)?(?:周|星期|礼拜)五|\b(?:(?:every|each)\s+)?fridays?\b/i],
  ["monday", /(?:每个?)?(?:周|星期|礼拜)一|\b(?:(?:every|each)\s+)?mondays?\b/i],
  ["weekdays", /(?:每个?)?工作日|\b(?:(?:every|each)\s+)?weekdays?\b/i],
  ["daily", /每天|每日|\b(?:daily|(?:every|each) day)\b/i],
];
const weekly = /每周一次|每周(?![一二两三四五六日天末])|\b(?:every|each) week\b/i;
const recurring =
  /定期|周期|盯办|持续|每|工作日|\b(every|each|daily|weekly|weekdays|mondays|fridays|recurring|regularly|loop)\b/i;
const otherFrequency =
  /每|隔|双周|(?:周|星期|礼拜)[一二三四五六日天末]|工作日|[、和或至到][一二三四五六日天]|\b(?:every|each|daily|(?:mon|tues|wednes|thurs|fri|satur|sun|week)days?|mon|tue|wed|thu|fri|sat|sun|weekends?|bi-?weekly|fortnightly|monthly|quarterly|yearly)\b/i;
const specificDate =
  /[下本这](?:周|星期|礼拜)[一二三四五六日天]|明天|后天|\d[月/-]\d|\b(?:tomorrow|(?:next|this) \w+day)\b/i;
const clock =
  /(?:\bat\s+)?(?:(上午|早上|凌晨|中午|下午|晚上)\s*)?(?<![-\d])(\d{1,2}|十[一二]?|[一二两三四五六七八九])(?::(\d{2})|\s*[点时](半|\d{1,2})?分?|(?=\s*[ap]\.?m\b))(?:\s*([ap])\.?m\b)?/i;
const otherTime =
  /\d|[一二两三四五六七八九十几][点时分刻]|上午|早上|凌晨|中午|下午|晚上|\b(?:at|noon|midnight|morning|afternoon|evening|utc|gmt)\b/i;
const hours = "零 一 二 三 四 五 六 七 八 九 十 十一 十二".split(" ");

function reviewTime(text: string) {
  const first = clock.exec(text);
  if (otherTime.test(text.replace(clock, " "))) return null;
  if (!first) return "16:00";
  const [, period, hour, minutes, spoken, meridiem] = first;
  let h = /^\d/.test(hour) ? Number(hour) : hours.indexOf(hour.replace("两", "二"));
  const m = spoken === "半" ? 30 : Number(minutes ?? spoken ?? 0);
  if (h < 0 || h > 23 || m > 59 || (period && meridiem)) return null;
  if (period || meridiem) {
    if (h < 1 || h > 12) return null;
    h = (h % 12) + (/中午|下午|晚上|p/i.test(period || meridiem) ? 12 : 0);
  }
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

function reviewSchedule(text: string) {
  const request = text.normalize("NFKC");
  const remaining = request.replace(weekly, " ");
  const selected = frequencies.find(([, pattern]) => pattern.test(remaining));
  const rest = selected ? remaining.replace(selected[1], " ") : remaining;
  if (specificDate.test(request) || otherFrequency.test(rest)) return null;
  if (!recurring.test(request)) return selected || clock.test(rest) ? null : undefined;
  const time = reviewTime(rest);
  return time ? { time, frequency: selected?.[0] ?? "friday" } : null;
}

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
  const schedule = reviewSchedule(text);
  if (schedule === null) {
    const ask = zh
      ? `尚未开启盯办。请选择每周五、每周一、工作日或每天，并给出一个时间（上海时间）。例如「每周一 09:30 ${goal}」。`
      : `Tracking hasn’t started. Choose every Friday, every Monday, weekdays or daily, and specify one time (Shanghai time). For example: “${goal} every Monday at 09:30.”`;
    return { goal, intro: ask, report: ask, synthesis: ask, files: [] };
  }
  const card: InteractionSpec | undefined = schedule
    ? {
        version: 1,
        fallback: zh
          ? `确认后按所选频率和时间盯办：${title}（上海时间）。`
          : `Confirm the time and frequency to start tracking: ${title} (Shanghai time).`,
        component: {
          kind: "brief",
          title: heading(title, zh),
          time: schedule.time,
          parameters: [
            {
              id: "pm-review",
              label: zh ? "频率" : "Frequency",
              optionId: schedule.frequency,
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
  const intro = schedule
    ? zh
      ? "确认后，我会定期核对 PM 的交付记录和待拍板事项。没有验收结果，不把交付当作完成。"
      : "Confirm to start checking PM files and open decisions. I won’t count a delivery as completion without test results."
    : summary;
  const report = schedule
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
