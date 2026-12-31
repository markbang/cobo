import type { ThreadItem } from "@cobo/protocol";
import { Button, CoboMark } from "@cobo/ui";
import { ArrowDown, ArrowUp, CalendarDays, ListChecks, LoaderCircle, PenLine } from "lucide-react";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { PreviewResized } from "./artifact";
import { useAction, useCobo } from "./connection";
import { Interaction } from "./interactions";
import { Prose } from "./prose";
import { Landscape } from "./landscape";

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

function Message({ item, previous }: { item: ThreadItem; previous?: ThreadItem }) {
  const { t, locale } = useCobo();
  const grouped =
    previous && isFile(item) && isFile(previous) && item.createdAt - previous.createdAt <= 30_000;
  const streaming = item.status === "streaming";
  const date = new Date(item.createdAt);
  return (
    <article
      className={grouped ? "assistant artifact-continuation" : item.role}
      aria-label={grouped ? "Cobo" : undefined}
    >
      {item.role === "assistant" && !grouped && (
        <div className="byline">
          <CoboMark size={26} />
          <strong>Cobo</strong>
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
      {streaming && !item.parts.length && (
        <span className="thinking" aria-hidden="true">
          •••
        </span>
      )}
      {item.status === "failed" && (
        <p role="alert">{t("没能完成，请再发一次。", "Couldn't finish. Please send again.")}</p>
      )}
    </article>
  );
}

function hasOpenPreview(viewport: HTMLElement) {
  return viewport.querySelector(".artifact dialog[open]") !== null;
}

function History({ thread }: { thread: ThreadItem[] }) {
  const { t } = useCobo();
  const viewport = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<"latest" | "preview" | "history">("latest");
  const syncPosition = useCallback(() => {
    const el = viewport.current!;
    const remaining = el.scrollHeight - el.clientHeight - el.scrollTop;
    const reading =
      remaining > 1 && remaining < el.clientHeight / 2 && el.querySelector(".artifact-inline");
    setPosition(reading ? "preview" : remaining < 40 ? "latest" : "history");
  }, []);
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
            {thread.map((item, index) => (
              <Message key={item.id} item={item} previous={thread[index - 1]} />
            ))}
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

export function Conversation() {
  const { t, snapshot } = useCobo();
  const { thread } = snapshot!;
  const [draft, setDraft] = useState("");
  const input = useRef<HTMLTextAreaElement>(null);
  const { api, busy, run, error } = useAction();
  const empty = !thread.length;
  const canSend = !busy && !!draft.trim() && thread.at(-1)?.status !== "streaming";
  const suggestions = [
    [
      CalendarDays,
      t("规划一天", "Plan my day"),
      t(
        "帮我安排今天的时间。今天想完成的事有：",
        "Help me plan my day. Here’s what I want to get done: ",
      ),
    ],
    [
      ListChecks,
      t("整理要点", "Summarize"),
      t(
        "帮我提炼重点，列出接下来要做的事：",
        "Extract the key points and next steps from these notes: ",
      ),
    ],
    [
      PenLine,
      t("起草回复", "Draft a reply"),
      t("帮我写一条简短、自然的回复，对方说：", "Draft a short, friendly reply to this message: "),
    ],
  ] as const;
  useLayoutEffect(() => {
    const field = input.current!;
    field.style.height = "auto";
    field.style.height = `${field.scrollHeight}px`;
  }, [draft]);
  return (
    <main className={empty ? "opening" : "conversation"}>
      {empty ? (
        <div className="welcome">
          <Landscape />
          <h2>{t("今天想一起做点什么？", "What’s on your mind?")}</h2>
        </div>
      ) : (
        <History thread={thread} />
      )}
      <div className="compose-area">
        {error}
        <form
          className="composer"
          onSubmit={async (event) => {
            event.preventDefault();
            if (!canSend) return;
            input.current?.focus();
            if (await run(() => api.sendMessage({ text: draft })))
              setDraft((value) => (value === draft ? "" : value));
          }}
        >
          <textarea
            ref={input}
            rows={1}
            required
            maxLength={32000}
            aria-label={t("消息", "Message")}
            placeholder={t("给 Cobo 发消息…", "Message Cobo…")}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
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
        {empty && (
          <div className="starters">
            {suggestions.map(([Icon, title, prompt]) => (
              <Button
                key={title}
                onClick={() => {
                  setDraft((value) =>
                    `${prompt}${value}`.length <= 32000 ? `${prompt}${value}` : value,
                  );
                  input.current?.focus();
                }}
              >
                <Icon size={16} />
                {title}
              </Button>
            ))}
          </div>
        )}
      </div>
    </main>
  );
}
