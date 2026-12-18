import { createHash } from "node:crypto";
import { execFileText, findCommandPath } from "../lib/process.js";
import { usableLiteralSecret } from "../lib/secret.js";

export type OmpClaudeAccount = {
  accountKey: string;
  email: string;
  accessToken: string;
  expiresAt: number;
};

export function ompEnabled(env = process.env): boolean {
  const value = env.QUOTA_AXI_OMP?.trim().toLowerCase();
  return value !== "0" && value !== "false";
}

/** Export only: never ask omp to renew or change its rotating credentials. */
export async function readOmpClaudeAccounts(): Promise<OmpClaudeAccount[]> {
  const executable = await findCommandPath("omp");
  if (!executable) return [];
  let payload: unknown;
  try {
    const stdout = await execFileText(executable, ["auth", "export"], 10_000, {
      maxBufferBytes: 1_048_576,
    });
    // Discard refresh values in the reviver, before a credential object exists.
    // Keep only the fields needed to recognize and read Claude OAuth logins.
    const allowed = new Set([
      "",
      "version",
      "credentials",
      "provider",
      "credential",
      "type",
      "access",
      "email",
      "expires",
    ]);
    payload = JSON.parse(stdout, (key, value: unknown) =>
      allowed.has(key) || /^\d+$/.test(key) ? value : undefined,
    );
  } catch {
    // Child errors may embed stdout/stderr containing credentials.
    throw new Error("omp_export_failed");
  }
  const data = objectValue(payload);
  if (data?.version !== 1 || !Array.isArray(data.credentials))
    throw new Error("omp_export_malformed");
  const accounts = new Map<string, OmpClaudeAccount>();
  for (const raw of data.credentials) {
    const row = objectValue(raw);
    if (row?.provider !== "anthropic") continue;
    const credential = objectValue(row.credential);
    if (credential?.type !== "oauth") continue;
    const accessToken = usableLiteralSecret(credential.access);
    if (
      typeof credential.email !== "string" ||
      !credential.email.trim() ||
      !accessToken ||
      typeof credential.expires !== "number" ||
      !Number.isFinite(credential.expires)
    )
      throw new Error("omp_export_malformed");
    const email = credential.email.trim().toLowerCase();
    const account = {
      accountKey: `omp:${createHash("sha256").update(email).digest("hex").slice(0, 24)}`,
      email,
      accessToken,
      expiresAt: credential.expires,
    };
    // A duplicate stored login must not add another lane; prefer the later expiry.
    if (account.expiresAt > (accounts.get(email)?.expiresAt ?? -Infinity))
      accounts.set(email, account);
  }
  return [...accounts.values()];
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
