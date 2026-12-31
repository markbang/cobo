import type { WorkbenchSnapshot } from "@cobo/protocol";
import { CoboError, createCoboClient } from "@cobo/sdk";
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { newer, translator, type Locale } from "./model";
import { teamMembers } from "./team-model";

function unauthorized(error: unknown) {
  return error instanceof CoboError && (error.status === 401 || error.code === "unauthorized");
}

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
    t: translator(locale),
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

export function actionError(cause: unknown, t: ReturnType<typeof translator>) {
  const code = cause instanceof CoboError ? cause.code : "network";
  if (code === "conflict")
    return t("内容有更新，请核对后重试。", "This changed. Review it and try again.");
  if (code === "invalid_request") return t("请检查输入后重试。", "Check your input and try again.");
  return t(
    "未能确认结果，请检查网络后重试。",
    "Couldn't confirm. Check your connection and retry.",
  );
}

export function useAction() {
  const { api, apply, t } = useCobo();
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
      setError(actionError(cause, t));
      return false;
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  return { api, run, busy, error: error && <p role="alert">{error}</p> };
}
