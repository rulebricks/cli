import assert from "node:assert/strict";
import test from "node:test";
import {
  checkVolumes,
  drainable,
  healthIssues,
  recovered,
  type Controller,
  type Pod,
  type PersistentVolume,
} from "./aksDrain.js";

function pod(uid: string, kind = "ReplicaSet", name = uid): Pod {
  return {
    metadata: {
      uid,
      name,
      namespace: "rb",
      ownerReferences: [{ kind, name: "owner", uid: kind, controller: true }],
    },
    spec: { nodeName: "source" },
    status: { phase: "Running", conditions: [{ type: "Ready", status: "True" }] },
  };
}

function controller(kind = "Deployment"): Controller {
  return {
    kind,
    metadata: { uid: kind, namespace: "rb", name: "owner", generation: 2 },
    spec: { replicas: 1 },
    status: { observedGeneration: 2, readyReplicas: 1, availableReplicas: 1 },
  };
}

test("selects only active workloads on the source nodes", () => {
  const workload = pod("workload");
  workload.spec.volumes = [{ name: "scratch", emptyDir: {} }];
  const elsewhere = pod("other", "Job");
  elsewhere.spec.nodeName = "other";
  const daemon = pod("agent", "DaemonSet");
  daemon.spec.volumes = [{ name: "logs", hostPath: { path: "/var/log" } }];
  daemon.status = { phase: "Unknown" };
  const mirror = pod("static", "Node");
  mirror.metadata.annotations = { "kubernetes.io/config.mirror": "hash" };
  const finished = ["Succeeded", "Failed"].map((phase) => ({
    ...pod(phase, "Job"),
    status: { phase },
  }));
  const pods = [workload, elsewhere, daemon, mirror, ...finished];
  assert.deepEqual(drainable(pods, ["source"], "core"), [workload]);
  assert.deepEqual(healthIssues(pods, []), []);
});

test("blocks active Jobs, missing controllers, terminating pods and node-local data", () => {
  const check = (p: Pod) => drainable([pod("ok"), p], ["source"], "core");
  assert.throws(() => check(pod("backup", "Job")), /active Job/);
  assert.throws(() => check(pod("custom", "Unknown")), /Cannot safely replace/);
  const unmanaged = pod("alone");
  unmanaged.metadata.ownerReferences![0].controller = false;
  assert.throws(() => check(unmanaged), /unmanaged/);
  const terminating = pod("dying");
  terminating.metadata.deletionTimestamp = "2026-01-01T00:00:00Z";
  assert.throws(() => check(terminating), /terminating/);
  const local = pod("database");
  local.spec.volumes = [{ name: "data", hostPath: { path: "/data" } }];
  assert.throws(() => check(local), /hostPath/);
  local.spec.volumes = [{ name: "data", ephemeral: {} }];
  assert.throws(() => check(local), /ephemeral/);
});

test("distinguishes hard AKS pins from copied labels and alternative affinities", () => {
  const p = pod("worker");
  const check = () => drainable([p], ["source", "peer"], "burst");
  for (const key of ["agentpool", "kubernetes.azure.com/agentpool"]) {
    p.spec.nodeSelector = { [key]: "burst" };
    assert.throws(check, /pinned/);
  }
  p.spec.nodeSelector = { "rulebricks.com/pool": "burst" };
  assert.deepEqual(check(), [p]);
  const required = {
    nodeSelectorTerms: [
      { matchExpressions: [{ key: "agentpool", operator: "In", values: ["burst"] }] },
      { matchFields: [{ key: "metadata.name", operator: "In", values: ["peer"] }] },
    ],
  };
  p.spec.affinity = { nodeAffinity: { requiredDuringSchedulingIgnoredDuringExecution: required } };
  assert.throws(check, /pinned/);
  required.nodeSelectorTerms[0].matchExpressions![0].values.push("new");
  assert.deepEqual(check(), [p]);
});

test("waits for pending pods, current generations and desired availability", () => {
  const pending = pod("pending");
  pending.status = { phase: "Pending" };
  const stale = controller();
  stale.status!.observedGeneration = 1;
  const starting = controller("StatefulSet");
  starting.status!.availableReplicas = 0;
  const stopped = controller();
  stopped.spec.replicas = 0;
  stopped.status = { observedGeneration: 2 };
  assert.equal(healthIssues([pending], [stale, starting, stopped]).length, 3);
  assert.deepEqual(healthIssues([], [stopped]), []);
});

test("a stale ready Deployment cannot substitute for restored ReplicaSet capacity", () => {
  const [old, peer, next] = [pod("old"), pod("peer"), pod("new")];
  const before = [old, peer];
  const check = (after: Pod[]) => recovered(old, after, [controller()], before);
  assert.equal(check([...before, next]), false);
  assert.equal(check([peer]), false);
  assert.equal(check([peer, pod("other", "StatefulSet")]), false);
  assert.equal(check([peer, next]), true);
  next.status = { phase: "Running", conditions: [{ type: "Ready", status: "False" }] };
  assert.equal(check([peer, next]), false);
});

test("stateful replacements must recover the same ordinal with a new UID", () => {
  for (const kind of ["StatefulSet", "StrimziPodSet"]) {
    const old = pod("old", kind, "broker-0");
    const next = pod("new", kind, "broker-0");
    const controllers = kind === "StatefulSet" ? [controller(kind)] : [];
    assert.equal(recovered(old, [old], controllers, [old]), false);
    assert.equal(recovered(old, [pod("new", kind, "broker-1")], controllers, [old]), false);
    assert.equal(recovered(old, [next], controllers, [old]), true);
    next.metadata.ownerReferences![0].uid = "different";
    assert.equal(recovered(old, [next], controllers, [old]), false);
  }
});

function claimFixture() {
  const p = pod("database", "StatefulSet");
  p.spec.volumes = [{ name: "data", persistentVolumeClaim: { claimName: "data" } }];
  const pv: PersistentVolume = {
    metadata: { name: "pvc-1" },
    spec: { claimRef: { name: "data", namespace: "rb" } },
    status: { phase: "Bound" },
  };
  const check = (zones: string[] = []) => checkVolumes([p], [pv], ["source"], zones);
  return { pv, check };
}

test("requires a Bound volume in the correct namespace and refuses local storage", () => {
  const { pv, check } = claimFixture();
  check();
  pv.spec.claimRef!.namespace = "other";
  assert.throws(check, /Bound.*rb\/data/);
  pv.spec.claimRef!.namespace = "rb";
  pv.status!.phase = "Released";
  assert.throws(check, /Bound/);
  pv.status!.phase = "Bound";
  pv.spec.local = { path: "/disk" };
  assert.throws(check, /node-local/);
  delete pv.spec.local;
  pv.spec.hostPath = { path: "/disk" };
  assert.throws(check, /node-local/);
});

test("checks host pins in preview, then validates the same term against live node zones", () => {
  const { pv, check } = claimFixture();
  const pinned = { key: "kubernetes.io/hostname", operator: "In", values: ["source"] };
  const terms = [{ matchExpressions: [pinned] }];
  pv.spec.nodeAffinity = { required: { nodeSelectorTerms: terms } };
  assert.throws(check, /pinned/);
  const zone = { key: "topology.disk.csi.azure.com/zone", operator: "In", values: ["eastus-1"] };
  terms.push({ matchExpressions: [zone] });
  check();
  assert.throws(() => check(["eastus-2"]), /zone/);
  check(["eastus-2", "eastus-1"]);
  zone.key = "topology.kubernetes.io/zone";
  zone.operator = "NotIn";
  assert.throws(() => check(["eastus-1"]), /zone/);
  check(["eastus-2"]);
});
