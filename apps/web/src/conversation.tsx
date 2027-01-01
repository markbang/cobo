import type { BotHandoff, ThreadItem } from "@cobo/protocol";
import { BotAvatar, Button } from "@cobo/ui";
import { ArrowDown, ArrowUp, ArrowUpRight, LoaderCircle } from "lucide-react";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { PreviewResized } from "./artifact";
import { actionError, useAction, useCobo } from "./connection";
import { Handoff } from "./handoff";
import { Interaction } from "./interactions";
import { InlineText, Prose } from "./prose";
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

function Recheck({ messageId }: { messageId: string }) {
  const { t } = useCobo();
  const { api, run, busy, error } = useAction();
  return (
    <>
      <p role="alert">
        {error
          ? t(
              "仍未能核验文件。请检查工作区中的原文件，稍后再试。",
              "Still unable to verify the file. Check the original in your workspace and try again later.",
            )
          : t(
              "未能核实任务结果。重新核验只会读取原文件，不会重跑任务。",
              "Couldn’t verify the result. Rechecking reads the original file without running the task again.",
            )}
      </p>
      <div className="actions">
        <Button
          tone="soft"
          disabled={busy}
          aria-busy={busy}
          onClick={() => run(() => api.recheckFile(messageId))}
        >
          {busy ? t("正在核验文件…", "Checking file…") : t("重新核验文件", "Recheck file")}
        </Button>
      </div>
    </>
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
  if (item.role === "user") {
    return (
      <article className="user">
        <div className="bubble">
          {item.parts.map((part, index) =>
            part.type === "markdown" ? (
              <p key={index}>
                <InlineText text={part.text} />
              </p>
            ) : null,
          )}
        </div>
        {item.status === "failed" && (
          <p role="alert">
            {t(
              "任务中断，请先核对进度再重试。",
              "Task interrupted. Check progress before retrying.",
            )}
          </p>
        )}
      </article>
    );
  }
  if (snapshot!.agent && item.status !== "failed" && !item.parts.length) return null;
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
      className={grouped ? "assistant artifact-continuation" : "assistant"}
      aria-label={grouped ? bot.name : undefined}
    >
      {!grouped && (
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
        ) : (
          <Prose
            key={index}
            text={part.text}
            streaming={streaming && index === item.parts.length - 1}
          />
        ),
      )}
      {streaming && !item.parts.length && (
        <span className="thinking" aria-hidden="true">
          •••
        </span>
      )}
      {item.status === "failed" &&
        (snapshot!.agent && item.canRecheck ? (
          <Recheck messageId={item.id} />
        ) : (
          <p role="alert">
            {snapshot!.agent
              ? t(
                  "未能确认任务是否已启动。请先检查工作区，再决定是否重新发送。",
                  "Couldn’t confirm whether the task started. Check your workspace before resending.",
                )
              : t("没能完成，请再发一次。", "Couldn't finish. Please send again.")}
          </p>
        ))}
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
  const accepting = useRef(new Set<string>());
  const empty = !thread.length;
  const available =
    !busy && (snapshot!.agent || (bot.status !== "thinking" && bot.status !== "working"));
  const canSend = available && !!draft.trim();
  function update(edit: (current: Draft) => Draft) {
    setDrafts((previous) => ({ ...previous, [botId]: edit(previous[botId] ?? { text: "" }) }));
  }
  async function send(starter?: string) {
    if (!available || accepting.current.has(botId) || !(starter ?? draft).trim()) return;
    accepting.current.add(botId);
    const submitted = { text: draft, busy: true };
    update(() => submitted);
    try {
      input.current?.focus();
      await apply(sendMessage({ text: starter ?? draft, botId }));
      update((current) => ({ text: !starter && current === submitted ? "" : current.text }));
    } catch (cause) {
      update(({ text }) => ({ text, error: actionError(cause, t, snapshot?.agent) }));
    } finally {
      accepting.current.delete(botId);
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
