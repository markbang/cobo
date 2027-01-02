import { Button, Drawer } from "@cobo/ui";
import {
  ArrowRight,
  Bell,
  BookOpen,
  CircleAlert,
  FolderOpen,
  ListChecks,
  LoaderCircle,
  MessageCircle,
  Repeat2,
  Settings2,
} from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { Connection, useCobo, useConnection } from "./connection";
import { Conversation } from "./conversation";
import { Deliverables } from "./deliverables";
import { Feed, Settings } from "./feed";
import { Landscape } from "./landscape";
import { Loops } from "./loops";
import { Memory } from "./memory";
import { usePages, usePhone } from "./pages";
import { Team } from "./team";
import "./pages.css";

function Retry() {
  const { retry, t } = useCobo();
  return (
    <div className="actions" role="alert">
      <CircleAlert size={16} />
      {t("同步中断", "Sync interrupted")}
      <Button onClick={retry}>{t("重试", "Retry")}</Button>
    </div>
  );
}

function Entrance() {
  const { api, t, locale, setLanguage, signedOut, failed } = useCobo();
  return (
    <main className="entrance">
      <div className="language">
        <Button onClick={() => setLanguage(locale === "en" ? "zh-CN" : "en")}>
          {t("English", "简体中文")}
        </Button>
      </div>
      <Landscape />
      <h1>Cobo</h1>
      {signedOut ? (
        <a className="login" href={api.loginUrl}>
          {t("登录", "Sign in")}
          <ArrowRight size={17} />
        </a>
      ) : failed ? (
        <Retry />
      ) : (
        <LoaderCircle className="spin" aria-label={t("正在连接", "Connecting")} size={21} />
      )}
    </main>
  );
}

function Desk() {
  const { snapshot, t, failed, team, botId } = useCobo();
  const bot = team.find((member) => member.slug === botId)!;
  const [selected, setPanel] = useState<string | null>(null);
  const [visitedLibrary, setVisitedLibrary] = useState(false);
  const mobile = usePhone();
  const { viewer, decisions, notifications } = snapshot!;
  const pending = decisions.filter((card) => card.status === "pending").length;
  const unread = notifications.filter((item) => item.readAt === null);
  const banner =
    viewer.preferences.notifications && unread.find((item) => item.delivery === "banner");
  const panels = {
    feed: { title: t("动态", "Inbox"), icon: pending ? ListChecks : Bell, content: <Feed /> },
    ...(!snapshot!.chatOnly && {
      deliverables: {
        title: t("交付物", "Deliverables"),
        icon: FolderOpen,
        content: visitedLibrary && <Deliverables key={botId} />,
      },
      loops: { title: t("盯办", "Loops"), icon: Repeat2, content: <Loops /> },
      memory: { title: t("记忆", "Memory"), icon: BookOpen, content: <Memory key={botId} /> },
    }),
    settings: { title: t("设置", "Settings"), icon: Settings2, content: <Settings /> },
  };
  const items = Object.entries(panels);
  const panel = selected && selected in panels ? selected : null;
  const page = items.findIndex(([id]) => id !== "settings" && id === panel) + 1;
  const desk = usePages(page, mobile);
  const opener = useRef<{ id: string; target: HTMLElement } | null>(null);
  useLayoutEffect(() => {
    if (page || !opener.current) return;
    const { id, target } = opener.current;
    opener.current = null;
    const fallback = mobile ? ".dock" : ".mast .tools";
    const button = target.getClientRects().length
      ? target
      : desk.current!.querySelector<HTMLElement>(`${fallback} [data-panel="${id}"]`);
    button?.focus({ preventScroll: true });
  }, [page, mobile]);
  function navigate(id: string, target: HTMLElement) {
    if (panel === id) return;
    const menu = target.closest("dialog");
    menu?.close();
    if (id !== "settings") {
      opener.current = {
        id,
        target: menu ? desk.current!.querySelector<HTMLElement>(".switch-member")! : target,
      };
    }
    if (id === "deliverables") setVisitedLibrary(true);
    setPanel(id);
  }
  function navigation(dock: boolean) {
    const chat = t("聊天", "Chat");
    return (
      <nav className={dock ? "dock" : "tools"} aria-label={t("工作台", "Workbench")}>
        {dock && (
          <Button
            icon
            aria-current={!page ? "page" : undefined}
            title={chat}
            aria-label={chat}
            onClick={() => {
              opener.current = null;
              setPanel(null);
            }}
          >
            <MessageCircle size={22} />
          </Button>
        )}
        {items.map(([id, { title, icon: Icon }]) => {
          if (dock && id === "settings") return null;
          const count = id === "feed" ? pending || unread.length : 0;
          const label = id === "feed" && pending ? t("待拍板", "Decisions") : title;
          return (
            <Button
              key={id}
              data-panel={id}
              aria-current={panel === id ? "page" : undefined}
              aria-haspopup="dialog"
              title={label}
              aria-label={count ? `${label} ${count}` : label}
              icon={dock || id === "settings"}
              onClick={(event) => navigate(id, event.currentTarget)}
            >
              <Icon size={dock ? 22 : 18} />
              {!dock && <span className="nav-title">{label}</span>}
              {id === "settings" && (
                <span className="avatar">{Array.from(viewer.displayName)[0]?.toUpperCase()}</span>
              )}
              {!!count && <span className="badge">{count > 99 ? "99+" : count}</span>}
            </Button>
          );
        })}
      </nav>
    );
  }
  const away = mobile && page !== 0;
  return (
    <div className="desk" ref={desk}>
      <div className="chat-page" inert={away} aria-hidden={away || undefined}>
        <Team bot={bot}>{navigation(false)}</Team>
        {failed ? (
          <Retry />
        ) : (
          banner && (
            <div className="banner">
              <Button onClick={(event) => navigate("feed", event.currentTarget)}>
                <Bell size={15} />
                <span>
                  {team.find((member) => member.slug === (banner.botId ?? "cos"))?.name} ·{" "}
                  {banner.title}
                </span>
                <ArrowRight size={15} />
              </Button>
            </div>
          )
        )}
        <Conversation bot={bot} />
      </div>
      {items.map(([id, { title, content }]) => (
        <Drawer
          key={id}
          title={title}
          className={id === "settings" ? undefined : "work-panel"}
          modal={!mobile || id === "settings"}
          closeLabel={t("关闭", "Close")}
          open={panel === id}
          onClose={() => setPanel((current) => (current === id ? null : current))}
        >
          {content}
        </Drawer>
      ))}
      {navigation(true)}
    </div>
  );
}

export function Workbench() {
  const connection = useConnection();
  return (
    <Connection value={connection}>
      {connection.snapshot && !connection.signedOut ? (
        <Desk key={connection.snapshot.viewer.id} />
      ) : (
        <Entrance />
      )}
    </Connection>
  );
}
