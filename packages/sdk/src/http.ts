import { ApiError } from "@cobo/protocol";

export type ErrorCode = ApiError["error"] | "network" | "invalid_response";

export class CoboError extends Error {
  constructor(
    readonly code: ErrorCode,
    readonly status = 0,
  ) {
    super(code);
    this.name = "CoboError";
  }
}

export type Transport = (url: string, init: RequestInit) => Promise<Response>;
export type RequestApi = (path: string, init: RequestInit) => Promise<Response>;

type Schema<T> = { safeParse(value: unknown): { success: true; data: T } | { success: false } };

async function readJson(response: Response, signal: AbortSignal) {
  try {
    return await response.json();
  } catch (error) {
    signal.throwIfAborted();
    if (response.status === 401 || error instanceof SyntaxError) return null;
    throw new CoboError("network", response.ok ? 0 : response.status);
  }
}

export function createRequest(origin: string, send: Transport, timeoutMs = 30_000) {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647)
    throw new RangeError("timeoutMs must be a positive 32-bit integer");

  function request(path: string, init: RequestInit): Promise<Response>;
  function request<T>(path: string, init: RequestInit, schema: Schema<T>): Promise<T>;
  async function request<T>(path: string, init: RequestInit, schema?: Schema<T>) {
    init.signal?.throwIfAborted();
    const deadline = new AbortController();
    const signal = init.signal ? AbortSignal.any([init.signal, deadline.signal]) : deadline.signal;
    const cancelled = Promise.withResolvers<never>();
    const abort = () => cancelled.reject(signal.reason);
    // Let a stream transport release its preflight resources before rejecting caller cancellation.
    const cancelOn = schema ? signal : deadline.signal;
    cancelOn.addEventListener("abort", abort, { once: true });
    let status = 0;
    const timer = setTimeout(() => {
      deadline.abort(new CoboError(status === 401 ? "unauthorized" : "network", status));
    }, timeoutMs);

    async function receive() {
      let response: Response;
      try {
        response = await send(`${origin}/api${path}`, {
          ...init,
          signal,
          mode: "same-origin",
          credentials: "same-origin",
          redirect: "error",
          cache: "no-store",
        });
      } catch {
        signal.throwIfAborted();
        throw new CoboError("network");
      }
      signal.throwIfAborted();
      if (!response.ok) {
        status = response.status;
        const parsed = ApiError.safeParse(await readJson(response, signal));
        const fallback = status === 401 ? "unauthorized" : "invalid_response";
        throw new CoboError(parsed.success ? parsed.data.error : fallback, status);
      }
      if (!schema) return response;
      const parsed = schema.safeParse(await readJson(response, signal));
      if (!parsed.success) throw new CoboError("invalid_response", response.status);
      return parsed.data;
    }

    try {
      return await Promise.race([receive(), cancelled.promise]);
    } finally {
      clearTimeout(timer);
      cancelOn.removeEventListener("abort", abort);
    }
  }
  return request;
}

export function validate<T>(schema: Schema<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new CoboError("invalid_request");
  return parsed.data;
}
