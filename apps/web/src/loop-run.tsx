import type { LoopSpec } from "@cobo/protocol";
import { translator, type Locale } from "./model";

export function LatestRun({ loop, locale }: { loop: LoopSpec; locale: Locale }) {
  const t = translator(locale);
  const { lastTriggeredAt, lastRun } = loop;
  const time = lastTriggeredAt === null ? null : new Date(lastTriggeredAt);
  const status = {
    received: t("已接收", "Received"),
    submitted: t("已提交", "Submitted"),
    completed: t("已完成", "Completed"),
    failed: t("运行失败", "Failed"),
  };
  return (
    <div className="loop-run" role="status">
      <div className="actions muted">
        {time && Number.isFinite(time.getTime()) && (
          <time dateTime={time.toISOString()}>
            {time.toLocaleString(locale, { dateStyle: "short", timeStyle: "short" })}
          </time>
        )}
        {lastRun ? (
          <span data-run={lastRun.status}>{status[lastRun.status]}</span>
        ) : time ? (
          t("已触发", "Triggered")
        ) : (
          t("尚未触发", "Not triggered yet")
        )}
      </div>
      {lastRun?.summary && <p>{lastRun.summary}</p>}
    </div>
  );
}
