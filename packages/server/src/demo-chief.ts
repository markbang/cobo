import type { InteractionSpec, Preferences, WorkbenchSnapshot } from "@cobo/protocol";
import { demoCards } from "./demo-cards";

export function label(value: string) {
  return value
    .replace(/[<>`*_[\]\\~#|]/g, "")
    .replace(/\s+/g, " ")
    .slice(0, 96);
}

export function block(spec: InteractionSpec) {
  return `\n\n<interaction-json>${JSON.stringify(spec)}</interaction-json>`;
}

function weekday(zh: boolean) {
  const card = block({
    version: 1,
    fallback: zh ? "晨报选 08:00 还是 09:00？" : "Briefing at 08:00 or 09:00?",
    component: {
      kind: "decision",
      title: zh ? "工作日几点看晨报？" : "When should your weekday briefing arrive?",
      options: [
        { id: "early", label: "08:00" },
        { id: "later", label: "09:00" },
      ],
    },
  });
  return [
    zh ? "工作日的晨报，" : "For your weekday briefing, ",
    zh
      ? "我建议先列今天的日程，再列需要你拍板的事。"
      : "I’d put your calendar first, then decisions that need your attention.",
    card.slice(0, 10),
    card.slice(10, 35),
    card.slice(35, -6),
    card.slice(-6),
  ];
}

function brief(state: WorkbenchSnapshot, weekly: boolean, zh: boolean) {
  const pending = state.decisions.filter((d) => d.status === "pending");
  const failed = state.loops.filter((loop) => loop.enabled && loop.lastRun?.status === "failed");
  const reports =
    state.handoffs?.filter(
      (job) =>
        job.status === "completed" && job.updatedAt >= Date.now() - (weekly ? 7 : 1) * 86400000,
    ) ?? [];
  const title = weekly ? (zh ? "周报" : "Weekly brief") : zh ? "今日简报" : "Daily brief";
  const lines = [
    pending.length
      ? zh
        ? `${pending.length} 项待拍板`
        : `${pending.length} open decisions`
      : zh
        ? "暂无待拍板事项。"
        : "No open decisions.",
  ];
  for (const item of pending.slice(0, 3)) {
    const bot = state.bots?.find((bot) => bot.slug === item.botId);
    lines.push(`- ${label(bot?.name ?? "CoS")} · ${label(item.title)}`);
  }
  if (failed.length)
    lines.push(
      zh
        ? `有 ${failed.length} 项盯办上次未完成，需检查。`
        : `Check ${failed.length} failed reviews.`,
    );
  const last = reports.at(-1);
  if (last) lines.push((zh ? "最近回报：" : "Latest report: ") + label(last.goal));
  lines.push(
    zh
      ? "没有可靠的日历和截止时间记录。先处理有人等结果的决定，其余留到下一次复盘。"
      : "No calendar or due dates are verified. Unblock people waiting on a decision first; defer the rest to the next review.",
  );
  return `**${title}** · ${lines.join("\n")}`;
}

export function executive(text: string, locale: Preferences["locale"], state: WorkbenchSnapshot) {
  const zh = locale === "zh-CN";
  const time = /^(08:00|09:00)$/.exec(text)?.[1];
  if (time)
    return zh
      ? ["选好了，", `工作日晨报时间是 ${time}。`]
      : ["Got it. ", `Weekday briefings at ${time}.`];
  const legacy = demoCards(text, locale);
  if (legacy) return legacy;
  const briefing = /晨报|日报|简报|早报|\bbrief(?:ing)?\b|daily (?:report|digest)/i.test(text);
  const compare =
    /比较|对比|权衡|取舍|深读|还是|\b(?:compar\w*|versus|vs|trade[ -]?offs?|weigh|in.depth)\b/i.test(
      text,
    );
  if (briefing && compare)
    return [
      zh
        ? "平日建议速览，把时间留给决定。若有争议或需要解释背景，再切到深读。\n\n"
        : "Use a quick scan most days. Switch to depth when a disputed choice needs context.\n\n",
      ...demoCards("方案对比", locale)!,
    ];
  if (/周报|周简报|本周|这周|weekly|this week/i.test(text)) return [brief(state, true, zh)];
  if (briefing && /工作日|安排|整理晨报|weekday|schedul|set up/i.test(text)) return weekday(zh);
  if (briefing || /待拍板|要拍板|哪些.{0,6}决定|open decisions|decisions? due/i.test(text))
    return [brief(state, false, zh)];
  if (compare)
    return [
      zh
        ? "关键假设还没验证时，建议先小范围试行。如果等待会错过不可撤回的窗口，再考虑一次投入。"
        : "Pilot first while the key assumption is untested. Commit now only if waiting would close a one-time window.",
      block({
        version: 1,
        fallback: zh ? "先试行还是直接投入？" : "Pilot or commit now?",
        component: {
          kind: "comparison",
          title: zh ? "先承担哪种成本？" : "Which cost can you accept?",
          options: [
            {
              id: "pilot",
              label: zh ? "先试行" : "Pilot first",
              benefit: zh ? "可低成本撤回" : "Cheap to reverse",
              tradeoff: zh ? "晚一点全面见效" : "Later full impact",
            },
            {
              id: "commit",
              label: zh ? "直接投入" : "Commit now",
              benefit: zh ? "抢在窗口关闭前行动" : "Act before the window closes",
              tradeoff: zh ? "判断错了返工更多" : "More rework if wrong",
            },
          ],
        },
      }),
    ];
  const prioritize = zh
    ? "先保住过期就无法补救的承诺，再处理有人等你拍板的事。能撤回、没人被卡住的事可以晚些做。"
    : "Protect commitments that expire first, then unblock people waiting on you. Reversible work that blocks nobody can wait.";
  if (/拍板|决策|决定|怎么选|\b(decide|decision|choose)\b/i.test(text))
    return [
      prioritize,
      block({
        version: 1,
        fallback: zh ? "先保截止时间还是先解除阻塞？" : "Deadline or blocker first?",
        component: {
          kind: "decision",
          title: zh ? "今天先保哪一项？" : "What comes first today?",
          options: [
            { id: "deadline", label: zh ? "守住截止时间" : "Protect the deadline" },
            { id: "unblock", label: zh ? "让同事先能开工" : "Unblock teammates" },
          ],
        },
      }),
    ];
  if (
    /优先|先做|轻重|安排|日程|分配|\b(priorit\w*|first|triage|calendar|schedul\w*|resources)\b/i.test(
      text,
    )
  )
    return [
      prioritize,
      zh
        ? "\n\n请列出冲突的事项、最晚时间和谁在等，我来排出顺序。"
        : "\n\nSend the conflicting items, deadlines and who is waiting so I can rank them.",
    ];
  return [
    zh
      ? "我负责排优先级、整理简报和协调分工。今天最不能耽误的事是什么？"
      : "I coordinate the team, prioritize work and prepare briefs. What must not slip today?",
  ];
}
