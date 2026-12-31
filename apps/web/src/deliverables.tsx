import type { WorkbenchSnapshot } from "@cobo/protocol";
import { FolderOpen } from "lucide-react";
import { useState } from "react";
import { Artifact } from "./artifact";
import { useCobo } from "./connection";
import { Owner, PanelScope, type Scope } from "./feed";

function deliveredFiles({ thread, artifacts }: WorkbenchSnapshot, owner?: string) {
  const files = artifacts.filter((file) => !owner || (file.botId ?? "cos") === owner);
  const owners = new Map(files.map((file) => [file.id, file.botId ?? "cos"]));
  const origins = new Map<string, { messageId: string; blockId: string; createdAt: number }>();
  for (const message of thread) {
    if (message.role !== "assistant" || message.status !== "complete") continue;
    for (const part of message.parts) {
      if (part.type !== "interaction" || part.spec.component.kind !== "artifact") continue;
      const { artifactId } = part.spec.component;
      if (owners.get(artifactId) !== (message.botId ?? "cos") || origins.has(artifactId)) continue;
      origins.set(artifactId, {
        messageId: message.id,
        blockId: part.blockId,
        createdAt: message.createdAt,
      });
    }
  }
  return files
    .map((file) => ({ file, origin: origins.get(file.id) }))
    .sort((a, b) => (b.origin?.createdAt ?? 0) - (a.origin?.createdAt ?? 0));
}

export function Deliverables() {
  const { snapshot, botId, locale, t } = useCobo();
  const [scope, setScope] = useState<Scope>("bot");
  const files = deliveredFiles(snapshot!, scope === "team" ? undefined : botId);
  return (
    <>
      <PanelScope value={scope} onChange={setScope} />
      {!files.length && (
        <p className="empty">
          <FolderOpen />
          {t("还没有交付物。", "No deliverables yet.")}
        </p>
      )}
      {files.map(({ file, origin }) => (
        <article key={file.id} className="panel-file" aria-label={file.name}>
          <div className="row">
            <Owner botId={file.botId} />
            {origin && (
              <time>
                {new Date(origin.createdAt).toLocaleString(locale, {
                  dateStyle: "short",
                  timeStyle: "short",
                })}
              </time>
            )}
          </div>
          {origin ? (
            <Artifact
              inlineOnly
              file={file}
              messageId={origin.messageId}
              blockId={origin.blockId}
            />
          ) : (
            <p>
              <bdi>{file.name}</bdi> · {t("暂时无法打开", "Currently unavailable")}
            </p>
          )}
        </article>
      ))}
    </>
  );
}
