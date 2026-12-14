import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { execa } from "execa";
import YAML from "yaml";
import { getDeployedChartVersion } from "./helm.js";
import { compareVersions } from "./versions.js";

// These operators ship static definitions in crds/. Templated CRDs (e.g.
// External Secrets) already participate in the normal Helm upgrade.
const operatorGroups = new Set([
  "cert-manager.io",
  "acme.cert-manager.io",
  "keda.sh",
  "eventing.keda.sh",
  "kafka.strimzi.io",
  "core.strimzi.io",
  "monitoring.coreos.com",
  "traefik.io",
  "hub.traefik.io",
]);

interface Definition {
  apiVersion: string;
  kind: string;
  metadata: {
    name: string;
    annotations?: Record<string, string>;
    uid?: string;
    resourceVersion?: string;
    managedFields?: { manager: string; subresource?: string }[];
  };
  spec: {
    group: string;
    versions: { name: string; schema?: unknown }[];
    conversion?: unknown;
  };
}

export function chartDefinitions(rendered: string): Map<string, Definition> {
  const definitions = new Map<string, Definition>();
  // One crds/ file can contain several YAML documents (notably KEDA).
  for (const source of rendered.split(/^---\r?\n(?=# Source: stack\/)/m)) {
    if (!/^# Source: stack\/(?:charts\/[^/\n]+\/)*crds\//.test(source))
      continue;
    for (const doc of YAML.parseAllDocuments(source)) {
      if (doc.errors.length) throw doc.errors[0];
      const crd = doc.toJS() as Definition | null;
      if (
        crd?.kind === "CustomResourceDefinition" &&
        operatorGroups.has(crd.spec.group)
      ) {
        definitions.set(crd.metadata.name, crd);
      }
    }
  }
  return definitions;
}

function withoutSchemas(spec: Definition["spec"]) {
  return {
    ...spec,
    // Kubernetes defaults an omitted conversion strategy on creation.
    conversion: spec.conversion ?? { strategy: "None" },
    versions: spec.versions.map(({ schema, ...version }) => version),
  };
}

// Helm installs crds/ once. A .97 release can still have the .90 schemas.
// SHA-256 of the published stack 0.3.90 spec.versions, with object keys
// recursively sorted. Never use a fingerprint learned from a customer cluster.
const legacySchemas: Record<string, string> = {
  "apiauths.hub.traefik.io":
    "721ac6733f68d28ae148fd2281aeb459cd26d01eae7742a9275364e54cefe702",
  "apiportalauths.hub.traefik.io":
    "09d781ccc73e9dd4d820a09a1b0a7904054a54ac9ccd91d47208801ad5c26659",
  "apis.hub.traefik.io":
    "d1b411e00c7c759f99ffefa29cd0b71fd59712f9dd547de34150f033fb1fb031",
  "apiversions.hub.traefik.io":
    "c9f23026bbd5f0f62a09553e758ee91f04b8482dd64954fdcf689871c9d8398f",
  "certificates.cert-manager.io":
    "e369864c58913bef324c709603e849ae05997760bf067a9bb2c0020649b8d432",
  "managedsubscriptions.hub.traefik.io":
    "670ef83a7afe4dcb096dc40ffbf89a10f926cb5d4fddbe39eb0e692a50f87706",
  "middlewares.traefik.io":
    "bc40855b3411912d53a2803604d112514bfb9115ad06df9d82d2af74e94b7aad",
  "scaledjobs.keda.sh":
    "f3b57ed062ed3e2e60b1b054d71be9f42bbb07c783533a9d9d19ae050f8fa522",
  "uplinks.hub.traefik.io":
    "87cc5a74fc259ca667749a47688c6d8ae1deadc4ed99db1315d3d51786bf709d",
};

function isKnownLegacySchema(
  name: string,
  versions: Definition["spec"]["versions"],
) {
  if (!legacySchemas[name]) return false;
  const canonical = JSON.stringify(versions, (_, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((key) => [key, item[key]]),
        )
      : item,
  );
  return (
    createHash("sha256").update(canonical).digest("hex") === legacySchemas[name]
  );
}

export function schemaUpdates(
  previous: Map<string, Definition>,
  target: Map<string, Definition>,
  installed: Definition[],
): Definition[] {
  const live = new Map(installed.map((item) => [item.metadata.name, item]));
  const changes: Definition[] = [];
  for (const [name, next] of target) {
    const old = previous.get(name);
    if (!old) continue;
    const current = live.get(name);
    const knownLegacy =
      current && isKnownLegacySchema(name, current.spec.versions);
    if (!knownLegacy && isDeepStrictEqual(old.spec, next.spec)) continue;
    if (
      current &&
      isDeepStrictEqual(
        withoutSchemas(current.spec),
        withoutSchemas(next.spec),
      ) &&
      isDeepStrictEqual(current.spec.versions, next.spec.versions)
    )
      continue;

    // Only upgrade exact published schemas. Leave storage versions,
    // conversion, customer-managed definitions and cluster metadata alone.
    const managers = current?.metadata.managedFields?.filter(
      (field) => !field.subresource,
    );
    if (
      !current?.metadata.uid ||
      !current.metadata.resourceVersion ||
      current.metadata.annotations?.["meta.helm.sh/release-name"] ||
      !managers?.length ||
      managers.some(
        ({ manager }) => manager !== "helm" && manager !== "rulebricks-cli",
      ) ||
      !isDeepStrictEqual(withoutSchemas(old.spec), withoutSchemas(next.spec)) ||
      !isDeepStrictEqual(
        withoutSchemas(current.spec),
        withoutSchemas(old.spec),
      ) ||
      (!knownLegacy &&
        !isDeepStrictEqual(current.spec.versions, old.spec.versions))
    ) {
      throw new Error(
        `Cannot safely update the cluster-wide definition ${name}. Ask the cluster administrator to review and apply the target chart's CRDs, then retry the upgrade.`,
      );
    }
    changes.push({
      apiVersion: current.apiVersion,
      kind: current.kind,
      metadata: {
        name,
        uid: current.metadata.uid,
        resourceVersion: current.metadata.resourceVersion,
      },
      spec: { ...current.spec, versions: next.spec.versions },
    });
  }
  return changes;
}

interface ChartUpgrade {
  chartRef: string;
  version: string;
  namespace: string;
  releaseName: string;
  valuesPath: string;
}

async function renderDefinitions(
  chart: ChartUpgrade,
  version: string,
  values?: string,
) {
  const { stdout } = await execa(
    "helm",
    [
      "template",
      chart.releaseName,
      chart.chartRef,
      "--version",
      version,
      "--namespace",
      chart.namespace,
      "--is-upgrade",
      "--include-crds",
      "--values",
      values === undefined ? chart.valuesPath : "-",
    ],
    { input: values, timeout: 120000, maxBuffer: 64 * 1024 * 1024 },
  ).catch(() => {
    // Rendered manifests may contain secrets. Never print execa's stdout.
    throw new Error(
      `Unable to render chart ${version} for the schema check. Verify that this chart version is available in the configured registry.`,
    );
  });
  return {
    definitions: chartDefinitions(stdout),
    storage: clickHouseStorageGeneration(stdout),
  };
}

// Read only the chart's own hook. An older persistent installation uses
// object-storage tables that the newer pre-upgrade hook cannot load.
export function clickHouseStorageGeneration(
  rendered: string,
): string | undefined {
  const reset = rendered
    .split(/^---\r?\n/m)
    .find((doc) =>
      doc.startsWith("# Source: stack/templates/clickhouse-reset-job.yaml"),
    );
  return reset?.match(
    /- name: EXPECTED_GENERATION\s+value: ["']?([a-z0-9-]+)/,
  )?.[1];
}

const CLICKHOUSE_RESET_WARNING =
  "The ClickHouse upgrade can delete indexed decision logs and ClickStack telemetry. " +
  "The raw decision-log archive is retained. Helm rollback cannot restore deleted data. " +
  "Back up any history you need before continuing.";

export async function previewChartUpgrade(
  chart: ChartUpgrade,
): Promise<{ schemas: Definition[]; storageWarning?: string }> {
  const installed = await getDeployedChartVersion(
    chart.releaseName,
    chart.namespace,
  );
  if (!installed) {
    throw new Error(
      "Unable to determine the deployed chart version for the CRD preview.",
    );
  }
  if (compareVersions(chart.version, installed) <= 0) return { schemas: [] };
  const { stdout: values } = await execa(
    "helm",
    ["get", "values", chart.releaseName, "-n", chart.namespace, "-o", "json"],
    { timeout: 30000 },
  );
  const { definitions: previous, storage: from } = await renderDefinitions(
    chart,
    installed,
    values,
  );
  const { definitions: target, storage: to } = await renderDefinitions(
    chart,
    chart.version,
  );
  const storageWarning =
    from === "object-storage-v1" && to === "pvc-hot-store-v1"
      ? CLICKHOUSE_RESET_WARNING
      : undefined;
  const names = [...target.keys()].filter(
    (name) =>
      previous.has(name) &&
      (legacySchemas[name] ||
        !isDeepStrictEqual(previous.get(name)?.spec, target.get(name)?.spec)),
  );
  if (!names.length) return { schemas: [], storageWarning };
  const { stdout } = await execa(
    "kubectl",
    [
      "get",
      "crd",
      ...names,
      "--show-managed-fields",
      "--ignore-not-found",
      "-o",
      "json",
    ],
    { timeout: 60000, maxBuffer: 64 * 1024 * 1024 },
  );
  const result = stdout ? JSON.parse(stdout) : { items: [] };
  const changes = schemaUpdates(previous, target, result.items ?? [result]);
  await applyChartSchemas(changes, true);
  return { schemas: changes, storageWarning };
}

export async function applyChartSchemas(
  changes: Definition[],
  dryRun: boolean,
): Promise<void> {
  if (!changes.length) return;
  // Compare-and-swap on resourceVersion protects concurrent edits between
  // preview and confirmation. A retry skips schemas already at the target.
  // Large schemas exceed the OS argument size limit.
  const dir = await mkdtemp(join(tmpdir(), "rulebricks-crd-"));
  const file = join(dir, "patch.json");
  try {
    for (const change of changes) {
      const patch = [
        { op: "test", path: "/metadata/uid", value: change.metadata.uid },
        {
          op: "test",
          path: "/metadata/resourceVersion",
          value: change.metadata.resourceVersion,
        },
        { op: "replace", path: "/spec/versions", value: change.spec.versions },
      ];
      try {
        await writeFile(file, JSON.stringify(patch), { mode: 0o600 });
        await execa(
          "kubectl",
          [
            "patch",
            "crd",
            change.metadata.name,
            "--type=json",
            "--patch-file",
            file,
            "--field-manager=rulebricks-cli",
            ...(dryRun ? ["--dry-run=server"] : []),
          ],
          { timeout: 30000 },
        );
      } catch (error) {
        throw new Error(
          `Could not ${dryRun ? "preview" : "apply"} the schema for ${change.metadata.name}. ${dryRun ? "Check cluster permissions." : "Earlier schema updates may have persisted. Run a new preview before retrying."} ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
