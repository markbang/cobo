import { ApiError, WorkbenchSnapshot } from "@cobo/protocol";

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

export function createRequest(origin: string, send: Transport): RequestApi {
  return async (path, init) => {
    let response: Response;
    try {
      response = await send(`${origin}/api${path}`, {
        ...init,
        mode: "same-origin",
        credentials: "same-origin",
        redirect: "error",
        cache: "no-store",
      });
    } catch {
      init.signal?.throwIfAborted();
      throw new CoboError("network");
    }
    if (!response.ok) {
      const parsed = ApiError.safeParse(await response.json().catch(() => null));
      const fallback = response.status === 401 ? "unauthorized" : "invalid_response";
      throw new CoboError(parsed.success ? parsed.data.error : fallback, response.status);
    }
    return response;
  };
}

export function validate<T>(
  schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } },
  value: unknown,
): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new CoboError("invalid_request");
  return parsed.data;
}

export async function snapshot(response: Response): Promise<WorkbenchSnapshot> {
  const parsed = WorkbenchSnapshot.safeParse(await response.json().catch(() => null));
  if (!parsed.success) throw new CoboError("invalid_response", response.status);
  return parsed.data;
}
