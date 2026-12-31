import type {
  DecisionCard,
  LoopSpec,
  Preferences,
  ThreadItem,
  WorkbenchSnapshot,
} from "@cobo/protocol";

export type Locale = Preferences["locale"];
export const translator = (locale: Locale) => (zh: string, en: string) =>
  locale === "zh-CN" ? zh : en;

export function newer(current: WorkbenchSnapshot | null, next: WorkbenchSnapshot) {
  if (!current || (current.viewer.id === next.viewer.id && next.cursor > current.cursor))
    return next;
  return current;
}

export function agentState(thread: ThreadItem[], pending: boolean) {
  const latest = thread.at(-1);
  if (latest?.status === "failed") return "failed";
  if (latest?.role === "user" || (latest?.status === "streaming" && !latest.parts.length))
    return "thinking";
  if (latest?.status === "streaming") return "working";
  if (pending) return "waiting";
  return "complete";
}

export function decisionAt(decisions: DecisionCard[], messageId: string, blockId: string) {
  return decisions.find((card) => card.messageId === messageId && card.blockId === blockId);
}

export function briefActionLabel(card: Extract<DecisionCard, { kind: "brief" }>, locale: Locale) {
  const t = translator(locale);
  return card.botId === "pm" && card.parameters[0]?.id === "pm-review"
    ? t("确认开启盯办", "Start tracking")
    : t("确认简报", "Confirm briefing");
}

export const schedules = {
  daily: { days: "*", "zh-CN": "每天", en: "Daily" },
  weekdays: { days: "1-5", "zh-CN": "周一至周五", en: "Weekdays" },
  monday: { days: "1", "zh-CN": "每周一", en: "Mondays" },
  friday: { days: "5", "zh-CN": "每周五", en: "Fridays" },
} as const;

export function schedule(time: string, frequency: keyof typeof schedules, timezone: string) {
  const [hour, minute] = time.split(":").map(Number);
  return {
    kind: "schedule" as const,
    cron: `${minute} ${hour} * * ${schedules[frequency].days}`,
    timezone,
  };
}

export function scheduleLabel(trigger: LoopSpec["trigger"], locale: Locale) {
  const t = translator(locale);
  if (trigger.kind === "webhook") return t("收到外部更新时", "On external updates");
  if (trigger.kind === "change")
    return trigger.source === "memory"
      ? t("记忆变更时", "When memory changes")
      : t("文件更新时", "When files change");
  const [, minute, hour, days] = /^(\d+) (\d+) \* \* (\S+)$/.exec(trigger.cron) ?? [];
  const frequency = Object.values(schedules).find((item) => item.days === days);
  if (!frequency) return `${trigger.cron} · ${trigger.timezone}`;
  return `${frequency[locale]} ${hour.padStart(2, "0")}:${minute.padStart(2, "0")} · ${trigger.timezone}`;
}
