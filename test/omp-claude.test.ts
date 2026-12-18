import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderQuota } from "../src/types.js";

let home: string;
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const expires = Date.parse("2026-10-15T13:00:00Z");
const access = "synthetic-omp-access";
const refresh = "synthetic-omp-refresh-never-send";

beforeEach(() => {
  vi.resetModules();
  home = mkdtempSync(join(tmpdir(), "quota-omp-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("USER", "fixture-user");
  vi.stubEnv("XDG_CACHE_HOME", join(home, "cache"));
  vi.stubEnv("PATH", join(home, "bin"));
  for (const name of [
    "CLAUDE_CONFIG_DIR",
    "CLAUDE_SECURESTORAGE_CONFIG_DIR",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "QUOTA_AXI_CLAUDE_PROFILES",
    "QUOTA_AXI_CLAUDE_SWAP",
    "QUOTA_AXI_OMP",
    "QUOTA_AXI_MAX_AGE",
  ])
    vi.stubEnv(name, undefined);
  Object.defineProperty(process, "platform", {
    value: "linux",
    configurable: true,
  });
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime("2026-10-14T13:00:00Z");
  mkdirSync(join(home, ".claude"));
  writeFileSync(
    join(home, ".claude", ".credentials.json"),
    JSON.stringify({ claudeAiOauth: { accessToken: "synthetic-native" } }),
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            five_hour: { utilization: 12, resets_at: "2026-10-14T17:00:00Z" },
            seven_day: { utilization: 48, resets_at: "2026-10-18T13:00:00Z" },
          }),
        ),
    ),
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  Object.defineProperty(process, "platform", platform);
  process.exitCode = undefined;
  rmSync(home, { recursive: true, force: true });
});

function command(name: string, args: string, stdout: string, code = 0): void {
  mkdirSync(join(home, "bin"), { recursive: true });
  const file = join(home, "bin", name);
  writeFileSync(
    file,
    [
      "#!/bin/sh",
      `[ "$*" = '${args}' ] || exit 64`,
      `: > '${join(home, `${name}-ran`)}'`,
      `printf '%s' '${stdout.replaceAll("'", "'\\''")}'`,
      `exit ${code}`,
    ].join("\n"),
  );
  chmodSync(file, 0o755);
}

function login(email = "team@example.invalid", expiry = expires) {
  return {
    provider: "anthropic",
    credential: { type: "oauth", access, refresh, expires: expiry, email },
  };
}

function omp(credentials: unknown[] = [login()]): void {
  command("omp", "auth export", JSON.stringify({ version: 1, credentials }));
}

function swapRow(
  email: string,
  usageStatus = "ok",
  organizationUuid = "org-1",
) {
  return {
    email,
    organizationUuid,
    usageStatus,
    usage: usageStatus === "ok" ? { fiveHour: { pct: 33 } } : null,
    ...(usageStatus === "ok" ? { usageFetchedAt: "2026-10-14T12:59:00Z" } : {}),
  };
}

function cswap(accounts: unknown[]): void {
  command(
    "cswap",
    "list --json",
    JSON.stringify({ schemaVersion: 1, accounts }),
  );
  vi.stubEnv("QUOTA_AXI_CLAUDE_SWAP", "1");
}

async function quota(
  args: string[] = [],
): Promise<{ providers: ProviderQuota[]; help?: string[] }> {
  const { quotaCommand } = await import("../src/commands.js");
  return JSON.parse(
    await quotaCommand(
      ["--provider", "claude", "--full", "--json", ...args],
      undefined,
    ),
  );
}

describe.skipIf(process.platform === "win32")(
  "omp Claude account lanes",
  () => {
    it("does not run omp without the explicit opt-in", async () => {
      omp();
      for (const value of [undefined, "", "0", "false", "yes"]) {
        vi.stubEnv("QUOTA_AXI_OMP", value);
        const report = await quota(["--no-credential-refresh"]);
        expect(report.providers).toHaveLength(1);
        expect(report.providers[0].state.sourcesTried).not.toContain("omp");
      }
      expect(existsSync(join(home, "omp-ran"))).toBe(false);
    });

    it("reads omp-only accounts without refresh and sends only the access bearer", async () => {
      omp([
        login(),
        login("personal@example.invalid"),
        {
          provider: "other",
          credential: { type: "oauth", access: "other-secret" },
        },
      ]);
      vi.stubEnv("QUOTA_AXI_OMP", "true");
      const report = await quota(["--no-credential-refresh"]);
      expect(report.providers.map((p) => p.account?.email)).toEqual([
        "team@example.invalid",
        "personal@example.invalid",
      ]);
      for (const provider of report.providers) {
        expect(provider.accountKey).toMatch(/^omp:[a-f0-9]{24}$/);
        expect(provider.attempts).toEqual([
          { source: "omp", status: "success" },
        ]);
        expect(provider.windows.map((w) => w.percentRemaining)).toEqual([
          88, 52,
        ]);
      }
      expect(fetch).toHaveBeenCalledTimes(2);
      for (const [url, options] of vi.mocked(fetch).mock.calls) {
        expect(url).toBe("https://api.anthropic.com/api/oauth/usage");
        expect(options?.headers).toMatchObject({
          authorization: `Bearer ${access}`,
          "anthropic-beta": "oauth-2025-04-20",
        });
        expect(JSON.stringify(options)).not.toContain(refresh);
      }
      expect(JSON.stringify(report)).not.toMatch(/synthetic-|other-secret/);
    });

    it("prefers working cswap, fills its missing slots and appends omp-only accounts once", async () => {
      omp([
        login(),
        login("PERSONAL@example.invalid"),
        login("only-omp@example.invalid"),
      ]);
      cswap([
        swapRow("personal@example.invalid"),
        swapRow("team@example.invalid", "no_credentials"),
        swapRow("only-cswap@example.invalid"),
        swapRow("personal@example.invalid", "no_credentials", "org-2"),
      ]);
      vi.stubEnv("QUOTA_AXI_OMP", "1");
      const report = await quota();
      expect(
        report.providers.map((p) => [
          p.account?.email,
          p.state.sourcesTried,
          p.windows[0]?.percentRemaining,
        ]),
      ).toEqual([
        ["personal@example.invalid", ["claude-swap"], 67],
        ["team@example.invalid", ["omp"], 88],
        ["only-cswap@example.invalid", ["claude-swap"], 67],
        ["only-omp@example.invalid", ["omp"], 88],
      ]);
      expect(report.providers[1].accountKey).toMatch(/^claude-swap:/);
      expect(fetch).toHaveBeenCalledTimes(2);
    });

    it.each([
      "no_credentials",
      "relogin_required",
      "token_expired",
      "foreign_credential",
      "keychain_unavailable",
      "api_key",
    ])("fills the explicit cswap %s credential failure", async (status) => {
      omp();
      cswap([swapRow("team@example.invalid", status)]);
      vi.stubEnv("QUOTA_AXI_OMP", "1");
      expect((await quota()).providers[0].state.sourcesTried).toEqual(["omp"]);
    });

    it("keeps cswap precedence on an inconclusive usage failure", async () => {
      omp();
      cswap([swapRow("team@example.invalid", "unavailable")]);
      vi.stubEnv("QUOTA_AXI_OMP", "1");
      expect((await quota()).providers[0].state.error).toBe(
        "claude_swap_unavailable",
      );
      expect(fetch).not.toHaveBeenCalled();
    });

    it("reports expired omp tokens as attention and never refreshes or sends them", async () => {
      omp([login("team@example.invalid", Date.now() - 1)]);
      vi.stubEnv("QUOTA_AXI_OMP", "1");
      const report = await quota();
      expect(report.providers[0]).toMatchObject({
        account: { email: "team@example.invalid" },
        windows: [],
        state: {
          status: "unavailable",
          error: "omp_credentials_expired",
          reason: "credentials_expired",
          remedyCommand: "omp",
        },
      });
      expect(report.help?.join(" ")).toContain("use `omp` once");
      const { quotaCommand } = await import("../src/commands.js");
      expect(await quotaCommand(["--provider", "claude"], undefined)).toContain(
        "omp_credentials_expired",
      );
      expect(fetch).not.toHaveBeenCalled();
    });

    it("reports rejected tokens without refresh or a sign-out assertion", async () => {
      omp();
      vi.stubEnv("QUOTA_AXI_OMP", "1");
      vi.mocked(fetch).mockResolvedValue(
        new Response("secret body", { status: 401 }),
      );
      const report = await quota();
      expect(report.providers[0].state).toMatchObject({
        status: "unavailable",
        error: "omp_credentials_rejected",
        remedyCommand: "omp",
      });
      expect(JSON.stringify(report)).not.toContain("secret body");
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it("preserves vendor rate-limit evidence without trying another credential", async () => {
      omp();
      vi.stubEnv("QUOTA_AXI_OMP", "1");
      vi.mocked(fetch).mockResolvedValue(
        new Response("", { status: 429, headers: { "retry-after": "60" } }),
      );
      expect((await quota()).providers[0].state).toMatchObject({
        status: "rate_limited",
        error: "omp_usage_rate_limited",
        retryAfter: "2026-10-14T13:01:00.000Z",
      });
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it.each(["$TOKEN", "!read-a-secret", "bad\r\nheader"])(
      "rejects a nonliteral omp access value",
      async (token) => {
        const entry = login();
        entry.credential.access = token;
        omp([entry]);
        vi.stubEnv("QUOTA_AXI_OMP", "1");
        const report = await quota(["--no-credential-refresh"]);
        expect(report.providers[1].state.error).toBe("omp_export_malformed");
        expect(report.providers[1].attempts?.[0].credentialPresent).toBe(true);
        expect(JSON.stringify(report)).not.toContain(token);
        // Only the separate native lane is probed; the export supplied no usable token.
        expect(
          vi
            .mocked(fetch)
            .mock.calls.some(([, options]) =>
              JSON.stringify(options?.headers).includes(token),
            ),
        ).toBe(false);
      },
    );

    it("keeps native and cswap byte-identical when omp is absent or has no Claude credentials", async () => {
      for (const swap of [false, true]) {
        if (swap) cswap([swapRow("team@example.invalid")]);
        vi.stubEnv("QUOTA_AXI_OMP", undefined);
        const baseline = await quota(["--no-credential-refresh"]);
        vi.stubEnv("QUOTA_AXI_OMP", "1");
        expect(await quota(["--no-credential-refresh"])).toEqual(baseline);
        omp([
          {
            provider: "other",
            credential: { type: "oauth", access: "other-secret" },
          },
        ]);
        expect(await quota(["--no-credential-refresh"])).toEqual(baseline);
        rmSync(join(home, "bin", "omp"));
      }
    });

    it("sanitizes export failures while retaining the existing native lane", async () => {
      command("omp", "auth export", access + refresh, 1);
      vi.stubEnv("QUOTA_AXI_OMP", "1");
      const report = await quota(["--no-credential-refresh"]);
      expect(report.providers).toHaveLength(2);
      expect(report.providers[0].windows).not.toHaveLength(0);
      expect(report.providers[1].state.error).toBe("omp_export_failed");
      expect(JSON.stringify(report)).not.toMatch(/synthetic-omp/);
    });

    it.each([
      "{not json",
      '{"version":2,"credentials":[]}',
      JSON.stringify({ version: 1, credentials: [login(" ")] }),
    ])("bounds malformed exports to a source failure", async (stdout) => {
      command("omp", "auth export", stdout);
      vi.stubEnv("QUOTA_AXI_OMP", "1");
      expect(
        (await quota(["--no-credential-refresh"])).providers[1].state.error,
      ).toMatch(/^omp_export_(failed|malformed)$/);
    });

    it("never exports for auth or profile-only reads", async () => {
      omp();
      vi.stubEnv("QUOTA_AXI_OMP", "1");
      vi.stubEnv("CLAUDE_CONFIG_DIR", join(home, ".claude"));
      const { authCommand } = await import("../src/commands.js");
      await authCommand(["--provider", "claude", "--json"], undefined);
      await quota(["--profile-only"]);
      expect(existsSync(join(home, "omp-ran"))).toBe(false);
    });

    it("deduplicates omp emails, never caches exports and never reuses old omp quota", async () => {
      omp([login("TEAM@example.invalid", Date.now() - 1), login()]);
      vi.stubEnv("QUOTA_AXI_OMP", "1");
      expect((await quota(["--max-age", "300"])).providers).toHaveLength(1);
      omp([login("team@example.invalid", Date.now() - 1)]);
      expect((await quota(["--max-age", "300"])).providers[0].state.error).toBe(
        "omp_credentials_expired",
      );
      function inspect(directory: string): void {
        if (!existsSync(directory)) return;
        for (const entry of readdirSync(directory, { withFileTypes: true })) {
          const path = join(directory, entry.name);
          if (entry.isDirectory()) inspect(path);
          else
            expect(readFileSync(path, "utf8")).not.toMatch(
              /synthetic-omp|team@example.invalid/,
            );
        }
      }
      inspect(join(home, "cache"));
    });

    it("discovers a newly added omp login after an earlier empty export, even with max-age", async () => {
      omp([]);
      vi.stubEnv("QUOTA_AXI_OMP", "1");
      expect(
        (await quota(["--max-age", "300", "--no-credential-refresh"]))
          .providers[0].state.sourcesTried,
      ).not.toContain("omp");
      omp();
      expect(
        (await quota(["--max-age", "300", "--no-credential-refresh"]))
          .providers[0],
      ).toMatchObject({
        account: { email: "team@example.invalid" },
        state: { sourcesTried: ["omp"] },
      });
    });
  },
);
