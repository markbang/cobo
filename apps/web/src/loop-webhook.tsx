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
          {t("复制失败，请检查剪贴板权限。", "Copy failed. Check clipboard access.")}
        </p>
      )}
    </>
  );
}

function AccessDetails({ id }: { id: string }) {
  const { api, t } = useCobo();
  const [config, setConfig] = useState<WebhookConfig | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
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
  }, [api, id, attempt]);
  if (failed)
    return (
      <div className="row">
        <p role="alert">{t("获取失败", "Could not load")}</p>
        <Button
          onClick={() => {
            setFailed(false);
            setAttempt(attempt + 1);
          }}
        >
          {t("重试", "Retry")}
        </Button>
      </div>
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
      <p role="alert">{t("不要发送密钥。", "Never send the key.")}</p>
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
        tone="choice"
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
