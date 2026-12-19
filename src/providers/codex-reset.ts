import { setTimeout as wait } from "node:timers/promises";
import { providerFetch } from "../lib/http.js";
import type { ResetBank, ResetCredit } from "../types.js";

/**
 * Wire contract for Codex banked rate-limit resets, taken from the vendor's own
 * client (codex-rs `backend-client/src/client/rate_limit_resets.rs`):
 *
 * - `GET /wham/usage` carries `rate_limit_reset_credits.available_count`.
 * - `GET /wham/rate-limit-reset-credits` lists the credits.
 * - `POST /wham/rate-limit-reset-credits/consume` with
 *   `{ redeem_request_id, credit_id }` spends one and answers a `code`.
 *
 * Listing is read-only. Consuming changes account state and is reached only
 * from the explicit, confirmed `quota-axi reset codex` command.
 */
const RESET_CREDITS_URL =
  "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits";
const RESET_CONSUME_URL = `${RESET_CREDITS_URL}/consume`;
const RESET_TIMEOUT_MS = 15_000;
const CONSUME_MAX_ATTEMPTS = 3;
const CONSUME_RETRY_DELAYS_MS = [500, 1_500];

export type CodexBearer = { accessToken: string; accountId?: string };

export type ResetCreditList = {
  available: number;
  /** Redeemable credits, soonest expiry first, undated last. */
  credits: ResetCredit[];
};

/** Definitive 401/403: the stored login is not accepted. */
export class CodexResetAuthError extends Error {
  constructor() {
    super("Codex sign-in required");
  }
}

/**
 * The bank summary on a usage response. Absent, or carrying a count that is
 * not a non-negative integer, reports no bank rather than a guessed one.
 */
export function resetBankSummary(usage: unknown): ResetBank | undefined {
  const bank = objectValue(objectValue(usage)?.rate_limit_reset_credits);
  const available = countValue(bank?.available_count);
  return available === undefined ? undefined : { available };
}

export function parseResetCreditList(
  raw: unknown,
): ResetCreditList | undefined {
  const data = objectValue(raw);
  const available = countValue(data?.available_count);
  if (!data || available === undefined || !Array.isArray(data.credits))
    return undefined;
  const credits = data.credits.flatMap((entry): ResetCredit[] => {
    const credit = objectValue(entry);
    const id = stringValue(credit?.id);
    if (!credit || !id) return [];
    const status = stringValue(credit.status);
    if (status !== undefined && status !== "available") return [];
    const type = stringValue(credit.reset_type);
    const title = stringValue(credit.title);
    const expiresAt = stringValue(credit.expires_at);
    return [
      {
        id,
        ...(type ? { type } : {}),
        ...(title ? { title } : {}),
        ...(expiresAt ? { expiresAt } : {}),
      },
    ];
  });
  return { available, credits: bySoonestExpiry(credits) };
}

/**
 * Credits are perishable, so the soonest parseable expiry is spent first; an
 * undated credit ranks after every dated one, and ties keep vendor order.
 */
export function bySoonestExpiry(
  credits: readonly ResetCredit[],
): ResetCredit[] {
  const expiry = (credit: ResetCredit) => {
    const at = credit.expiresAt ? Date.parse(credit.expiresAt) : Number.NaN;
    return Number.isNaN(at) ? Number.POSITIVE_INFINITY : at;
  };
  return credits
    .map((credit, index) => ({ credit, index, at: expiry(credit) }))
    .sort((left, right) => left.at - right.at || left.index - right.index)
    .map(({ credit }) => credit);
}

export async function fetchResetCreditList(
  bearer: CodexBearer,
): Promise<ResetCreditList> {
  const response = await timedFetch(RESET_CREDITS_URL, {
    headers: headers(bearer),
  });
  if (response.status === 401 || response.status === 403)
    throw new CodexResetAuthError();
  if (!response.ok)
    throw new Error(`Codex reset list unavailable (HTTP ${response.status})`);
  const list = parseResetCreditList(await response.json().catch(() => null));
  if (!list) throw new Error("Codex reset list response not recognized");
  return list;
}

export type ConsumeOutcome = {
  /** The backend `code`, verbatim; absent when the response carried none. */
  code?: string;
  windowsReset?: number;
  httpStatus: number;
  /** Requests sent, all with the same idempotency key. */
  requests: number;
};

type ConsumeDependencies = {
  sleep?: (ms: number) => Promise<void>;
};

/**
 * Spend one credit. `redeemRequestId` is the invocation's idempotency key and
 * every retry reuses it, so a retried request cannot spend a second credit.
 * Only a transport failure or a 5xx without a business `code` is retried.
 */
export async function consumeResetCredit(
  bearer: CodexBearer,
  creditId: string,
  redeemRequestId: string,
  dependencies: ConsumeDependencies = {},
): Promise<ConsumeOutcome> {
  const sleep = dependencies.sleep ?? wait;
  const body = JSON.stringify({
    redeem_request_id: redeemRequestId,
    credit_id: creditId,
  });
  let lastError: unknown;
  for (let attempt = 1; attempt <= CONSUME_MAX_ATTEMPTS; attempt++) {
    if (attempt > 1) await sleep(CONSUME_RETRY_DELAYS_MS[attempt - 2] ?? 0);
    let response: Response;
    try {
      response = await timedFetch(RESET_CONSUME_URL, {
        method: "POST",
        headers: { ...headers(bearer), "content-type": "application/json" },
        body,
      });
    } catch (error) {
      lastError = error;
      continue;
    }
    if (response.status === 401 || response.status === 403)
      throw new CodexResetAuthError();
    const data = objectValue(await response.json().catch(() => null));
    const code = stringValue(data?.code);
    if (code === undefined && response.status >= 500) {
      lastError = new Error(`Codex reset failed (HTTP ${response.status})`);
      continue;
    }
    const windowsReset = countValue(data?.windows_reset);
    return {
      ...(code !== undefined ? { code } : {}),
      ...(windowsReset !== undefined ? { windowsReset } : {}),
      httpStatus: response.status,
      requests: attempt,
    };
  }
  throw lastError instanceof Error
    ? lastError
    : new Error("Codex reset request failed");
}

function headers(bearer: CodexBearer): Record<string, string> {
  return {
    authorization: `Bearer ${bearer.accessToken}`,
    accept: "application/json",
    ...(bearer.accountId ? { "ChatGPT-Account-Id": bearer.accountId } : {}),
  };
}

async function timedFetch(url: string, init: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RESET_TIMEOUT_MS);
  try {
    return await providerFetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function countValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}
