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
          const input = { text: draft };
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
          disabled={busy}
          onChange={(event) => setDraft(event.target.value)}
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
  const title = heading && <h2>{heading}</h2>;
  if (snapshot!.memoryUnavailable?.includes(botId ?? "shared"))
    return (
      <section className="panel-notes" hidden={hidden}>
        {title}
        <p role="alert">{t("暂时无法读取记忆", "Memory unavailable")}</p>
      </section>
    );
  const entries = snapshot!.memory.filter((entry) => entry.botId === botId);
  return (
    <section className="panel-notes" hidden={hidden}>
      {title}
      <Note botId={botId} />
      {!entries.length && (
        <p className="empty">
          <NotebookPen aria-hidden="true" />
          {t("暂无记忆", "No memories yet")}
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
