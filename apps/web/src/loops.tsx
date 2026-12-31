import type { LoopSpec } from "@cobo/protocol";
import { Button, Toggle } from "@cobo/ui";
import { CalendarClock, Plus } from "lucide-react";
import { useState } from "react";
import { useAction, useCobo } from "./connection";
import { schedule, scheduleLabel, type schedules } from "./model";

function Loop({ loop }: { loop: LoopSpec }) {
  const { t, locale } = useCobo();
  const { api, busy, run, error } = useAction();
  return (
    <article>
      <div className="row">
        <div>
          <h2>{loop.title}</h2>
          <p className="muted">{scheduleLabel(loop.trigger, locale)}</p>
        </div>
        <Toggle
          label={`${loop.enabled ? t("暂停", "Pause") : t("启用", "Resume")} ${loop.title}`}
          checked={loop.enabled}
          disabled={busy}
          onCheckedChange={(enabled) => run(() => api.updateLoop(loop.id, { enabled }))}
        />
      </div>
      {error}
    </article>
  );
}

export function Loops() {
  const { t, snapshot } = useCobo();
  const { api, busy, run, error } = useAction();
  const [adding, setAdding] = useState(false);
  const [title, setTitle] = useState("");
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const loops = snapshot!.loops;
  return (
    <>
      {adding ? (
        <form
          className="stack"
          onSubmit={async (event) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            const trigger = schedule(
              String(data.get("time")),
              data.get("days") as keyof typeof schedules,
              timezone,
            );
            if (await run(() => api.createLoop({ title, trigger }))) {
              setTitle("");
              setAdding(false);
            }
          }}
        >
          <label>
            {t("盯办事项", "What should I track?")}
            <input
              autoFocus
              required
              maxLength={256}
              disabled={busy}
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              placeholder={t("例如：汇总今天的待办", "For example: Summarize today's tasks")}
            />
          </label>
          <div className="row schedule">
            <label>
              {t("重复", "Repeat")}
              <select name="days" disabled={busy}>
                <option value="daily">{t("每天", "Daily")}</option>
                <option value="weekdays">{t("周一至周五", "Weekdays")}</option>
                <option value="monday">{t("每周一", "Mondays")}</option>
              </select>
            </label>
            <label>
              {t("时间", "Time")}
              <input name="time" type="time" required disabled={busy} defaultValue="09:00" />
            </label>
          </div>
          <span className="muted">{timezone}</span>
          {error}
          <div className="actions">
            <Button tone="primary" type="submit" disabled={!title.trim() || busy}>
              {t("创建", "Create")}
            </Button>
            <Button
              disabled={busy}
              onClick={() => {
                setAdding(false);
                setTitle("");
              }}
            >
              {t("取消", "Cancel")}
            </Button>
          </div>
        </form>
      ) : (
        <Button tone="soft" onClick={() => setAdding(true)}>
          <Plus size={18} />
          {t("新建盯办", "New loop")}
        </Button>
      )}
      {!loops.length && !adding && (
        <p className="empty">
          <CalendarClock />
          {t(
            "设定一个时间，让 Cobo 定期跟进同一件事。",
            "Pick a time for Cobo to check in on a recurring task.",
          )}
        </p>
      )}
      {loops.map((loop) => (
        <Loop key={loop.id} loop={loop} />
      ))}
    </>
  );
}
