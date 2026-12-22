import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import test from "node:test";
import { migratePools } from "./aksEncrypt.js";
import type { Pool } from "../lib/aksPool.js";

const opts = { resourceGroup: "rg" };
const id =
  "/subscriptions/sub/resourceGroups/rg/providers/Microsoft.ContainerService/managedClusters/rb";
const cluster = { id, name: "rb", location: "westus", provisioningState: "Succeeded", aadProfile: {} };

function pool(name: string): Pool {
  const role = name.replace(/enc$/, "");
  return {
    name,
    id: `${id}/agentPools/${name}`,
    eTag: `etag-${name}`,
    provisioningState: "Succeeded",
    mode: role === "system" ? "System" : "User",
    typePropertiesType: "VirtualMachineScaleSets",
    vmSize: "Standard_D4as_v6",
    osSku: "Ubuntu",
    osType: "Linux",
    osDiskType: "Managed",
    osDiskSizeGb: 128,
    maxPods: 110,
    vnetSubnetId: "/vnet/subnets/aks",
    orchestratorVersion: "1.34.10",
    count: 1,
    enableAutoScaling: true,
    minCount: 1,
    maxCount: 3,
    nodeTaints: role === "system" ? ["CriticalAddonsOnly=true:NoSchedule"] : [],
    nodeLabels: role === "system" ? {} : { "rulebricks.com/pool": role },
    enableEncryptionAtHost: name !== role,
    tags: name !== role ? { rulebricksEncryptionSource: role } : {},
  };
}

// This mock permits only the expected reads and conditional writes. Nothing spawns a subprocess.
function fixture(names = ["burst"]) {
  const pools = new Map(names.map((name) => [name, pool(name)]));
  const changes: string[] = [];
  const cordoned = new Set<string>();
  const ready = [{ type: "Ready", status: "True" }];
  const pods = ["a", "b"].map((uid) => ({
    metadata: {
      name: "worker-" + uid,
      uid,
      namespace: "rb",
      labels: { "rulebricks.com/workload-group": "application" },
      ownerReferences: [{ name: "workers", kind: "ReplicaSet", uid: "rs", controller: true }],
    },
    spec: { nodeName: "node-burst" },
    status: { phase: "Running", conditions: ready },
  }));
  const deployment = {
    kind: "Deployment",
    metadata: { name: "workers", namespace: "rb", uid: "deploy", generation: 1 },
    spec: { replicas: 2 },
    status: { readyReplicas: 2, availableReplicas: 2, observedGeneration: 1 },
  };
  const state = {
    pools,
    changes,
    clusters: [cluster],
    groupFilter: undefined as string | undefined,
    file: "",
    confirm: true,
    prompts: 0,
    blocked: false,
    readyTarget: true,
    rejectEviction: false,
    register: false,
    recovery: "ready" as "ready" | "pending" | "drift",
  };
  const io = {
    log() {},
    async confirm(name: string) {
      assert.equal(name, cluster.name);
      state.prompts++;
      return state.confirm;
    },
    async pause() {
      throw new Error("Simulated timeout");
    },
    async run(tool: string, args: string[], input?: string) {
      const value = (flag: string) => args[args.indexOf(flag) + 1];
      if (tool === "az") {
        if (args[0] === "account") return JSON.stringify("sub");
        assert.equal(value("--subscription"), "sub");
        if (args[0] === "feature" && args[1] === "show")
          return JSON.stringify(state.register ? "NotRegistered" : "Registered");
        if (args[1] === "register") {
          changes.push(args[0]);
          state.register = false;
          return "";
        }
        if (args[1] === "list") {
          state.groupFilter = args.includes("-g") ? value("-g") : undefined;
          return JSON.stringify(state.clusters);
        }
        assert.equal(value("-g"), opts.resourceGroup);
        if (args[1] === "get-credentials") {
          assert.equal(value("-n"), cluster.name);
          state.file = value("--file");
          return "";
        }
        assert.equal(value("--cluster-name"), cluster.name);
        const name = value(args.includes("--name") ? "--name" : "-n");
        if (args[2] === "list") return JSON.stringify([...pools.values()]);
        if (args[2] === "show") return JSON.stringify(pools.get(name));
        if (args[2] === "add") {
          assert.ok(!pools.has(name) && args.includes("--enable-encryption-at-host"));
          assert.equal(value("--if-none-match"), "*");
          pools.set(name, pool(name));
          changes.push("add " + name);
          return "";
        }
        if (args[2] === "delete") {
          assert.equal(value("--if-match"), pools.get(name)?.eTag);
          assert.ok(!args.includes("--ignore-pdb"));
          assert.ok(pools.get(name + "enc")?.enableEncryptionAtHost);
          assert.ok(pods.every((p) => p.spec.nodeName !== "node-" + name));
          pools.delete(name);
          changes.push("delete " + name);
          return "";
        }
      }
      assert.ok(state.file);
      assert.equal(value("--kubeconfig"), state.file);
      if (tool === "kubelogin") return "";
      assert.equal(tool, "kubectl");
      if (args.includes("get")) {
        const nodes = [...pools.values()].map((p) => ({
          metadata: {
            name: "node-" + p.name,
            labels: { ...p.nodeLabels, "kubernetes.azure.com/agentpool": p.name },
          },
          spec: { unschedulable: cordoned.has("node-" + p.name) },
          status: { conditions: p.enableEncryptionAtHost && !state.readyTarget ? [] : ready },
        }));
        const poddisruptionbudgets = state.blocked
          ? [
              {
                metadata: { name: "locked", namespace: "rb" },
                spec: { selector: { matchLabels: { "rulebricks.com/workload-group": "application" } } },
                status: { disruptionsAllowed: 0 },
              },
            ]
          : [];
        const items = {
          nodes,
          pods,
          poddisruptionbudgets,
          "deployments,statefulsets": [deployment],
          pv: [],
        };
        const resource = value("get");
        assert.ok(resource in items, resource);
        return JSON.stringify({ items: items[resource as keyof typeof items] });
      }
      for (const verb of ["cordon", "uncordon"]) {
        if (args.includes(verb)) {
          const node = value(verb);
          changes.push(verb + " " + node);
          if (verb === "cordon") cordoned.add(node);
          else cordoned.delete(node);
          return "";
        }
      }
      if (args.includes("create")) {
        const eviction = JSON.parse(input!);
        const pod = pods.find((p) => p.metadata.uid === eviction.deleteOptions.preconditions.uid)!;
        assert.equal(eviction.apiVersion, "policy/v1");
        assert.equal(value("--raw"), `/api/v1/namespaces/rb/pods/${pod.metadata.name}/eviction`);
        assert.ok(cordoned.has(pod.spec.nodeName));
        if (state.rejectEviction) throw new Error("Eviction denied");
        changes.push("evict " + pod.metadata.uid);
        pod.spec.nodeName = "node-burstenc";
        pod.metadata.uid += "-new";
        if (state.recovery === "pending") pod.status.conditions = [];
        if (state.recovery === "drift") pools.get("burst")!.eTag = "changed";
        return "{}";
      }
      throw new Error(`Unexpected command ${tool} ${args.join(" ")}`);
    },
  };
  return { io, state };
}

test("dry run and cancellation have no cloud writes, isolate kubeconfig and remove the temporary directory", async () => {
  const { io, state } = fixture();
  state.register = true;
  await migratePools({ ...opts, dryRun: true }, io);
  assert.equal(state.prompts, 0);
  assert.equal(state.groupFilter, "rg");
  assert.ok(state.file && !existsSync(dirname(state.file)));
  state.confirm = false;
  await migratePools(opts, io);
  assert.equal(state.prompts, 1);
  assert.deepEqual(state.changes, []);
});

test("refuses ambiguous clusters and missing cluster names before obtaining credentials", async () => {
  const { io, state } = fixture();
  state.clusters.push({ ...cluster, name: "other", id: id.replace(/rb$/, "other") });
  await assert.rejects(migratePools(opts, io), /--cluster/);
  await assert.rejects(migratePools({ ...opts, cluster: "unknown" }, io), /--cluster/);
  assert.equal(state.file, "");
  await migratePools({ ...opts, cluster: "rb", dryRun: true }, io);
  assert.ok(state.file);
});

test("migrates one pool at a time, leaves other pools intact and reruns without writes", async () => {
  const { io, state } = fixture(["core", "other", "system", "burst"]);
  state.register = true;
  await migratePools(opts, io);
  assert.deepEqual(state.changes, [
    "feature",
    "provider",
    "add burstenc",
    "cordon node-burst",
    "evict a",
    "evict b",
    "delete burst",
    "add systemenc",
    "cordon node-system",
    "delete system",
    "add coreenc",
    "cordon node-core",
    "delete core",
  ]);
  assert.ok(state.pools.has("other"));
  state.changes.length = 0;
  await migratePools(opts, io);
  assert.deepEqual(state.changes, []);
  assert.equal(state.prompts, 1);
});

test("resumes an interrupted migration, refusing a foreign pool with the target name", async () => {
  const { io, state } = fixture(["burst", "burstenc"]);
  state.pools.get("burstenc")!.tags = {};
  await assert.rejects(migratePools(opts, io), /replacement/);
  assert.deepEqual(state.changes, []);
  state.pools.set("burstenc", pool("burstenc"));
  await migratePools(opts, io);
  assert.deepEqual(state.changes, ["cordon node-burst", "evict a", "evict b", "delete burst"]);
});

test("insufficient replacement capacity and eviction failure both retain the original pool", async () => {
  const { io, state } = fixture();
  state.readyTarget = false;
  await assert.rejects(migratePools(opts, io), /Simulated timeout/);
  assert.deepEqual(state.changes, ["add burstenc"]);
  state.readyTarget = true;
  state.rejectEviction = true;
  await assert.rejects(migratePools(opts, io), /Eviction denied/);
  assert.ok(state.pools.has("burst"));
  assert.deepEqual(state.changes, ["add burstenc", "cordon node-burst", "uncordon node-burst"]);
});

test("does not evict the next replica until its predecessor has recovered", async () => {
  const { io, state } = fixture();
  state.recovery = "pending";
  await assert.rejects(migratePools(opts, io), /Simulated timeout/);
  assert.deepEqual(state.changes, [
    "add burstenc",
    "cordon node-burst",
    "evict a",
    "uncordon node-burst",
  ]);
});

test("does not delete the source pool if Azure reports drift mid-drain", async () => {
  const { io, state } = fixture();
  state.recovery = "drift";
  await assert.rejects(migratePools(opts, io), /changed during migration/);
  assert.ok(state.pools.has("burst"));
  assert.equal(state.changes.at(-1), "uncordon node-burst");
});

test("a matching zero-disruption budget stops the plan before provisioning", async () => {
  const { io, state } = fixture();
  state.blocked = true;
  await assert.rejects(migratePools(opts, io), /PodDisruptionBudget rb\/locked/);
  assert.deepEqual(state.changes, []);
  assert.equal(state.prompts, 0);
});

test("discovers the only match without -g and preserves typed confirmation", async () => {
  const { io, state } = fixture();
  state.confirm = false;
  await migratePools({}, io);
  assert.equal(state.groupFilter, undefined);
  assert.ok(state.file);
  assert.equal(state.prompts, 1);
  assert.deepEqual(state.changes, []);
  state.clusters.push({ ...cluster, name: "other", id: id.replace(/rb$/, "other") });
  await migratePools({ cluster: "RB", dryRun: true }, io);
  assert.equal(state.groupFilter, undefined);
});

test("the picker resolves duplicate AKS names by full resource ID", async () => {
  const { io, state } = fixture();
  const differentGroup = id.replace("/rg/", "/alpha/");
  state.clusters.push({ ...cluster, id: differentGroup, location: "eastus" });
  await migratePools(
    { cluster: "rb", dryRun: true },
    {
      ...io,
      async pick(title, choices) {
        assert.match(title, /subscription sub/);
        assert.deepEqual(choices, [
          { label: "rb · alpha · eastus", value: differentGroup },
          { label: "rb · rg · westus", value: id },
        ]);
        return choices[1].value;
      },
    },
  );
  assert.equal(state.groupFilter, undefined);
  assert.ok(state.file);
  assert.deepEqual(state.changes, []);
});

test("cancellation, invalid choices and mismatched Azure scope never access cluster credentials", async () => {
  const { io, state } = fixture();
  state.clusters.push({ ...cluster, id: id.replace("/rg/", "/different/") });
  await migratePools({}, { ...io, pick: async () => null });
  await assert.rejects(migratePools({}, { ...io, pick: async () => "invalid" }), /Unknown AKS/);
  await assert.rejects(migratePools(opts, io), /inconsistent resource ID/);
  state.clusters = [{ ...cluster, id: id.replace("/sub/", "/elsewhere/") }];
  await assert.rejects(migratePools({}, io), /inconsistent resource ID/);
  state.clusters = [];
  await assert.rejects(migratePools({}, io), /No matching AKS/);
  assert.equal(state.file, "");
  assert.equal(state.prompts, 0);
  assert.deepEqual(state.changes, []);
});

test("AKS migration is discoverable only under operations and requires no flags", () => {
  const cli = fileURLToPath(new URL("../index.js", import.meta.url));
  const help = (...args: string[]) =>
    execFileSync(process.execPath, [cli, ...args], { encoding: "utf8" });
  const root = help("--help");
  assert.match(root, /operations/);
  assert.doesNotMatch(root, /aks-encrypt/);
  assert.match(help("operations"), /aks-encrypt/);
  assert.match(
    help("operations", "aks-encrypt", "--help"),
    /Usage: rulebricks operations aks-encrypt \[options\]/,
  );
});
