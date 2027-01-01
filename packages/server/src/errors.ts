import type { ApiError } from "@cobo/protocol";
import { HttpError } from "@neta-art/cohub";
import type { Result } from "neverthrow";
import type { z } from "zod";
import type { DomainError } from "./space-fs";

const statuses = {
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  invalid_request: 400,
  conflict: 409,
  rate_limited: 429,
  unavailable: 503,
  internal: 500,
} as const;

class Failure extends Error {
  constructor(readonly code: ApiError["error"]) {
    super(code);
  }
}

export type ContentReason =
  | "internal_id"
  | "infrastructure"
  | "local_path"
  | "credential"
  | "unsafe_content";

export class InvalidCliContent extends Failure {
  constructor(readonly reason: ContentReason) {
    super("invalid_request");
  }
}

type RequiredSetting =
  | "COBO_ORIGIN"
  | "LOGTO_APP_ID"
  | "LOGTO_APP_SECRET"
  | "LOGTO_COOKIE_SECRET"
  | "COHUB_EXECUTION_SIGNING_KEY";

export class MissingConfiguration extends Failure {
  constructor(readonly setting: RequiredSetting) {
    super("unavailable");
    this.message = `Missing ${setting}`;
  }
}

export function fail(code: ApiError["error"]): never {
  throw new Failure(code);
}

export function errorResponse(error: Error) {
  if (error instanceof MissingConfiguration)
    console.error("cobo.configuration_missing", error.setting);
  let code: ApiError["error"] = error instanceof Failure ? error.code : "unavailable";
  if (error instanceof HttpError) {
    if (error.status === 403) code = "forbidden";
    if (error.status === 409) code = "conflict";
    if (error.status === 429) code = "rate_limited";
  }
  return Response.json(
    error instanceof InvalidCliContent ? { error: code, reason: error.reason } : { error: code },
    { status: statuses[code], headers: { "cache-control": "no-store" } },
  );
}

export function parse<T>(schema: z.ZodType<T>, value: unknown) {
  const result = schema.safeParse(value);
  if (!result.success) fail("invalid_request");
  return result.data;
}

export async function body<T>(req: Request, schema: z.ZodType<T>) {
  if (!/^application\/json(?:;|$)/i.test(req.headers.get("content-type") ?? ""))
    fail("invalid_request");
  return parse(schema, await req.json().catch(() => fail("invalid_request")));
}

export function unwrap<T>(result: Result<T, DomainError>) {
  if (result.isOk()) return result.value;
  switch (result.error.kind) {
    case "denied":
      return fail("forbidden");
    case "invalid_path":
      return fail("invalid_request");
    case "conflict":
      return fail("conflict");
    default:
      return fail("unavailable");
  }
}
