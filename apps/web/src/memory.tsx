import type { MemoryEntry } from "@cobo/protocol";
import { Button } from "@cobo/ui";
import { NotebookPen, Plus } from "lucide-react";
import { useId, useState } from "react";
import { useAction, useCobo } from "./connection";
import { PanelScope, useEditorTrigger, type Scope } from "./feed";

function Note({ entry, botId }: { entry?: MemoryEntry; botId?: string }) {
  const { t, snapshot } = useCobo();
  const { busy, run, api, error } = useAction();
  const [draft, setDraft] = useState<string | null>(null);
  const [forget, setForget] = useState(false);
  const note = useId();
  const opener = useEditorTrigger(draft !== null || forget);
  if (draft !== null) {
    const label = entry ? t("编辑记忆", "Edit memory") : t("添加记忆", "Add memory");
    return (
      <form
        className="stack"
        aria-label={label}
        method="post"
        onSubmit={async (event) => {
          event.preventDefault();
          const input = { text: draft.trim() };
          if (
            await run(() =>
              entry ? api.editMemory(entry.id, input, botId) : api.addMemory(input, botId),
            )
          )
            setDraft(null);
        }}
      >
        <label htmlFor={note}>{label}</label>
        {snapshot!.agent && (
          <span id={`${note}-hint`} className="muted">
            {t("请勿保存密码、令牌或卡号。", "Don’t save passwords, tokens or card numbers.")}
          </span>
        )}
        <textarea
          id={note}
          aria-describedby={snapshot!.agent ? `${note}-hint` : undefined}
          autoFocus
          required
          name="text"
          rows={3}
          maxLength={8192}
          value={draft}
          disabled={busy}
          onChange={(event) => setDraft(event.target.value)}
          placeholder={t(
            "例如：安排会议时优先考虑上午",
            "For example: I prefer meetings in the morning",
          )}
        />
        {error}
        <div className="actions">
          <Button tone="primary" type="submit" disabled={busy || !draft.trim()}>
            {t("保存", "Save")}
          </Button>
          <Button type="button" disabled={busy} onClick={() => setDraft(null)}>
            {t("取消", "Cancel")}
          </Button>
        </div>
      </form>
    );
  }
  if (!entry)
    return (
      <Button ref={opener} tone="soft" onClick={() => setDraft("")}>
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
      {forget ? (
        <div className="row">
          <Button key="keep" autoFocus disabled={busy} onClick={() => setForget(false)}>
            {t("保留", "Keep")}
          </Button>
          <Button
            tone="danger"
            aria-describedby={note}
            disabled={busy}
            onClick={() => run(() => api.forgetMemory(entry.id, botId))}
          >
            {t("确认忘记", "Confirm forget")}
          </Button>
        </div>
      ) : (
        <div className="actions">
          <Button ref={opener} aria-describedby={note} onClick={() => setDraft(entry.text)}>
            {t("编辑", "Edit")}
          </Button>
          <Button aria-describedby={note} onClick={() => setForget(true)}>
            {t("忘记", "Forget")}
          </Button>
        </div>
      )}
    </article>
  );
}

function Notes({ botId, hidden }: { botId?: string; hidden: boolean }) {
  const { t, snapshot } = useCobo();
  if (snapshot!.memoryUnavailable?.includes(botId ?? "shared"))
    return (
      <section className="panel-notes" hidden={hidden}>
        <p role="status">
          {t(
            "暂时无法读取这些记忆。你可以继续对话。",
            "These notes are unavailable. You can keep chatting.",
          )}
        </p>
      </section>
    );
  const entries = snapshot!.memory.filter((entry) => entry.botId === botId);
  return (
    <section className="panel-notes" hidden={hidden}>
      <Note botId={botId} />
      {!entries.length && (
        <p className="empty">
          <NotebookPen />
          {botId
            ? snapshot!.agent
              ? t(
                  "为这位成员记录偏好，所有成员共用工作区。",
                  "Save preferences for this teammate in the shared workspace.",
                )
              : t("只在与这位成员的对话中使用。", "Only this bot will use these notes.")
            : t(
                "告诉 Cobo 你的习惯和偏好，下次对话就不用再说一遍。",
                "Save your preferences so you don't have to repeat them next time.",
              )}
        </p>
      )}
      {entries.map((entry) => (
        <Note key={entry.id} entry={entry} botId={botId} />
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
