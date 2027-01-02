import type {
  CreateLoop,
  InteractionAction,
  NotificationItem,
  Preferences,
  SendMessage,
  WorkbenchSnapshot,
} from "@cobo/protocol";
import { CoboError, createCoboClient, type WriteKey } from "@cobo/sdk";
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Attempt } from "./card-action";
import { translator, type Locale } from "./model";
import { restoreQueue } from "./outbox";
import { optimistic, unauthorized, ViewerWrites, type Changes } from "./state-writes";
import { presentTeam, teamMembers } from "./team-model";

class Cancelled extends Error {}

function agentConsentKey(snapshot: WorkbenchSnapshot | null) {
  return snapshot?.agent ? `cobo-agent-v2:${snapshot.viewer.id}` : undefined;
}

function storedConsent(key?: string) {
  try {
    return key && localStorage.getItem(key) === "yes" ? key : undefined;
  } catch {
    return undefined;
  }
}

export function useConnection() {
  const [api] = useState(() => createCoboClient());
  const [confirmed, setConfirmed] = useState<WorkbenchSnapshot | null>(null);
  const [changes, setChanges] = useState<Changes>(new Map());
  const active = useRef<ViewerWrites | null>(null);
  const stream = useRef<AbortController | null>(null);
  const snapshot = confirmed && optimistic(confirmed, changes);
  const viewerId = snapshot?.viewer.id;
  const [signedOut, setSignedOut] = useState(false);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [language, setLanguage] = useState<Locale>("zh-CN");
  const [selection, setSelection] = useState<{ viewer: string; slug: string }>();
  const [queue, setQueue] = useState<ReturnType<typeof restoreQueue>>();
  const [cards, setCards] = useState<Attempt[]>([]);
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
  const consentKey = agentConsentKey(snapshot);
  const [allowed, setAllowed] = useState<string>();
  const tabConsent = useRef<{ key?: string; localOnly: boolean }>({ localOnly: false });
  function syncConsent(key?: string, localOnly = false) {
    tabConsent.current = { key, localOnly };
    setAllowed(key);
  }
  useLayoutEffect(() => {
    function sync(event?: StorageEvent) {
      if (event?.key && event.key !== consentKey) return;
      syncConsent(storedConsent(consentKey));
    }
    sync();
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, [consentKey]);
  function rememberConsent(allow: boolean) {
    if (!consentKey) return;
    const key = allow ? consentKey : undefined;
    try {
      if (allow) localStorage.setItem(consentKey, "yes");
      else localStorage.removeItem(consentKey);
      syncConsent(key);
    } catch {
      syncConsent(key, true);
    }
  }
  function approved() {
    if (!consentKey || active.current?.viewerId !== viewerId) return false;
    if (tabConsent.current.localOnly) return tabConsent.current.key === consentKey;
    try {
      return localStorage.getItem(consentKey) === "yes";
    } catch {
      return tabConsent.current.key === consentKey;
    }
  }
  function consent() {
    if (active.current?.viewerId !== viewerId) throw new Cancelled();
    if (!consentKey) return;
    if (!approved()) {
      if (
        !window.confirm(
          t(
            "允许所有成员在你的专属工作区执行命令、读写文件并互相派活吗？\n首次安装扩展会短暂重启工作区。此浏览器会记住授权。撤销授权不会暂停盯办。",
            "Allow all teammates to run commands, read and write files, and delegate tasks in your dedicated workspace?\nInitial setup briefly restarts the workspace. This browser remembers your choice. Revoking access won’t pause active loops.",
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
    const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
    if (meta) meta.content = theme === "system" ? "light dark" : theme;
  }, [locale, theme]);

  const savedLocale = confirmed?.viewer.preferences.locale;
  const savedTheme = confirmed?.viewer.preferences.theme;
  useLayoutEffect(() => {
    if (!savedLocale || !savedTheme) return;
    setLanguage(savedLocale);
    try {
      if (savedTheme === "system") localStorage.removeItem("cobo-theme");
      else localStorage.setItem("cobo-theme", savedTheme);
    } catch {
      /* Storage can be disabled. */
    }
  }, [savedLocale, savedTheme]);

  function signOut() {
    stream.current?.abort();
    active.current?.close();
    active.current = null;
    setChanges(new Map());
    setConfirmed(null);
    setQueue(undefined);
    setCards([]);
    setSignedOut(true);
  }

  useEffect(
    () => () => {
      active.current?.close();
      active.current = null;
    },
    [],
  );

  useEffect(() => {
    if (signedOut) return;
    async function connect() {
      stream.current?.abort();
      stream.current = new AbortController();
      const { signal } = stream.current;
      try {
        const initial = await api.workbench(signal);
        if (signal.aborted) return;
        setFailed(false);
        if (active.current?.viewerId !== initial.viewer.id) {
          active.current?.close();
          setChanges(new Map());
          active.current = new ViewerWrites(initial, setChanges);
          setQueue(restoreQueue(initial, !!storedConsent(agentConsentKey(initial))));
          setCards([]);
        }
        setConfirmed(active.current.accept(initial));
        for await (const next of api.watch(initial, signal)) {
          if (signal.aborted || !active.current) return;
          setConfirmed(active.current.accept(next));
        }
      } catch (error) {
        if (signal.aborted) return;
        if (unauthorized(error)) signOut();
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
      stream.current?.abort();
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("online", refresh);
    };
  }, [api, signedOut, attempt]);

  function retry() {
    setFailed(false);
    setAttempt((value) => value + 1);
  }

  async function apply(request: Promise<WorkbenchSnapshot | void>, card?: Attempt) {
    const owner = active.current;
    if (card) setCards((current) => [...current, card]);
    try {
      const next = await request;
      if (!owner || owner !== active.current || owner.viewerId !== viewerId) throw new Cancelled();
      if (!next) signOut();
      else if (next.viewer.id !== viewerId) throw new CoboError("invalid_response");
      else setConfirmed(owner.accept(next));
    } catch (error) {
      if (owner === active.current && owner?.viewerId === viewerId && unauthorized(error))
        signOut();
      throw error;
    } finally {
      if (card) setCards((current) => current.filter((entry) => entry !== card));
    }
  }

  useLayoutEffect(() => {
    if (!snapshot || !queue) return;
    const { outbox } = queue;
    // Dispatch uses the confirmed roster, never the optimistic state of its own queue.
    return outbox.sync(
      { snapshot, team, approved, apply, sendMessage: api.sendMessage },
      (pending) =>
        setQueue((current) => (current?.outbox === outbox ? { outbox, pending } : current)),
    );
  }, [queue, snapshot, team, approved, apply, api]);

  function writes() {
    if (!active.current || active.current.viewerId !== viewerId) throw new Cancelled();
    return active.current;
  }

  function checkGrant(grant?: string) {
    if (grant && !approved()) throw new CoboError("forbidden");
    return grant;
  }

  return {
    api,
    apply,
    changes,
    agentAllowed: !!consentKey && consentKey === allowed,
    revokeAgent: () => rememberConsent(false),
    resetContext() {
      if (!approved()) {
        syncConsent(undefined);
        throw new Cancelled();
      }
      return api.resetContext(botId, snapshot!.viewer.id);
    },
    consent,
    approved,
    sendMessage: (input: SendMessage) => api.sendMessage(input, consent()),
    interact: (input: InteractionAction, key?: WriteKey) => api.interact(input, consent(), key),
    createLoop: (input: CreateLoop, key?: WriteKey) => api.createLoop(input, consent(), key),
    changePreference<K extends keyof Preferences>(field: K, value: Preferences[K]) {
      const patch = { [field]: value };
      return writes().save(field, { kind: "preference", patch }, () =>
        apply(api.updatePreferences(patch)),
      );
    },
    markRead({ id, createdAt }: NotificationItem) {
      return writes().save(`read:${id}`, { kind: "read", id, createdAt, readAt: Date.now() }, () =>
        apply(api.markRead(id)),
      );
    },
    setLoopEnabled(id: string, enabled: boolean) {
      try {
        const grant = consent();
        return writes().save(`loop:${id}`, { kind: "loop", id, enabled }, () =>
          apply(api.updateLoop(id, { enabled }, checkGrant(grant))),
        );
      } catch (error) {
        if (!(error instanceof Cancelled)) throw error;
      }
    },
    runLoop(id: string, key?: WriteKey) {
      const grant = consent();
      return writes().serial(`loop:${id}`, () => api.runLoop(id, checkGrant(grant), key));
    },
    locale,
    setLanguage,
    snapshot,
    queue,
    team: snapshot && queue ? presentTeam(snapshot, team, queue.pending, cards) : team,
    botId,
    selectBot(slug: string) {
      if (snapshot) setSelection({ viewer: snapshot.viewer.id, slug });
    },
    failed,
    signedOut,
    retry,
    t,
  };
}

export const Connection = createContext<ReturnType<typeof useConnection> | null>(null);
export const useCobo = () => useContext(Connection)!;

export function useWriteKey() {
  const { snapshot } = useCobo();
  const viewerId = snapshot!.viewer.id;
  const retries = useRef(new Map<string, WriteKey>());
  return {
    keyFor(payload: unknown): WriteKey {
      const fingerprint = JSON.stringify([viewerId, payload]);
      const existing = retries.current.get(fingerprint);
      if (existing) return existing;
      const key = { clientRequestId: crypto.randomUUID(), viewerId };
      retries.current.set(fingerprint, key);
      return key;
    },
    clearKey() {
      retries.current.clear();
    },
  };
}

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
      "无法启用任务，请刷新重试或联系管理员检查扩展和权限。",
      "Couldn’t start the task. Retry or ask an admin to check the extension and permissions.",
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
