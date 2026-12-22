import { execFile } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { Command } from "commander";
import { loadDeploymentConfig } from "../lib/config.js";
import { assertCleanupFields, planCleanup, type Plan, type Resource } from "../lib/staleConfigCleanup.js";
import { inspectAzureEntry, updateAzureEntry, type Runner } from "../lib/cleanupAzure.js";
import { deploymentSecretNames } from "../lib/helmValues.js";
import {
  getReleaseName,
  getNamespace,
  validateDeploymentName,
  type DeploymentConfig,
} from "../types/index.js";

type Options = { context?: string; apply?: boolean; dryRun?: boolean; restart?: boolean };
type IO = {
  run: Runner;
  load(name: string): Promise<DeploymentConfig>;
  confirm(target: string): Promise<boolean>;
  log(line: string): void;
  pause(): Promise<void>;
};

const terminal: IO = {
  run(tool, args, input) {
    return new Promise((resolve, reject) => {
      const child = execFile(
        tool,
        args,
        {
          maxBuffer: 64 * 1024 * 1024,
          env: {
            ...process.env,
            AZURE_LOGGING_ENABLE_LOG_FILE: "false",
            AZURE_CORE_COLLECT_TELEMETRY: "false",
          },
        },
        (error, stdout) => {
          // API errors may contain entire Secret bodies or decoded values.
          if (error) reject(new Error("Command failed"));
          else resolve(stdout);
        },
      );
      child.stdin?.on("error", () => {}).end(input);
    });
  },
  load: loadDeploymentConfig,
  log: console.log,
  pause: () => sleep(2000),
  async confirm(target) {
    if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
    process.stdin.ref();
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    try {
      return (await prompt.question(`Type ${target} to apply this plan: `)) === target;
    } finally {
      prompt.close();
      process.stdin.unref();
    }
  },
};

export function cleanupStaleConfigCommand(select: (action: string) => Promise<string | null>) {
  return new Command("cleanup-stale-config")
    .description("Preview stale SMTP and Kafka settings for ACS relay and embedded Kafka")
    .argument("[name]", "Deployment name")
    .option("--context <name>", "Kubernetes context (defaults to current)")
    .option("--dry-run", "Inspect only (default)")
    .option("--apply", "Confirm interactively and clean only the verified fields")
    .option("--restart", "Include a rolling restart of affected Deployments in the plan")
    .action(async (name: string | undefined, options: Options) => {
      try {
        const chosen = name || (await select("inspect for stale configuration"));
        if (!chosen) throw new Error("No deployment selected.");
        await cleanupStaleConfig(chosen, options);
      } catch (err) {
        console.error(
          "Stale config cleanup stopped.",
          err instanceof Error ? err.message : "Review the deployment.",
        );
        process.exitCode = 1;
      }
    });
}

async function safe<T>(task: Promise<T>, reason: string) {
  try {
    return await task;
  } catch {
    throw new Error(reason);
  }
}

export async function cleanupStaleConfig(name: string, opts: Options, io: IO = terminal) {
  if (validateDeploymentName(name)) throw new Error("Invalid deployment name.");
  if (opts.apply && opts.dryRun) throw new Error("Choose either --apply or --dry-run.");
  const ns = getNamespace(name);
  const release = getReleaseName(name);
  const context =
    opts.context ||
    (
      await safe(io.run("kubectl", ["config", "current-context"]), "Cannot determine the Kubernetes context.")
    ).trim();
  if (!context || /[\x00-\x1f\x7f]/.test(context)) throw new Error("Invalid Kubernetes context.");
  const kube = (args: string[], input?: string) =>
    io.run("kubectl", ["--context", context, "--namespace", ns, "--request-timeout=30s", ...args], input);
  const helm = (args: string[]) =>
    io.run("helm", [...args, "--kube-context", context, "-n", ns, "-o", "json"]);
  const json = <T>(promise: Promise<string>, reason: string) =>
    safe(
      promise.then((x) => JSON.parse(x) as T),
      reason,
    );
  const get = (kind: string, id: string) =>
    json<Resource>(
      kube(["get", kind, id, "-o", "json"]),
      `Unable to read ${kind} ${id}. Check namespace and permissions.`,
    );
  const inspect = async () => {
    const config = await safe(io.load(name), "Cannot read or validate this deployment configuration.");
    if (config.name !== name) throw new Error("Local deployment identity mismatch.");
    const cluster = (
      await safe(
        kube(["config", "view", "--minify", "-o", "jsonpath={.contexts[0].context.cluster}"]),
        "Cannot resolve the Kubernetes cluster.",
      )
    ).trim();
    const expected = config.infrastructure.clusterName;
    if (
      !expected ||
      !cluster ||
      !(
        cluster === expected ||
        cluster.endsWith("/" + expected) ||
        (config.infrastructure.provider === "gcp" && cluster.endsWith("_" + expected))
      )
    )
      throw new Error("The kubeconfig cluster does not match the configured cluster. Check --context.");
    const releases = await json<{ status: string; revision: number }[]>(
      helm(["history", release, "--max", "1"]),
      "Unable to inspect the installed Helm release.",
    );
    const current = releases[0];
    if (releases.length !== 1 || current.status !== "deployed" || !current.revision)
      throw new Error("Expected a deployed Helm release.");
    const values = await json<Record<string, any>>(
      helm(["get", "values", release, "--revision", String(current.revision)]),
      "Cannot inspect installed Helm values.",
    );
    const names = deploymentSecretNames(config);
    if (values?.global?.secrets?.secretRef !== names.app)
      throw new Error("The release uses inline or custom secrets. No automatic cleanup.");
    const kinds = [
      "deployments",
      "replicasets",
      "statefulsets",
      "daemonsets",
      "jobs",
      "cronjobs",
      "pods",
      "replicationcontrollers",
    ];
    const available = (
      await safe(
        kube(["api-resources", "--namespaced", "--verbs=list", "-o", "name"]),
        "Cannot discover Secret consumers.",
      )
    ).split(/\s+/);
    for (const kind of ["externalsecrets.external-secrets.io", "triggerauthentications.keda.sh"])
      if (available.includes(kind)) kinds.push(kind);
    const { items } = await json<{ items: Resource[] }>(
      kube(["get", kinds.join(","), "-o", "json"]),
      "Cannot enumerate all workload and controller references.",
    );
    if (!Array.isArray(items)) throw new Error("Incomplete workload inspection.");
    items.push(await get("secret", names.app), await get("configmap", release + "-app-config"));
    const bridge = release + "-app-ch-" + current.revision;
    const bridgeConfig = await safe(
      kube(["get", "configmap", bridge, "--ignore-not-found", "-o", "json"]),
      "Cannot check the chart configuration bridge.",
    );
    if (bridgeConfig.trim())
      items.push(await json<Resource>(Promise.resolve(bridgeConfig), "Invalid ConfigMap."));
    if (config.smtp.acsApi && values.smtpRelay?.enabled) {
      items.push(await get("service", names.smtpRelay));
      if (config.database.type === "self-hosted" && values.supabase?.secret?.smtp?.secretRef === names.smtp)
        items.push(await get("secret", names.smtp));
    }
    if (config.secrets?.backend === "azure-key-vault")
      items.push(await get("secretstore.external-secrets.io", "rulebricks-secrets"));
    const plan = planCleanup({ config, values, resources: items });
    for (const target of plan.targets) assertCleanupFields(target.changes);
    if (opts.restart && plan.workloads.some((w) => w.spec?.paused || w.spec?.strategy?.type === "Recreate"))
      throw new Error("A workload is paused or requires a recreate rollout. Review restarts separately.");
    for (const t of plan.targets)
      if (t.azure) {
        const a = t.azure;
        a.version = await inspectAzureEntry(a.vault, a.key, t.secret.data!, io.run);
      }
    return { plan, releaseRevision: current.revision, cluster };
  };

  io.log(`Inspecting ${context} / ${ns}`);
  const snapshot = await inspect();
  const { plan } = snapshot;
  io.log(`Helm revision ${snapshot.releaseRevision} · ${snapshot.cluster}`);
  for (const line of plan.notes) io.log(line);
  if (!plan.targets.length) {
    io.log("No verified cleanup actions. Nothing changed.");
    return;
  }
  for (const t of plan.targets) {
    io.log(
      t.azure
        ? `Azure Key Vault ${t.azure.vault}/${t.azure.key} (new version, ESO refresh)`
        : `Kubernetes Secret ${t.secret.metadata.name}`,
    );
    for (const [k, v] of Object.entries(t.changes)) io.log(`  ${v === null ? "remove" : "empty"} ${k}`);
  }
  if (plan.targets.some((t) => t.azure))
    io.log(
      "Azure changes require dedicated entries and no concurrent writers. Verify use outside this namespace. Previous versions remain.",
    );
  const affected = plan.workloads.map((d) => d.metadata.name).join(", ");
  io.log(
    (opts.restart
      ? "Rolling restart planned for "
      : "Existing pods retain old environment until restarted. Affected workloads include ") + affected,
  );
  if (!opts.apply) {
    io.log("Preview only. Use --apply to confirm and optionally --restart to refresh the pods.");
    return;
  }
  const confirmation = plan.targets.some((t) => t.azure)
    ? context + "/" + ns + " dedicated entries, writers paused"
    : context + "/" + ns;
  if (!(await io.confirm(confirmation)))
    throw new Error("Interactive confirmation required. Nothing changed.");
  const again = await inspect();
  if (!isDeepStrictEqual(identity(snapshot), identity(again)))
    throw new Error("Plan changed. Preview again.");
  try {
    for (const t of again.plan.targets) {
      const m = t.secret.metadata,
        data = { ...t.secret.data! };
      const ops: object[] = [
        { op: "test", path: "/metadata/uid", value: m.uid },
        { op: "test", path: "/metadata/resourceVersion", value: m.resourceVersion },
      ];
      for (const [k, v] of Object.entries(t.changes)) {
        if (v === null) {
          delete data[k];
          ops.push({ op: "remove", path: "/data/" + k });
        } else {
          data[k] = "";
          ops.push({ op: "replace", path: "/data/" + k, value: "" });
        }
      }
      if (t.azure) {
        const a = t.azure;
        await updateAzureEntry(a.vault, a.key, t.secret.data!, t.changes, a.version!, io.run);
        await safe(
          kube([
            "annotate",
            "externalsecret.external-secrets.io",
            a.external.metadata.name,
            "--resource-version=" + a.external.metadata.resourceVersion,
            "force-sync=" + Date.now(),
            "--overwrite",
          ]),
          "Key Vault changed. ESO refresh failed. Check synchronization.",
        );
      } else {
        await safe(
          kube(["patch", "secret", m.name, "--type=json", "-p", JSON.stringify(ops)]),
          "Conditional Secret patch failed. Review live state.",
        );
      }
      for (let i = 0; ; i++) {
        const current = await get("secret", m.name);
        if (current.metadata.uid !== m.uid) throw new Error("Secret was replaced.");
        if (isDeepStrictEqual(current.data, data)) break;
        if (!t.azure || i >= 30) throw new Error("Secret readback mismatch. Check synchronization.");
        await io.pause();
      }
      io.log("Verified " + m.name);
    }
    if (opts.restart)
      for (const d of again.plan.workloads) {
        const m = d.metadata;
        const patch = [
          { op: "test", path: "/metadata/uid", value: m.uid },
          { op: "test", path: "/metadata/generation", value: m.generation },
          d.spec?.template.metadata?.annotations
            ? {
                op: "add",
                path: "/spec/template/metadata/annotations/rulebricks.io~1credentials-refreshed",
                value: new Date().toISOString(),
              }
            : {
                op: "add",
                path: "/spec/template/metadata/annotations",
                value: { "rulebricks.io/credentials-refreshed": new Date().toISOString() },
              },
        ];
        await safe(
          kube(["patch", "deployment", m.name, "--type=json", "-p", JSON.stringify(patch)]),
          "Deployment changed or restart failed.",
        );
        await safe(
          kube(["rollout", "status", "deployment/" + m.name, "--timeout=600s", "--request-timeout=610s"]),
          "Rollout incomplete for " + m.name + ". Check health before continuing.",
        );
        io.log("Ready " + m.name);
      }
  } catch (err) {
    io.log("A partial change is possible. Verify the named targets and pod rollouts before retrying.");
    io.log("Check for old environments on " + affected + ". Re-running a clean plan will not restart pods.");
    throw err;
  }
  io.log(
    "Verified cleanup complete. " +
      (opts.restart
        ? "Selected rollouts completed."
        : "Restart affected workloads to clear old environments. An empty plan will not restart them."),
  );
}

// Ignore routine controller status churn. Guard secret revisions, vault versions,
// planned actions, deployment generations and the installed Helm revision.
function identity({
  plan,
  releaseRevision,
  cluster,
}: {
  plan: Plan;
  releaseRevision: number;
  cluster: string;
}) {
  return {
    releaseRevision,
    cluster,
    notes: plan.notes,
    targets: plan.targets.map((t) => [
      t.secret.metadata.uid,
      t.secret.metadata.resourceVersion,
      t.changes,
      t.azure?.version,
      t.azure?.external.metadata.uid,
      t.azure?.external.metadata.generation,
    ]),
    workloads: plan.workloads.map((w) => [w.metadata.uid, w.metadata.generation]),
  };
}
