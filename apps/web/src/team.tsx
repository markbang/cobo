import { BotAvatar, Button, CoboMark, Drawer } from "@cobo/ui";
import { ChevronDown, PanelLeftClose, PanelLeftOpen, Plus, SlidersHorizontal } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { BotEditor } from "./bot-editor";
import { useCobo } from "./connection";
import { statusLabel, type Member } from "./team-model";
import "./team.css";

type Panel = "switch" | "create" | "edit";

function Roster({ open, close }: { open: (panel: Panel) => void; close: () => void }) {
  const { team, botId, selectBot, locale, snapshot, t } = useCobo();
  const current = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    current.current?.scrollIntoView({ block: "nearest" });
  }, [botId]);
  const create = t("新建成员", "New teammate");
  return (
    <div className="roster" role="group" aria-label={t("团队", "Team")}>
      {team.map((bot) => {
        const idle = bot.status === "done";
        const status = idle && snapshot!.agent ? t("空闲", "Idle") : statusLabel(bot, locale);
        const subtitle = idle ? (snapshot!.agent ? `${status} · ${bot.role}` : bot.role) : status;
        const count = bot.pendingCount;
        const description = [
          bot.role,
          status,
          count ? t(`${count} 项待拍板`, `${count} pending decisions`) : "",
        ]
          .filter(Boolean)
          .join(" · ");
        return (
          <button
            key={bot.slug}
            ref={bot.slug === botId ? current : undefined}
            type="button"
            aria-current={bot.slug === botId ? "page" : undefined}
            aria-label={bot.name}
            aria-description={description}
            title={`${bot.name} · ${description}`}
            onClick={() => {
              selectBot(bot.slug);
              close();
            }}
          >
            <span className="portrait" data-state={bot.status}>
              <BotAvatar preset={bot.avatar} size={32} />
            </span>
            <span className="member-label">
              <strong>{bot.name}</strong>
              <span className="muted">{subtitle}</span>
            </span>
            {!!count && <span className="badge">{count > 99 ? "99+" : count}</span>}
          </button>
        );
      })}
      {!!snapshot!.bots?.length && (
        <button
          className="new-member"
          type="button"
          aria-label={create}
          title={create}
          aria-haspopup="dialog"
          onClick={() => open("create")}
        >
          <Plus size={19} />
          <span className="member-label">{create}</span>
        </button>
      )}
    </div>
  );
}

function BrandMark({ standalone = true }: { standalone?: boolean }) {
  return (
    <span
      className="cobo-mark"
      role={standalone ? "img" : undefined}
      aria-label={standalone ? "Cobo" : undefined}
    >
      <CoboMark size={34} />
    </span>
  );
}

function Rail({ children }: { children: ReactNode }) {
  const { t, snapshot } = useCobo();
  const key = `cobo-rail:${snapshot!.viewer.id}`;
  const [folded, setFolded] = useState(() => {
    try {
      return localStorage.getItem(key) === "folded";
    } catch {
      return false;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(key, folded ? "folded" : "open");
    } catch {
      /* Storage can be disabled. */
    }
  }, [folded, key]);
  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (
        event.altKey &&
        event.code === "Backslash" &&
        !event.repeat &&
        !event.isComposing &&
        !document.querySelector("dialog[open]") &&
        matchMedia("(min-width: 840px)").matches
      ) {
        event.preventDefault();
        setFolded((value) => !value);
      }
    }
    document.addEventListener("keydown", shortcut);
    return () => document.removeEventListener("keydown", shortcut);
  }, []);
  const label = folded ? t("展开团队", "Expand team") : t("收起团队", "Collapse team");
  return (
    <aside className="rail" aria-label={t("团队", "Team")} data-folded={folded}>
      <div className="rail-head">
        <div className="wordmark">
          <BrandMark standalone={folded} />
          <span className="brand-name" aria-hidden={folded}>
            Cobo
          </span>
        </div>
        <Button
          icon
          aria-expanded={!folded}
          aria-label={label}
          title={`${label} · Alt + \\`}
          aria-keyshortcuts={"Alt+\\"}
          onClick={() => setFolded(!folded)}
        >
          {folded ? <PanelLeftOpen size={18} /> : <PanelLeftClose size={18} />}
        </Button>
      </div>
      {children}
    </aside>
  );
}

export function Team({ bot, children }: { bot: Member; children: ReactNode }) {
  const { snapshot, t, locale } = useCobo();
  const [panel, setPanel] = useState<Panel | null>(null);
  const close = () => setPanel(null);
  const profile = snapshot!.bots?.find((item) => item.slug === bot.slug);
  const title = {
    switch: t("团队", "Team"),
    create: t("新建成员", "New teammate"),
    edit: t(`编辑 ${bot.name}`, `Edit ${bot.name}`),
  };
  const roster = <Roster open={setPanel} close={close} />;
  return (
    <>
      <Rail>{roster}</Rail>
      <header className="mast">
        <BrandMark />
        <div className="identity">
          <BotAvatar preset={bot.avatar} size={36} />
          <div className="current">
            <h1 title={bot.name}>{bot.name}</h1>
            <span role="status" className={`status ${bot.status}`}>
              {statusLabel(bot, locale)}
            </span>
          </div>
          <button
            className="switch-member"
            type="button"
            aria-haspopup="dialog"
            aria-label={t(`切换成员，当前 ${bot.name}`, `Switch teammate, current: ${bot.name}`)}
            onClick={() => setPanel("switch")}
          >
            <ChevronDown size={15} />
          </button>
          {profile && (
            <div className="edit-member">
              <Button
                icon
                aria-label={title.edit}
                title={title.edit}
                aria-haspopup="dialog"
                onClick={() => setPanel("edit")}
              >
                <SlidersHorizontal size={16} />
              </Button>
            </div>
          )}
        </div>
        {children}
      </header>
      <Drawer
        title={title[panel ?? "switch"]}
        closeLabel={t("关闭", "Close")}
        open={!!panel}
        onClose={close}
      >
        {panel === "switch" && (
          <>
            {roster}
            {profile && (
              <Button onClick={() => setPanel("edit")}>
                <SlidersHorizontal size={16} />
                {title.edit}
              </Button>
            )}
          </>
        )}
        {(panel === "create" || panel === "edit") && (
          <BotEditor key={panel} profile={panel === "edit" ? profile : undefined} close={close} />
        )}
      </Drawer>
    </>
  );
}
