// External Secrets Operator (ESO) secret mode - the CLI's default.
//
// Instead of applying plain Kubernetes Secrets (src/lib/secrets.ts, "cluster"
// backend), the deployment's secrets live in the client's secrets platform and
// ESO syncs them into the cluster:
//
//   1. seedCloudSecrets       - write one JSON object per Secret into the
//                               cloud secrets manager, reconciling known
//                               CLI-owned keys while preserving unknown
//                               customer-managed keys.
//   2. ensureEsoOperator      - reconcile the CLI's scoped Helm release with
//                               the selected chart manifest. Respect an
//                               independently managed platform operator.
//   3. applyEsoManifests      - ServiceAccount + SecretStore + one
//                               ExternalSecret per Secret. Targets reuse
//                               deploymentSecretNames(), so every secretRef
//                               seam in the generated values resolves
//                               unchanged from k8s mode.
//   4. waitForExternalSecrets - gate the Helm install on SecretSynced=True so
//                               a missing vault entry fails in seconds with a
//                               pointed error, never as a wedged pod.
//
// The identity that lets ESO read the platform (Pod Identity / federated
// credential / Workload Identity binding) is created by the shared
// ensureWorkloadIdentityFederation step (see esoBinding in workloadIdentity.ts).
//
// byo-secret-store backend: the user brings an existing (Cluster)SecretStore
// (any ESO provider - Vault, 1Password, Doppler, ...) and seeds values in
// their platform themselves; the CLI only generates the ExternalSecrets and
// prints the entries the store must serve.

import { execa } from "execa";
import * as yaml from "yaml";
import {
  DeploymentConfig,
  getNamespace,
  getReleaseName,
} from "../types/index.js";
import {
  buildDeploymentSecrets,
  deploymentSecretInventory,
  deploymentSecretLabels,
  isDeploymentOwnedSecretResource,
  pruneObsoleteDeploymentSecrets,
} from "./secrets.js";
import { deploymentSecretNames } from "./helmValues.js";
import {
  readAwsSecretsManagerSecret,
  readAzureKeyVaultSecret,
  readGcpSecretManagerSecret,
  writeAwsSecretsManagerSecret,
  writeAzureKeyVaultSecret,
  writeGcpSecretManagerSecret,
} from "./cloudCli.js";
import {
  ESO_READER_SERVICE_ACCOUNT,
  ESO_CONTROLLER_SERVICE_ACCOUNT,
} from "./workloadIdentity.js";
import { isKubernetesForbiddenError } from "./cloudErrors.js";
import type { ImageCatalog } from "./imageCatalog.js";
import { compareVersions } from "./versions.js";
import { getHelmVersion } from "./helm.js";

const ESO_HELM_REPO = "https://charts.external-secrets.io";
/** Helm release name for the CLI-managed namespaced ESO operator. */
export const ESO_RELEASE_NAME = "rulebricks-external-secrets";
/** Webhook Service the upstream chart creates for that release. */
const ESO_WEBHOOK_SERVICE = `${ESO_RELEASE_NAME}-webhook`;

export type EsoBackend =
  | "aws-secrets-manager"
  | "azure-key-vault"
  | "gcp-secret-manager"
  | "byo-secret-store";

export function isEsoBackend(config: DeploymentConfig): boolean {
  const backend = config.secrets?.backend;
  return backend !== undefined && backend !== "cluster";
}

/**
 * Default provider entry prefix. AWS Secrets Manager supports "/" paths; Key
 * Vault and GCP Secret Manager IDs do not, so they use dashes.
 */
export function defaultSecretsPrefix(config: DeploymentConfig): string {
  const backend = config.secrets?.backend;
  return backend === "aws-secrets-manager"
    ? `rulebricks/${config.name}`
    : `rulebricks-${config.name}`;
}

/** Sanitize the configured prefix for providers that reject "/" in IDs. */
function providerPrefix(config: DeploymentConfig): string {
  const prefix = config.secrets?.prefix || defaultSecretsPrefix(config);
  if (config.secrets?.backend === "aws-secrets-manager") return prefix;
  return prefix.replace(/\//g, "-");
}

/**
 * One deployment secret in both coordinate systems: the Kubernetes Secret the
 * chart's secretRef seams point at, and the provider entry ESO reads.
 */
export interface EsoSecretEntry {
  /** Kubernetes Secret name (deploymentSecretNames value). */
  k8sName: string;
  /** Provider entry name (e.g. rulebricks/prod/app). */
  remoteKey: string;
  /** JSON object payload with the Secret's keys. */
  json: string;
  keys: string[];
  /** Every key the CLI may own in this entry, including inactive keys. */
  knownKeys: string[];
}

export interface EsoSecretInventoryEntry {
  k8sName: string;
  remoteKey: string;
  knownKeys: string[];
}

function esoShortNames(config: DeploymentConfig): Record<string, string> {
  const names = deploymentSecretNames(config);
  return {
    [names.app]: "app",
    [names.db]: "supabase-db",
    [names.dbBootstrap]: "supabase-db-bootstrap",
    [names.jwt]: "supabase-jwt",
    [names.dashboard]: "supabase-dashboard",
    [names.realtime]: "supabase-realtime",
    [names.smtp]: "supabase-smtp",
    [names.smtpRelay]: "smtp-relay",
  };
}

/** Stable coordinates for active and previously-active CLI-owned entries. */
export function esoSecretInventory(
  config: DeploymentConfig,
): EsoSecretInventoryEntry[] {
  const shortNames = esoShortNames(config);
  const prefix = providerPrefix(config);
  const separator =
    config.secrets?.backend === "aws-secrets-manager" ? "/" : "-";
  return deploymentSecretInventory(config).map((entry) => ({
    k8sName: entry.name,
    remoteKey: `${prefix}${separator}${shortNames[entry.name] ?? entry.name}`,
    knownKeys: entry.knownKeys,
  }));
}

/**
 * The deployment's secrets in ESO coordinates. Reuses buildDeploymentSecrets
 * (single source of truth shared with k8s mode) and maps each Kubernetes
 * Secret to a short provider entry name.
 */
export function esoSecretEntries(config: DeploymentConfig): EsoSecretEntry[] {
  const inventory = new Map(
    esoSecretInventory(config).map((entry) => [entry.k8sName, entry]),
  );

  return buildDeploymentSecrets(config).map((secret) => {
    const known = inventory.get(secret.name);
    if (!known) {
      throw new Error(`No ESO secret inventory entry exists for ${secret.name}.`);
    }
    return {
      k8sName: secret.name,
      remoteKey: known.remoteKey,
      json: JSON.stringify(secret.stringData),
      keys: Object.keys(secret.stringData),
      knownKeys: known.knownKeys,
    };
  });
}

export function obsoleteEsoSecretEntries(
  config: DeploymentConfig,
): EsoSecretInventoryEntry[] {
  const active = new Set(esoSecretEntries(config).map((entry) => entry.k8sName));
  return esoSecretInventory(config).filter(
    (entry) => !active.has(entry.k8sName),
  );
}

export interface SeedSummary {
  created: string[];
  updated: string[];
  skipped: string[];
  /** Entries whose write was refused (IAM/RBAC or approval denied). The sync gate decides whether they actually exist. */
  denied: string[];
  /** Obsolete provider entry coordinates deliberately left untouched after consumers were detached. */
  retained: string[];
}

/**
 * Merge desired keys into an existing seeded JSON entry: existing values
 * always win (client-rotated values are never clobbered); only keys absent
 * from the existing object are added. Returns the merged JSON when there is
 * something to add, and null when the entry is already complete or its value
 * is not a JSON object (hand-managed data is left untouched).
 */
export function mergeMissingSecretKeys(
  existingJson: string,
  desiredJson: string,
): string | null {
  let existing: unknown;
  try {
    existing = JSON.parse(existingJson);
  } catch {
    return null;
  }
  if (!existing || typeof existing !== "object" || Array.isArray(existing)) {
    return null;
  }
  const target = existing as Record<string, unknown>;
  const desired = JSON.parse(desiredJson) as Record<string, string>;
  let added = false;
  for (const [key, value] of Object.entries(desired)) {
    if (!(key in target)) {
      target[key] = value;
      added = true;
    }
  }
  return added ? JSON.stringify(target) : null;
}

/**
 * Reconcile the keys owned by the CLI inside a cloud JSON secret. Active known
 * keys take the config's current value, inactive known keys are removed, and
 * unknown customer-managed keys are preserved byte-for-value. Non-object JSON
 * is left untouched because its ownership cannot be established safely.
 */
export function reconcileManagedSecretKeys(
  existingJson: string,
  desiredJson: string,
  knownKeys: readonly string[],
): string | null {
  let existing: unknown;
  let desired: unknown;
  try {
    existing = JSON.parse(existingJson);
    desired = JSON.parse(desiredJson);
  } catch {
    return null;
  }
  if (
    !existing ||
    typeof existing !== "object" ||
    Array.isArray(existing) ||
    !desired ||
    typeof desired !== "object" ||
    Array.isArray(desired)
  ) {
    return null;
  }

  const target = existing as Record<string, unknown>;
  const desiredObject = desired as Record<string, unknown>;
  let changed = false;
  for (const key of knownKeys) {
    if (Object.prototype.hasOwnProperty.call(desiredObject, key)) {
      if (target[key] !== desiredObject[key]) {
        target[key] = desiredObject[key];
        changed = true;
      }
    } else if (Object.prototype.hasOwnProperty.call(target, key)) {
      delete target[key];
      changed = true;
    }
  }
  return changed ? JSON.stringify(target) : null;
}

/**
 * Read one seeded provider entry's current value; null means missing or
 * unreadable (fall back to plain create-if-absent seeding).
 */
async function readSeededSecret(
  backend: "aws-secrets-manager" | "azure-key-vault" | "gcp-secret-manager",
  config: DeploymentConfig,
  remoteKey: string,
): Promise<string | null> {
  switch (backend) {
    case "aws-secrets-manager": {
      const region = config.infrastructure.region;
      if (!region) return null;
      return readAwsSecretsManagerSecret({ name: remoteKey, region });
    }
    case "azure-key-vault": {
      const vaultName = config.secrets?.azure?.vaultName;
      if (!vaultName) return null;
      return readAzureKeyVaultSecret({ vaultName, name: remoteKey });
    }
    case "gcp-secret-manager": {
      const projectId = config.infrastructure.gcpProjectId;
      if (!projectId) return null;
      return readGcpSecretManagerSecret({ projectId, name: remoteKey });
    }
  }
}

/**
 * Seed/reconcile the cloud secrets manager with the deployment's secrets.
 * Known CLI-owned keys are made config-authoritative on every deploy, while
 * unknown keys in each JSON object are preserved. Inactive known keys are
 * removed so ESO no longer syncs stale SMTP/SSO/provider credentials.
 * Obsolete provider entries are never deleted; existing ones are reported as
 * retained. byo-secret-store seeds nothing. Write denials do not throw: the
 * entries may already be pre-seeded by a platform team, and the sync gate is
 * the arbiter of missing ones.
 */
export async function seedCloudSecrets(
  config: DeploymentConfig,
  _options: { overwrite: boolean },
): Promise<SeedSummary> {
  const summary: SeedSummary = {
    created: [],
    updated: [],
    skipped: [],
    denied: [],
    retained: [],
  };
  const backend = config.secrets?.backend;
  if (!backend || backend === "cluster" || backend === "byo-secret-store") {
    return summary;
  }

  for (const entry of esoSecretEntries(config)) {
    let value = entry.json;
    let overwrite = false;

    const existingValue = await readSeededSecret(
      backend,
      config,
      entry.remoteKey,
    );
    if (existingValue !== null) {
      const reconciled = reconcileManagedSecretKeys(
        existingValue,
        entry.json,
        entry.knownKeys,
      );
      if (reconciled === null) {
        summary.skipped.push(entry.remoteKey);
        continue;
      }
      value = reconciled;
      overwrite = true;
    }

    let result;
    switch (backend) {
      case "aws-secrets-manager": {
        const region = config.infrastructure.region;
        if (!region) {
          throw new Error(
            "infrastructure.region is required to seed AWS Secrets Manager.",
          );
        }
        result = await writeAwsSecretsManagerSecret({
          name: entry.remoteKey,
          value,
          region,
          overwrite,
        });
        break;
      }
      case "azure-key-vault": {
        const vaultName = config.secrets?.azure?.vaultName;
        if (!vaultName) {
          throw new Error(
            "secrets.azure.vaultName is required to seed Azure Key Vault.",
          );
        }
        result = await writeAzureKeyVaultSecret({
          vaultName,
          name: entry.remoteKey,
          value,
          overwrite,
        });
        break;
      }
      case "gcp-secret-manager": {
        const projectId = config.infrastructure.gcpProjectId;
        if (!projectId) {
          throw new Error(
            "infrastructure.gcpProjectId is required to seed GCP Secret Manager.",
          );
        }
        result = await writeGcpSecretManagerSecret({
          projectId,
          name: entry.remoteKey,
          value,
          overwrite,
        });
        break;
      }
    }
    if (result.denied) summary.denied.push(entry.remoteKey);
    else if (existingValue === null && result.skipped) {
      throw new Error(
        `Cannot safely reconcile existing secret ${entry.remoteKey}: its current value could not be read. Grant value-read access and rerun the deployment.`,
      );
    }
    else if (result.created) summary.created.push(entry.remoteKey);
    else if (result.updated) summary.updated.push(entry.remoteKey);
    else summary.skipped.push(entry.remoteKey);
  }

  // Remote vault entries are deliberately a retained system of record. Probe
  // only deterministic inactive coordinates so the caller can report entries
  // that were detached from ESO without issuing any delete operation.
  for (const entry of obsoleteEsoSecretEntries(config)) {
    try {
      if (
        (await readSeededSecret(backend, config, entry.remoteKey)) !== null
      ) {
        summary.retained.push(entry.remoteKey);
      }
    } catch {
      // Read access may intentionally cover only active entries. The consumer
      // is still detached safely and no remote delete is ever attempted.
      summary.retained.push(entry.remoteKey);
    }
  }
  return summary;
}

/**
 * Hint appended to the sync-timeout error when some entries could not be
 * written from this machine: lists them (with their required JSON keys) and
 * the access an admin can grant. Only shown on that failure path.
 */
export function formatSeedDeniedHint(
  config: DeploymentConfig,
  deniedKeys: string[],
): string {
  const denied = new Set(deniedKeys);
  const entries = esoSecretEntries(config).filter((entry) =>
    denied.has(entry.remoteKey),
  );
  const backend = config.secrets?.backend;
  const grant =
    backend === "aws-secrets-manager"
      ? `  aws: secretsmanager:CreateSecret and PutSecretValue on ${providerPrefix(config)}/*`
      : backend === "azure-key-vault"
        ? `  az role assignment create --role "Key Vault Secrets Officer" --assignee <your-object-id> --scope <vault-resource-id>`
        : `  gcloud projects add-iam-policy-binding ${config.infrastructure.gcpProjectId ?? "<project>"} --member user:<you> --role roles/secretmanager.admin`;
  return [
    "These entries could not be written from this machine (access denied):",
    ...entries.map(
      (entry) => `  ${entry.remoteKey}  (JSON object with keys: ${entry.keys.join(", ")})`,
    ),
    "Ask your platform team to create them, or grant write access:",
    grant,
    "Then rerun the deploy.",
  ].join("\n");
}

/** True when the ExternalSecret CRD is available on the cluster. */
export async function esoCrdsPresent(): Promise<boolean> {
  try {
    await execa("kubectl", [
      "get",
      "crd",
      "externalsecrets.external-secrets.io",
    ]);
    return true;
  } catch {
    return false;
  }
}

async function cliEsoWebhookServiceExists(namespace: string): Promise<boolean> {
  try {
    await execa("kubectl", [
      "get",
      "svc",
      ESO_WEBHOOK_SERVICE,
      "--namespace",
      namespace,
    ]);
    return true;
  } catch {
    return false;
  }
}

/** True when any external-secrets Deployment has ready replicas cluster-wide. */
async function esoControllerReadySomewhere(): Promise<boolean> {
  try {
    const { stdout } = await execa("kubectl", [
      "get",
      "deploy",
      "--all-namespaces",
      "-l",
      "app.kubernetes.io/name=external-secrets",
      "-o",
      "jsonpath={range .items[*]}{.status.readyReplicas}{\"\\n\"}{end}",
    ]);
    return stdout
      .split("\n")
      .some((value) => Number.parseInt(value, 10) > 0);
  } catch {
    return false;
  }
}

/**
 * Delete cluster-scoped admission webhooks left by the CLI-managed ESO
 * release that still target `namespace`. Namespace deletion removes the
 * webhook Service but not these ValidatingWebhookConfigurations; with
 * failurePolicy: Fail they block the next deploy's SecretStore apply.
 * Best-effort; returns the resource names removed.
 */
export async function cleanupCliEsoClusterLeftovers(
  namespace: string,
): Promise<string[]> {
  const removed: string[] = [];
  for (const kind of [
    "validatingwebhookconfiguration",
    "mutatingwebhookconfiguration",
  ] as const) {
    try {
      const { stdout } = await execa("kubectl", [
        "get",
        kind,
        "-l",
        `app.kubernetes.io/instance=${ESO_RELEASE_NAME}`,
        "-o",
        "json",
      ]);
      const items = (
        JSON.parse(stdout) as {
          items?: Array<{
            metadata?: { name?: string };
            webhooks?: Array<{
              clientConfig?: { service?: { namespace?: string } };
            }>;
          }>;
        }
      ).items ?? [];
      for (const item of items) {
        const name = item.metadata?.name;
        if (!name) continue;
        const pointsHere = (item.webhooks ?? []).some(
          (webhook) => webhook.clientConfig?.service?.namespace === namespace,
        );
        if (!pointsHere) continue;
        try {
          await execa("kubectl", [
            "delete",
            kind,
            name,
            "--ignore-not-found",
          ]);
          removed.push(`${kind}/${name}`);
        } catch {
          // Best-effort per object.
        }
      }
    } catch {
      // Listing failed (no access / kind absent); nothing to strip.
    }
  }
  return removed;
}

interface EsoSettings {
  scopedRBAC?: boolean;
  installCRDs?: boolean;
  processClusterExternalSecret?: boolean;
  processClusterStore?: boolean;
  global?: { repository?: string; imagePullSecrets?: { name: string }[] };
  image?: { tag?: string; flavour?: string };
  webhook?: { image?: { tag?: string; flavour?: string } };
  certController?: { image?: { tag?: string; flavour?: string } };
}

interface EsoRelease {
  chart: string;
  status: string;
  values: EsoSettings;
}

function operatorPullSecretName(name: string) {
  return `${getReleaseName(name)}-regcred`.slice(0, 63).replace(/-$/, "");
}

export function planEsoOperator(
  config: Pick<DeploymentConfig, "name" | "imageRegistry">,
  images: ImageCatalog,
  release?: EsoRelease,
) {
  const image = images.image("external-secrets", config.imageRegistry);
  // The standalone ESO chart and DHI use the same upstream version. Refuse
  // unfamiliar tag formats instead of silently falling back to a GHCR image.
  const version = /^(\d+\.\d+\.\d+)-debian\d+(?:-r\d+)?$/.exec(image.tag)?.[1];
  if (!version || images.source === "bundled") {
    throw new Error(
      "Cannot verify the hardened External Secrets version from the selected chart manifest.",
    );
  }
  const repository = `${image.registry}/${image.repository}`;
  const digest = images.digests()["external-secrets"];
  if (digest && !/^sha256:[a-f0-9]{64}$/.test(digest)) {
    throw new Error("Invalid External Secrets image digest in chart manifest.");
  }
  const tag = digest ? `${image.tag}@${digest}` : image.tag;
  const current = release?.values;
  const pullSecret =
    image.registry === "docker.io"
      ? operatorPullSecretName(config.name)
      : undefined;
  const secrets = current?.global?.imagePullSecrets ?? [];
  const hasSecret = !pullSecret || secrets.some((s) => s.name === pullSecret);
  if (release) {
    const previous = /^external-secrets-(\d+\.\d+\.\d+)$/.exec(
      release.chart,
    )?.[1];
    // Existing CLI installations have all four flags, including releases
    // created before the operator was part of the image catalog.
    if (
      !previous ||
      current?.scopedRBAC !== true ||
      current.installCRDs !== true ||
      current.processClusterExternalSecret !== false ||
      current.processClusterStore !== false
    ) {
      throw new Error(
        `Cannot verify CLI ownership of ${ESO_RELEASE_NAME}. Review the operator with your cluster administrator.`,
      );
    }
    if (release.status !== "deployed") {
      throw new Error(
        `External Secrets is ${release.status}. Resolve the Helm release before upgrading.`,
      );
    }
    if (compareVersions(previous, version) > 0) {
      throw new Error(
        `Refusing to downgrade External Secrets from ${previous} to ${version}.`,
      );
    }
    if (
      previous === version &&
      current.global?.repository === repository &&
      hasSecret &&
      [
        current.image,
        current.webhook?.image,
        current.certController?.image,
      ].every((i) => i?.tag === tag && !i.flavour)
    ) {
      return undefined;
    }
  }
  const pin = { tag, flavour: "" };
  return {
    version,
    pullSecret,
    values: {
      installCRDs: true,
      scopedRBAC: true,
      processClusterExternalSecret: false,
      processClusterStore: false,
      global: {
        repository,
        ...(pullSecret && !hasSecret
          ? { imagePullSecrets: [...secrets, { name: pullSecret }] }
          : {}),
      },
      image: pin,
      webhook: { image: pin },
      certController: { image: pin },
    },
  };
}

// ESO starts before the stack. Create only the missing Docker Hub credential,
// using the stack's Helm ownership so the stack takes over its normal lifecycle.
async function bootstrapPullSecret(config: DeploymentConfig, name: string) {
  const namespace = getNamespace(config.name);
  const { stdout } = await execa("kubectl", [
    "get",
    "secret",
    name,
    "-n",
    namespace,
    "--ignore-not-found",
    "-o",
    "name",
  ]);
  if (stdout) return;
  const auth = Buffer.from(`rulebricks:dckr_pat_${config.licenseKey}`).toString(
    "base64",
  );
  const secret = {
    apiVersion: "v1",
    kind: "Secret",
    type: "kubernetes.io/dockerconfigjson",
    metadata: {
      name,
      namespace,
      labels: { "app.kubernetes.io/managed-by": "Helm" },
      annotations: {
        "meta.helm.sh/release-name": getReleaseName(config.name),
        "meta.helm.sh/release-namespace": namespace,
      },
    },
    stringData: {
      ".dockerconfigjson": JSON.stringify({
        auths: { "index.docker.io": { auth } },
      }),
    },
  };
  await execa("kubectl", ["create", "-f", "-"], {
    input: JSON.stringify(secret),
  }).catch(() => {
    throw new Error(
      `Unable to create the image pull secret ${name} for External Secrets in ${namespace}.`,
    );
  });
}

/** Reconcile only the named CLI release. A platform operator is never adopted. */
export async function ensureEsoOperator(
  config: DeploymentConfig,
  images: ImageCatalog,
  dryRun = false,
): Promise<{ installed: boolean; message?: string }> {
  const namespace = getNamespace(config.name);
  const helm4 = /^v?4\./.test(await getHelmVersion());
  const { stdout } = await execa("helm", [
    "list",
    ...(helm4 ? [] : ["--all"]),
    "-n",
    namespace,
    "--filter",
    `^${ESO_RELEASE_NAME}$`,
    "-o",
    "json",
  ]);
  const [existing] = JSON.parse(stdout) as Omit<EsoRelease, "values">[];
  let release: EsoRelease | undefined;
  if (existing) {
    const values = await execa("helm", [
      "get",
      "values",
      ESO_RELEASE_NAME,
      "-n",
      namespace,
      "-o",
      "json",
    ]);
    release = { ...existing, values: JSON.parse(values.stdout) };
  } else if (
    (await cliEsoWebhookServiceExists(namespace)) ||
    ((await esoCrdsPresent()) && (await esoControllerReadySomewhere()))
  ) {
    return {
      installed: false,
      message:
        "External Secrets is managed separately. Its version will be left unchanged.",
    };
  }

  const plan = planEsoOperator(config, images, release);
  if (!plan) {
    // Recover a missing credential without restarting a healthy operator.
    if (
      !dryRun &&
      images.image("external-secrets", config.imageRegistry).registry ===
        "docker.io"
    ) {
      await bootstrapPullSecret(config, operatorPullSecretName(config.name));
    }
    return { installed: false };
  }
  if (!dryRun) {
    if (plan.pullSecret) await bootstrapPullSecret(config, plan.pullSecret);
    if (!release) await cleanupCliEsoClusterLeftovers(namespace);
  }
  // Preserve operator-specific user overrides while inheriting the new
  // chart defaults. An upgrade must never install over a vanished release.
  const args = [
    release ? "upgrade" : "install",
    ESO_RELEASE_NAME,
    "external-secrets",
    "--repo",
    ESO_HELM_REPO,
    "--version",
    plan.version,
    "--namespace",
    namespace,
    ...(release ? ["--reset-then-reuse-values"] : []),
    ...(helm4 ? ["--server-side=false"] : []),
    ...(dryRun
      ? ["--dry-run=server", "--hide-secret"]
      : [
          "--wait",
          "--timeout",
          "5m",
          ...(release ? [helm4 ? "--rollback-on-failure" : "--atomic"] : []),
        ]),
    "--values",
    "-",
  ];
  try {
    await execa("helm", args, {
      input: JSON.stringify(plan.values),
      timeout: 660000,
    });
  } catch (error) {
    const detail =
      error && typeof error === "object" && "stderr" in error
        ? String(error.stderr)
        : "";
    throw new Error(
      isKubernetesForbiddenError(detail)
        ? "Updating External Secrets requires cluster-level access to its CRDs and admission webhooks."
        : `Could not ${dryRun ? "preview" : "apply"} External Secrets ${plan.version} in ${namespace}. ${detail.slice(-600)}`,
    );
  }
  return {
    installed: !dryRun && !release,
    message: `External Secrets ${release ? "upgrade" : "install"} to ${plan.version} uses ${plan.values.global.repository}:${plan.values.image.tag}. This separate release is retained on stack rollback.`,
  };
}


const SECRET_STORE_NAME = "rulebricks-secrets";

function storeRef(config: DeploymentConfig): { name: string; kind: string } {
  if (config.secrets?.backend === "byo-secret-store") {
    return {
      name: config.secrets.byo?.storeName ?? SECRET_STORE_NAME,
      kind: config.secrets.byo?.storeKind ?? "ClusterSecretStore",
    };
  }
  return { name: SECRET_STORE_NAME, kind: "SecretStore" };
}

/**
 * Build the ESO manifests for this deployment: reader ServiceAccount +
 * SecretStore (native backends) and one ExternalSecret per deployment Secret.
 */
export function buildEsoManifests(config: DeploymentConfig): object[] {
  const namespace = getNamespace(config.name);
  const backend = config.secrets?.backend;
  const manifests: object[] = [];
  const labels = deploymentSecretLabels(config);

  if (backend === "azure-key-vault" || backend === "gcp-secret-manager") {
    const annotations: Record<string, string> = {};
    if (backend === "azure-key-vault") {
      if (config.secrets?.azure?.clientId) {
        annotations["azure.workload.identity/client-id"] =
          config.secrets.azure.clientId;
      }
      if (config.secrets?.azure?.tenantId) {
        annotations["azure.workload.identity/tenant-id"] =
          config.secrets.azure.tenantId;
      }
    } else if (config.secrets?.gcp?.serviceAccountEmail) {
      annotations["iam.gke.io/gcp-service-account"] =
        config.secrets.gcp.serviceAccountEmail;
    }
    manifests.push({
      apiVersion: "v1",
      kind: "ServiceAccount",
      metadata: {
        name: ESO_READER_SERVICE_ACCOUNT,
        namespace,
        labels,
        ...(Object.keys(annotations).length > 0 ? { annotations } : {}),
      },
    });
  }

  if (backend === "aws-secrets-manager") {
    manifests.push({
      apiVersion: "external-secrets.io/v1",
      kind: "SecretStore",
      metadata: { name: SECRET_STORE_NAME, namespace, labels },
      spec: {
        provider: {
          aws: {
            service: "SecretsManager",
            region: config.infrastructure.region,
            // No auth block: the ESO controller pod itself carries the
            // <cluster>-external-secrets role via its Pod Identity
            // association (see esoBinding in workloadIdentity.ts).
          },
        },
      },
    });
  } else if (backend === "azure-key-vault") {
    manifests.push({
      apiVersion: "external-secrets.io/v1",
      kind: "SecretStore",
      metadata: { name: SECRET_STORE_NAME, namespace, labels },
      spec: {
        provider: {
          azurekv: {
            authType: "WorkloadIdentity",
            vaultUrl:
              config.secrets?.azure?.vaultUri ??
              `https://${config.secrets?.azure?.vaultName}.vault.azure.net`,
            serviceAccountRef: { name: ESO_READER_SERVICE_ACCOUNT },
          },
        },
      },
    });
  } else if (backend === "gcp-secret-manager") {
    manifests.push({
      apiVersion: "external-secrets.io/v1",
      kind: "SecretStore",
      metadata: { name: SECRET_STORE_NAME, namespace, labels },
      spec: {
        provider: {
          gcpsm: {
            projectID: config.infrastructure.gcpProjectId,
            auth: {
              workloadIdentity: {
                clusterLocation: config.infrastructure.region,
                clusterName: config.infrastructure.clusterName,
                serviceAccountRef: { name: ESO_READER_SERVICE_ACCOUNT },
              },
            },
          },
        },
      },
    });
  }
  // byo-secret-store: the user's existing (Cluster)SecretStore is referenced
  // by name below; nothing to create.

  const ref = storeRef(config);
  for (const entry of esoSecretEntries(config)) {
    manifests.push({
      apiVersion: "external-secrets.io/v1",
      kind: "ExternalSecret",
      metadata: { name: entry.k8sName, namespace, labels },
      spec: {
        refreshInterval: "1h",
        secretStoreRef: ref,
        target: {
          name: entry.k8sName,
          // Owner is safe: with a secretRef configured the chart never
          // creates these Secrets, so ESO is their sole owner.
          creationPolicy: "Owner",
          template: { metadata: { labels } },
        },
        // Each provider entry is a JSON object whose keys are the Kubernetes
        // Secret's keys; extract maps them 1:1 on every ESO provider.
        dataFrom: [{ extract: { key: entry.remoteKey } }],
      },
    });
  }

  return manifests;
}

function externalSecretErrorDetail(error: unknown): string {
  if (error && typeof error === "object" && "stderr" in error) {
    return String((error as { stderr?: string }).stderr ?? "");
  }
  return error instanceof Error ? error.message : String(error);
}

interface ExternalSecretResource {
  kind?: string;
  metadata?: {
    name?: string;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
  };
  spec?: {
    dataFrom?: Array<{ extract?: { key?: string } }>;
  };
  status?: {
    refreshTime?: string;
    syncedResourceVersion?: string;
  };
}

async function readExternalSecret(
  namespace: string,
  name: string,
): Promise<ExternalSecretResource | null> {
  try {
    const { stdout } = await execa("kubectl", [
      "get",
      "externalsecret",
      name,
      "--namespace",
      namespace,
      "-o",
      "json",
    ]);
    return JSON.parse(stdout);
  } catch (error) {
    if (
      /not found|NotFound|the server doesn't have a resource type|no matches for kind/i.test(
        externalSecretErrorDetail(error),
      )
    ) {
      return null;
    }
    throw error;
  }
}

/**
 * Capture provider keys that the upcoming manifest reconciliation will detach.
 * Reading the current owned ExternalSecrets also covers a changed prefix/store
 * and works when the deploy host cannot read the cloud vault directly.
 */
export async function remoteKeysDetachedByEsoReconcile(
  config: DeploymentConfig,
): Promise<string[]> {
  const namespace = getNamespace(config.name);
  const desiredByName = new Map(
    esoSecretEntries(config).map((entry) => [entry.k8sName, entry.remoteKey]),
  );
  const detached = new Set<string>();

  for (const entry of esoSecretInventory(config)) {
    const resource = await readExternalSecret(namespace, entry.k8sName);
    if (
      !resource ||
      !isDeploymentOwnedSecretResource(
        config,
        resource,
        "ExternalSecret",
        entry.k8sName,
      )
    ) {
      continue;
    }
    const currentRemoteKey =
      resource.spec?.dataFrom?.[0]?.extract?.key ?? entry.remoteKey;
    if (desiredByName.get(entry.k8sName) !== currentRemoteKey) {
      detached.add(currentRemoteKey);
    }
  }
  return [...detached];
}

/**
 * Detach inactive ExternalSecret consumers. Exact deterministic names plus CLI
 * ownership labels/legacy apply metadata keep this from touching BYO resources.
 * Owner policy removes only the target Secret owned by that ExternalSecret;
 * the remote provider entry is intentionally retained.
 */
export async function pruneObsoleteExternalSecrets(
  config: DeploymentConfig,
): Promise<string[]> {
  const namespace = getNamespace(config.name);
  const removed: string[] = [];
  for (const entry of obsoleteEsoSecretEntries(config)) {
    const resource = await readExternalSecret(namespace, entry.k8sName);
    if (
      !resource ||
      !isDeploymentOwnedSecretResource(
        config,
        resource,
        "ExternalSecret",
        entry.k8sName,
      )
    ) {
      continue;
    }
    await execa("kubectl", [
      "delete",
      "externalsecret",
      entry.k8sName,
      "--namespace",
      namespace,
      "--ignore-not-found",
      "--cascade=foreground",
      "--wait=true",
      "--timeout=60s",
    ]);
    removed.push(entry.k8sName);
  }
  return removed;
}

/** Apply active ESO manifests, then detach obsolete CLI-owned consumers. */
export async function applyEsoManifests(
  config: DeploymentConfig,
): Promise<string[]> {
  const manifests = buildEsoManifests(config);
  for (const manifest of manifests) {
    await execa("kubectl", ["apply", "-f", "-"], {
      input: JSON.stringify(manifest),
    });
  }
  await pruneObsoleteExternalSecrets(config);
  await pruneObsoleteDeploymentSecrets(config, getNamespace(config.name));
  return manifests.map((m) => {
    const meta = (m as { kind: string; metadata: { name: string } });
    return `${meta.kind}/${meta.metadata.name}`;
  });
}

/**
 * Trigger an immediate reconcile of every deployment ExternalSecret and
 * capture the refreshTime that must advance before Helm may restart pods.
 */
interface ExternalSecretRefreshBaseline {
  refreshTime: string | null;
  syncedResourceVersion: string | null;
}

async function forceExternalSecretsRefresh(
  config: DeploymentConfig,
): Promise<Map<string, ExternalSecretRefreshBaseline>> {
  const namespace = getNamespace(config.name);
  const entries = esoSecretEntries(config);
  const refreshBaselines = new Map<string, ExternalSecretRefreshBaseline>();
  let hasRefreshBaseline = false;

  for (const entry of entries) {
    const before = await readExternalSecret(namespace, entry.k8sName);
    const refreshTime = before?.status?.refreshTime ?? null;
    refreshBaselines.set(entry.k8sName, {
      refreshTime,
      syncedResourceVersion: before?.status?.syncedResourceVersion ?? null,
    });
    hasRefreshBaseline ||= !!refreshTime;
  }

  // ESO refreshTime is serialized at second precision. Do not trigger in the
  // same second as the baseline or a successful no-op refresh can look stale.
  if (hasRefreshBaseline) {
    await new Promise((resolve) => setTimeout(resolve, 1100));
  }

  const stamp = Date.now().toString();
  for (const entry of entries) {
    await execa("kubectl", [
      "annotate",
      "externalsecret",
      entry.k8sName,
      "--namespace",
      namespace,
      `force-sync=${stamp}`,
      "--overwrite",
    ]);
  }
  return refreshBaselines;
}

interface ExternalSecretStatus {
  metadata?: { name?: string };
  status?: {
    refreshTime?: string;
    syncedResourceVersion?: string;
    conditions?: Array<{
      type?: string;
      status?: string;
      reason?: string;
      message?: string;
    }>;
  };
}

/**
 * Block until every deployment ExternalSecret reports Ready=True
 * (reason SecretSynced), so the Helm install never starts against missing
 * Secrets. Fails with the per-secret provider errors on timeout.
 */
export async function waitForExternalSecrets(
  config: DeploymentConfig,
  options: {
    timeoutSeconds?: number;
    refreshBaselines?: ReadonlyMap<string, ExternalSecretRefreshBaseline>;
  } = {},
): Promise<void> {
  const namespace = getNamespace(config.name);
  const expected = esoSecretEntries(config).map((entry) => entry.k8sName);
  const timeoutSeconds = options.timeoutSeconds ?? 120;
  const deadline = Date.now() + timeoutSeconds * 1000;

  let pending = new Map<string, string>();
  while (Date.now() < deadline) {
    pending = new Map();
    let items: ExternalSecretStatus[] = [];
    try {
      const result = await execa("kubectl", [
        "get",
        "externalsecret",
        "--namespace",
        namespace,
        "-o",
        "json",
      ]);
      items = (JSON.parse(result.stdout) as { items?: ExternalSecretStatus[] })
        .items ?? [];
    } catch {
      // Transient API error; retry until the deadline.
    }
    const byName = new Map(items.map((item) => [item.metadata?.name, item]));
    for (const name of expected) {
      const item = byName.get(name);
      const ready = item?.status?.conditions?.find((c) => c.type === "Ready");
      const baseline = options.refreshBaselines?.get(name);
      const mustObserveRefresh = options.refreshBaselines?.has(name) ?? false;
      const refreshObserved =
        !mustObserveRefresh ||
        (!!item?.status?.refreshTime &&
          item.status.refreshTime !== baseline?.refreshTime) ||
        (!!item?.status?.syncedResourceVersion &&
          item.status.syncedResourceVersion !==
            baseline?.syncedResourceVersion);
      if (ready?.status !== "True" || !refreshObserved) {
        pending.set(
          name,
          !refreshObserved && ready?.status === "True"
            ? "waiting for refreshed provider data"
            : ready?.message?.trim() ||
                "no status yet (waiting for first sync)",
        );
      }
    }
    if (pending.size === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }

  const detail = [...pending.entries()]
    .map(([name, message]) => `  - ${name}: ${message}`)
    .join("\n");
  throw new Error(
    [
      `${pending.size} ExternalSecret(s) in ${namespace} did not reach SecretSynced within ${timeoutSeconds}s:`,
      detail,
      "",
      "Verify the provider entries exist and the ESO identity can read them",
      `(kubectl describe externalsecret -n ${namespace} for full sync errors),`,
      "then rerun the deploy.",
    ].join("\n"),
  );
}

/**
 * One-call ESO setup for the install sequence: seed, ensure operator, apply
 * manifests, and gate on the first sync.
 */
export async function setupExternalSecrets(
  config: DeploymentConfig,
  options: { overwriteSecrets: boolean; images: ImageCatalog },
): Promise<{ seeded: SeedSummary; operatorInstalled: boolean }> {
  const namespace = getNamespace(config.name);
  const detachedRemoteKeys =
    await remoteKeysDetachedByEsoReconcile(config);
  const seeded = await seedCloudSecrets(config, {
    overwrite: options.overwriteSecrets,
  });
  seeded.retained = [
    ...new Set([...seeded.retained, ...detachedRemoteKeys]),
  ];
  const { installed } = await ensureEsoOperator(config, options.images);
  await applyEsoManifests(config);
  // ExternalSecrets refresh hourly and Ready=True may describe their previous
  // generation. Always trigger and observe a fresh provider read so a provider
  // switch, SSO disable, or credential update reaches the target Secret before
  // the Helm upgrade restarts pods.
  const refreshBaselines = await forceExternalSecretsRefresh(config);
  try {
    await waitForExternalSecrets(config, { refreshBaselines });
  } catch (error) {
    // A denied write plus a failed sync means the entry really is missing:
    // point at the entries and the grant instead of only the sync status.
    if (seeded.denied.length > 0) {
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}\n\n${formatSeedDeniedHint(config, seeded.denied)}`,
      );
    }
    throw error;
  }
  return { seeded, operatorInstalled: installed };
}

/**
 * Remove the CLI-managed ESO resources at destroy time. Provider entries in
 * the secrets platform are never deleted - they are the client's system of
 * record; we print what remains instead.
 *
 * Also uninstalls the CLI-managed ESO Helm release and strips its
 * cluster-scoped admission webhooks. Namespace deletion alone removes the
 * webhook Service but leaves ValidatingWebhookConfigurations behind, which
 * breaks the next deploy (SecretStore apply → failurePolicy: Fail against a
 * missing Service).
 */
export async function removeEsoResources(
  config: DeploymentConfig,
): Promise<{ removed: string[]; remainingRemoteKeys: string[] }> {
  const namespace = getNamespace(config.name);
  const removed: string[] = [];
  const entries = esoSecretEntries(config);

  for (const entry of entries) {
    try {
      await execa("kubectl", [
        "delete",
        "externalsecret",
        entry.k8sName,
        "--namespace",
        namespace,
        "--ignore-not-found",
      ]);
      removed.push(`ExternalSecret/${entry.k8sName}`);
    } catch {
      // Namespace/cluster may already be gone; destroy is best-effort.
    }
  }
  if (config.secrets?.backend !== "byo-secret-store") {
    try {
      await execa("kubectl", [
        "delete",
        "secretstore",
        SECRET_STORE_NAME,
        "--namespace",
        namespace,
        "--ignore-not-found",
      ]);
      removed.push(`SecretStore/${SECRET_STORE_NAME}`);
    } catch {
      // Best-effort.
    }
  }

  // Uninstall while the release record still exists so helm can delete the
  // cluster-scoped webhooks it owns. Ignore "not found" (already gone).
  try {
    await execa(
      "helm",
      ["uninstall", ESO_RELEASE_NAME, "--namespace", namespace],
      { timeout: 120_000 },
    );
    removed.push(`HelmRelease/${ESO_RELEASE_NAME}`);
  } catch {
    // Release already gone, or helm unreachable — webhook sweep below
    // still clears stranded ValidatingWebhookConfigurations.
  }

  removed.push(...(await cleanupCliEsoClusterLeftovers(namespace)));

  const remainingRemoteKeys =
    config.secrets?.backend === "byo-secret-store"
      ? []
      : entries.map((entry) => entry.remoteKey);
  return { removed, remainingRemoteKeys };
}

/**
 * List (Cluster)SecretStores on the cluster - the byo-secret-store wizard
 * step offers these (with refresh) so users link the store they already run.
 */
export async function listSecretStores(namespace: string): Promise<
  Array<{ name: string; kind: "SecretStore" | "ClusterSecretStore" }>
> {
  const stores: Array<{
    name: string;
    kind: "SecretStore" | "ClusterSecretStore";
  }> = [];
  if (!(await esoCrdsPresent())) return stores;
  try {
    const cluster = await execa("kubectl", [
      "get",
      "clustersecretstore",
      "-o",
      "jsonpath={.items[*].metadata.name}",
    ]);
    for (const name of cluster.stdout.split(/\s+/).filter(Boolean)) {
      stores.push({ name, kind: "ClusterSecretStore" });
    }
  } catch {
    // CRD variant absent or no access; namespace stores below may still work.
  }
  try {
    const namespaced = await execa("kubectl", [
      "get",
      "secretstore",
      "--namespace",
      namespace,
      "-o",
      "jsonpath={.items[*].metadata.name}",
    ]);
    for (const name of namespaced.stdout.split(/\s+/).filter(Boolean)) {
      stores.push({ name, kind: "SecretStore" });
    }
  } catch {
    // Namespace may not exist yet.
  }
  return stores;
}

/** Human-readable summary of the entries a byo store must serve. */
export function describeRequiredEntries(config: DeploymentConfig): string {
  const lines = esoSecretEntries(config).map(
    (entry) =>
      `  ${entry.remoteKey}  (JSON object with keys: ${entry.keys.join(", ")})`,
  );
  return [
    "Your secret store must serve these entries (one JSON object each):",
    ...lines,
  ].join("\n");
}

/** Serialize the manifests for display/debugging. */
export function renderEsoManifests(config: DeploymentConfig): string {
  return buildEsoManifests(config)
    .map((manifest) => yaml.stringify(manifest))
    .join("---\n");
}
