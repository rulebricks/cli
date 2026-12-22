interface Metadata {
  name: string;
  namespace: string;
  uid: string;
  deletionTimestamp?: string;
}

interface Requirement {
  key: string;
  operator: string;
  values?: string[];
}

interface NodeTerm {
  matchExpressions?: Requirement[];
  matchFields?: Requirement[];
}

export interface PersistentVolume {
  metadata: { name: string; deletionTimestamp?: string };
  spec: {
    claimRef?: { name: string; namespace: string };
    local?: unknown;
    hostPath?: unknown;
    nodeAffinity?: { required?: { nodeSelectorTerms: NodeTerm[] } };
  };
  status?: { phase?: string };
}

export interface Pod {
  metadata: Metadata & {
    annotations?: Record<string, string>;
    labels?: Record<string, string>;
    ownerReferences?: { kind: string; name: string; uid: string; controller?: boolean }[];
  };
  spec: {
    nodeName?: string;
    nodeSelector?: Record<string, string>;
    affinity?: {
      nodeAffinity?: {
        requiredDuringSchedulingIgnoredDuringExecution?: {
          nodeSelectorTerms: NodeTerm[];
        };
      };
    };
    volumes?: {
      name: string;
      hostPath?: unknown;
      ephemeral?: unknown;
      emptyDir?: unknown;
      persistentVolumeClaim?: { claimName: string };
    }[];
  };
  status?: { phase?: string; conditions?: { type: string; status: string }[] };
}

export interface Controller {
  kind: string;
  metadata: Metadata & { generation?: number };
  spec: { replicas?: number; minReadySeconds?: number };
  status?: { observedGeneration?: number; readyReplicas?: number; availableReplicas?: number };
}

function owner(pod: Pod) {
  return pod.metadata.ownerReferences?.find((ref) => ref.controller);
}

function active(pod: Pod): boolean {
  return (
    pod.status?.phase !== "Succeeded" &&
    pod.status?.phase !== "Failed" &&
    owner(pod)?.kind !== "DaemonSet" &&
    !pod.metadata.annotations?.["kubernetes.io/config.mirror"]
  );
}

function ready(pod: Pod): boolean {
  return (
    !pod.metadata.deletionTimestamp &&
    pod.status?.phase === "Running" &&
    !!pod.status.conditions?.some((c) => c.type === "Ready" && c.status === "True")
  );
}

function sourceOnly(term: NodeTerm, nodes: Set<string>, pool?: string): boolean {
  return [...(term.matchExpressions ?? []), ...(term.matchFields ?? [])].some(
    ({ key, operator, values }) => {
      if (operator !== "In" || !values?.length) return false;
      if (key === "kubernetes.io/hostname" || key === "metadata.name") {
        return values.every((v) => nodes.has(v));
      }
      // The Rulebricks pool label is copied to the new pool. AKS pool names change.
      return (
        (key === "agentpool" || key === "kubernetes.azure.com/agentpool") &&
        values.every((v) => v === pool)
      );
    },
  );
}

function pinned(spec: Pod["spec"], nodes: Set<string>, pool: string): boolean {
  const matchExpressions = Object.entries(spec.nodeSelector ?? {}).map(([key, value]) => ({
    key,
    operator: "In",
    values: [value],
  }));
  const terms =
    spec.affinity?.nodeAffinity?.requiredDuringSchedulingIgnoredDuringExecution?.nodeSelectorTerms;
  return (
    sourceOnly({ matchExpressions }, nodes, pool) ||
    !!terms?.every((term) => sourceOnly(term, nodes, pool))
  );
}

const zoneLabels = new Set([
  "topology.disk.csi.azure.com/zone",
  "topology.kubernetes.io/zone",
  "failure-domain.beta.kubernetes.io/zone",
]);

function allowsZone(term: NodeTerm, zone: string): boolean {
  return (term.matchExpressions ?? []).every(({ key, operator, values }) => {
    if (!zoneLabels.has(key) || operator === "Exists") return true;
    if (operator === "In") return values?.includes(zone);
    if (operator === "NotIn") return !values?.includes(zone);
    return false;
  });
}

/** Use only Bound claim references: a retained, released PV may still refer
 * to a previous PVC with the same name. Target zones are unknown in preview. */
export function checkVolumes(
  pods: Pod[],
  volumes: PersistentVolume[],
  sourceNodes: string[],
  targetZones: string[],
): void {
  const source = new Set(sourceNodes);
  const bound = new Map<string, PersistentVolume>();
  for (const pv of volumes) {
    const claim = pv.spec.claimRef;
    if (claim && pv.status?.phase === "Bound" && !pv.metadata.deletionTimestamp) {
      bound.set(`${claim.namespace}/${claim.name}`, pv);
    }
  }
  for (const pod of pods) {
    for (const { persistentVolumeClaim: claim } of pod.spec.volumes ?? []) {
      if (!claim) continue;
      const id = `${pod.metadata.namespace}/${claim.claimName}`;
      const pv = bound.get(id);
      if (!pv) throw new Error(`No Bound persistent volume found for PVC ${id}.`);
      if (pv.spec.local || pv.spec.hostPath) throw new Error(`PVC ${id} uses node-local storage.`);
      const terms = pv.spec.nodeAffinity?.required?.nodeSelectorTerms;
      if (!terms) continue;
      // Terms are alternatives. The same term must allow both the new host and its zone.
      const movable = terms.filter((term) => !sourceOnly(term, source));
      if (!movable.length) throw new Error(`PVC ${id} is pinned to retiring nodes.`);
      if (targetZones.length && !movable.some((term) => targetZones.some((z) => allowsZone(term, z)))) {
        throw new Error(`No replacement node in a zone compatible with PVC ${id}.`);
      }
    }
  }
}

/** Reject unsafe workloads before evicting any pod on the supplied nodes. */
export function drainable(pods: Pod[], nodes: string[], poolName: string): Pod[] {
  const source = new Set(nodes);
  const targets = pods.filter((p) => p.spec.nodeName && source.has(p.spec.nodeName) && active(p));
  for (const pod of targets) {
    const { metadata, spec } = pod;
    const id = `${metadata.namespace}/${metadata.name}`;
    const ref = owner(pod);
    if (ref?.kind === "Job") throw new Error(`Wait for active Job pod ${id} to finish.`);
    if (
      !metadata.uid ||
      !ref?.uid ||
      !["ReplicaSet", "StatefulSet", "StrimziPodSet", "ReplicationController"].includes(ref.kind)
    ) {
      throw new Error(`Cannot safely replace ${id} (${ref?.kind ?? "unmanaged"} pod).`);
    }
    if (metadata.deletionTimestamp) throw new Error(`Wait for ${id} to finish terminating.`);
    const local = spec.volumes?.find((v) => v.hostPath || v.ephemeral);
    if (local) throw new Error(`${id} has a hostPath or ephemeral claim volume (${local.name}).`);
    if (pinned(spec, source, poolName)) {
      throw new Error(
        `${id} is pinned to retiring nodes in ${poolName}. Update its scheduling rules first.`,
      );
    }
  }
  return targets;
}

export function healthIssues(pods: Pod[], controllers: Controller[]): string[] {
  const issues: string[] = [];
  for (const { kind, metadata, spec, status } of controllers) {
    const desired = spec.replicas ?? 1;
    const available =
      status?.availableReplicas ?? (spec.minReadySeconds ? 0 : (status?.readyReplicas ?? 0));
    if (
      metadata.deletionTimestamp ||
      (status?.observedGeneration ?? 0) < (metadata.generation ?? 0) ||
      (status?.readyReplicas ?? 0) < desired ||
      available < desired
    ) {
      issues.push(`${kind} ${metadata.namespace}/${metadata.name} (${available}/${desired} available)`);
    }
  }
  for (const pod of pods) {
    if (active(pod) && owner(pod)?.kind !== "Job" && !ready(pod)) {
      issues.push(`Pod ${pod.metadata.namespace}/${pod.metadata.name} is not Ready`);
    }
  }
  return issues;
}

/** Controller status can lag behind evictions. Verify the actual pods too,
 * including Strimzi brokers which don't belong to a StatefulSet. */
export function recovered(pod: Pod, pods: Pod[], controllers: Controller[], before: Pod[]): boolean {
  const ref = owner(pod);
  if (!ref?.uid || pods.some((p) => p.metadata.uid === pod.metadata.uid)) return false;
  const sameOwner = (p: Pod) => owner(p)?.uid === ref.uid && active(p);
  const restored = pods.filter((p) => sameOwner(p) && ready(p));
  if (restored.length < Math.max(1, before.filter(sameOwner).length)) return false;
  if (ref.kind === "StatefulSet" || ref.kind === "StrimziPodSet") {
    if (!restored.some((p) => p.metadata.name === pod.metadata.name)) return false;
    if (ref.kind === "StatefulSet" && !controllers.some((c) => c.metadata.uid === ref.uid)) {
      return false;
    }
  }
  return healthIssues(pods, controllers).length === 0;
}

export interface Budget {
  metadata: { name: string; namespace: string };
  spec: { selector?: { matchLabels?: Record<string, string>; matchExpressions?: Requirement[] } };
  status?: { disruptionsAllowed?: number };
}

// policy/v1 uses an empty selector to match every pod in the namespace.
// This is an early warning. The eviction API enforces the live budget.
export function checkBudgets(pods: Pod[], budgets: Budget[]) {
  for (const budget of budgets) {
    const selector = budget.spec.selector;
    if (!selector || (budget.status?.disruptionsAllowed ?? 0) > 0) continue;
    const blocked = pods.find(({ metadata }) => {
      if (metadata.namespace !== budget.metadata.namespace) return false;
      const labels = metadata.labels ?? {};
      return (
        Object.entries(selector.matchLabels ?? {}).every(([k, v]) => labels[k] === v) &&
        (selector.matchExpressions ?? []).every(({ key, values, operator }) => {
          switch (operator) {
            case "Exists":
              return Object.hasOwn(labels, key);
            case "DoesNotExist":
              return !Object.hasOwn(labels, key);
            case "In":
              return values?.includes(labels[key]);
            case "NotIn":
              return !values?.includes(labels[key]);
            default:
              throw new Error(`Unknown selector operator ${operator}`);
          }
        })
      );
    });
    if (blocked)
      throw new Error(
        `PodDisruptionBudget ${budget.metadata.namespace}/${budget.metadata.name} currently blocks eviction of ${blocked.metadata.name}. Check replica health and the installed chart before retrying.`,
      );
  }
}
