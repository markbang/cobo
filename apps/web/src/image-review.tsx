import type { ImageCard } from "@cobo/protocol";
import { Button } from "@cobo/ui";
import { Image as ImageIcon } from "lucide-react";
import { useEffect, useEffectEvent, useId, useState } from "react";
import { useAction, useCobo } from "./connection";

export function ImageReview({ messageId, card }: { messageId: string; card: ImageCard }) {
  const { botId, image, t, agentAllowed, requestConsent } = useCobo();
  const { run, busy, error } = useAction();
  const { quoteId, status, amountUsd, expiresAt, billing } = card;
  const origin = { messageId, botId, quoteId };
  const description = useId();
  const [expired, setExpired] = useState(() => Date.now() >= expiresAt);
  const review = status === "quoted" || status === "changed" || status === "unavailable";
  const check = () => run(() => image({ ...origin, type: "image.check" }));
  const poll = useEffectEvent(() => {
    if (!busy && !error && document.visibilityState === "visible") void check();
  });
  useEffect(() => {
    if (status !== "pending") return;
    const timer = setInterval(poll, 4000);
    const stop = setTimeout(() => clearInterval(timer), 10 * 60_000);
    return () => {
      clearInterval(timer);
      clearTimeout(stop);
    };
  }, [status]);
  useEffect(() => {
    if (!review) return;
    const timer = setTimeout(() => setExpired(true), Math.max(0, expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [review, expiresAt]);
  const note = {
    quoted: "",
    changed: t("报价已更新，请重新确认。", "Estimate updated. Review it again before confirming."),
    unavailable: t("暂无可用报价，未提交。", "No estimate available. Nothing submitted."),
    cancelled: t("已取消，未提交。", "Cancelled. Nothing submitted."),
    unknown: t(
      "无法确认提交结果，请先核对账单。不会自动重试。",
      "Submission uncertain. Check billing before trying again. No automatic retry.",
    ),
    pending: t("正在生成…", "Generating…"),
    importFailed: t(
      "已生成，未能导入。可重取原图，不会重新生成。",
      "Generated, but import failed. Retry import without generating again.",
    ),
    failed: t("未获得单张有效图片，请核对账单。", "Couldn’t verify one image. Check billing."),
    complete: t("已生成", "Generated"),
  }[status];
  const price = amountUsd === null ? null : `$${amountUsd}`;
  return (
    <section className="decision image-review" aria-busy={busy}>
      <h2 className="caption">
        <ImageIcon size={16} aria-hidden="true" />
        {t("文生图 · 1 张", "Text to image · 1 image")}
      </h2>
      <p className="muted">
        {t("模型", "Model")} · <bdi>{card.model}</bdi>
      </p>
      <p className="image-prompt" dir="auto">
        <span className="muted">
          {t("提示词", "Prompt")}
          <br />
        </span>
        {card.prompt}
      </p>
      <p role="status">
        {review && expired && price ? t("报价已过期。", "Estimate expired.") : note}
      </p>
      {review ? (
        <>
          <p id={description} className="muted">
            {!agentAllowed && price && t(`预估 ${price}。`, `Estimated ${price}. `)}
            {t(
              "费用为预估，实际扣款可能不同，以最终账单为准。",
              "The estimate is not a fixed price. Your final charge may differ.",
            )}
          </p>
          <div className="actions">
            {!agentAllowed ? (
              <Button type="button" tone="soft" disabled={busy} onClick={requestConsent}>
                {t("先授权工作区", "Allow workspace access first")}
              </Button>
            ) : amountUsd !== null && !expired ? (
              <Button
                type="button"
                disabled={busy}
                tone="primary"
                aria-describedby={description}
                onClick={(event) => {
                  if (event.isTrusted)
                    void run(() => image({ ...origin, type: "image.generateOne", amountUsd }));
                }}
              >
                {t(`按预计 ${price} 生成 1 张`, `Generate 1 image for an estimated ${price}`)}
              </Button>
            ) : (
              <Button
                type="button"
                disabled={busy}
                tone="soft"
                onClick={() => run(() => image({ ...origin, type: "image.estimate" }))}
              >
                {t("重新询价", "Refresh estimate")}
              </Button>
            )}
            <Button
              type="button"
              disabled={busy}
              onClick={() => run(() => image({ ...origin, type: "image.cancel" }))}
            >
              {t("取消", "Cancel")}
            </Button>
          </div>
        </>
      ) : (
        <>
          <p className="muted">
            {price && t(`预估 ${price}`, `Estimated ${price}`)}
            {billing?.status === "recorded" &&
              t(` · 已计费 $${billing.amountUsd}`, ` · Billed $${billing.amountUsd}`)}
            {billing?.status === "overage" && t(" · 超额，请核对账单", " · Overage, check billing")}
            {billing?.status === "skipped" && t(" · 计费未确认", " · Billing unconfirmed")}
          </p>
          {(status === "pending" || status === "importFailed") && (
            <div className="actions">
              <Button type="button" tone="soft" disabled={busy} onClick={check}>
                {status === "pending"
                  ? t("检查进度", "Check progress")
                  : t("重试导入", "Retry import")}
              </Button>
            </div>
          )}
        </>
      )}
      {error && (
        <p role="alert">
          {t("无法确认结果，请刷新页面核对。", "Couldn’t confirm the result. Refresh to check.")}
        </p>
      )}
    </section>
  );
}
