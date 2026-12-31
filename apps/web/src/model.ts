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

export const schedules = {
  daily: "*",
  weekdays: "1-5",
  monday: "1",
} as const;

export function schedule(time: string, days: keyof typeof schedules, timezone: string) {
  const [hour, minute] = time.split(":").map(Number);
  return { kind: "schedule" as const, cron: `${minute} ${hour} * * ${schedules[days]}`, timezone };
}

export function scheduleLabel(trigger: LoopSpec["trigger"], locale: Locale) {
  const t = translator(locale);
  if (trigger.kind === "webhook") return t("收到外部更新时", "On external updates");
  if (trigger.kind === "change")
    return trigger.source === "memory"
      ? t("记忆变更时", "When memory changes")
      : t("文件更新时", "When files change");
  const match = /^(\d+) (\d+) \* \* (\*|1-5|1)$/.exec(trigger.cron);
  if (!match) return `${trigger.cron} · ${trigger.timezone}`;
  const [, minute, hour, days] = match;
  const frequency =
    days === "*"
      ? t("每天", "Daily")
      : days === "1"
        ? t("每周一", "Mondays")
        : t("周一至周五", "Weekdays");
  return `${frequency} ${hour.padStart(2, "0")}:${minute.padStart(2, "0")} · ${trigger.timezone}`;
}
