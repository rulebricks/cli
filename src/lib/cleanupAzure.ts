import { isDeepStrictEqual } from "node:util";
import { assertCleanupFields } from "./staleConfigCleanup.js";

export type Runner = (tool: string, args: string[], input?: string) => Promise<string>;
type Fields = Record<string, string>;

function secretUrl(vault: string, key: string): string {
  // Never send an Azure token or a secret body to an arbitrary ESO endpoint.
  if (
    !/^[a-z][a-z0-9-]{1,22}[a-z0-9]$/i.test(vault) ||
    vault.includes("--") ||
    !/^[a-z0-9-]{1,127}$/i.test(key)
  ) {
    throw new Error("Invalid Azure Key Vault or secret name.");
  }
  return `https://${vault}.vault.azure.net/secrets/${key}`;
}

function validId(url: string, id: unknown): id is string {
  return (
    typeof id === "string" &&
    id.slice(0, -32).toLowerCase() === url.toLowerCase() + "/" &&
    /^[0-9a-f]{32}$/i.test(id.slice(-32))
  );
}

async function request(url: string, run: Runner, body?: string): Promise<unknown> {
  // az rest reads @- from stdin. Sending the REST payload rather than using
  // secret set --file also preserves tags without adding a file-encoding tag.
  const args = [
    "rest",
    "--method",
    body ? "put" : "get",
    "--url",
    url + "?api-version=2025-07-01",
    "--resource",
    "https://vault.azure.net",
    "--only-show-errors",
    "--output",
    "json",
  ];
  if (body) args.push("--body", "@-", "--query", "id");
  try {
    return JSON.parse(await run("az", args, body));
  } catch {
    // Both subprocess failures and JSON.parse errors can contain secret text.
    throw new Error(
      body
        ? "Azure Key Vault write outcome unknown. Check the latest version before retrying."
        : "Unable to read the Azure Key Vault secret.",
    );
  }
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function fields(value: unknown): value is Fields {
  return object(value) && Object.values(value).every((v) => typeof v === "string");
}

function parseFields(raw: unknown): Fields {
  if (typeof raw === "string") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error("Expected a JSON object in Azure Key Vault.");
    }
    // For flat JSON, each colon outside a string corresponds to one unique
    // key. Reject duplicate names instead of silently dropping earlier data.
    const pairs = raw.replace(/"(?:[^"\\]|\\.)*"/g, "").split(":").length - 1;
    if (fields(parsed) && pairs > 0 && Object.keys(parsed).length === pairs) return parsed;
  }
  throw new Error("Azure cleanup requires a flat JSON object with unique string fields.");
}

function timestamp(value: unknown): number | undefined {
  if (value == null) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 253402300799) {
    throw new Error("Invalid Azure Key Vault secret validity dates.");
  }
  return value;
}

async function latest(url: string, run: Runner) {
  const entry = await request(url, run);
  if (!object(entry) || !validId(url, entry.id)) {
    throw new Error("Unexpected Azure Key Vault, secret name or version.");
  }
  const { attributes, tags, contentType } = entry;
  if (
    (entry.managed != null && entry.managed !== false) ||
    entry.kid != null ||
    entry.previousVersion != null ||
    (tags != null && !fields(tags)) ||
    (contentType != null && typeof contentType !== "string")
  ) {
    throw new Error("Unsupported managed, certificate-backed or malformed Key Vault entry.");
  }
  if (!object(attributes) || attributes.enabled !== true) {
    throw new Error("Azure Key Vault secret is disabled or has unknown status.");
  }
  const exp = timestamp(attributes.exp);
  const nbf = timestamp(attributes.nbf);
  const now = Math.floor(Date.now() / 1000);
  if ((exp !== undefined && exp <= now) || (nbf !== undefined && nbf > now)) {
    throw new Error("Azure Key Vault secret is expired or not yet valid.");
  }
  return {
    id: entry.id,
    values: parseFields(entry.value),
    // Azure assigns creation/update times and recovery settings itself.
    metadata: {
      attributes: { enabled: true, exp, nbf },
      tags: tags ?? {},
      contentType: contentType ?? undefined,
    },
  };
}

async function synced(url: string, data: Fields, run: Runner) {
  const entry = await latest(url, run);
  const encoded = Object.fromEntries(
    Object.entries(entry.values).map(([name, value]) => [
      name,
      Buffer.from(value, "utf8").toString("base64"),
    ]),
  );
  if (!isDeepStrictEqual(encoded, data)) {
    throw new Error("Azure Key Vault and Kubernetes Secret data differ. Reconcile ESO before cleanup.");
  }
  return entry;
}

export async function inspectAzureEntry(
  vaultName: string,
  key: string,
  data: Fields,
  run: Runner,
): Promise<string> {
  return (await synced(secretUrl(vaultName, key), data, run)).id;
}

// The caller authorizes field names from the live consumer plan. Never
// regenerate the whole bundle from local config or write a replacement value.
export async function updateAzureEntry(
  vaultName: string,
  key: string,
  data: Fields,
  changes: Record<string, string | null>,
  expectedVersion: string,
  run: Runner,
): Promise<void> {
  assertCleanupFields(changes);
  const url = secretUrl(vaultName, key);
  const { id, values, metadata } = await synced(url, data, run);
  if (id !== expectedVersion) throw new Error("Azure Key Vault version changed. Review the plan again.");
  let changed = false;
  for (const [name, action] of Object.entries(changes)) {
    if (!Object.hasOwn(values, name) || (action !== null && action !== "")) {
      throw new Error("Only existing Azure Key Vault fields may be removed or blanked.");
    }
    if (action === values[name]) continue;
    if (action === null) delete values[name];
    else values[name] = "";
    changed = true;
  }
  if (!changed) return;
  if (!Object.keys(values).length) throw new Error("Refusing to empty the Azure Key Vault entry.");

  // Set Secret creates a new version. It has no compare-and-set operation.
  // Keep the read/write interval short and never retry an ambiguous write.
  const written = await request(url, run, JSON.stringify({ ...metadata, value: JSON.stringify(values) }));
  try {
    if (!validId(url, written) || written.toLowerCase() === id.toLowerCase()) throw new Error();
    const current = await latest(url, run);
    if (
      current.id.toLowerCase() === written.toLowerCase() &&
      isDeepStrictEqual(current.values, values) &&
      isDeepStrictEqual(current.metadata, metadata)
    )
      return;
  } catch {
    // A failed read here does not imply that the write failed.
  }
  throw new Error(
    "Could not verify the new Azure Key Vault version. Check the latest entry before retrying.",
  );
}
