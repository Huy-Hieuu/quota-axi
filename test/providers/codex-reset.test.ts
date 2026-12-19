import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CodexResetAuthError,
  bySoonestExpiry,
  consumeResetCredit,
  parseResetCreditList,
  resetBankSummary,
} from "../../src/providers/codex-reset.js";
import { readCachedProvider, writeCachedProviders } from "../../src/cache.js";
import { normalizeCodexUsage } from "../../src/providers/codex.js";
import { renderQuotaToon } from "../../src/render.js";
import type { ProviderQuota, ResetBank } from "../../src/types.js";

const bearer = { accessToken: "fixture-access-token", accountId: "acct_1" };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function requestBody(call: unknown[]): Record<string, unknown> {
  return JSON.parse(String((call[1] as RequestInit).body)) as Record<
    string,
    unknown
  >;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("reset bank summary on the usage response", () => {
  it.each([
    [{ rate_limit_reset_credits: { available_count: 2 } }, { available: 2 }],
    [{ rate_limit_reset_credits: { available_count: 0 } }, { available: 0 }],
    [{}, undefined],
    [{ rate_limit_reset_credits: null }, undefined],
    [{ rate_limit_reset_credits: { available_count: "2" } }, undefined],
    [{ rate_limit_reset_credits: { available_count: -1 } }, undefined],
    [{ rate_limit_reset_credits: { available_count: 1.5 } }, undefined],
  ])("reads %j as %j", (usage, expected) => {
    expect(resetBankSummary(usage)).toEqual(expected);
  });

  it("rides along on the normalized Codex reading", () => {
    const usage = {
      rate_limit: { primary_window: { used_percent: 40 } },
      rate_limit_reset_credits: {
        available_count: 1,
        applicable_available_count: 1,
      },
    };
    expect(normalizeCodexUsage(usage)?.resetBank).toEqual({ available: 1 });
    delete (usage as Record<string, unknown>).rate_limit_reset_credits;
    expect(normalizeCodexUsage(usage)?.resetBank).toBeUndefined();
  });
});

describe("reset credit list", () => {
  it("keeps available credits, soonest expiry first and undated last", () => {
    const list = parseResetCreditList({
      available_count: 3,
      credits: [
        { id: "late", status: "available", expires_at: "2027-02-01T00:00:00Z" },
        { id: "undated", status: "available" },
        {
          id: "soon",
          status: "available",
          reset_type: "codex_rate_limits",
          title: "One free rate limit reset",
          expires_at: "2027-01-01T00:00:00Z",
        },
        { id: "spent", status: "redeemed", expires_at: "2026-12-20T00:00:00Z" },
        { status: "available" },
        "garbage",
      ],
    });
    expect(list).toEqual({
      available: 3,
      credits: [
        {
          id: "soon",
          type: "codex_rate_limits",
          title: "One free rate limit reset",
          expiresAt: "2027-01-01T00:00:00Z",
        },
        { id: "late", expiresAt: "2027-02-01T00:00:00Z" },
        { id: "undated" },
      ],
    });
  });

  it.each([
    null,
    [],
    { credits: [] },
    { available_count: 1 },
    { available_count: "1", credits: [] },
  ])("rejects a malformed list %j", (raw) => {
    expect(parseResetCreditList(raw)).toBeUndefined();
  });

  it("reads an empty bank as zero credits", () => {
    expect(parseResetCreditList({ available_count: 0, credits: [] })).toEqual({
      available: 0,
      credits: [],
    });
  });

  it("ranks an unparseable expiry with the undated credits, keeping vendor order", () => {
    expect(
      bySoonestExpiry([
        { id: "a", expiresAt: "not a date" },
        { id: "b" },
        { id: "c", expiresAt: "2027-01-01T00:00:00Z" },
      ]).map(({ id }) => id),
    ).toEqual(["c", "a", "b"]);
  });
});

describe("consuming a reset credit", () => {
  it.each(["reset", "already_redeemed", "no_credit", "nothing_to_reset"])(
    "returns the backend code %s verbatim",
    async (code) => {
      const fetchMock = vi.fn(async () =>
        json({ code, windows_reset: code === "reset" ? 2 : 0 }),
      );
      vi.stubGlobal("fetch", fetchMock);
      const outcome = await consumeResetCredit(bearer, "credit_1", "key-1");
      expect(outcome).toEqual({
        code,
        windowsReset: code === "reset" ? 2 : 0,
        httpStatus: 200,
        requests: 1,
      });
      const [url, init] = fetchMock.mock.calls[0] as unknown as [
        string,
        RequestInit,
      ];
      expect(url).toBe(
        "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume",
      );
      expect(init.method).toBe("POST");
      expect(JSON.parse(String(init.body))).toEqual({
        redeem_request_id: "key-1",
        credit_id: "credit_1",
      });
      expect(init.headers).toMatchObject({
        authorization: "Bearer fixture-access-token",
        "ChatGPT-Account-Id": "acct_1",
        "content-type": "application/json",
      });
    },
  );

  it("reports an HTTP error without a code instead of guessing one", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => json({ detail: "bad request" }, 400)),
    );
    expect(await consumeResetCredit(bearer, "credit_1", "key-1")).toEqual({
      httpStatus: 400,
      requests: 1,
    });
  });

  it("treats a rejected login as a sign-in error, not a retry", async () => {
    const fetchMock = vi.fn(async () => json({}, 401));
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      consumeResetCredit(bearer, "credit_1", "key-1"),
    ).rejects.toBeInstanceOf(CodexResetAuthError);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("retries a transport failure and a 5xx with the same idempotency key", async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(json({}, 502))
      .mockResolvedValueOnce(json({ code: "already_redeemed" }));
    vi.stubGlobal("fetch", fetchMock);
    const sleep = vi.fn(async () => {});
    const outcome = await consumeResetCredit(bearer, "credit_1", "key-1", {
      sleep,
    });
    expect(outcome).toEqual({
      code: "already_redeemed",
      httpStatus: 200,
      requests: 3,
    });
    expect(
      fetchMock.mock.calls.map((call) => requestBody(call).redeem_request_id),
    ).toEqual(["key-1", "key-1", "key-1"]);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("gives up after bounded retries and surfaces the last failure", async () => {
    const fetchMock = vi.fn(async () => json({}, 503));
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      consumeResetCredit(bearer, "credit_1", "key-1", {
        sleep: async () => {},
      }),
    ).rejects.toThrow("Codex reset failed (HTTP 503)");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});

function codexReport(resetBank: ResetBank): ProviderQuota {
  return {
    provider: "codex",
    accountKey: "openai-codex-work",
    label: "Codex",
    source: "oauth",
    windows: [
      {
        id: "weekly",
        label: "week",
        kind: "weekly",
        percentUsed: 10,
        percentRemaining: 90,
        windowSeconds: 604_800,
      },
    ],
    resetBank,
    state: {
      status: "fresh",
      stale: false,
      refreshedAt: new Date().toISOString(),
      sourcesTried: ["oauth"],
    },
  };
}

describe("reset bank in TOON and the cache", () => {
  const toon = (bank: ResetBank, full: boolean) =>
    renderQuotaToon(
      {
        generatedAt: new Date().toISOString(),
        schemaVersion: 6,
        providers: [codexReport(bank)],
      },
      "quota-axi",
      full,
    );

  it("names a banked reset and the explicit redeem command as remedy", () => {
    expect(
      toon(
        {
          available: 1,
          credits: [
            {
              id: "c1",
              type: "codex_rate_limits",
              expiresAt: "2027-01-01T00:00:00Z",
            },
          ],
        },
        false,
      ),
    ).toContain(
      'codex,openai-codex-work,all,reset_bank,"available 1 · codex_rate_limits expires 2027-01-01T00:00:00Z",quota-axi reset codex --account openai-codex-work',
    );
  });

  it("keeps an empty bank out of default TOON but states it in --full", () => {
    expect(toon({ available: 0 }, false)).not.toContain("reset_bank");
    expect(toon({ available: 0 }, true)).toContain(
      "reset_bank,available 0,none",
    );
  });

  it("stores the bank with the snapshot like credits", () => {
    const bank = {
      available: 1,
      credits: [{ id: "c1", expiresAt: "2027-01-01T00:00:00Z" }],
    };
    writeCachedProviders([codexReport(bank)]);
    expect(readCachedProvider("codex", "openai-codex-work")?.resetBank).toEqual(
      bank,
    );
  });
});

describe("reset bank on the default Codex report", () => {
  const originalCodexHome = process.env.CODEX_HOME;
  const originalPiAgentDir = process.env.PI_CODING_AGENT_DIR;
  let home: string;

  beforeEach(() => {
    vi.resetModules();
    home = mkdtempSync(join(tmpdir(), "quota-axi-codex-reset-"));
    process.env.CODEX_HOME = home;
    process.env.PI_CODING_AGENT_DIR = join(home, "pi-agent");
    writeFileSync(
      join(home, "auth.json"),
      JSON.stringify({
        tokens: { access_token: "fixture-access-token", account_id: "acct_1" },
      }),
    );
    vi.doMock("../../src/lib/process.js", () => ({
      findCommandPath: vi.fn(async () => undefined),
      terminateChild: vi.fn(),
    }));
  });

  afterEach(() => {
    vi.doUnmock("../../src/lib/process.js");
    vi.resetModules();
    if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = originalCodexHome;
    if (originalPiAgentDir === undefined)
      delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalPiAgentDir;
    rmSync(home, { recursive: true, force: true });
  });

  function usage(availableCount: number): Response {
    return json({
      plan_type: "plus",
      rate_limit: { primary_window: { used_percent: 40 } },
      rate_limit_reset_credits: { available_count: availableCount },
    });
  }

  async function readCodex() {
    // Loaded after vi.doMock so the adapter never resolves a real codex binary.
    const { fetchQuota } = await import("../../src/providers/codex.js");
    return fetchQuota({
      allowKeychainPrompt: false,
      refreshCredentials: false,
    });
  }

  it("sends no list request for an empty bank", async () => {
    const fetchMock = vi.fn(async () => usage(0));
    vi.stubGlobal("fetch", fetchMock);
    const report = await readCodex();
    expect(report.resetBank).toEqual({ available: 0 });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("lists the banked credits when the count is positive, and never consumes", async () => {
    const fetchMock = vi.fn(async (url: string) =>
      url.endsWith("/rate-limit-reset-credits")
        ? json({
            available_count: 2,
            credits: [
              {
                id: "late",
                status: "available",
                expires_at: "2027-02-01T00:00:00Z",
              },
              {
                id: "soon",
                status: "available",
                expires_at: "2027-01-01T00:00:00Z",
              },
            ],
          })
        : usage(2),
    );
    vi.stubGlobal("fetch", fetchMock);
    const report = await readCodex();
    expect(report.resetBank).toEqual({
      available: 2,
      credits: [
        { id: "soon", expiresAt: "2027-01-01T00:00:00Z" },
        { id: "late", expiresAt: "2027-02-01T00:00:00Z" },
      ],
    });
    const urls = fetchMock.mock.calls.map(([url]) => url);
    expect(urls).toHaveLength(2);
    expect(urls.some((url) => url.includes("/consume"))).toBe(false);
  });

  it("keeps the vendor count when the list route fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.endsWith("/rate-limit-reset-credits") ? json({}, 500) : usage(1),
      ),
    );
    const report = await readCodex();
    expect(report.state.status).toBe("fresh");
    expect(report.resetBank).toEqual({ available: 1 });
  });
});
