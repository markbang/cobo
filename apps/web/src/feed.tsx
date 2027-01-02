import type { NotificationItem, Preferences } from "@cobo/protocol";
import { BotAvatar, Button, Toggle } from "@cobo/ui";
import { Bell, Check, LogOut, Users } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useAction, useCobo } from "./connection";
import { Decision } from "./interactions";
import { MemberAvatar } from "./member-avatar";
import { isResetBlocked } from "./team-model";
import "./panels.css";

export function Owner({ botId = "cos", only = false }: { botId?: string; only?: boolean }) {
  const { snapshot, t } = useCobo();
  const bot = snapshot!.bots?.find((member) => member.slug === botId);
  const name = bot?.name ?? (botId === "cos" ? "CoS" : botId);
  return (
    <span className="panel-owner">
      {bot ? <MemberAvatar bot={bot} size={24} /> : <BotAvatar preset="cos" size={24} />}
      <bdi title={name}>{name}</bdi>
      {only && <span>{t("专属", "only")}</span>}
    </span>
  );
}

export function useEditorTrigger(editing: boolean) {
  const button = useRef<HTMLButtonElement>(null);
  const wasEditing = useRef(false);
  useLayoutEffect(() => {
    if (wasEditing.current && !editing && document.activeElement === document.body)
      button.current?.focus();
    wasEditing.current = editing;
  }, [editing]);
  return button;
}

export type Scope = "bot" | "team";

export function PanelScope({
  value,
  onChange,
  memory = false,
}: {
  value: Scope;
  onChange: (value: Scope) => void;
  memory?: boolean;
}) {
  const { t, botId } = useCobo();
  const name = useId();
  const scope = useRef<HTMLDivElement>(null);
  const choices: Scope[] = memory ? ["team", "bot"] : ["bot", "team"];
  useEffect(() => {
    const drawer = scope.current?.closest("dialog");
    const reset = () => {
      if (!drawer?.open && matchMedia("(min-width: 840px)").matches)
        onChange(memory ? "team" : "bot");
    };
    drawer?.addEventListener("close", reset);
    return () => drawer?.removeEventListener("close", reset);
  }, [memory, onChange]);
  return (
    <div
      ref={scope}
      className="panel-scope"
      role="radiogroup"
      aria-label={memory ? t("记忆范围", "Memory scope") : t("查看范围", "Show")}
    >
      {choices.map((choice) => (
        <label key={choice}>
          <input
            type="radio"
            name={name}
            value={choice}
            checked={value === choice}
            onChange={() => onChange(choice)}
          />
          {choice === "team" ? (
            <>
              <Users size={17} aria-hidden="true" />
              {memory ? t("共享", "Shared") : t("全部", "All bots")}
            </>
          ) : (
            <Owner botId={botId} only={memory} />
          )}
        </label>
      ))}
    </div>
  );
}

function Notice({ item }: { item: NotificationItem }) {
  const { t, locale, changes, markRead } = useCobo();
  const quiet = item.delivery === "silent";
  const date = new Date(item.createdAt);
  return (
    <article className="panel-update">
      <Owner botId={item.botId} />
      <p>{item.title}</p>
      <div className="row muted">
        <time>
          {quiet && t("静默 · ", "Quiet · ")}
          {date.toLocaleString(locale, { dateStyle: "short", timeStyle: "short" })}
        </time>
        {item.readAt === null ? (
          <Button onClick={() => markRead(item)}>
            <Check size={15} aria-hidden="true" />
            {t("标为已读", "Mark read")}
          </Button>
        ) : (
          t("已读", "Read")
        )}
      </div>
      {changes.get(`read:${item.id}`) === "failed" && item.readAt === null && (
        <p role="alert">{t("未能标为已读。", "Couldn’t mark as read.")}</p>
      )}
    </article>
  );
}

export function Feed() {
  const { snapshot, t } = useCobo();
  const { decisions, notifications } = snapshot!;
  return (
    <>
      {decisions
        .filter((card) => card.status === "pending")
        .map((card) => (
          <article key={card.id} className="panel-decision">
            <Owner botId={card.botId} />
            <Decision card={card} />
          </article>
        ))}
      <section className="panel-updates">
        {notifications.length ? (
          <>
            <h2>{t("提醒", "Updates")}</h2>
            {notifications.map((item) => (
              <Notice key={item.id} item={item} />
            ))}
          </>
        ) : (
          <p className="empty">
            <Bell aria-hidden="true" />
            {t("暂无提醒", "No updates yet")}
          </p>
        )}
      </section>
    </>
  );
}

export function ResetContext() {
  const { snapshot, botId, t, resetContext } = useCobo();
  const { run, busy, error } = useAction();
  const [done, setDone] = useState(false);
  const id = useId();
  const active = isResetBlocked(snapshot!, botId);
  useEffect(() => {
    if (!done) return;
    const timer = setTimeout(() => setDone(false), 4000);
    return () => clearTimeout(timer);
  }, [done]);
  function message() {
    if (busy) return t("正在重置…", "Resetting…");
    if (done) return t("上下文已重置。", "Context reset.");
    if (active) return t("处理中…", "Working…");
    if (error)
      return t("未能确认重置结果，请刷新后重试。", "Couldn’t confirm reset. Refresh and retry.");
    return null;
  }
  return (
    <div className="panel-context">
      <div className="row">
        <div id={id}>
          <Owner botId={botId} />
        </div>
        <Button
          tone="soft"
          aria-describedby={`${id} ${id}-status`}
          aria-busy={busy}
          pendingAnnouncement=""
          disabled={active || busy || done}
          focusableWhenDisabled
          onClick={async () => {
            if (await run(resetContext)) setDone(true);
          }}
        >
          {t("重置上下文", "Reset context")}
        </Button>
      </div>
      <p className="muted" id={`${id}-status`} role={error && !active ? "alert" : "status"}>
        {message()}
      </p>
    </div>
  );
}

export function Settings() {
  const { snapshot, t, botId, agentAllowed, revokeAgent, changePreference, changes } = useCobo();
  const { api, run, busy, error } = useAction();
  const { displayName, preferences } = snapshot!.viewer;
  const failed = Object.keys(preferences).some((field) => changes.get(field) === "failed");
  return (
    <>
      <h2>{displayName}</h2>
      <label className="row">
        {t("语言", "Language")}
        <select
          value={preferences.locale}
          disabled={busy}
          onChange={(event) =>
            changePreference("locale", event.target.value as Preferences["locale"])
          }
        >
          <option value="zh-CN" lang="zh-CN">
            简体中文
          </option>
          <option value="en" lang="en">
            English
          </option>
        </select>
      </label>
      <label className="row">
        {t("外观", "Theme")}
        <select
          value={preferences.theme}
          disabled={busy}
          onChange={(event) =>
            changePreference("theme", event.target.value as Preferences["theme"])
          }
        >
          <option value="system">{t("跟随系统", "System")}</option>
          <option value="light">{t("浅色", "Light")}</option>
          <option value="dark">{t("深色", "Dark")}</option>
        </select>
      </label>
      {snapshot!.agent && agentAllowed && (
        <>
          <ResetContext key={botId} />
          <Button tone="soft" onClick={revokeAgent}>
            {t("撤销此浏览器的执行授权", "Revoke task access in this browser")}
          </Button>
        </>
      )}
      {snapshot!.chatOnly ? (
        <p className="muted">{t("直聊模式", "Chat only")}</p>
      ) : (
        <div className="row panel-settings">
          {t("显示提醒横幅", "Show banners")}
          <Toggle
            label={t("显示提醒横幅", "Show banners")}
            checked={preferences.notifications}
            disabled={busy}
            onCheckedChange={(notifications) => changePreference("notifications", notifications)}
          />
        </div>
      )}
      {failed && <p role="alert">{t("未能保存设置。", "Couldn’t save settings.")}</p>}
      {error}
      <Button tone="soft" disabled={busy} onClick={() => run(() => api.logout())}>
        <LogOut size={16} />
        {t("退出登录", "Sign out")}
      </Button>
    </>
  );
}
