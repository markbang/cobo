import type { MemoryEntry } from "@cobo/protocol";
import { Button } from "@cobo/ui";
import { NotebookPen, Plus } from "lucide-react";
import { useId, useState } from "react";
import { actionError, useCobo, useWriteKey } from "./connection";
import { createEditors } from "./editor-sessions";
import { PanelScope, useEditorTrigger, type Scope } from "./feed";

type NoteDraft = { text: string | null; known?: Set<string> };
const useNotes = createEditors<NoteDraft>();

function Note({
  id,
  botId,
  entry,
  entries,
  editors,
  unavailable,
}: {
  id: string;
  botId?: string;
  entry?: MemoryEntry;
  entries: MemoryEntry[];
  editors: ReturnType<typeof useNotes>;
  unavailable: boolean;
}) {
  const { t, snapshot, api, apply } = useCobo();
  const keys = useWriteKey();
  const { drafts, sessions } = editors;
  const state = drafts.get(id);
  const draft = state?.value.text;
  const note = useId();
  const opener = useEditorTrigger(!!state);
  const cancel = () => sessions.cancel(id);
  const message = state && "failure" in state && actionError(state.failure, t);
  const error = message && <p role="alert">{message}</p>;
  if (state?.busy) {
    if (draft === null)
      return (
        <p className="muted" role="status">
          {t("忘记中…", "Forgetting…")}
        </p>
      );
    const received =
      !id && entries.some((item) => !state.value.known?.has(item.id) && item.text === draft);
    return (
      <div>
        <span className="muted" role="status">
          {t("保存中…", "Saving…")}
        </span>
        {!received && (
          <p className="note" aria-busy="true">
            {draft}
          </p>
        )}
      </div>
    );
  }
  if (state && typeof draft === "string") {
    const label = id ? t("编辑记忆", "Edit memory") : t("添加记忆", "Add memory");
    const missing = !!id && !entry;
    return (
      <form
        className="stack"
        aria-label={label}
        method="post"
        onSubmit={(event) => {
          event.preventDefault();
          if (missing || unavailable || !draft.trim()) return;
          const input = { text: draft };
          void sessions.submit(id, state.value, keys, ({ keyFor }) =>
            apply(
              id
                ? api.editMemory(id, input, botId)
                : api.addMemory(input, botId, keyFor({ botId, ...input })),
            ),
          );
        }}
      >
        {error && entry && entry.text !== draft && <p className="note">{entry.text}</p>}
        <label htmlFor={note}>{label}</label>
        {snapshot!.agent && (
          <span id={`${note}-warning`} className="muted">
            {t("请勿保存密码、令牌或卡号。", "Don’t save passwords, tokens or card numbers.")}
          </span>
        )}
        <textarea
          id={note}
          aria-describedby={snapshot!.agent ? `${note}-warning` : undefined}
          autoFocus
          required
          name="text"
          rows={3}
          maxLength={8192}
          value={draft}
          onChange={(event) => sessions.edit(id, { ...state.value, text: event.target.value })}
        />
        {missing && !unavailable ? <p role="alert">{t("记忆已移除", "Memory removed")}</p> : error}
        <div className="actions">
          <Button tone="primary" type="submit" disabled={missing || unavailable || !draft.trim()}>
            {t("保存", "Save")}
          </Button>
          <Button type="button" onClick={cancel}>
            {t("取消", "Cancel")}
          </Button>
        </div>
      </form>
    );
  }
  if (unavailable || (id && !entry)) return null;
  if (!entry)
    return (
      <Button
        ref={opener}
        tone="soft"
        onClick={() =>
          sessions.edit(id, { text: "", known: new Set(entries.map((item) => item.id)) })
        }
      >
        <Plus size={18} />
        {t("添加记忆", "Add memory")}
      </Button>
    );
  return (
    <article>
      <p id={note} className="note">
        {entry.text}
      </p>
      {error}
      {draft === null ? (
        <div className="row">
          <Button key="keep" autoFocus onClick={cancel}>
            {t("保留", "Keep")}
          </Button>
          <Button
            tone="danger"
            aria-describedby={note}
            onClick={() =>
              sessions.submit(id, { text: null }, keys, () => apply(api.forgetMemory(id, botId)))
            }
          >
            {t("确认忘记", "Confirm forget")}
          </Button>
        </div>
      ) : (
        <div className="actions">
          <Button
            ref={opener}
            aria-describedby={note}
            onClick={() => sessions.edit(id, { text: entry.text })}
          >
            {t("编辑", "Edit")}
          </Button>
          <Button aria-describedby={note} onClick={() => sessions.edit(id, { text: null })}>
            {t("忘记", "Forget")}
          </Button>
        </div>
      )}
    </article>
  );
}

export function Notes({
  botId,
  hidden,
  heading,
}: {
  botId?: string;
  hidden: boolean;
  heading?: string;
}) {
  const { t, snapshot } = useCobo();
  const editors = useNotes(botId ?? "shared");
  const unavailable = !!snapshot!.memoryUnavailable?.includes(botId ?? "shared");
  const entries = snapshot!.memory.filter((entry) => entry.botId === botId);
  const rows = new Map<string, MemoryEntry | undefined>(entries.map((entry) => [entry.id, entry]));
  for (const [id, draft] of editors.drafts) {
    if (id && !rows.has(id) && draft.value.text !== null) rows.set(id, undefined);
  }
  const props = { botId, editors, entries, unavailable };
  return (
    <section className="panel-notes" hidden={hidden}>
      {heading && <h2>{heading}</h2>}
      {unavailable && <p role="alert">{t("暂时无法读取记忆", "Memory unavailable")}</p>}
      <Note id="" {...props} />
      {!unavailable && !rows.size && !editors.drafts.has("") && (
        <p className="empty">
          <NotebookPen aria-hidden="true" />
          {t("暂无记忆", "No memories yet")}
        </p>
      )}
      {Array.from(rows, ([id, entry]) => (
        <Note key={id} id={id} entry={entry} {...props} />
      ))}
    </section>
  );
}

export function Memory() {
  const { botId } = useCobo();
  const [scope, setScope] = useState<Scope>("team");
  return (
    <>
      <PanelScope memory value={scope} onChange={setScope} />
      <Notes hidden={scope !== "team"} />
      <Notes key={botId} botId={botId} hidden={scope !== "bot"} />
    </>
  );
}
