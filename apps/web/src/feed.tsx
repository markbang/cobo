import type { NotificationItem, Preferences } from "@cobo/protocol";
import { Button, Toggle } from "@cobo/ui";
import { Bell, BellOff, Check, LogOut } from "lucide-react";
import { useAction, useCobo } from "./connection";
import { Decision } from "./interactions";

function Notice({ item }: { item: NotificationItem }) {
  const { t, locale } = useCobo();
  const { api, run, busy, error } = useAction();
  const quiet = item.delivery === "silent";
  const date = new Date(item.createdAt);
  return (
    <article className="notice">
      {quiet ? <BellOff size={17} /> : <Bell size={17} />}
      <div>
        <p>{item.title}</p>
        <div className="row muted">
          <span>
            {quiet && t("静默 · ", "Quiet · ")}
            {date.toLocaleString(locale, { dateStyle: "short", timeStyle: "short" })}
          </span>
          {item.readAt === null ? (
            <Button disabled={busy} onClick={() => run(() => api.markRead(item.id))}>
              <Check size={15} />
              {t("标为已读", "Mark read")}
            </Button>
          ) : (
            t("已读", "Read")
          )}
        </div>
        {error}
      </div>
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
          <Decision key={card.id} card={card} />
        ))}
      <section>
        <h2>{t("提醒", "Updates")}</h2>
        {notifications.length ? (
          notifications.map((item) => <Notice key={item.id} item={item} />)
        ) : (
          <p className="empty">
            <Bell />
            {t(
              "暂无提醒。盯办有进展时，可以来这里查看。",
              "No updates yet. Check here for news from your loops.",
            )}
          </p>
        )}
      </section>
    </>
  );
}

export function Settings() {
  const { snapshot, t } = useCobo();
  const { api, run, busy, error } = useAction();
  const { displayName, preferences } = snapshot!.viewer;
  const change = (patch: Partial<Preferences>) => run(() => api.updatePreferences(patch));
  return (
    <>
      <h2>{displayName}</h2>
      <label className="row">
        {t("语言", "Language")}
        <select
          value={preferences.locale}
          disabled={busy}
          onChange={(event) => change({ locale: event.target.value as Preferences["locale"] })}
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
          onChange={(event) => change({ theme: event.target.value as Preferences["theme"] })}
        >
          <option value="system">{t("跟随系统", "System")}</option>
          <option value="light">{t("浅色", "Light")}</option>
          <option value="dark">{t("深色", "Dark")}</option>
        </select>
      </label>
      <div className="row">
        {t("显示提醒横幅", "Show banners")}
        <Toggle
          label={t("显示提醒横幅", "Show banners")}
          checked={preferences.notifications}
          disabled={busy}
          onCheckedChange={(notifications) => change({ notifications })}
        />
      </div>
      {error}
      <Button tone="soft" disabled={busy} onClick={() => run(() => api.logout())}>
        <LogOut size={16} />
        {t("退出登录", "Sign out")}
      </Button>
    </>
  );
}
