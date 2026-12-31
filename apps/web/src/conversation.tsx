import type { BotHandoff, ThreadItem } from "@cobo/protocol";
import { BotAvatar, Button } from "@cobo/ui";
import { ArrowDown, ArrowUp, ArrowUpRight, LoaderCircle } from "lucide-react";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { PreviewResized } from "./artifact";
import { actionError, useCobo } from "./connection";
import { Handoff } from "./handoff";
import { Interaction } from "./interactions";
import { Prose } from "./prose";
import { timeline, type Member } from "./team-model";

function isFile(item: ThreadItem) {
  const [part] = item.parts;
  return (
    item.role === "assistant" &&
    item.status === "complete" &&
    item.parts.length === 1 &&
    part.type === "interaction" &&
    part.spec.component.kind === "artifact"
  );
}

function Message({
  item,
  previous,
  bot,
}: {
  item: ThreadItem;
  previous?: ThreadItem | BotHandoff;
  bot: Member;
}) {
  const { t, locale, snapshot } = useCobo();
  const grouped =
    previous &&
    "role" in previous &&
    isFile(item) &&
    isFile(previous) &&
    item.createdAt - previous.createdAt <= 30_000;
  const streaming = item.status === "streaming";
  const date = new Date(item.createdAt);
  return (
    <article
      className={grouped ? "assistant artifact-continuation" : item.role}
      aria-label={grouped ? bot.name : undefined}
    >
      {item.role === "assistant" && !grouped && (
        <div className="byline">
          <BotAvatar preset={bot.avatar} size={26} />
          <strong>{bot.name}</strong>
          <time>
            {date.toLocaleString(locale, {
              month: "short",
              day: "numeric",
              hour: "2-digit",
              minute: "2-digit",
            })}
          </time>
        </div>
      )}
      {item.parts.map((part, index) =>
        part.type === "interaction" ? (
          <Interaction
            key={`card-${part.blockId}`}
            messageId={item.id}
            blockId={part.blockId}
            spec={part.spec}
          />
        ) : item.role === "user" ? (
          <p key={index}>{part.text}</p>
        ) : (
          <Prose
            key={index}
            text={part.text}
            streaming={streaming && index === item.parts.length - 1}
          />
        ),
      )}
      {streaming &&
        !item.parts.length &&
        (snapshot!.agent ? (
          <span className="muted" role="status">
            {t("正在执行任务…", "Working on your task…")}
          </span>
        ) : (
          <span className="thinking" aria-hidden="true">
            •••
          </span>
        ))}
      {item.status === "failed" && (
        <p role="alert">
          {snapshot!.agent
            ? t(
                "未能核实任务结果。请先检查工作区再重试，文件须为不超过 2 MiB 的 Markdown。",
                "Couldn’t verify the task. Check your workspace before retrying. Files must be Markdown up to 2 MiB.",
              )
            : t("没能完成，请再发一次。", "Couldn't finish. Please send again.")}
        </p>
      )}
    </article>
  );
}

function hasOpenPreview(viewport: HTMLElement) {
  return viewport.querySelector(".artifact dialog[open]") !== null;
}

function History({
  thread,
  bot,
  positions,
}: {
  thread: (ThreadItem | BotHandoff)[];
  bot: Member;
  positions: Map<string, number>;
}) {
  const { t } = useCobo();
  const viewport = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<"latest" | "preview" | "history">(() =>
    positions.has(bot.slug) ? "history" : "latest",
  );
  const syncPosition = useCallback(() => {
    const el = viewport.current!;
    const remaining = el.scrollHeight - el.clientHeight - el.scrollTop;
    const reading =
      remaining > 1 && remaining < el.clientHeight / 2 && el.querySelector(".artifact-inline");
    setPosition(reading ? "preview" : remaining < 40 ? "latest" : "history");
  }, []);
  useLayoutEffect(() => {
    const el = viewport.current!;
    const saved = positions.get(bot.slug);
    if (saved !== undefined) {
      el.scrollTop = saved;
      syncPosition();
    }
    return () => {
      if (el.scrollHeight - el.clientHeight - el.scrollTop >= 40)
        positions.set(bot.slug, el.scrollTop);
      else positions.delete(bot.slug);
    };
  }, [positions, bot.slug, syncPosition]);
  useLayoutEffect(() => {
    // The dialog can close between this commit and ResizeObserver delivery.
    if (hasOpenPreview(viewport.current!)) syncPosition();
  }, [thread, syncPosition]);
  useLayoutEffect(() => {
    if (position === "history") return;
    const el = viewport.current!;
    const follow = () => {
      if (position === "preview" || hasOpenPreview(el)) syncPosition();
      else el.scrollTop = el.scrollHeight;
    };
    follow();
    const observer = new ResizeObserver(follow);
    observer.observe(el);
    observer.observe(content.current!);
    return () => observer.disconnect();
  }, [position, syncPosition]);
  return (
    <section className="history" aria-label={t("对话", "Conversation")}>
      <div className="scroll" ref={viewport} onScroll={syncPosition}>
        <div ref={content} className="messages">
          <PreviewResized value={syncPosition}>
            {thread.map((item, index) =>
              "role" in item ? (
                <Message key={item.id} bot={bot} item={item} previous={thread[index - 1]} />
              ) : (
                <Handoff key={`job:${item.id}`} job={item} />
              ),
            )}
          </PreviewResized>
        </div>
      </div>
      {position === "history" && (
        <div className="jump">
          <Button
            icon
            tone="soft"
            aria-label={t("回到最新消息", "Jump to latest")}
            onClick={() => setPosition("latest")}
          >
            <ArrowDown size={18} />
          </Button>
        </div>
      )}
    </section>
  );
}

type Draft = { text: string; busy?: boolean; error?: string };

export function Conversation({ bot }: { bot: Member }) {
  const { t, snapshot, sendMessage, apply, botId, agentAllowed } = useCobo();
  const thread = timeline(snapshot!, botId);
  const [positions] = useState(() => new Map<string, number>());
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const { text: draft, busy, error } = drafts[botId] ?? { text: "" };
  const input = useRef<HTMLTextAreaElement>(null);
  const empty = !thread.length;
  const available = !busy && bot.status !== "thinking" && bot.status !== "working";
  const canSend = available && !!draft.trim();
  function update(edit: (current: Draft) => Draft) {
    setDrafts((previous) => ({ ...previous, [botId]: edit(previous[botId] ?? { text: "" }) }));
  }
  async function send(starter?: string) {
    if (!available || !(starter ?? draft).trim()) return;
    input.current?.focus();
    update(({ text }) => ({ text, busy: true }));
    try {
      await apply(sendMessage({ text: starter ?? draft, botId }));
      update(({ text }) => ({ text: !starter && text === draft ? "" : text }));
    } catch (cause) {
      update(({ text }) => ({ text, error: actionError(cause, t, snapshot?.agent) }));
    }
  }
  useLayoutEffect(() => {
    const field = input.current!;
    field.style.height = "auto";
    field.style.height = `${field.scrollHeight}px`;
  }, [draft]);
  return (
    <main className={empty ? "opening" : "conversation"}>
      {empty ? (
        <div className="welcome">
          <BotAvatar preset={bot.avatar} size={48} />
          <p>{bot.role}</p>
          <h2>
            {snapshot!.agent
              ? t(`想让 ${bot.name} 完成什么任务？`, `What should ${bot.name} work on?`)
              : bot.isPrimary
                ? t("今天想一起做点什么？", "What’s on your mind?")
                : bot.slug === "pm"
                  ? t("想推进哪个项目？", "Which project should we tackle?")
                  : t(`和 ${bot.name} 聊聊`, `Chat with ${bot.name}`)}
          </h2>
        </div>
      ) : (
        <History key={botId} thread={thread} positions={positions} bot={bot} />
      )}
      <div className="compose-area">
        {error && <p role="alert">{error}</p>}
        <form
          className="composer"
          onSubmit={(event) => {
            event.preventDefault();
            void send();
          }}
        >
          <textarea
            ref={input}
            rows={1}
            required
            maxLength={32000}
            aria-label={t("消息", "Message")}
            placeholder={t(`给 ${bot.name} 发消息…`, `Message ${bot.name}…`)}
            value={draft}
            onChange={(event) => {
              const text = event.target.value;
              update((current) => ({ ...current, text }));
            }}
            onKeyDown={(event) => {
              if (
                event.key !== "Enter" ||
                event.shiftKey ||
                event.nativeEvent.isComposing ||
                event.keyCode === 229
              )
                return;
              if (matchMedia("(pointer:coarse)").matches && !event.metaKey && !event.ctrlKey)
                return;
              event.preventDefault();
              if (canSend) event.currentTarget.form?.requestSubmit();
            }}
          />
          <Button
            tone={canSend ? "primary" : "soft"}
            icon
            disabled={!canSend}
            type="submit"
            aria-label={t("发送", "Send")}
          >
            {busy ? <LoaderCircle className="spin" size={20} /> : <ArrowUp size={22} />}
          </Button>
        </form>
        {snapshot!.agent && (
          <p className="agent-access muted">
            {agentAllowed
              ? t(
                  "已授权成员在你的专属工作区执行命令、读写文件。",
                  "Teammates can run commands and read and write files in your dedicated workspace.",
                )
              : t(
                  "首次执行前会请你授权命令和文件访问。",
                  "You’ll be asked to allow command and file access before your first task.",
                )}
          </p>
        )}
        {(empty || (snapshot!.agent && !agentAllowed)) && !!bot.starters.length && (
          <div
            className="starters"
            role="group"
            aria-label={t("试试这样问", "Conversation starters")}
          >
            {bot.starters.map((prompt) => (
              <button key={prompt} type="button" disabled={!available} onClick={() => send(prompt)}>
                <ArrowUpRight size={16} />
                {prompt}
              </button>
            ))}
          </div>
        )}
      </div>
    </main>
  );
}
