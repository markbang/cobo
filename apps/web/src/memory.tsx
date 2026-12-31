import type { MemoryEntry } from "@cobo/protocol";
import { Button } from "@cobo/ui";
import { NotebookPen, Plus } from "lucide-react";
import { useState } from "react";
import { useAction, useCobo } from "./connection";

function Note({ entry }: { entry?: MemoryEntry }) {
  const { t } = useCobo();
  const { busy, run, api, error } = useAction();
  const [draft, setDraft] = useState<string | null>(null);
  const [forget, setForget] = useState(false);
  if (draft !== null) {
    const label = entry ? t("编辑记忆", "Edit memory") : t("添加记忆", "Add memory");
    return (
      <form
        className="stack"
        onSubmit={async (event) => {
          event.preventDefault();
          const input = { text: draft.trim() };
          if (await run(() => (entry ? api.editMemory(entry.id, input) : api.addMemory(input))))
            setDraft(null);
        }}
      >
        <label>
          {label}
          <textarea
            autoFocus
            required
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
        </label>
        {error}
        <div className="actions">
          <Button tone="primary" type="submit" disabled={busy || !draft.trim()}>
            {t("保存", "Save")}
          </Button>
          <Button disabled={busy} onClick={() => setDraft(null)}>
            {t("取消", "Cancel")}
          </Button>
        </div>
      </form>
    );
  }
  if (!entry)
    return (
      <Button tone="soft" onClick={() => setDraft("")}>
        <Plus size={18} />
        {t("添加记忆", "Add memory")}
      </Button>
    );
  return (
    <article>
      <p className="note">{entry.text}</p>
      {error}
      {forget ? (
        <div className="actions">
          <Button disabled={busy} onClick={() => setForget(false)}>
            {t("保留", "Keep")}
          </Button>
          <Button
            tone="danger"
            disabled={busy}
            onClick={() => run(() => api.forgetMemory(entry.id))}
          >
            {t("确认忘记", "Confirm forget")}
          </Button>
        </div>
      ) : (
        <div className="actions">
          <Button onClick={() => setDraft(entry.text)}>{t("编辑", "Edit")}</Button>
          <Button onClick={() => setForget(true)}>{t("忘记", "Forget")}</Button>
        </div>
      )}
    </article>
  );
}

export function Memory() {
  const { t, snapshot } = useCobo();
  const entries = snapshot!.memory;
  return (
    <>
      <Note />
      {!entries.length && (
        <p className="empty">
          <NotebookPen />
          {t(
            "告诉 Cobo 你的习惯和偏好，下次对话就不用再说一遍。",
            "Save your preferences so you don't have to repeat them next time.",
          )}
        </p>
      )}
      {entries.map((entry) => (
        <Note key={entry.id} entry={entry} />
      ))}
    </>
  );
}
