import type { ThreadItem } from "@cobo/protocol";
import { Button } from "@cobo/ui";
import { ArrowDown, ArrowUp, ArrowUpRight, Undo2 } from "lucide-react";
import { Fragment, useCallback, useLayoutEffect, useRef, useState } from "react";
import { PreviewResized } from "./artifact";
import { actionError, useAction, useCobo } from "./connection";
import { conversationRows, timeLabel } from "./conversation-model";
import { Handoff } from "./handoff";
import { Interaction } from "./interactions";
import { MemberAvatar } from "./member-avatar";
import { Outbox, type Outgoing } from "./outbox";
import { InlineText, Prose } from "./prose";
import type { Member } from "./team-model";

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
          : t("未能核实任务结果。", "Couldn’t verify the result.")}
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

type Recovery = {
  retry: (item: Outgoing) => void;
  edit?: (item: Outgoing) => void;
};

function Message({
  item,
  continued,
  bot,
  outgoing,
  retry,
  edit,
}: {
  item: ThreadItem;
  continued: boolean;
  bot: Member;
  outgoing?: Outgoing;
} & Recovery) {
  const { t, snapshot } = useCobo();
  if (item.role === "user") {
    return (
      <article className="user" data-continued={continued} aria-label={t("我", "You")}>
        <div className="bubble">
          {item.parts.map((part, index) =>
            part.type === "markdown" ? (
              <p key={index}>
                <InlineText text={part.text} />
              </p>
            ) : null,
          )}
        </div>
        {outgoing?.failure && (
          <div role="alert" className="actions">
            {outgoing.failure === "rejected"
              ? t("发送失败", "Not sent")
              : t("未确认送达", "Delivery unconfirmed")}
            {outgoing.failure === "rejected" && edit && (
              <Button onClick={() => edit(outgoing)}>{t("编辑", "Edit")}</Button>
            )}
            <Button tone="soft" onClick={() => retry(outgoing)}>
              {t("重试", "Retry")}
            </Button>
          </div>
        )}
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
  const streaming = item.status === "streaming";
  return (
    <article className="assistant" data-continued={continued} aria-label={bot.name}>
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
  return viewport.querySelector("dialog[open]") !== null;
}

function History({
  thread,
  bot,
  positions,
  jump,
  retry,
  edit,
}: {
  thread: ReturnType<typeof conversationRows>;
  bot: Member;
  positions: Map<string, number>;
  jump?: string;
} & Recovery) {
  const { t, locale } = useCobo();
  const viewport = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const [history, setHistory] = useState(() => positions.has(bot.slug));
  // A delayed scroll event can arrive after the content has already grown.
  const followedTop = useRef<number | null>(null);
  const lastBottom = useRef(0);
  const cardOpen = useRef(false);
  const syncPosition = useCallback((source: "scroll" | "layout" | "card" | "jump") => {
    const el = viewport.current;
    if (!el) return;
    const paused = hasOpenPreview(el);
    // Inline handoffs expand in place; opening or closing a drawer preserves follow intent.
    const expanded = source === "card" && !paused && !cardOpen.current;
    if (source === "card") cardOpen.current = paused;
    const stayed = el.scrollTop === followedTop.current;
    const bottom = el.scrollHeight - el.clientHeight;
    const nearBottom = bottom - el.scrollTop < 40;
    const follow = source === "jump" || nearBottom || (stayed && !expanded);
    if (!paused && source !== "scroll") {
      // Closing a preview resumes follow, but only a changed layout needs a scroll.
      if (follow && (source === "jump" || bottom !== lastBottom.current))
        el.scrollTop = el.scrollHeight;
      lastBottom.current = bottom;
    }
    followedTop.current = follow ? el.scrollTop : null;
    setHistory(!follow);
  }, []);
  const lastJump = useRef(jump);
  useLayoutEffect(() => {
    if (jump !== lastJump.current) syncPosition("jump");
    lastJump.current = jump;
  }, [jump, syncPosition]);
  const previewResized = useCallback(() => syncPosition("card"), [syncPosition]);
  useLayoutEffect(() => {
    const el = viewport.current!;
    const saved = positions.get(bot.slug);
    if (saved !== undefined) el.scrollTop = saved;
    syncPosition(saved === undefined ? "jump" : "layout");
    const follow = () => syncPosition("layout");
    el.addEventListener("close", follow, true);
    const observer = new ResizeObserver(follow);
    observer.observe(el);
    observer.observe(content.current!);
    return () => {
      el.removeEventListener("close", follow, true);
      observer.disconnect();
      if (
        el.scrollTop !== followedTop.current &&
        el.scrollHeight - el.clientHeight - el.scrollTop >= 40
      )
        positions.set(bot.slug, el.scrollTop);
      else positions.delete(bot.slug);
    };
  }, [positions, bot.slug, syncPosition]);
  return (
    <section className="history" aria-label={t("对话", "Conversation")}>
      <div
        className="scroll"
        ref={viewport}
        style={{ overflowAnchor: history ? "auto" : "none" }}
        onScroll={() => syncPosition("scroll")}
        tabIndex={0}
      >
        <div ref={content} className="messages">
          <PreviewResized value={previewResized}>
            {thread.map(({ item, time, continued, outgoing }) => (
              <Fragment
                key={
                  !("role" in item)
                    ? `job:${item.id}`
                    : item.clientRequestId
                      ? `request:${item.clientRequestId}`
                      : item.id
                }
              >
                {time && <time dateTime={time.toISOString()}>{timeLabel(time, locale)}</time>}
                {"role" in item ? (
                  <Message
                    bot={bot}
                    item={item}
                    continued={continued}
                    outgoing={outgoing}
                    retry={retry}
                    edit={edit}
                  />
                ) : (
                  <Handoff job={item} />
                )}
              </Fragment>
            ))}
          </PreviewResized>
        </div>
      </div>
      {history && (
        <div className="jump">
          <Button
            icon
            tone="primary"
            aria-label={t("回到最新消息", "Jump to latest")}
            onClick={() => {
              viewport.current?.focus({ preventScroll: true });
              syncPosition("jump");
            }}
          >
            <ArrowDown size={18} />
          </Button>
        </div>
      )}
    </section>
  );
}

type Draft = { text: string; error?: string; saved?: string[] };

export function Conversation({ bot }: { bot: Member }) {
  const { t, snapshot, api, consent, approved, apply, team, botId } = useCobo();
  const [outbox] = useState(() => new Outbox(snapshot!));
  const [pending, setPending] = useState(outbox.items);
  useLayoutEffect(
    () =>
      outbox.sync(
        { snapshot: snapshot!, team, approved, apply, sendMessage: api.sendMessage },
        setPending,
      ),
    [outbox, pending, snapshot, team, approved, apply, api],
  );
  const thread = conversationRows(snapshot!, botId, pending);
  const [positions] = useState(() => new Map<string, number>());
  const [jump, setJump] = useState<string>();
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const { text: draft, error, saved = [] } = drafts[botId] ?? { text: "" };
  const input = useRef<HTMLTextAreaElement>(null);
  const empty = !thread.length;
  const canSend = !!draft.trim();
  function update(text: string, change: Omit<Draft, "text"> = {}) {
    setDrafts((previous) => ({ ...previous, [botId]: { text, saved, ...change } }));
  }
  function send(source?: string | Outgoing) {
    const text = typeof source === "string" ? source : (source?.text ?? draft);
    if (!text.trim()) return;
    try {
      consent();
      if (typeof source === "object") outbox.retry(source);
      else {
        setJump(outbox.enqueue(botId, text));
        update("", source && draft ? { saved: [draft, ...saved] } : {});
      }
      input.current?.focus({ preventScroll: true });
    } catch (cause) {
      update(draft, { error: actionError(cause, t, snapshot?.agent) });
    }
  }
  function edit(item: Outgoing) {
    const text = outbox.takeDraft(item);
    if (text === undefined) return;
    update(text);
    input.current?.focus({ preventScroll: true });
  }
  useLayoutEffect(() => {
    if (CSS.supports("field-sizing", "content")) return;
    const field = input.current!;
    field.style.height = "auto";
    field.style.height = `${field.scrollHeight}px`;
  }, [draft]);
  return (
    <main className="conversation">
      {empty ? (
        <div className="opening">
          <div className="welcome">
            <MemberAvatar bot={bot} size={56} />
            <h2>{bot.role}</h2>
          </div>
          {!!bot.starters.length && (
            <div
              className="starters"
              role="group"
              aria-label={t("快捷提问", "Conversation starters")}
            >
              {bot.starters.map((prompt) => (
                <button key={prompt} type="button" onClick={() => send(prompt)}>
                  <ArrowUpRight size={16} />
                  {prompt}
                </button>
              ))}
            </div>
          )}
        </div>
      ) : (
        <History
          key={botId}
          thread={thread}
          positions={positions}
          bot={bot}
          jump={jump}
          retry={send}
          edit={draft ? undefined : edit}
        />
      )}
      <div className="compose-area">
        {error && <p role="alert">{error}</p>}
        <form
          className="composer"
          onSubmit={(event) => {
            event.preventDefault();
            send();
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
            onChange={(event) => update(event.target.value)}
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
          {!draft && saved.length > 0 && (
            <Button
              type="button"
              icon
              title={t("恢复草稿", "Restore draft")}
              aria-label={t("恢复草稿", "Restore draft")}
              onClick={() => {
                update(saved[0], { saved: saved.slice(1) });
                input.current?.focus({ preventScroll: true });
              }}
            >
              <Undo2 size={18} />
            </Button>
          )}
          <Button
            tone={canSend ? "primary" : "soft"}
            icon
            disabled={!canSend}
            type="submit"
            aria-label={t("发送", "Send")}
          >
            <ArrowUp size={22} />
          </Button>
        </form>
      </div>
    </main>
  );
}
