import type {
  CreateLoop,
  InteractionAction,
  SendMessage,
  UpdateLoop,
  WorkbenchSnapshot,
} from "@cobo/protocol";
import { CoboError, createCoboClient } from "@cobo/sdk";
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { newer, translator, type Locale } from "./model";
import { teamMembers } from "./team-model";

function unauthorized(error: unknown) {
  return error instanceof CoboError && (error.status === 401 || error.code === "unauthorized");
}

class Cancelled extends Error {}

export function useConnection() {
  const [api] = useState(() => createCoboClient());
  const [snapshot, setSnapshot] = useState<WorkbenchSnapshot | null>(null);
  const [signedOut, setSignedOut] = useState(false);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [language, setLanguage] = useState<Locale>("zh-CN");
  const [selection, setSelection] = useState<{ viewer: string; slug: string }>();
  const team = snapshot ? teamMembers(snapshot) : [];
  const botId =
    (
      team.find(
        (bot) => selection?.viewer === snapshot?.viewer.id && selection?.slug === bot.slug,
      ) ??
      team.find((bot) => bot.isPrimary) ??
      team[0]
    )?.slug ?? "cos";
  const preferences = snapshot?.viewer.preferences;
  const locale = preferences?.locale ?? language;
  const theme = preferences?.theme;
  const t = translator(locale);
  const consentKey = snapshot?.agent ? `cobo-agent-v2:${snapshot.viewer.id}` : undefined;
  const [allowed, setAllowed] = useState<string>();
  useLayoutEffect(() => {
    function sync() {
      try {
        setAllowed(
          consentKey && localStorage.getItem(consentKey) === "yes" ? consentKey : undefined,
        );
      } catch {
        setAllowed(undefined);
      }
    }
    sync();
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, [consentKey]);
  function rememberConsent(allow: boolean) {
    if (!consentKey) return;
    setAllowed(allow ? consentKey : undefined);
    try {
      if (allow) localStorage.setItem(consentKey, "yes");
      else localStorage.removeItem(consentKey);
    } catch {
      // Private browsing may limit consent to this tab.
    }
  }
  function approved() {
    if (!consentKey) return false;
    try {
      return localStorage.getItem(consentKey) === "yes";
    } catch {
      return allowed === consentKey;
    }
  }
  function consent() {
    if (!consentKey) return;
    if (!approved()) {
      if (
        !window.confirm(
          t(
            "允许所有成员在你的专属工作区执行命令、读写文件吗？首次安装共享只读扩展会短暂重启工作区。发消息、确认卡片和盯办都可触发任务，成员可以互相派活。此浏览器会记住授权，可在设置中撤销。已启用的盯办需另行暂停。",
            "Allow all teammates to run commands and read and write files in your dedicated workspace? Installing the shared read-only extension briefly restarts it. Messages, card choices and loops can trigger tasks. Teammates can delegate to each other. This browser remembers your choice until you revoke it in Settings. Pause active loops separately.",
          ),
        )
      )
        throw new Cancelled();
      rememberConsent(true);
    }
    return snapshot!.viewer.id;
  }

  useLayoutEffect(() => {
    document.documentElement.lang = locale;
    if (!theme) return;
    setLanguage(locale);
    const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
    if (meta) meta.content = theme === "system" ? "light dark" : theme;
    try {
      if (theme === "system") localStorage.removeItem("cobo-theme");
      else localStorage.setItem("cobo-theme", theme);
    } catch {
      /* Storage can be disabled. */
    }
  }, [locale, theme]);

  useEffect(() => {
    if (signedOut) {
      setSnapshot(null);
      return;
    }
    let stream: AbortController | undefined;
    async function connect() {
      stream?.abort();
      stream = new AbortController();
      const { signal } = stream;
      try {
        const initial = await api.workbench(signal);
        if (signal.aborted) return;
        setFailed(false);
        setSnapshot((current) =>
          current?.viewer.id === initial.viewer.id ? newer(current, initial) : initial,
        );
        for await (const next of api.watch(initial, signal)) {
          if (signal.aborted) return;
          setSnapshot((current) => newer(current, next));
        }
      } catch (error) {
        if (signal.aborted) return;
        if (unauthorized(error)) setSignedOut(true);
        else setFailed(true);
      }
    }
    const refresh = () => {
      if (document.visibilityState === "visible") void connect();
    };
    void connect();
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("online", refresh);
    return () => {
      stream?.abort();
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("online", refresh);
    };
  }, [api, signedOut, attempt]);

  function retry() {
    setFailed(false);
    setAttempt((value) => value + 1);
  }

  return {
    api,
    agentAllowed: !!consentKey && consentKey === allowed,
    revokeAgent: () => rememberConsent(false),
    resetContext() {
      if (!approved()) {
        setAllowed(undefined);
        throw new Cancelled();
      }
      return api.resetContext(botId, snapshot!.viewer.id);
    },
    sendMessage: (input: SendMessage) => api.sendMessage(input, consent()),
    interact: (input: InteractionAction) => api.interact(input, consent()),
    createLoop: (input: CreateLoop) => api.createLoop(input, consent()),
    updateLoop: (id: string, patch: UpdateLoop) => api.updateLoop(id, patch, consent()),
    runLoop: (id: string) => api.runLoop(id, consent()),
    locale,
    setLanguage,
    snapshot,
    team,
    botId,
    selectBot(slug: string) {
      if (snapshot) setSelection({ viewer: snapshot.viewer.id, slug });
    },
    failed,
    signedOut,
    retry,
    t,
    async apply(request: Promise<WorkbenchSnapshot | void>) {
      try {
        const next = await request;
        if (!next) setSignedOut(true);
        else setSnapshot((current) => newer(current, next));
      } catch (error) {
        if (unauthorized(error)) setSignedOut(true);
        throw error;
      }
    },
  };
}

export const Connection = createContext<ReturnType<typeof useConnection> | null>(null);
export const useCobo = () => useContext(Connection)!;

export function actionError(cause: unknown, t: ReturnType<typeof translator>, agent = false) {
  if (cause instanceof Cancelled) return "";
  const code = cause instanceof CoboError ? cause.code : "network";
  if (agent && code === "conflict")
    return t(
      "任务在进行中或配置有冲突。请稍后刷新重试。",
      "A task is active or settings conflict. Refresh and try again shortly.",
    );
  if (agent && (code === "forbidden" || code === "unavailable"))
    return t(
      "无法启用任务。请刷新重试，若仍失败请联系管理员检查团队扩展和账号权限。",
      "Couldn’t start the task. Refresh and retry, or ask an administrator to check the team extension and your permissions.",
    );
  if (code === "conflict")
    return t("内容有更新，请核对后重试。", "This changed. Review it and try again.");
  if (code === "invalid_request") return t("请检查输入后重试。", "Check your input and try again.");
  return t(
    "未能确认结果，请检查网络后重试。",
    "Couldn't confirm. Check your connection and retry.",
  );
}

export function useAction() {
  const { api, apply, t, interact, snapshot } = useCobo();
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function run(action: () => Promise<WorkbenchSnapshot | void>) {
    if (lock.current) return false;
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      await apply(action());
      return true;
    } catch (cause) {
      setError(actionError(cause, t, snapshot?.agent));
      return false;
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  return { api, interact, run, busy, error: error && <p role="alert">{error}</p> };
}
