import type { HookTriggerSpec, LoopSpec } from "@cobo/protocol";
import { Button, Toggle } from "@cobo/ui";
import { CalendarClock, FolderSync, Play, Plus, Webhook } from "lucide-react";
import { useId, useState } from "react";
import { useAction, useCobo, useWriteKey } from "./connection";
import { Owner, PanelScope, useEditorTrigger, type Scope } from "./feed";
import { LatestRun } from "./loop-run";
import { WebhookSetup } from "./loop-webhook";
import { schedule, scheduleLabel, schedules } from "./model";
import "./loops.css";

function Loop({ loop, team }: { loop: LoopSpec; team: boolean }) {
  const { t, locale, changes, setLoopEnabled, runLoop } = useCobo();
  const { busy, run, error } = useAction();
  const { keyFor, clearKey } = useWriteKey();
  const change = changes.get(`loop:${loop.id}`);
  const heading = useId();
  const { trigger } = loop;
  const Icon = { schedule: CalendarClock, change: FolderSync, webhook: Webhook }[trigger.kind];
  const label =
    trigger.kind === "webhook"
      ? t("收到 Webhook 时", "On webhook receipt")
      : trigger.kind === "change" && trigger.source === "deliverables"
        ? t("交付物变更时", "When deliverables change")
        : scheduleLabel(trigger, locale);
  return (
    <article className="loop panel-loop" aria-labelledby={heading}>
      {team && <Owner botId={loop.botId} />}
      <div className="caption">
        <Icon size={20} aria-hidden="true" />
        <div>
          <h2 id={heading}>{loop.title}</h2>
          <p className="muted">
            {!loop.enabled && t("已暂停 · ", "Paused · ")}
            {label}
          </p>
        </div>
      </div>
      <Toggle
        label={`${loop.enabled ? t("暂停", "Pause") : t("启用", "Resume")} ${loop.title}`}
        checked={loop.enabled}
        onCheckedChange={(enabled) => setLoopEnabled(loop.id, enabled)}
      />
      <div className="actions loop-actions">
        <LatestRun loop={loop} locale={locale} />
        <Button
          tone="choice"
          disabled={!loop.enabled || busy || (change !== undefined && change !== "failed")}
          aria-busy={busy}
          aria-label={`${t("立即试跑", "Run now")} ${loop.title}`}
          onClick={async () => {
            if (await run(() => runLoop(loop.id, keyFor(loop.id)))) clearKey();
          }}
        >
          <Play size={15} aria-hidden="true" />
          {busy ? t("试跑中…", "Starting…") : t("立即试跑", "Run now")}
        </Button>
        {trigger.kind === "webhook" && <WebhookSetup loop={loop} />}
      </div>
      {change === "failed" && <p role="alert">{t("未能更新盯办。", "Couldn’t update loop.")}</p>}
      {error}
    </article>
  );
}

function NewLoop({ close }: { close: () => void }) {
  const { t, botId, locale, createLoop } = useCobo();
  const { busy, run, error } = useAction();
  const { keyFor, clearKey } = useWriteKey();
  const [kind, setKind] = useState<HookTriggerSpec["kind"]>("schedule");
  const [title, setTitle] = useState("");
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return (
    <form
      aria-label={t("新建盯办", "New loop")}
      method="post"
      className="stack loop-form"
      onSubmit={async (event) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        let trigger: HookTriggerSpec;
        if (kind === "schedule") {
          trigger = schedule(
            String(data.get("time")),
            data.get("days") as keyof typeof schedules,
            timezone,
          );
        } else if (kind === "change") {
          trigger = { kind, source: data.get("source") === "memory" ? "memory" : "deliverables" };
        } else trigger = { kind };
        const input = { title: title.trim(), trigger, botId };
        if (await run(() => createLoop(input, keyFor(input)))) {
          clearKey();
          close();
        }
      }}
    >
      <label>
        {t("盯办事项", "What should I track?")}
        <input
          autoFocus
          name="title"
          required
          maxLength={256}
          disabled={busy}
          value={title}
          onChange={(event) => setTitle(event.target.value)}
        />
      </label>
      <label>
        {t("触发方式", "Trigger")}
        <select
          name="trigger"
          value={kind}
          disabled={busy}
          onChange={(event) => setKind(event.target.value as HookTriggerSpec["kind"])}
        >
          <option value="schedule">{t("定时", "Schedule")}</option>
          <option value="change">{t("文件变更", "File change")}</option>
          <option value="webhook">{t("外部 Webhook", "External webhook")}</option>
        </select>
      </label>
      {kind === "schedule" && (
        <>
          <div className="row schedule">
            <label>
              {t("重复", "Repeat")}
              <select name="days" disabled={busy}>
                {Object.entries(schedules).map(([id, frequency]) => (
                  <option key={id} value={id}>
                    {frequency[locale]}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {t("时间", "Time")}
              <input name="time" type="time" required disabled={busy} defaultValue="09:00" />
            </label>
          </div>
          <span className="muted">{timezone}</span>
        </>
      )}
      {kind === "change" && (
        <label>
          {t("关注内容", "Watch for changes to")}
          <select name="source" disabled={busy}>
            <option value="memory">{t("记忆", "Memory")}</option>
            <option value="deliverables">{t("交付物", "Deliverables")}</option>
          </select>
        </label>
      )}
      {error}
      <div className="actions">
        <Button tone="primary" type="submit" disabled={!title.trim() || busy} aria-busy={busy}>
          {busy ? t("创建中…", "Creating…") : t("创建", "Create")}
        </Button>
        <Button type="button" disabled={busy} onClick={close}>
          {t("取消", "Cancel")}
        </Button>
      </div>
    </form>
  );
}

export function Loops() {
  const { botId } = useCobo();
  return <BotLoops key={botId} />;
}

function BotLoops() {
  const { t, snapshot, botId } = useCobo();
  const [scope, setScope] = useState<Scope>("bot");
  const team = scope === "team";
  const [adding, setAdding] = useState(false);
  const opener = useEditorTrigger(adding);
  const loops = snapshot!.loops.filter((loop) => team || (loop.botId ?? "cos") === botId);
  return (
    <>
      <PanelScope value={scope} onChange={setScope} />
      {adding ? (
        <>
          {team && <Owner botId={botId} />}
          <NewLoop close={() => setAdding(false)} />
        </>
      ) : (
        <Button ref={opener} tone="soft" onClick={() => setAdding(true)}>
          <Plus size={18} />
          {t("新建盯办", "New loop")}
        </Button>
      )}
      {!loops.length && !adding && (
        <p className="empty">
          <CalendarClock aria-hidden="true" />
          {t("暂无盯办", "No loops yet")}
        </p>
      )}
      {loops.map((loop) => (
        <Loop key={loop.id} loop={loop} team={team} />
      ))}
    </>
  );
}
