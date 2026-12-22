import { isDeepStrictEqual } from "node:util";

/** Flattened az aks nodepool list/show output, not an ARM request body. */
export type Pool = {
  name: string;
  id: string;
  eTag?: string | null;
  etag?: string | null;
  provisioningState?: string;
  powerState?: { code?: string } | null;
  enableEncryptionAtHost?: boolean | null;
  type?: string;
  typePropertiesType?: string;
  mode: string;
  count: number;
  enableAutoScaling?: boolean | null;
  minCount?: number | null;
  maxCount?: number | null;
  vmSize?: string;
  osType?: string;
  osSku?: string;
  osDiskSizeGb?: number;
  osDiskType?: string;
  maxPods?: number;
  vnetSubnetId?: string;
  scaleDownMode?: string;
  orchestratorVersion?: string;
  currentOrchestratorVersion?: string;
  availabilityZones?: string[] | null;
  nodeLabels?: Record<string, string> | null;
  nodeTaints?: string[] | null;
  tags?: Record<string, string> | null;
  securityProfile?: { enableVtpm?: boolean; enableSecureBoot?: boolean; sshAccess?: string } | null;
  upgradeSettings?: {
    maxSurge?: string | null;
    maxUnavailable?: string | null;
    drainTimeoutInMinutes?: number | null;
    nodeSoakDurationInMinutes?: number | null;
    undrainableNodeBehavior?: string | null;
  } | null;
  [field: string]: unknown;
};

const marker = "rulebricksEncryptionSource";
const validName = /^[a-z][a-z0-9]{0,11}$/;

function clusterId(pool: Pool): string {
  const match = pool.id?.match(/^(.+\/managedClusters\/[^/]+)\/agentPools\/([^/]+)$/i);
  if (!match || match[2].toLowerCase() !== pool.name || !validName.test(pool.name)) {
    throw new Error(`Invalid AKS resource ID for pool ${pool.name}.`);
  }
  return match[1].toLowerCase();
}

function pairs(values: Record<string, string>): string[] {
  return Object.keys(values)
    .sort()
    .map((key) => {
      if (/^[-@]|=/.test(key) || typeof values[key] !== "string") {
        throw new Error("Cannot safely copy the pool's tags or labels through Azure CLI.");
      }
      return `${key}=${values[key]}`;
    });
}

// Azure CLI emits nulls even for unused nested profiles.
function configured(value: unknown): boolean {
  if (value == null || value === "") return false;
  return typeof value !== "object" || Object.values(value).some(configured);
}

/** One canonical set of CLI options doubles as the post-provisioning check. */
function profile(pool: Pool): Record<string, string[]> {
  const fail = (reason: string): never => {
    throw new Error(`Cannot safely migrate pool ${pool.name}: ${reason}.`);
  };
  if (
    (pool.typePropertiesType ?? pool.type) !== "VirtualMachineScaleSets" ||
    pool.osType !== "Linux" ||
    !["User", "System"].includes(pool.mode) ||
    (pool.scaleSetPriority ?? "Regular") !== "Regular"
  ) {
    fail("only regular Linux VMSS System or User pools are supported");
  }
  if (
    pool.enableNodePublicIp ||
    (pool.kubeletDiskType ?? "OS") !== "OS" ||
    (pool.workloadRuntime ?? "OCIContainer") !== "OCIContainer" ||
    (pool.securityProfile?.sshAccess ?? "LocalUser") !== "LocalUser"
  ) {
    fail("custom networking, kubelet disk, runtime or SSH configuration");
  }
  for (const field of [
    "kubeletConfig",
    "linuxOsConfig",
    "networkProfile",
    "localDnsProfile",
    "messageOfTheDay",
    "podSubnetId",
    "podIpAllocationMode",
    "nodePublicIpPrefixId",
    "gpuInstanceProfile",
    "gpuProfile",
    "creationData",
    "proximityPlacementGroupId",
    "capacityReservationGroupId",
    "hostGroupId",
    "nodeInitializationTaints",
  ]) {
    if (configured(pool[field])) fail(`unsupported setting ${field}`);
  }
  const version = pool.currentOrchestratorVersion ?? pool.orchestratorVersion;
  if (
    !pool.vmSize ||
    !pool.vnetSubnetId ||
    !pool.osSku ||
    !version ||
    !pool.osDiskSizeGb ||
    !pool.maxPods ||
    !pool.osDiskType
  ) {
    return fail("missing VM, subnet, OS, disk, Kubernetes version or maxPods settings");
  }
  const min = pool.mode === "System" ? 1 : 0;
  if (!Number.isInteger(pool.count) || pool.count < min) fail("invalid node count");
  const options: Record<string, string[]> = {
    "--mode": [pool.mode],
    "--vm-set-type": ["VirtualMachineScaleSets"],
    "--node-vm-size": [pool.vmSize],
    "--os-type": ["Linux"],
    "--os-sku": [pool.osSku],
    "--node-osdisk-type": [pool.osDiskType],
    "--node-osdisk-size": [String(pool.osDiskSizeGb)],
    "--max-pods": [String(pool.maxPods)],
    "--vnet-subnet-id": [pool.vnetSubnetId],
    "--kubernetes-version": [version],
    "--scale-down-mode": [pool.scaleDownMode ?? "Delete"],
  };
  if (pool.enableAutoScaling) {
    const { minCount, maxCount } = pool;
    if (
      minCount == null ||
      maxCount == null ||
      !Number.isInteger(minCount) ||
      !Number.isInteger(maxCount) ||
      minCount < min ||
      pool.count < minCount ||
      pool.count > maxCount ||
      maxCount < 1
    )
      fail("invalid autoscaler counts");
    options["--enable-cluster-autoscaler"] = [];
    options["--min-count"] = [String(minCount)];
    options["--max-count"] = [String(maxCount)];
  }
  if (pool.enableFips) options["--enable-fips-image"] = [];
  if (pool.enableUltraSsd) options["--enable-ultra-ssd"] = [];
  if (pool.securityProfile?.enableVtpm) options["--enable-vtpm"] = [];
  if (pool.securityProfile?.enableSecureBoot) options["--enable-secure-boot"] = [];
  if (pool.availabilityZones?.length) options["--zones"] = [...pool.availabilityZones].sort();
  if (pool.nodeTaints?.length) options["--node-taints"] = [[...pool.nodeTaints].sort().join(",")];
  const labels = pairs(pool.nodeLabels ?? {});
  if (labels.length) options["--labels"] = labels;
  const upgrade = pool.upgradeSettings;
  if (upgrade?.maxSurge) options["--max-surge"] = [upgrade.maxSurge];
  if (upgrade?.maxUnavailable && upgrade.maxUnavailable !== "0") {
    options["--max-unavailable"] = [upgrade.maxUnavailable];
  }
  if (upgrade?.drainTimeoutInMinutes)
    options["--drain-timeout"] = [String(upgrade.drainTimeoutInMinutes)];
  if (upgrade?.nodeSoakDurationInMinutes)
    options["--node-soak-duration"] = [String(upgrade.nodeSoakDurationInMinutes)];
  if (upgrade?.undrainableNodeBehavior && upgrade.undrainableNodeBehavior !== "Schedule") {
    options["--undrainable-node-behavior"] = [upgrade.undrainableNodeBehavior];
  }
  return options;
}

export function addPoolArgs(source: Pool, replacementName: string): string[] {
  clusterId(source);
  if (
    !validName.test(replacementName) ||
    source.name === replacementName ||
    source.enableEncryptionAtHost ||
    Object.keys(source.tags ?? {}).some((key) => key.toLowerCase() === marker.toLowerCase())
  ) {
    throw new Error(`Invalid encryption migration from ${source.name} to ${replacementName}.`);
  }
  return [
    "--name",
    replacementName,
    "--if-none-match",
    "*",
    "--enable-encryption-at-host",
    "--node-count",
    String(source.count),
    ...Object.entries(profile(source)).flatMap(([flag, args]) => [flag, ...args]),
    "--tags",
    ...pairs({ ...source.tags, [marker]: source.name }),
  ];
}

export function assertReplacement(source: Pool, target: Pool): void {
  if (
    clusterId(source) !== clusterId(target) ||
    source.name === target.name ||
    target.tags?.[marker] !== source.name ||
    target.enableEncryptionAtHost !== true
  ) {
    throw new Error(
      `Pool ${target.name} is not an encrypted replacement for ${source.name} in this cluster.`,
    );
  }
  // Azure Policy can add tags. Capacity can vary while the autoscaler is running.
  const before = profile(source);
  const after = profile(target);
  // Resource IDs may be normalized to different casing by the provider.
  for (const options of [before, after]) {
    options["--vnet-subnet-id"][0] = options["--vnet-subnet-id"][0].toLowerCase();
  }
  const mismatch = [...new Set([...Object.keys(before), ...Object.keys(after)])].find(
    (flag) => !isDeepStrictEqual(before[flag], after[flag]),
  );
  if (
    mismatch ||
    (!source.enableAutoScaling && source.count !== target.count) ||
    Object.entries(source.tags ?? {}).some(([key, value]) => target.tags?.[key] !== value)
  ) {
    throw new Error(
      `Pool ${target.name} differs from ${source.name} in ${mismatch ?? "count or tags"}.`,
    );
  }
}
