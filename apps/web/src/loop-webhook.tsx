import type { LoopSpec, WebhookConfig } from "@cobo/protocol";
import { Button } from "@cobo/ui";
import { Check, Copy, KeyRound } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { useCobo } from "./connection";

function CopyButton({ value, label }: { value: string; label: string }) {
  const { t } = useCobo();
  const [result, setResult] = useState<"copied" | "failed" | null>(null);
  useEffect(() => {
    if (!result) return;
    const timer = setTimeout(() => setResult(null), 3000);
    return () => clearTimeout(timer);
  }, [result]);
  return (
    <>
      <Button
        aria-label={label}
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value);
            setResult("copied");
          } catch {
            setResult("failed");
          }
        }}
      >
        {result === "copied" ? <Check size={15} /> : <Copy size={15} />}
        <span role="status">{result === "copied" ? t("已复制", "Copied") : t("复制", "Copy")}</span>
      </Button>
      {result === "failed" && (
        <p role="alert">
          {t("复制失败，请允许访问剪贴板。", "Allow clipboard access and try again.")}
        </p>
      )}
    </>
  );
}

function AccessDetails({ id }: { id: string }) {
  const { api, t } = useCobo();
  const [config, setConfig] = useState<WebhookConfig | null>(null);
  const [failed, setFailed] = useState(false);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    let active = true;
    api.webhookConfig(id).then(
      (data) => {
        if (active) setConfig(data);
      },
      () => {
        if (active) setFailed(true);
      },
    );
    return () => {
      active = false;
    };
  }, [api, id]);
  if (failed)
    return (
      <p role="alert">{t("获取失败，请收起后重试。", "Could not load. Close and try again.")}</p>
    );
  if (!config) return <p role="status">{t("正在获取…", "Loading…")}</p>;
  return (
    <>
      <div className="row">
        {t("接入地址", "Endpoint")}
        <CopyButton label={t("复制接入地址", "Copy endpoint")} value={config.endpoint} />
      </div>
      <code translate="no">{config.endpoint}</code>
      <div className="row">
        {t("签名密钥", "Signing key")}
        <div className="actions">
          <Button onClick={() => setVisible(!visible)}>
            {visible ? t("隐藏密钥", "Hide key") : t("显示密钥", "Show key")}
          </Button>
          <CopyButton label={t("复制签名密钥", "Copy signing key")} value={config.secret} />
        </div>
      </div>
      <code translate="no">{visible ? config.secret : "••••••••••••"}</code>
      <details>
        <summary>{t("如何签名", "How to sign requests")}</summary>
        <p>
          {t(
            "POST application/json，正文不超过 64 KiB，需包含唯一的 eventId（1–128 位英文字母、数字、下划线或短横线）。",
            "POST application/json (up to 64 KiB) with a unique eventId (1–128 letters A–Z or a–z, digits, _ or -).",
          )}
        </p>
        <p>
          {t(
            "X-Cobo-Timestamp 填 Unix 秒数，误差不超过 5 分钟。用密钥原文对「时间戳 + 英文句点 + 原始正文」计算 HMAC-SHA256。",
            "Set X-Cobo-Timestamp to Unix seconds (within 5 minutes). Use the key as text to sign timestamp + '.' + raw body bytes with HMAC-SHA256.",
          )}
        </p>
        <p>
          {t(
            "X-Cobo-Signature 填 sha256= 加小写十六进制结果。不要发送密钥。",
            "Set X-Cobo-Signature to sha256= followed by the lowercase hex digest. Never send the key.",
          )}
        </p>
      </details>
    </>
  );
}

export function WebhookSetup({ loop }: { loop: LoopSpec }) {
  const { t } = useCobo();
  const [open, setOpen] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const id = useId();
  useEffect(() => {
    if (!open) return;
    const drawer = panel.current?.closest("dialog");
    const close = () => setOpen(false);
    drawer?.addEventListener("close", close);
    window.addEventListener("pagehide", close);
    return () => {
      drawer?.removeEventListener("close", close);
      window.removeEventListener("pagehide", close);
    };
  }, [open]);
  const label = open ? t("收起接入信息", "Close setup") : t("获取地址和密钥", "Get URL and key");
  return (
    <>
      <Button
        aria-expanded={open}
        aria-controls={id}
        aria-label={`${label} ${loop.title}`}
        onClick={() => setOpen(!open)}
      >
        <KeyRound size={15} />
        {label}
      </Button>
      <div hidden={!open} ref={panel} id={id} className="loop-webhook">
        {open && <AccessDetails id={loop.id} />}
      </div>
    </>
  );
}
