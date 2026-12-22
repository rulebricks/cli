import test from "node:test";
import assert from "node:assert/strict";
import { addPoolArgs, assertReplacement, type Pool } from "./aksPool.js";

const cluster =
  "/subscriptions/sub/resourceGroups/rg/providers/Microsoft.ContainerService/managedClusters/rb";
const source: Pool = {
  id: `${cluster}/agentPools/burst`,
  name: "burst",
  type: "Microsoft.ContainerService/managedClusters/agentPools",
  typePropertiesType: "VirtualMachineScaleSets",
  mode: "User",
  vmSize: "Standard_D16as_v6",
  count: 2,
  enableAutoScaling: true,
  minCount: 1,
  maxCount: 4,
  scaleDownMode: "Deallocate",
  nodeLabels: { "rulebricks.com/pool": "burst", env: "live" },
  nodeTaints: ["rulebricks.com/pool=burst:NoSchedule", "dedicated=jobs:PreferNoSchedule"],
  vnetSubnetId:
    "/subscriptions/sub/resourceGroups/rg/providers/Microsoft.Network/virtualNetworks/net/subnets/aks",
  osType: "Linux",
  osSku: "Ubuntu",
  osDiskType: "Managed",
  osDiskSizeGb: 64,
  maxPods: 110,
  availabilityZones: ["3", "1"],
  upgradeSettings: { maxSurge: "33%", maxUnavailable: "0" },
  networkProfile: { nodePublicIpTags: null, allowedHostPorts: [] },
  orchestratorVersion: "1.34",
  currentOrchestratorVersion: "1.34.10",
  tags: { owner: "Platform Team" },
};
const target: Pool = {
  ...source,
  id: `${cluster}/agentPools/burstenc`,
  name: "burstenc",
  enableEncryptionAtHost: true,
  tags: { ...source.tags, rulebricksEncryptionSource: "burst" },
};

test("clones the live burst pool, copying scheduling, scaling, network and disk settings", () => {
  const args = addPoolArgs(source, target.name);
  assert.deepEqual(args, [
    "--name",
    "burstenc",
    "--if-none-match",
    "*",
    "--enable-encryption-at-host",
    "--node-count",
    "2",
    "--mode",
    "User",
    "--vm-set-type",
    "VirtualMachineScaleSets",
    "--node-vm-size",
    "Standard_D16as_v6",
    "--os-type",
    "Linux",
    "--os-sku",
    "Ubuntu",
    "--node-osdisk-type",
    "Managed",
    "--node-osdisk-size",
    "64",
    "--max-pods",
    "110",
    "--vnet-subnet-id",
    source.vnetSubnetId,
    "--kubernetes-version",
    "1.34.10",
    "--scale-down-mode",
    "Deallocate",
    "--enable-cluster-autoscaler",
    "--min-count",
    "1",
    "--max-count",
    "4",
    "--zones",
    "1",
    "3",
    "--node-taints",
    "dedicated=jobs:PreferNoSchedule,rulebricks.com/pool=burst:NoSchedule",
    "--labels",
    "env=live",
    "rulebricks.com/pool=burst",
    "--max-surge",
    "33%",
    "--tags",
    "owner=Platform Team",
    "rulebricksEncryptionSource=burst",
  ]);
  assert.deepEqual(source.availabilityZones, ["3", "1"]);
});

test("retains an idle user pool's scale-to-zero settings and upgrade overrides", () => {
  const args = addPoolArgs(
    {
      ...source,
      count: 0,
      minCount: 0,
      upgradeSettings: { maxSurge: "0", maxUnavailable: "1", drainTimeoutInMinutes: 45 },
    },
    target.name,
  );
  assert.equal(args[args.indexOf("--node-count") + 1], "0");
  assert.equal(args[args.indexOf("--min-count") + 1], "0");
  assert.equal(args[args.indexOf("--max-surge") + 1], "0");
  assert.equal(args[args.indexOf("--max-unavailable") + 1], "1");
  assert.equal(args[args.indexOf("--drain-timeout") + 1], "45");
});

test("supports a fixed-size system pool and retains Trusted Launch and FIPS", () => {
  const system: Pool = {
    ...source,
    id: `${cluster}/agentPools/system`,
    name: "system",
    mode: "System",
    nodeLabels: null,
    nodeTaints: ["CriticalAddonsOnly=true:NoSchedule"],
    enableAutoScaling: false,
    scaleDownMode: "Delete",
    enableFips: true,
    securityProfile: { enableVtpm: true, enableSecureBoot: true },
  };
  const args = addPoolArgs(system, "systemenc");
  assert.equal(args[args.indexOf("--mode") + 1], "System");
  assert.equal(args[args.indexOf("--node-taints") + 1], "CriticalAddonsOnly=true:NoSchedule");
  for (const flag of ["--enable-vtpm", "--enable-secure-boot", "--enable-fips-image"]) {
    assert.ok(args.includes(flag));
  }
  for (const flag of ["--labels", "--enable-cluster-autoscaler", "--min-count", "--max-count"]) {
    assert.ok(!args.includes(flag));
  }
});

test("accepts a reconciled replacement when autoscaling, policy tags and ordering changed", () => {
  assertReplacement(source, {
    ...target,
    id: target.id.toLowerCase(),
    vnetSubnetId: target.vnetSubnetId?.toLowerCase(),
    count: 3,
    availabilityZones: ["1", "3"],
    nodeTaints: [...target.nodeTaints!].reverse(),
    upgradeSettings: { maxSurge: "33%", undrainableNodeBehavior: "Schedule" },
    tags: { ...target.tags, region: "west" },
  });
});

test("rejects foreign, unencrypted or mismatched replacements", () => {
  for (const change of [
    { id: target.id.replace("rg/", "other/") },
    { id: source.id },
    { tags: source.tags },
    { tags: { rulebricksEncryptionSource: "core" } },
    { tags: { rulebricksEncryptionSource: "burst" } },
    { enableEncryptionAtHost: false },
    { count: 5 },
    { minCount: 0 },
    { mode: "System" },
    { vmSize: "other" },
    { availabilityZones: ["1"] },
    { nodeLabels: {} },
    { nodeTaints: [] },
    { enableAutoScaling: false },
    { scaleDownMode: "Delete" },
    { upgradeSettings: { maxSurge: "20%" } },
    { vnetSubnetId: "/other" },
  ]) {
    assert.throws(() => assertReplacement(source, { ...target, ...change }));
  }
  assert.throws(() =>
    assertReplacement(
      { ...source, enableAutoScaling: false },
      { ...target, enableAutoScaling: false, count: 3 },
    ),
  );
});

test("declines unsupported configurations before provisioning", () => {
  for (const change of [
    { osType: "Windows" },
    { scaleSetPriority: "Spot" },
    { mode: "Gateway" },
    { typePropertiesType: "VirtualMachines" },
    { vmSize: undefined },
    { minCount: null },
    { enableNodePublicIp: true },
    { kubeletConfig: { cpuManagerPolicy: "static" } },
    { securityProfile: { sshAccess: "Disabled" } },
    { tags: { RulebricksEncryptionSource: "other" } },
  ]) {
    assert.throws(() => addPoolArgs({ ...source, ...change }, target.name));
  }
  assert.throws(() => addPoolArgs(source, source.name));
  assert.throws(() => addPoolArgs(source, "--wrong-name"));
});
