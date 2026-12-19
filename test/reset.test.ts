import { AxiError } from "axi-sdk-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeArgv } from "../src/cli.js";
import type { CodexResetLane } from "../src/providers/codex.js";
import { resetCommand, type ResetDependencies } from "../src/reset.js";

const LANE: CodexResetLane = {
  accountKey: "codex-home",
  credentials: { accessToken: "fixture-access-token", accountId: "acct_1" },
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Synthetic vendor: usage, a two-credit list, and a scripted consume answer. */
function stubVendor(consume: () => Response = () => json({ code: "reset" })) {
  const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
    if (url.endsWith("/consume")) return consume();
    if (url.endsWith("/rate-limit-reset-credits"))
      return json({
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
            reset_type: "codex_rate_limits",
            expires_at: "2027-01-01T00:00:00Z",
          },
        ],
      });
    return json({
      rate_limit: {
        primary_window: { used_percent: 92, limit_window_seconds: 18_000 },
        secondary_window: { used_percent: 61, limit_window_seconds: 604_800 },
      },
      rate_limit_reset_credits: { available_count: 2 },
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  return {
    fetchMock,
    consumeBodies: () =>
      fetchMock.mock.calls
        .filter(([url]) => url.endsWith("/consume"))
        .map(
          ([, init]) =>
            JSON.parse(String(init?.body)) as Record<string, unknown>,
        ),
  };
}

function deps(
  io: { interactive?: boolean; confirmed?: boolean } = {},
  lanes: CodexResetLane[] = [LANE],
) {
  const written: string[] = [];
  const confirm = vi.fn(async () => io.confirmed ?? false);
  const dependencies: ResetDependencies = {
    io: {
      interactive: io.interactive ?? false,
      write: (text) => {
        written.push(text);
      },
      confirm,
    },
    lanes: async () => lanes,
    newRequestId: () => "request-key-1",
    sleep: async () => {},
  };
  return { dependencies, written, confirm };
}

async function rejection(promise: Promise<unknown>): Promise<AxiError> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(AxiError);
  return error as AxiError;
}

afterEach(() => {
  vi.unstubAllGlobals();
  process.exitCode = undefined;
});

describe("quota-axi reset confirmation gate", () => {
  it("refuses on a non-interactive run without --yes, after showing the preview", async () => {
    const vendor = stubVendor();
    const { dependencies, written } = deps();
    const error = await rejection(resetCommand(["codex"], dependencies));
    expect(error.code).toBe("CONFIRMATION_REQUIRED");
    expect(error.suggestions[0]).toContain("--credit soon --yes");
    expect(vendor.consumeBodies()).toEqual([]);
    const preview = written.join("");
    expect(preview).toContain("creditId: soon");
    expect(preview).toContain('expiresAt: "2027-01-01T00:00:00Z"');
    expect(preview).toMatch(/five_hour,session,92/);
  });

  it("redeems nothing when the terminal user declines", async () => {
    const vendor = stubVendor();
    const { dependencies, confirm } = deps({ interactive: true });
    const error = await rejection(resetCommand(["codex"], dependencies));
    expect(error.code).toBe("CANCELLED");
    expect(confirm).toHaveBeenCalledOnce();
    expect(vendor.consumeBodies()).toEqual([]);
  });

  it("redeems the soonest-expiring credit once the terminal user confirms", async () => {
    const vendor = stubVendor();
    const { dependencies } = deps({ interactive: true, confirmed: true });
    const output = await resetCommand(["codex"], dependencies);
    expect(vendor.consumeBodies()).toEqual([
      { redeem_request_id: "request-key-1", credit_id: "soon" },
    ]);
    expect(output).toContain("code: reset");
    expect(process.exitCode).toBeUndefined();
  });

  it("skips the prompt with --yes, even off a terminal, and honors --credit", async () => {
    const vendor = stubVendor();
    const { dependencies, confirm } = deps();
    await resetCommand(
      ["codex", "--credit", "late", "--yes", "--account", "codex-home"],
      dependencies,
    );
    expect(confirm).not.toHaveBeenCalled();
    expect(vendor.consumeBodies()).toEqual([
      { redeem_request_id: "request-key-1", credit_id: "late" },
    ]);
  });

  it("prints a non-reset backend code verbatim and exits 1", async () => {
    stubVendor(() => json({ code: "nothing_to_reset" }));
    const output = await resetCommand(["codex", "--yes"], deps().dependencies);
    expect(output).toContain("code: nothing_to_reset");
    expect(process.exitCode).toBe(1);
  });

  it("reuses one idempotency key across retries within an invocation", async () => {
    let calls = 0;
    const vendor = stubVendor(() =>
      ++calls === 1 ? json({}, 502) : json({ code: "reset" }),
    );
    const output = await resetCommand(["codex", "--yes"], deps().dependencies);
    expect(
      vendor.consumeBodies().map((body) => body.redeem_request_id),
    ).toEqual(["request-key-1", "request-key-1"]);
    expect(output).toContain("requests: 2");
  });

  it("rejects a --credit that is not a redeemable reset", async () => {
    const vendor = stubVendor();
    const error = await rejection(
      resetCommand(
        ["codex", "--credit", "missing", "--yes"],
        deps().dependencies,
      ),
    );
    expect(error.code).toBe("VALIDATION_ERROR");
    expect(vendor.consumeBodies()).toEqual([]);
  });

  it("asks for --account when several Codex logins are stored", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const error = await rejection(
      resetCommand(
        ["codex", "--yes"],
        deps({}, [LANE, { ...LANE, accountKey: "openai-codex-work" }])
          .dependencies,
      ),
    );
    expect(error.code).toBe("VALIDATION_ERROR");
    expect(error.suggestions[0]).toContain("codex-home, openai-codex-work");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("explains that Claude resets are redeemed on claude.ai and exits non-zero", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const error = await rejection(
      resetCommand(["claude", "--yes"], deps().dependencies),
    );
    expect(error.code).toBe("UNSUPPORTED_PROVIDER");
    expect(error.message).toContain("claude.ai");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("routes reset with its positional provider and its own help", () => {
    expect(normalizeArgv(["reset", "codex", "--yes"])).toEqual([
      "reset",
      "codex",
      "--yes",
    ]);
    expect(normalizeArgv(["reset", "--help"])).toEqual(["reset", "--help"]);
  });
});
