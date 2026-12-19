import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { encode } from "@toon-format/toon";
import { AxiError } from "axi-sdk-js";
import { deleteCachedProvider } from "./cache.js";
import { redactSecret } from "./lib/secret.js";
import {
  codexResetLanes,
  fetchCodexUsage,
  type CodexResetLane,
} from "./providers/codex.js";
import {
  consumeResetCredit,
  fetchResetCreditList,
  type ConsumeOutcome,
} from "./providers/codex-reset.js";
import { renderHelp } from "./render.js";
import { PROVIDER_IDS, type ProviderId } from "./types.js";

export const RESET_HELP = `usage: quota-axi reset <codex|claude> [--account <accountKey>] [--credit <id>] [--yes]
Redeem one banked limit reset. This is the only command that changes provider state, and it never runs on its own.
  Prints the credit it would spend (soonest expiry first unless --credit names one) and the account's current windows, then asks for confirmation on a terminal.
  Without --yes a non-interactive run prints that preview and refuses.
  One idempotency key is generated per invocation and reused on every retry, so a retried request cannot spend a second credit.
  The backend outcome code is printed verbatim: reset, already_redeemed, no_credit, or nothing_to_reset. Any code but reset exits 1.
  --account takes the accountKey shown on the reset_bank attention row; it is required when several Codex logins are stored.
  claude: Claude limit resets are redeemed only on claude.ai; the command says so and exits 1.
examples:
  quota-axi reset codex
  quota-axi reset codex --account codex-home --yes
`;

type ResetFlags = {
  provider: ProviderId;
  account?: string;
  credit?: string;
  yes: boolean;
};

export type ResetIo = {
  interactive: boolean;
  write(text: string): void;
  confirm(prompt: string): Promise<boolean>;
};

export type ResetDependencies = {
  io: ResetIo;
  lanes: () => Promise<CodexResetLane[]>;
  newRequestId: () => string;
  sleep?: (ms: number) => Promise<void>;
};

export async function resetCommand(
  args: string[],
  dependencies: ResetDependencies = defaultResetDependencies(),
): Promise<string> {
  const flags = parseResetFlags(args);
  if (flags.provider === "claude") {
    throw new AxiError(
      "Claude limit resets are redeemed only on claude.ai (Settings > Usage > Reset for free); Claude Code and its usage API expose no redeem action, and quota-axi does not drive claude.ai",
      "UNSUPPORTED_PROVIDER",
      ["Open https://claude.ai/settings/usage in a browser"],
    );
  }
  if (flags.provider !== "codex") {
    throw new AxiError(
      `reset is not available for ${flags.provider}`,
      "VALIDATION_ERROR",
      ["Run `quota-axi reset codex`"],
    );
  }

  const lane = selectLane(await dependencies.lanes(), flags.account);
  const token = lane.credentials.accessToken;
  const [usage, list] = await Promise.all([
    vendorRead(() => fetchCodexUsage(lane.credentials), token),
    vendorRead(() => fetchResetCreditList(lane.credentials), token),
  ]);
  const credit = flags.credit
    ? list.credits.find((candidate) => candidate.id === flags.credit)
    : list.credits[0];
  if (!credit) {
    throw flags.credit
      ? new AxiError(
          `credit ${flags.credit} is not a redeemable reset on ${lane.accountKey}`,
          "VALIDATION_ERROR",
          ["Run `quota-axi --provider codex --full` to list banked resets"],
        )
      : new AxiError(
          `no banked Codex reset on ${lane.accountKey} (available ${list.available})`,
          "NO_RESET_CREDIT",
        );
  }

  dependencies.io.write(
    `${[
      encode({
        reset: {
          provider: "codex",
          accountKey: lane.accountKey,
          creditId: credit.id,
          type: credit.type ?? "unknown",
          title: credit.title ?? "none",
          expiresAt: credit.expiresAt ?? "unknown",
          available: list.available,
        },
      }),
      encode({
        windows: usage.windows.map((window) => ({
          id: window.id,
          label: window.label,
          percentUsed: window.percentUsed ?? "unknown",
          resetsAt: window.resetsAt ?? "unknown",
        })),
      }),
    ].join("\n")}\n`,
  );

  if (!flags.yes) {
    if (!dependencies.io.interactive) {
      throw new AxiError(
        "refusing to redeem a reset without confirmation on a non-interactive run",
        "CONFIRMATION_REQUIRED",
        [
          `Run \`quota-axi reset codex --account ${lane.accountKey} --credit ${credit.id} --yes\` to redeem it`,
        ],
      );
    }
    if (!(await dependencies.io.confirm("Redeem this reset now? [y/N] "))) {
      throw new AxiError("reset cancelled; nothing was redeemed", "CANCELLED");
    }
  }

  const redeemRequestId = dependencies.newRequestId();
  const outcome = await vendorRead(
    () =>
      consumeResetCredit(lane.credentials, credit.id, redeemRequestId, {
        ...(dependencies.sleep ? { sleep: dependencies.sleep } : {}),
      }),
    token,
  );
  if (outcome.code === "reset") {
    // The cached readings describe the windows before the reset; serving one
    // through --max-age would report a number that has stopped being true.
    try {
      deleteCachedProvider("codex");
    } catch {
      // Best effort: the next read asks the vendor regardless.
    }
  } else {
    process.exitCode = 1;
  }
  return renderResult(outcome, redeemRequestId);
}

function renderResult(outcome: ConsumeOutcome, redeemRequestId: string) {
  return [
    encode({
      result: {
        code: outcome.code ?? "none",
        httpStatus: outcome.httpStatus,
        windowsReset: outcome.windowsReset ?? "unknown",
        redeemRequestId,
        requests: outcome.requests,
      },
    }),
    renderHelp([
      outcome.code === "reset"
        ? "Run `quota-axi --provider codex` to read the restarted windows"
        : "The vendor applied no reset; the code above is its answer",
    ]),
  ].join("\n");
}

function parseResetFlags(args: string[]): ResetFlags {
  let provider: string | undefined;
  let account: string | undefined;
  let credit: string | undefined;
  let yes = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--yes" || arg === "-y") {
      yes = true;
    } else if (arg === "--account" || arg === "--credit") {
      const value = args[++index];
      if (!value || value.startsWith("-")) {
        throw new AxiError(`${arg} requires a value`, "VALIDATION_ERROR", [
          "Run `quota-axi reset --help`",
        ]);
      }
      if (arg === "--account") account = value;
      else credit = value;
    } else if (!arg.startsWith("-") && provider === undefined) {
      provider = arg;
    } else {
      throw new AxiError(`unknown argument: ${arg}`, "VALIDATION_ERROR", [
        "Run `quota-axi reset --help`",
      ]);
    }
  }
  if (!provider || !(PROVIDER_IDS as readonly string[]).includes(provider)) {
    throw new AxiError(
      provider ? `unknown provider: ${provider}` : "reset requires a provider",
      "VALIDATION_ERROR",
      ["Run `quota-axi reset codex`"],
    );
  }
  return {
    provider: provider as ProviderId,
    ...(account ? { account } : {}),
    ...(credit ? { credit } : {}),
    yes,
  };
}

function selectLane(
  lanes: CodexResetLane[],
  account: string | undefined,
): CodexResetLane {
  const keys = lanes.map((lane) => lane.accountKey).join(", ");
  if (account !== undefined) {
    const lane = lanes.find((candidate) => candidate.accountKey === account);
    if (lane) return lane;
    throw new AxiError(
      `no stored Codex login for account ${account}`,
      "VALIDATION_ERROR",
      [lanes.length ? `Stored accounts: ${keys}` : "Sign in with `codex`"],
    );
  }
  if (lanes.length === 1) return lanes[0];
  if (lanes.length === 0) {
    throw new AxiError("no stored Codex login", "AUTH_REQUIRED", [
      "Sign in with `codex`",
    ]);
  }
  throw new AxiError(
    "several Codex logins are stored; name one with --account",
    "VALIDATION_ERROR",
    [`Stored accounts: ${keys}`],
  );
}

async function vendorRead<T>(read: () => Promise<T>, token: string) {
  try {
    return await read();
  } catch (error) {
    const message =
      error instanceof Error && error.name !== "AbortError"
        ? error.message
        : "Codex request timed out";
    throw new AxiError(redactSecret(message, token), "PROVIDER_ERROR");
  }
}

function defaultResetDependencies(): ResetDependencies {
  return {
    io: {
      interactive:
        process.stdin.isTTY === true && process.stdout.isTTY === true,
      write: (text) => {
        process.stdout.write(text);
      },
      confirm: async (prompt) => {
        const readline = createInterface({
          input: process.stdin,
          output: process.stdout,
        });
        try {
          return /^y(es)?$/i.test((await readline.question(prompt)).trim());
        } finally {
          readline.close();
        }
      },
    },
    lanes: () => codexResetLanes(),
    newRequestId: randomUUID,
  };
}
