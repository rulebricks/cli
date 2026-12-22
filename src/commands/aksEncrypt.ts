import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { Command } from "commander";
import { addPoolArgs, assertReplacement, type Pool } from "../lib/aksPool.js";
import {
  checkBudgets,
  type Budget,
  checkVolumes,
  type PersistentVolume,
  drainable,
  healthIssues,
  recovered,
  type Controller,
  type Pod,
} from "../lib/aksDrain.js";

type Options = { resourceGroup?: string; cluster?: string; dryRun?: boolean };
type Cluster = {
  id: string;
  name: string;
  resourceGroup?: string;
  location: string;
  powerState?: { code?: string };
  provisioningState: string;
  aadProfile?: unknown;
};
type Node = {
  metadata: { name: string; labels: Record<string, string> };
  spec: { unschedulable?: boolean };
  status: { conditions: { type: string; status: string }[] };
};
type IO = {
  run(tool: string, args: string[], input?: string): Promise<string>;
  pick?(title: string, choices: { label: string; value: string }[]): Promise<string | null>;
  confirm(cluster: string): Promise<boolean>;
  log(message: string): void;
  pause(): Promise<void>;
};

const terminal: IO = {
  run(tool, args, input) {
    return new Promise((resolve, reject) => {
      // An Azure CLI default group would silently narrow subscription-wide discovery.
      const env =
        tool === "az" && args[0] === "aks" && args[1] === "list"
          ? { ...process.env, AZURE_DEFAULTS_GROUP: "" }
          : process.env;
      const child = execFile(
        tool,
        args,
        { env, maxBuffer: 64 * 1024 * 1024 },
        (error, stdout, stderr) => {
          // Never print command lines, kubeconfigs or Kubernetes object bodies.
          if (error) reject(new Error(`${tool} failed (${error.code}): ${stderr.trim().slice(-1500)}`));
          else resolve(stdout);
        },
      );
      child.stdin?.on("error", () => {}).end(input);
    });
  },
  log: console.log,
  pause: () => sleep(10000),
  async confirm(cluster) {
    if (!process.stdin.isTTY || !process.stdout.isTTY)
      throw new Error("Run interactively to confirm, or use --dry-run.");
    // Ink releases stdin on picker teardown. Keep the process alive for the
    // separate typed confirmation even when no other handles are open.
    process.stdin.ref();
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    const cancel = new AbortController();
    prompt.once("SIGINT", () => cancel.abort());
    try {
      return (
        (await prompt.question(`Type ${cluster} to replace and delete the listed source pools: `, {
          signal: cancel.signal,
        })) === cluster
      );
    } finally {
      prompt.close();
      process.stdin.unref();
    }
  },
};

export function aksEncryptCommand(pick?: IO["pick"]) {
  return new Command("aks-encrypt")
    .description("Migrate Rulebricks AKS pools to host encryption, one pool at a time")
    .option("-g, --resource-group <name>", "Limit discovery to one Azure resource group")
    .option("--cluster <name>", "Filter by AKS cluster name")
    .option("--dry-run", "Inspect Azure and Kubernetes and print the plan without changes")
    .action(async (options: Options) => {
      try {
        await migratePools(options, {
          ...terminal,
          pick: process.stdin.isTTY && process.stdout.isTTY ? pick : undefined,
        });
      } catch (error) {
        console.error("Migration stopped.", error instanceof Error ? error.message : error);
        process.exitCode = 1;
      }
    });
}

function poolNodes(nodes: Node[], pool: string) {
  return nodes.filter(
    ({ metadata: { labels } }) =>
      (labels["kubernetes.azure.com/agentpool"] ?? labels.agentpool) === pool,
  );
}
function ready(node: Node) {
  return node.status.conditions.some((c) => c.type === "Ready" && c.status === "True");
}
function etag(p: Pool) {
  const value = p.eTag ?? p.etag;
  if (!value || value === "*") throw new Error(`Missing ETag for ${p.name}. Use a current Azure CLI.`);
  return value;
}

const poolOrder = ["burst", "system", "core", "default"];
const destination = (name: string) => name + "enc";

function plan(pools: Pool[], id: string) {
  const get = (name: string) => pools.find((p) => p.name === name);
  const sources = poolOrder.map(get).filter((p): p is Pool => !!p && !p.enableEncryptionAtHost);
  for (const p of sources) {
    const core = get("core") ?? get("coreenc");
    const matches =
      p.name === "default"
        ? p.mode === "System" && !core && !get("system")
        : p.name === "system"
          ? p.mode === "System" &&
            p.nodeTaints?.includes("CriticalAddonsOnly=true:NoSchedule") &&
            core?.nodeLabels?.["rulebricks.com/pool"] === "core"
          : p.mode === "User" && p.nodeLabels?.["rulebricks.com/pool"] === p.name;
    if (!matches || p.id.toLowerCase() !== `${id}/agentPools/${p.name}`.toLowerCase()) {
      throw new Error(`${p.name} does not match the Rulebricks AKS pool layout. Review it manually.`);
    }
    if (p.powerState?.code === "Stopped") throw new Error(`Pool ${p.name} is stopped.`);
    if (p.provisioningState !== "Succeeded")
      throw new Error(`${p.name} is ${p.provisioningState}. Wait for AKS to finish.`);
    etag(p);
    addPoolArgs(p, destination(p.name)); // Validate all sources before making any changes.
    const target = get(destination(p.name));
    if (target) {
      assertReplacement(p, target);
      if (target.provisioningState !== "Succeeded" || target.powerState?.code === "Stopped") {
        throw new Error(`Check Azure provisioning and power state for ${target.name} before resuming.`);
      }
    }
  }
  return sources;
}

export async function migratePools(opts: Options, io: IO = terminal) {
  const { log } = io;
  let interrupted = false;
  const stop = () => {
    interrupted = true;
  };
  const run: IO["run"] = async (tool, args, input) => {
    if (interrupted && !(tool === "kubectl" && args.includes("uncordon")))
      throw new Error("Interrupted. Check AKS operations and cordoned nodes before resuming.");
    return io.run(tool, args, input);
  };
  const json = async <T>(args: string[]): Promise<T> =>
    JSON.parse(await run("az", [...args, "--only-show-errors", "-o", "json"]));
  const sub = await json<string>(["account", "show", "--query", "id"]);
  const scope = ["--subscription", sub];
  const filter = opts.resourceGroup ? ["-g", opts.resourceGroup] : [];
  // Preserve the Azure resource ID throughout selection. Cluster names can repeat across groups.
  const clusters = await json<Cluster[]>([
    "aks",
    "list",
    ...filter,
    ...scope,
    "--query",
    "[].{id:id,name:name,resourceGroup:resourceGroup,location:location,provisioningState:provisioningState,powerState:powerState,aadProfile:aadProfile}",
  ]);
  const matches = clusters
    .filter((c) => !opts.cluster || c.name.toLowerCase() === opts.cluster.toLowerCase())
    .map((c) => {
      const parts =
        /^\/subscriptions\/([^/]+)\/resourceGroups\/([^/]+)\/providers\/Microsoft\.ContainerService\/managedClusters\/([^/]+)$/i.exec(
          c.id,
        );
      if (
        !parts ||
        parts[1].toLowerCase() !== sub.toLowerCase() ||
        parts[3].toLowerCase() !== c.name.toLowerCase() ||
        (c.resourceGroup && c.resourceGroup.toLowerCase() !== parts[2].toLowerCase()) ||
        (opts.resourceGroup && opts.resourceGroup.toLowerCase() !== parts[2].toLowerCase())
      ) {
        throw new Error(`Azure returned an inconsistent resource ID for AKS cluster ${c.name}.`);
      }
      return { ...c, resourceGroup: parts[2] };
    })
    .sort((a, b) => a.name.localeCompare(b.name) || a.resourceGroup.localeCompare(b.resourceGroup));
  if (!matches.length) {
    throw new Error(
      `No matching AKS clusters visible in subscription ${sub}. Check your Azure account, permissions, --cluster and --resource-group.`,
    );
  }
  let cluster = matches[0];
  if (matches.length > 1) {
    if (!io.pick)
      throw new Error(
        "Multiple AKS clusters match. Specify --cluster and --resource-group or run interactively.",
      );
    const choice = await io.pick(
      `Select an AKS cluster in subscription ${sub}`,
      matches.map((c) => ({
        value: c.id,
        label: `${c.name} · ${c.resourceGroup} · ${c.location}${c.powerState?.code === "Stopped" ? " (stopped)" : ""}`,
      })),
    );
    if (choice === null) return log("Cancelled before accessing a cluster.");
    const selected = matches.find((c) => c.id === choice);
    if (!selected) throw new Error("Unknown AKS cluster selection.");
    cluster = selected;
  }
  const group = ["-g", cluster.resourceGroup, ...scope];
  log(`Subscription ${sub} / ${cluster.resourceGroup} / ${cluster.name} (${cluster.location})`);
  if (cluster.powerState?.code === "Stopped") throw new Error(`AKS cluster ${cluster.name} is stopped.`);
  if (cluster.provisioningState !== "Succeeded")
    throw new Error(`Cluster state is ${cluster.provisioningState}.`);
  const poolScope = [...group, "--cluster-name", cluster.name];
  const list = () => json<Pool[]>(["aks", "nodepool", "list", ...poolScope]);
  const show = (name: string) => json<Pool>(["aks", "nodepool", "show", ...poolScope, "-n", name]);
  // Some list responses omit concurrency tokens included on individual reads.
  const pools = await Promise.all(
    (await list()).map((p) =>
      poolOrder.includes(p.name) && !p.enableEncryptionAtHost && !p.eTag && !p.etag ? show(p.name) : p,
    ),
  );
  const sources = plan(pools, cluster.id);
  for (const p of pools) {
    if (!sources.includes(p))
      log(
        `Skipping ${p.name} (${p.enableEncryptionAtHost ? "already encrypted" : "outside the migration scope"}).`,
      );
  }
  if (!sources.length) {
    log("No eligible unencrypted Rulebricks pools found.");
    return;
  }
  for (const p of sources) {
    const target = destination(p.name);
    const action = pools.some((t) => t.name === target) ? "resume" : "create";
    log(
      `${p.name} → ${target} (${action}, ${p.mode}, ${p.count} × ${p.vmSize}). Drain and remove ${p.name}.`,
    );
  }
  const feature = ["--namespace", "Microsoft.Compute", "--name", "EncryptionAtHost", ...scope];
  const registration = () =>
    json<string>(["feature", "show", ...feature, "--query", "properties.state"]);
  const state = await registration();
  if (!["Registered", "NotRegistered", "Registering"].includes(state))
    throw new Error(
      `Check EncryptionAtHost registration status (${state}) with the subscription administrator.`,
    );
  if (state !== "Registered")
    log(
      `Will register Microsoft.Compute/EncryptionAtHost and refresh Microsoft.Compute for subscription ${sub}.`,
    );

  const dir = await mkdtemp(join(tmpdir(), "rb-aks-"));
  const file = join(dir, "kubeconfig");
  const kubectl = (args: string[], input?: string) =>
    run("kubectl", ["--kubeconfig", file, "--request-timeout=60s", ...args], input);
  const items = async <T>(resource: string, all = true): Promise<T[]> =>
    JSON.parse(await kubectl(["get", resource, ...(all ? ["-A"] : []), "-o", "json"])).items;
  const nodes = () => items<Node>("nodes", false);
  const snapshot = () =>
    Promise.all([items<Pod>("pods"), items<Controller>("deployments,statefulsets")]);
  async function waitFor(check: () => Promise<string | undefined>) {
    const deadline = Date.now() + 20 * 60_000;
    let previous = "";
    for (;;) {
      const issue = await check();
      if (!issue) return;
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${issue}.`);
      if (issue !== previous) log(`Waiting for ${issue}…`);
      previous = issue;
      await io.pause();
    }
  }
  const azQuiet = (args: string[]) => run("az", [...args, "--only-show-errors", "-o", "none"]);
  const names = (ns: Node[]) => ns.map((n) => n.metadata.name);
  const health = async () =>
    healthIssues(...(await snapshot()))
      .slice(0, 4)
      .join(", ");

  try {
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    await azQuiet([
      "aks",
      "get-credentials",
      ...group,
      "-n",
      cluster.name,
      "--file",
      file,
      "--format",
      "exec",
    ]);
    if (cluster.aadProfile)
      await run("kubelogin", ["convert-kubeconfig", "--kubeconfig", file, "-l", "azurecli"]);
    const [pods, controllers] = await snapshot();
    if (
      !pods.some(
        (p) =>
          p.metadata.labels?.["rulebricks.com/workload-group"] === "application" ||
          p.metadata.labels?.["app.kubernetes.io/component"] === "hps-worker",
      )
    ) {
      throw new Error("No Rulebricks application pods found. Check the selected cluster.");
    }
    const current = await nodes();
    const volumes = await items<PersistentVolume>("pv", false);
    const budgets = await items<Budget>("poddisruptionbudgets");
    for (const p of sources) {
      const members = poolNodes(current, p.name);
      if (members.filter(ready).length < p.count)
        throw new Error(`Insufficient Ready nodes in ${p.name}. Check pool state and labels.`);
      const moving = drainable(pods, names(members), p.name);
      checkVolumes(moving, volumes, names(members), []);
      checkBudgets(moving, budgets);
      log(
        `${p.name}: ${moving.length} workload pod${moving.length === 1 ? "" : "s"} to move, ${moving.filter((p) => p.spec.volumes?.some((v) => v.emptyDir)).length} with emptyDir. Namespaces: ${[...new Set(moving.map((p) => p.metadata.namespace))].join(", ") || "none"}.`,
      );
    }
    const issues = healthIssues(pods, controllers);
    if (issues.length)
      throw new Error(`Resolve existing workload issues first: ${issues.slice(0, 6).join(", ")}.`);
    log(
      "This affects all namespaces on the listed pools. Keep their new names in future infrastructure changes.",
    );
    log(
      "Use a maintenance window. Pause traffic and jobs, verify backups, quota, subnet capacity and disk zones.",
    );
    log(
      "Pods restart and emptyDir data is lost. Single replicas can be unavailable. Replacement nodes incur charges.",
    );
    if (opts.dryRun) return log("Dry run complete. No Azure or Kubernetes resources changed.");
    if (!(await io.confirm(cluster.name))) return log("Cancelled before making changes.");
    if (state !== "Registered") {
      if (state !== "Registering") await azQuiet(["feature", "register", ...feature]);
      await waitFor(async () =>
        (await registration()) === "Registered" ? undefined : "host encryption registration",
      );
      await azQuiet(["provider", "register", "--namespace", "Microsoft.Compute", "--wait", ...scope]);
    }

    for (const planned of sources) {
      const name = planned.name;
      const next = destination(name);
      const unchanged = async () => {
        const p = await show(name);
        if (
          p.id.toLowerCase() !== planned.id.toLowerCase() ||
          p.provisioningState !== "Succeeded" ||
          etag(p) !== etag(planned)
        )
          throw new Error(`${name} changed during migration. Inspect the new plan and retry.`);
        return p;
      };
      const source = await unchanged();
      if (!pools.some((p) => p.name === next)) {
        log(`Creating ${next}. This can take several minutes…`);
        await azQuiet(["aks", "nodepool", "add", ...poolScope, ...addPoolArgs(source, next)]);
      }
      async function verifyTarget(clusterNodes: Node[], required: number) {
        const target = await show(next);
        assertReplacement(source, target);
        if (
          target.name !== next ||
          target.provisioningState !== "Succeeded" ||
          target.powerState?.code === "Stopped"
        ) {
          throw new Error(`${next} is not running successfully.`);
        }
        const available = poolNodes(clusterNodes, next).filter(
          (n) =>
            ready(n) &&
            !n.spec.unschedulable &&
            Object.entries(source.nodeLabels ?? {}).every(([k, v]) => n.metadata.labels[k] === v),
        );
        if (available.length < required)
          throw new Error(`${next} has ${available.length}/${required} Ready schedulable nodes.`);
        return available;
      }
      const minimum = Math.max(source.mode === "System" ? 1 : 0, source.count);
      await waitFor(async () =>
        poolNodes(await nodes(), next).filter((n) => ready(n) && !n.spec.unschedulable).length >= minimum
          ? undefined
          : `${minimum} Ready nodes in ${next}`,
      );
      const all = await nodes();
      const targets = await verifyTarget(all, minimum);
      const old = poolNodes(all, name);
      const retiring = names(old);
      const zones = targets.map(
        ({ metadata: { labels } }) =>
          labels["topology.disk.csi.azure.com/zone"] ?? labels["topology.kubernetes.io/zone"] ?? "",
      );
      const pv = await items<PersistentVolume>("pv", false);
      const [initial, workloads] = await snapshot();
      const moving = drainable(initial, retiring, name);
      if (
        healthIssues(initial, workloads).length ||
        old.filter(ready).length < source.count ||
        moving.some((p) => !old.some((n) => n.metadata.name === p.spec.nodeName && ready(n))) ||
        (moving.length && targets.length === 0)
      ) {
        throw new Error(`Workloads or nodes in ${name} are not ready to migrate.`);
      }
      checkVolumes(moving, pv, retiring, zones);
      checkBudgets(moving, await items<Budget>("poddisruptionbudgets"));
      await unchanged();
      const cordoned: string[] = [];
      let deleting = false;
      try {
        for (const node of old.filter((n) => ready(n) && !n.spec.unschedulable)) {
          await kubectl(["cordon", node.metadata.name]);
          cordoned.push(node.metadata.name);
        }
        for (const node of retiring) {
          for (;;) {
            const [before, owners] = await snapshot();
            const candidate = drainable(before, retiring, name).find((p) => p.spec.nodeName === node);
            if (!candidate) break;
            const unhealthy = healthIssues(before, owners);
            if (unhealthy.length)
              throw new Error(`Unhealthy workloads: ${unhealthy.slice(0, 4).join(", ")}`);
            checkVolumes([candidate], pv, retiring, zones);
            const { namespace, name: pod, uid } = candidate.metadata;
            log(`Moving ${namespace}/${pod} from ${node}…`);
            // Eviction respects disruption budgets and the pod's own shutdown grace period.
            // A precondition prevents evicting the replacement of a stable-name pod.
            await kubectl(
              ["create", "--raw", `/api/v1/namespaces/${namespace}/pods/${pod}/eviction`, "-f", "-"],
              JSON.stringify({
                apiVersion: "policy/v1",
                kind: "Eviction",
                metadata: { name: pod, namespace },
                deleteOptions: { preconditions: { uid } },
              }),
            );
            await waitFor(async () => {
              const [after, controllers] = await snapshot();
              return recovered(candidate, after, controllers, before)
                ? undefined
                : `${namespace}/${pod} recovery`;
            });
          }
        }

        const fresh = await nodes();
        const remaining = poolNodes(fresh, name);
        await verifyTarget(fresh, minimum);
        const original = await unchanged();
        const [finalPods, finalControllers] = await snapshot();
        if (
          remaining.some((n) => ready(n) && !n.spec.unschedulable) ||
          drainable(finalPods, [...retiring, ...names(remaining)], name).length ||
          healthIssues(finalPods, finalControllers).length
        ) {
          throw new Error(
            `Recheck ${name}. New nodes, remaining pods or unhealthy workloads detected. Keeping the source.`,
          );
        }
        log(`${next} has encryption at host enabled. Removing drained pool ${name}…`);
        deleting = true;
        await azQuiet([
          "aks",
          "nodepool",
          "delete",
          ...poolScope,
          "-n",
          name,
          "--if-match",
          etag(original),
        ]);
        const after = await list();
        const migrated = after.find((p) => p.name === next);
        if (
          after.some((p) => p.name === name) ||
          !migrated ||
          migrated.provisioningState !== "Succeeded"
        ) {
          throw new Error(`Verify the Azure operation for ${name} and ${next} before retrying.`);
        }
        assertReplacement(source, migrated);
        await waitFor(health);
        log(`${name} → ${next} complete.`);
      } catch (error) {
        if (!deleting) {
          for (const node of cordoned) {
            try {
              await kubectl(["uncordon", node]);
            } catch {
              log(`Check whether ${node} needs to be uncordoned.`);
            }
          }
        } else {
          log(`Check AKS deletion status and any cordoned nodes in ${name}.`);
        }
        throw error;
      }
    }
    log("Migration complete. Verify application traffic and rerun the Azure Policy assessment.");
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    await rm(dir, { recursive: true, force: true });
  }
}
