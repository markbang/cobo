import { FolderOpen } from "lucide-react";
import { useState } from "react";
import { Artifact } from "./artifact";
import { useCobo } from "./connection";
import { deliveries } from "./delivery-model";
import { Owner, PanelScope, type Scope } from "./feed";
import { Work } from "./work";

export function Deliverables() {
  const { snapshot, botId, locale, t } = useCobo();
  const [scope, setScope] = useState<Scope>("bot");
  const items = deliveries(snapshot!, scope === "team" ? undefined : botId);
  return (
    <>
      <PanelScope value={scope} onChange={setScope} />
      {!items.length && (
        <p className="empty">
          <FolderOpen />
          {t("还没有交付物。", "No deliverables yet.")}
        </p>
      )}
      {items.map((item) => (
        <article
          key={"work" in item ? `${item.origin.messageId}:${item.origin.blockId}` : item.file.id}
          className="panel-file"
          aria-label={"work" in item ? item.work.title : item.file.name}
        >
          <div className="row">
            <Owner botId={item.botId} />
            {item.origin && (
              <time>
                {new Date(item.origin.createdAt).toLocaleString(locale, {
                  dateStyle: "short",
                  timeStyle: "short",
                })}
              </time>
            )}
          </div>
          {"work" in item ? (
            <Work card={item.work} />
          ) : item.origin ? (
            <Artifact
              inlineOnly
              file={item.file}
              messageId={item.origin.messageId}
              blockId={item.origin.blockId}
            />
          ) : (
            <p>
              <bdi>{item.file.name}</bdi> · {t("暂时无法打开", "Currently unavailable")}
            </p>
          )}
        </article>
      ))}
    </>
  );
}
