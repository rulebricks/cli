import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  buildDeployValues,
  buildHelmValues,
  deploymentSecretNames,
  resolveExternalDbSslRootCert,
  resolveProductVersion,
  signSupabaseJwt,
  selectAutoscalerImage,
  updateTraefikTls,
} from "./helmValues.js";
import { AZURE_POSTGRES_CA_BUNDLE } from "./azurePostgresCa.js";
import {
  DECISION_LOG_BATCH,
  DECISION_LOG_CLICKHOUSE_SINK,
} from "./chartDefaults.js";
import { bundledImageCatalog } from "./imageCatalog.js";
import { getActiveWizardSteps } from "./wizardSteps.js";
import {
  collectConfigIssues,
  configToWizardState,
  getInitialState,
} from "../components/Wizard/WizardContext.js";
import { applyHelmValuesToConfig } from "../commands/configure.js";
import {
  extractProfileFromConfig,
  migrateLegacyClickHouseConfig,
  migrateStorageConfig,
  normalizeProfileConfig,
} from "./config.js";
import {
  storageProviderForCloud,
  storageRegionForCloud,
} from "../components/Wizard/steps/StorageStep.js";
import {
  validateHelmValues,
  validateValuesInvariants,
} from "./validateValues.js";
import { buildConfigMatrix } from "./configFixtures.js";
import {
  DeploymentConfig,
  DeploymentConfigSchema,
  RemoteWriteConfig,
  validateRemoteWriteConfig,
  getReleaseName,
} from "../types/index.js";

const matrix = buildConfigMatrix();

type Toleration = Record<string, string>;

const BURST_POOL_TOLERATION: Toleration = {
  key: "rulebricks.com/pool",
  operator: "Equal",
  value: "burst",
  effect: "NoSchedule",
};

// Per-node daemonsets also cover AKS dedicated system-pool nodes (keyed
// toleration - never a bare Exists).
const CRITICAL_ADDONS_TOLERATION: Toleration = {
  key: "CriticalAddonsOnly",
  operator: "Exists",
  effect: "NoSchedule",
};

function cloneFixture(name: string): DeploymentConfig {
  const entry = matrix.find((c) => c.name === name);
  assert.ok(entry, `missing matrix fixture ${name}`);
  return JSON.parse(JSON.stringify(entry.config)) as DeploymentConfig;
}

function reconcileTransition(
  previous: DeploymentConfig,
  next: DeploymentConfig,
  options: Parameters<typeof buildHelmValues>[1] = {},
): Record<string, any> {
  const existing = buildHelmValues(previous, options) as Record<string, any>;
  existing.customOperatorBlock = { keep: true };
  const reconciled = buildDeployValues(existing, next, options) as Record<
    string,
    any
  >;
  assert.deepEqual(reconciled.customOperatorBlock, { keep: true });
  return reconciled;
}

function assertNoBareExistsToleration(
  label: string,
  tolerations: Toleration[],
): void {
  assert.ok(
    tolerations.every((tol) => !(tol.operator === "Exists" && !tol.key)),
    `${label}: must not contain a bare operator: Exists toleration`,
  );
}

function assertIncludesToleration(
  label: string,
  tolerations: Toleration[],
  expected: Toleration,
): void {
  assert.ok(
    tolerations.some((tol) =>
      Object.entries(expected).every(([key, value]) => tol[key] === value),
    ),
    `${label}: expected toleration ${JSON.stringify(expected)}, got ${JSON.stringify(tolerations)}`,
  );
}

test("config matrix parses against the deployment schema", () => {
  for (const { name, config } of matrix) {
    const result = DeploymentConfigSchema.safeParse(config);
    assert.ok(
      result.success,
      `${name}: expected a valid DeploymentConfig but got ${
        result.success ? "" : JSON.stringify(result.error.issues, null, 2)
      }`,
    );
  }
});

test("deployment config supports the persistent mode and optional PVC size", () => {
  const config = cloneFixture("aws-self-hosted-minimal");
  config.clickhouse = {
    persistence: { enabled: true, size: "250Gi" },
    cache: { size: "80Gi" },
  };

  const result = DeploymentConfigSchema.safeParse(config);
  assert.ok(result.success);
  assert.deepEqual(result.data.clickhouse?.persistence, {
    enabled: true,
    size: "250Gi",
  });
  assert.deepEqual(result.data.clickhouse?.cache, { size: "80Gi" });
});

test("legacy config migration preserves PVC size and removes retired retention", () => {
  const legacy = cloneFixture("aws-self-hosted-minimal") as any;
  delete legacy.storage.paths.clickhouse;
  legacy.features.observability.clickstack.telemetryRetentionDays = 14;
  legacy.features.observability.clickstack.clickHouseStorageSize = "275Gi";
  legacy.clickhouse = {
    persistence: { enabled: true },
    decisionLogs: { retentionDays: 45 },
  };

  migrateStorageConfig(legacy);
  migrateLegacyClickHouseConfig(legacy);
  const migrated = DeploymentConfigSchema.parse(legacy);

  assert.equal(migrated.storage?.paths?.clickhouse, "clickhouse");
  assert.deepEqual(migrated.clickhouse?.persistence, {
    enabled: true,
    size: "275Gi",
  });
  assert.deepEqual(migrated.clickhouse?.cache, { size: "275Gi" });
  assert.deepEqual(migrated.features.observability?.clickstack, {
    enabled: true,
  });
  assert.equal((migrated.clickhouse as any)?.decisionLogs, undefined);
});

test("generated Helm values are valid against the chart schema for every config", () => {
  for (const { name, config } of matrix) {
    const values = buildHelmValues(config);
    const result = validateHelmValues(values);
    assert.ok(
      result.valid,
      `${name}: generated values failed schema validation:\n${result.errors
        .map((e) => `  - ${e}`)
        .join("\n")}`,
    );
  }
});

test("generated values are valid both with and without TLS", () => {
  for (const { name, config } of matrix) {
    for (const tlsEnabled of [true, false]) {
      const values = buildHelmValues(config, { tlsEnabled });
      const result = validateHelmValues(values);
      assert.ok(
        result.valid,
        `${name} (tls=${tlsEnabled}): ${result.errors.join("; ")}`,
      );
    }
  }
});

test("ClickStack is the default in-cluster observability backend", () => {
  const config = cloneFixture("aws-self-hosted-minimal");
  const values = buildHelmValues(config) as Record<string, any>;

  assert.equal(values.global.clickstack.enabled, true);
  assert.equal(typeof values.global.supabase.anonKey, "string");
  assert.equal(typeof values.global.supabase.serviceKey, "string");
  assert.ok(values.global.supabase.anonKey.length > 0);
  assert.ok(values.global.supabase.serviceKey.length > 0);
  assert.equal(values.decisionLogs, undefined);
  assert.equal(values.global.clickstack.clickhouse, undefined);
  // global.clickstack.enabled is the single switch; the subchart block carries
  // no enabled mirror.
  assert.equal(values.clickstack.enabled, undefined);
  assert.equal(values.clickhouse.persistence.enabled, true);
  assert.equal(values.clickhouse.persistence.size, "100Gi");
  assert.equal(values.clickhouse.persistence.keepFreeSpaceBytes, 21474836480);
  assert.equal(values.rulebricks.hps.keda.inFlightPrometheus, undefined);
  assert.deepEqual(values.clickhouse.cache, {
    storageClass: "gp3",
    size: "100Gi",
  });
  assert.deepEqual(values.clickhouse.temp, { sizeLimit: "20Gi" });
  assert.equal(values.rulebricks.app.clickhouse.username, "rulebricks");
  assert.equal(
    values.vector.customConfig.sinks.decision_logs_clickhouse.auth.user,
    "rulebricks",
  );
  assert.equal(values.clickstack.clickhouse.username, "rulebricks");
  assert.equal(values.clickstack.clickhouse.createSchema, false);
  assert.equal(values.clickhouse.decisionLogs, undefined);
  assert.equal(values.global.storage.paths.clickhouse, "clickhouse");
  assert.deepEqual(values.clickhouse.resources, {
    requests: { cpu: "1000m", memory: "4Gi" },
    limits: { cpu: "4", memory: "12Gi" },
  });
  assert.equal(values.clickhouse.queryLimits.readOverflowMode, undefined);
  assert.equal(values.clickstack.clickhouse.retentionDays, undefined);
  assert.equal(values.clickstack.clickhouse.ttl, undefined);
  assert.equal(values.clickstack.clickhouse.decisionLogs, undefined);
  assert.deepEqual(values.clickstack.hyperdx.resources, {
    requests: { cpu: "250m", memory: "512Mi" },
    limits: { cpu: "1000m", memory: "1Gi" },
  });
  assert.equal(values.clickstack.collector.memoryLimitMiB, 1600);
  assert.deepEqual(values.clickstack.collector.gateway.resources, {
    requests: { cpu: "250m", memory: "1Gi" },
    limits: { cpu: "2000m", memory: "3Gi" },
  });
  assert.deepEqual(values.clickstack.collector.agent.resources, {
    requests: { cpu: "100m", memory: "256Mi" },
    limits: { cpu: "500m", memory: "512Mi" },
  });
  assert.deepEqual(values.clickstack.ferretdb.persistence, {
    enabled: true,
    size: "10Gi",
    storageClassName: "gp3",
  });
  assert.deepEqual(values.clickstack.ferretdb.resources.ferretdb, {
    requests: { cpu: "100m", memory: "256Mi" },
    limits: { cpu: "500m", memory: "512Mi" },
  });
  assert.deepEqual(values.clickstack.ferretdb.resources.postgres, {
    requests: { cpu: "250m", memory: "512Mi" },
    limits: { cpu: "1000m", memory: "1Gi" },
  });
  assert.equal(values["vector-agent"].enabled, false);
  // Persistent mode writes the direct decision_logs table alongside the
  // durable object-storage export.
  const chSink = values.vector.customConfig.sinks.decision_logs_clickhouse;
  assert.ok(chSink, "expected the persistent decision_logs ClickHouse sink");
  assert.equal(chSink.type, "clickhouse");
  assert.equal(chSink.table, "decision_logs");
  assert.equal(chSink.database, "rulebricks");
  assert.equal(DECISION_LOG_CLICKHOUSE_SINK.bufferMaxSize, 64 * 1024 ** 2);
  assert.equal(
    chSink.buffer.max_size,
    DECISION_LOG_CLICKHOUSE_SINK.bufferMaxSize,
  );
  assert.deepEqual(chSink.acknowledgements, { enabled: true });
  assert.equal(chSink.buffer.type, "memory");
  assert.equal(chSink.buffer.when_full, "block");
  assert.equal(values.vector.customConfig.sources.kafka.auto_offset_reset, "earliest");
  assert.ok(values.vector.customConfig.sinks.decision_logs);
  assert.equal(
    values.vector.env.some((entry: { name?: string }) => entry.name === "CLICKHOUSE_PASSWORD"),
    true,
  );
  assert.equal(values.global.tracing, undefined);
  assert.equal(values.traefik.tracing.sampleRate, 1);
  assert.equal(values.traefik.tracing.otlp.enabled, true);

  const remoteWrite =
    values["kube-prometheus-stack"].prometheus.prometheusSpec.remoteWrite;
  assert.deepEqual(remoteWrite, []);
});

test("manual in-flight Prometheus opt-in survives value regeneration", () => {
  const config = cloneFixture("aws-self-hosted-minimal");
  const existing = buildHelmValues(config) as Record<string, any>;
  existing.rulebricks.hps.keda.inFlightPrometheus = {
    enabled: true,
    serverAddress: "http://prometheus.monitoring.svc:9090",
    threshold: "1",
  };

  const values = buildDeployValues(existing, config) as Record<string, any>;
  assert.deepEqual(
    values.rulebricks.hps.keda.inFlightPrometheus,
    existing.rulebricks.hps.keda.inFlightPrometheus,
  );
});

test("Traefik regeneration drops the ignored legacy Service type and preserves spec overrides", () => {
  const config = cloneFixture("aws-self-hosted-minimal");
  const generated = buildHelmValues(config) as Record<string, any>;
  assert.deepEqual(generated.traefik.service.spec, { type: "LoadBalancer" });

  const existing = {
    traefik: {
      service: { type: "NodePort", annotations: { "example.com/foo": "bar" } },
    },
  };
  const migrated = buildDeployValues(existing, config) as Record<string, any>;
  assert.deepEqual(migrated.traefik.service, {
    spec: { type: "LoadBalancer" },
    annotations: { "example.com/foo": "bar" },
  });
  assert.equal(existing.traefik.service.type, "NodePort");

  migrated.traefik.service.spec.type = "NodePort";
  const regenerated = buildDeployValues(migrated, config) as Record<string, any>;
  assert.deepEqual(regenerated.traefik.service, migrated.traefik.service);
});

test("DNS resume toggles Traefik TLS in the installed layout", () => {
  const tls = { enabled: false, options: "custom@file" };
  const old = { traefik: { ports: { websecure: { tls } } } };
  assert.deepEqual(updateTraefikTls(old, true), {
    traefik: { ports: { websecure: { tls: { ...tls, enabled: true } } } },
  });
  const mixed = {
    traefik: {
      ports: { websecure: { tls, http: { tls: { enabled: false } } } },
      service: { type: "LoadBalancer", spec: { type: "NodePort" } },
    },
  };
  const current = updateTraefikTls(mixed, true);
  assert.deepEqual(current, {
    traefik: {
      ports: { websecure: { http: { tls: { ...tls, enabled: true } } } },
      service: { spec: { type: "NodePort" } },
    },
  });
  assert.equal(tls.enabled, false);
  assert.deepEqual(updateTraefikTls(current, true), current);
});

test("an older Traefik entrypoint retains custom TLS options across regeneration", () => {
  const config = cloneFixture("aws-self-hosted-minimal");
  const websecure = {
    tls: { enabled: false, options: "custom@file", certResolver: "legacy" },
    http: { tls: { certResolver: "active" } },
  };
  const saved = { traefik: { ports: { websecure } } };
  const updated = buildDeployValues(saved, config, { tlsEnabled: true });
  const ports = (updated.traefik as Record<string, any>).ports;
  assert.equal("tls" in ports.websecure, false);
  assert.deepEqual(ports.websecure.http.tls, {
    enabled: true, options: "custom@file", certResolver: "active",
  });
  assert.equal(websecure.tls.enabled, false);
  assert.deepEqual(buildDeployValues(updated, config, { tlsEnabled: true }), updated);
});

test("a legacy ClickHouse cache override never resizes the data PVC", () => {
  const config = cloneFixture("aws-self-hosted-minimal");
  config.clickhouse = { cache: { size: "250Gi" } };

  const values = buildHelmValues(config) as Record<string, any>;

  assert.equal(values.clickhouse.persistence.size, "100Gi");
  assert.equal(values.clickhouse.cache.size, "250Gi");
});

test("ClickHouse data size stays independent of the legacy cache size", () => {
  const config = cloneFixture("aws-self-hosted-minimal");
  config.features.observability = {
    clickstack: {
      enabled: true,
    },
  };
  config.clickhouse = {
    persistence: { size: "250Gi" },
    cache: { size: "75Gi" },
  };

  const values = buildHelmValues(config) as Record<string, any>;

  assert.equal(values.clickstack.clickhouse.retentionDays, undefined);
  assert.equal(values.clickstack.clickhouse.ttl, undefined);
  assert.equal(values.clickstack.clickhouse.decisionLogs, undefined);
  assert.equal(values.global.clickstack.clickhouse, undefined);
  assert.equal(values.clickhouse.decisionLogs, undefined);
  assert.equal(values.clickhouse.persistence.size, "250Gi");
  assert.equal(values.clickhouse.cache.size, "75Gi");
  assert.equal(values.clickstack.ferretdb.persistence.size, "10Gi");
});

test("ClickStack keeps stateless ClickHouse configurations incompatible", () => {
  const config = cloneFixture("aws-self-hosted-minimal");
  config.clickhouse = {
    persistence: { enabled: false, size: "150Gi" },
  };

  const values = buildHelmValues(config) as Record<string, any>;
  assert.equal(values.global.clickstack.enabled, true);
  assert.equal(values.clickhouse.persistence.enabled, true);
  assert.equal(values.clickhouse.persistence.size, "150Gi");
  assert.ok(values.vector.customConfig.sinks.decision_logs_clickhouse);
});

test("native ClickHouse objects use a prefix separate from raw archives", () => {
  const config = cloneFixture("aws-self-hosted-minimal");
  config.storage!.paths = {
    decisionLogs: "raw-decisions",
    clickhouse: "native-clickhouse",
    dbBackups: "postgres-backups",
  };

  const values = buildHelmValues(config) as Record<string, any>;
  assert.equal(
    values.vector.customConfig.sinks.decision_logs.key_prefix,
    "raw-decisions/year=%Y/month=%m/day=%d/hour=%H/",
  );
  assert.equal(
    values.global.storage.paths.clickhouse,
    "native-clickhouse",
  );
  assert.equal(
    configToWizardState(config).storageClickHousePath,
    "native-clickhouse",
  );
});

test("provided certificates keep TLS on with zero in-chart issuance", () => {
  const config = cloneFixture("azure-tls-provided");
  const values = buildHelmValues(config, { tlsEnabled: true }) as Record<
    string,
    any
  >;

  assert.equal(values.global.tlsEnabled, true);
  assert.equal(values.global.tlsCertificatesProvided, true);
  // No Let's Encrypt machinery: the TLS secrets are operator-provided.
  assert.equal(values["cert-manager"].enabled, false);
  assert.equal(values.clusterIssuer.enabled, false);
  // Traefik still terminates TLS exactly as in auto mode.
  assert.equal(values.traefik.ports.websecure.http.tls.enabled, true);
  // Private corporate CA: the root bundle rides into the values so the chart
  // distributes it to in-cluster callers of the public endpoints.
  assert.match(values.global.tlsPrivateCaBundle, /BEGIN CERTIFICATE/);
});

test("an external issuer replaces Let's Encrypt without installing cert-manager", () => {
  const config = cloneFixture("azure-tls-external-issuer");
  const values = buildHelmValues(config, { tlsEnabled: true }) as Record<
    string,
    any
  >;

  assert.equal(values.global.tlsEnabled, true);
  assert.equal(values.global.tlsCertificatesProvided, false);
  assert.deepEqual(values.global.tlsIssuerRef, {
    name: "corp-venafi",
    kind: "VenafiClusterIssuer",
    group: "jetstack.io",
  });
  // The cluster's own cert-manager installation owns the CRDs - the chart
  // must not run a second controller or its Let's Encrypt issuer.
  assert.equal(values["cert-manager"].enabled, false);
  assert.equal(values.clusterIssuer.enabled, false);
  assert.equal(values.traefik.ports.websecure.http.tls.enabled, true);
  // Publicly-trusted CA: no trust bundle needed.
  assert.equal(values.global.tlsPrivateCaBundle, undefined);
});

test("metrics export coexists with built-in ClickStack observability", () => {
  const config = cloneFixture("azure-clickstack-with-metrics-export");
  const values = buildHelmValues(config) as Record<string, any>;

  // Built-in stack stays fully on...
  assert.equal(values.global.clickstack.enabled, true);
  assert.ok(values.vector.customConfig.sinks.decision_logs_clickhouse);

  // ...while Prometheus additionally remote-writes to the customer's backend.
  const prometheus = values["kube-prometheus-stack"].prometheus;
  const remoteWrite = prometheus.prometheusSpec.remoteWrite;
  assert.equal(remoteWrite.length, 1);
  assert.match(remoteWrite[0].url, /metrics\.ingest\.monitor\.azure\.com/);
  // Workload identity uses the Azure SDK credential (tenant only); the client
  // ID rides in via the prometheus SA annotation and pod label.
  assert.deepEqual(remoteWrite[0].azureAd.sdk, {
    tenantId: "22222222-2222-2222-2222-222222222222",
  });
  assert.equal(
    prometheus.serviceAccount.annotations["azure.workload.identity/client-id"],
    "33333333-3333-3333-3333-333333333333",
  );
  assert.equal(
    prometheus.prometheusSpec.podMetadata.labels["azure.workload.identity/use"],
    "true",
  );
});

test("ClickHouse keeps object-store identity wiring for every cloud", () => {
  const aws = buildHelmValues(
    cloneFixture("aws-self-hosted-minimal"),
  ) as Record<string, any>;
  assert.deepEqual(aws.clickhouse.serviceAccount.annotations, {});
  assert.equal(
    aws.global.storage.s3.iamRoleArn,
    "arn:aws:iam::123456789012:role/rulebricks-cluster-data-access",
  );

  const gcp = buildHelmValues(
    cloneFixture("gcp-self-hosted"),
  ) as Record<string, any>;
  assert.equal(
    gcp.clickhouse.serviceAccount.annotations[
      "iam.gke.io/gcp-service-account"
    ],
    "rulebricks@my-project.iam.gserviceaccount.com",
  );

  const azure = buildHelmValues(
    cloneFixture("azure-workload-identity"),
  ) as Record<string, any>;
  assert.equal(
    azure.clickhouse.serviceAccount.annotations[
      "azure.workload.identity/client-id"
    ],
    "11111111-1111-1111-1111-111111111111",
  );
  assert.equal(
    azure.clickhouse.podLabels["azure.workload.identity/use"],
    "true",
  );
});

test("Azure connection-string storage is shared by Vector and ClickHouse", () => {
  const values = buildHelmValues(
    cloneFixture("azure-storage-secret"),
  ) as Record<string, any>;

  assert.equal(values.global.storage.azure.authMode, "connection-string");
  assert.deepEqual(values.global.storage.azure.connectionStringSecretRef, {
    name: "azure-storage",
    key: "connection-string",
  });
  assert.deepEqual(values.clickhouse.serviceAccount.annotations, {});
  assert.equal(values.clickhouse.podLabels, undefined);

  const vectorConnection = values.vector.env.find(
    (entry: { name?: string }) =>
      entry.name === "AZURE_STORAGE_CONNECTION_STRING",
  );
  assert.deepEqual(vectorConnection?.valueFrom.secretKeyRef, {
    name: "azure-storage",
    key: "connection-string",
  });
});

test("Azure auto-DNS wires workload identity through the external-dns block", () => {
  const config = cloneFixture("azure-external-postgres");
  config.dns = { provider: "azure", autoManage: true };

  const values = buildHelmValues(config, {
    tlsEnabled: true,
    externalDnsAzureClientId: "11111111-2222-3333-4444-555555555555",
  }) as Record<string, any>;

  const extDns = values["external-dns"];
  assert.equal(extDns.enabled, true);
  assert.equal(extDns.provider.name, "azure");
  // Fixed SA name: the federated credential the CLI creates targets it.
  assert.equal(extDns.serviceAccount.name, "external-dns");
  assert.equal(
    extDns.serviceAccount.annotations["azure.workload.identity/client-id"],
    "11111111-2222-3333-4444-555555555555",
  );
  assert.equal(extDns.podLabels["azure.workload.identity/use"], "true");
  // azure.json comes from the Secret deploy applies (applyExternalDnsAzureConfig).
  assert.equal(
    extDns.extraVolumes[0].secret.secretName,
    "external-dns-azure-config",
  );
  assert.equal(extDns.extraVolumeMounts[0].mountPath, "/etc/kubernetes");

  assert.equal(validateHelmValues(values).valid, true);
});

test("Azure webhook selectors include AKS Admission Enforcer exclusions", () => {
  const config = cloneFixture("azure-workload-identity");
  const values = buildHelmValues(config, {
    tlsEnabled: false,
  }) as Record<string, any>;
  const aksExpressions = [
    {
      key: "control-plane",
      operator: "NotIn",
      values: ["true"],
    },
    {
      key: "kubernetes.azure.com/managedby",
      operator: "NotIn",
      values: ["aks"],
    },
  ];

  assert.deepEqual(
    values["cert-manager"].webhook.mutatingWebhookConfiguration
      .namespaceSelector.matchExpressions,
    aksExpressions,
  );
  assert.deepEqual(
    values["cert-manager"].webhook.validatingWebhookConfiguration
      .namespaceSelector.matchExpressions.slice(1),
    aksExpressions,
  );
  assert.deepEqual(
    values["kube-prometheus-stack"].prometheusOperator.admissionWebhooks
      .namespaceSelector.matchExpressions,
    aksExpressions,
  );
});

test("AWS auto-DNS pins the external-dns ServiceAccount name without Azure extras", () => {
  const config = cloneFixture("aws-self-hosted-minimal");
  config.dns = { provider: "route53", autoManage: true };

  const values = buildHelmValues(config, {
    tlsEnabled: true,
  }) as Record<string, any>;

  const extDns = values["external-dns"];
  assert.equal(extDns.enabled, true);
  assert.equal(extDns.provider.name, "aws");
  // Pod Identity association targets this fixed name; credentials are
  // injected by EKS, so no annotations/volumes are needed.
  assert.deepEqual(extDns.serviceAccount, { name: "external-dns" });
  assert.equal(extDns.podLabels, undefined);
  assert.equal(extDns.extraVolumes, undefined);
});

test("buildHelmValues rejects self-hosted Supabase without a JWT secret early", () => {
  const config = cloneFixture("aws-self-hosted-minimal");
  delete config.database.supabaseJwtSecret;

  assert.throws(
    () => buildHelmValues(config),
    /Self-hosted Supabase is missing a JWT secret/,
  );
});

test("configure wizard backfills missing self-hosted Supabase JWT secret", () => {
  const config = cloneFixture("aws-self-hosted-minimal");
  delete config.database.supabaseJwtSecret;

  const state = configToWizardState(config);

  assert.equal(typeof state.supabaseJwtSecret, "string");
  assert.ok(state.supabaseJwtSecret.length >= 32);
  assert.equal(
    collectConfigIssues({ ...state, name: "configure-test" }).some((issue) =>
      issue.includes("JWT secret"),
    ),
    false,
  );
});

test("configure wizard hydrates ClickHouse persistence and cache size", () => {
  const config = cloneFixture("aws-tracing-elastic");
  config.clickhouse = {
    persistence: { enabled: true, size: "240Gi" },
    cache: { size: "90Gi" },
  };

  const state = configToWizardState(config);

  assert.equal(state.clickHousePersistenceEnabled, true);
  assert.equal(state.clickHouseMetadataStorageSize, "240Gi");
  assert.equal(state.clickHouseStorageSize, "90Gi");
});

test("saved Azure SMTP configs accept GUIDs without UUID version or variant bits", () => {
  const config = cloneFixture("aws-self-hosted-minimal");
  config.smtp.azure = {
    communicationServiceId:
      "/subscriptions/sub/resourceGroups/rg/providers/Microsoft.Communication/communicationServices/mail",
    entraApplicationId: "11111111-1111-1111-1111-111111111111",
    tenantId: "22222222-2222-2222-2222-222222222222",
  };
  assert.deepEqual(
    DeploymentConfigSchema.parse(config).smtp.azure,
    config.smtp.azure,
  );

  config.smtp.azure.entraApplicationId = "invalid";
  assert.equal(DeploymentConfigSchema.safeParse(config).success, false);
});

test("deployment schema normalizes mutually exclusive SMTP and disabled SSO", () => {
  const config = cloneFixture("aws-all-features");
  config.smtp.azure = {
    communicationServiceId:
      "/subscriptions/sub/resourceGroups/rg/providers/Microsoft.Communication/communicationServices/mail",
    entraApplicationId: "stale-invalid-app-id",
  };
  config.smtp.acsApi = {
    connectionString:
      "endpoint=https://example.communication.azure.com/;accesskey=dGVzdA==",
  };
  config.features.sso = {
    enabled: false,
    provider: "okta",
    url: "stale-invalid-url",
    clientId: "stale-client",
    clientSecret: "stale-secret",
  };

  const parsed = DeploymentConfigSchema.parse(config);
  assert.ok(parsed.smtp.acsApi);
  assert.equal(parsed.smtp.azure, undefined);
  assert.equal(parsed.smtp.user, "");
  assert.equal(parsed.smtp.pass, "");
  assert.deepEqual(parsed.features.sso, { enabled: false });
});

test("configure import treats relay and disabled SSO switches as authoritative", () => {
  const relayConfig = cloneFixture("azure-acs-api-email");

  const absentRelay = applyHelmValuesToConfig(relayConfig, {
    global: {
      smtp: {
        host: "smtp.sendgrid.net",
        port: 587,
        user: "apikey",
        pass: "sendgrid-secret",
        from: "no-reply@example.com",
        fromName: "Rulebricks",
      },
    },
  });
  assert.equal(absentRelay.smtp.acsApi, undefined);
  assert.equal(absentRelay.smtp.user, "apikey");

  const disabledRelay = applyHelmValuesToConfig(relayConfig, {
    smtpRelay: { enabled: false },
  });
  assert.equal(disabledRelay.smtp.acsApi, undefined);

  const ssoConfig = cloneFixture("aws-all-features");
  const disabledSso = applyHelmValuesToConfig(ssoConfig, {
    global: {
      sso: {
        enabled: false,
        provider: "okta",
        url: "https://stale.okta.example",
        clientId: "stale-client",
        clientSecret: "stale-secret",
      },
    },
  });
  assert.deepEqual(disabledSso.features.sso, { enabled: false });

  const changedProvider = applyHelmValuesToConfig(ssoConfig, {
    global: { sso: { enabled: true, provider: "keycloak" } },
  });
  assert.deepEqual(changedProvider.features.sso, {
    enabled: true,
    provider: "keycloak",
    url: undefined,
    clientId: undefined,
    clientSecret: undefined,
  });

  const redactedSameProvider = applyHelmValuesToConfig(ssoConfig, {
    global: { sso: { enabled: true, provider: "okta" } },
  });
  assert.equal(
    redactedSameProvider.features.sso.clientSecret,
    ssoConfig.features.sso.clientSecret,
  );
});

test("disabled SSO clears profile defaults and cannot re-enable the wizard", () => {
  const config = cloneFixture("aws-all-features");
  config.features.sso = { enabled: false };

  const extracted = extractProfileFromConfig(config);
  assert.equal(extracted.ssoEnabled, false);
  assert.equal(extracted.ssoProvider, undefined);
  assert.equal(extracted.ssoClientSecret, undefined);

  const normalized = normalizeProfileConfig({
    ssoEnabled: false,
    ssoProvider: "okta",
    ssoUrl: "https://stale.okta.example",
    ssoClientId: "stale-client",
    ssoClientSecret: "stale-secret",
  });
  assert.deepEqual(normalized, { ssoEnabled: false });

  const initial = getInitialState({
    ssoEnabled: false,
    ssoProvider: "okta",
    ssoUrl: "https://stale.okta.example",
    ssoClientId: "stale-client",
    ssoClientSecret: "stale-secret",
  });
  assert.equal(initial.ssoEnabled, false);
  assert.equal(initial.ssoProvider, null);
  assert.equal(initial.ssoUrl, "");
  assert.equal(initial.ssoClientId, "");
  assert.equal(initial.ssoClientSecret, "");
});

test("configure ignores retired retention values and hydrates persistence", () => {
  const config = cloneFixture("aws-tracing-elastic");
  const hydrated = applyHelmValuesToConfig(config, {
    global: { clickstack: { enabled: false } },
    clickstack: { clickhouse: { retentionDays: 12 } },
    clickhouse: {
      persistence: { enabled: true, size: "300Gi" },
      cache: { size: "85Gi" },
      decisionLogs: { retentionDays: 90 },
    },
  });

  assert.deepEqual(hydrated.features.observability?.clickstack, {
    enabled: false,
  });
  assert.deepEqual(hydrated.clickhouse?.persistence, {
    enabled: true,
    size: "300Gi",
  });
  assert.deepEqual(hydrated.clickhouse?.cache, { size: "85Gi" });
  assert.equal((hydrated.clickhouse as any)?.decisionLogs, undefined);

  const builtIn = cloneFixture("aws-self-hosted-minimal");
  const builtInHydrated = applyHelmValuesToConfig(builtIn, {
    global: { clickstack: { enabled: true } },
    clickhouse: {
      persistence: { enabled: true, size: "350Gi" },
      cache: { size: "95Gi" },
    },
  });
  assert.deepEqual(builtInHydrated.clickhouse?.persistence, {
    size: "350Gi",
  });
  assert.deepEqual(builtInHydrated.clickhouse?.cache, { size: "95Gi" });
});

test("self-hosted Supabase keys derive from the configured JWT secret", () => {
  const config = cloneFixture("aws-self-hosted-minimal");
  config.database.supabaseJwtSecret = "test-jwt-secret-used-for-derived-keys";

  const values = buildHelmValues(config) as Record<string, any>;

  assert.equal(
    values.global.supabase.anonKey,
    signSupabaseJwt("anon", config.database.supabaseJwtSecret),
  );
  assert.equal(
    values.global.supabase.serviceKey,
    signSupabaseJwt("service_role", config.database.supabaseJwtSecret),
  );
  assert.equal(
    values.supabase.secret.jwt.secret,
    config.database.supabaseJwtSecret,
  );
});

test("wizard orders storage before observability and skips feature config for built-in observability alone", () => {
  const state = {
    databaseType: "self-hosted",
    ssoEnabled: false,
    clickStackEnabled: true,
    metricsExportEnabled: false,
    tracingEnabled: false,
    appLogsEnabled: false,
    valkeyAdminEnabled: false,
    loggingSink: "console",
    customEmailsEnabled: false,
  };

  const steps = getActiveWizardSteps(state, "create");

  assert.deepEqual(
    steps.slice(
      steps.indexOf("external-services"),
      steps.indexOf("version"),
    ),
    [
      "external-services",
      "secrets",
      "storage",
      "observability",
      "features",
      // Certificates always follow the feature toggles so the required
      // hostname set is final by the time certs are collected.
      "tls",
    ],
  );
  assert.equal(steps.includes("feature-config"), false);
});

test("wizard includes feature config for BYO observability signals", () => {
  const steps = getActiveWizardSteps(
    {
      databaseType: "self-hosted",
      ssoEnabled: false,
      clickStackEnabled: false,
      metricsExportEnabled: true,
      tracingEnabled: true,
      appLogsEnabled: false,
      valkeyAdminEnabled: false,
      loggingSink: "console",
      customEmailsEnabled: false,
    },
    "create",
  );

  assert.ok(steps.indexOf("storage") < steps.indexOf("observability"));
  assert.ok(steps.indexOf("observability") < steps.indexOf("features"));
  assert.ok(steps.includes("feature-config"));
});

test("wizard includes feature config for Valkey Admin options", () => {
  const steps = getActiveWizardSteps(
    {
      databaseType: "self-hosted",
      ssoEnabled: false,
      clickStackEnabled: true,
      metricsExportEnabled: false,
      tracingEnabled: false,
      appLogsEnabled: false,
      valkeyAdminEnabled: true,
      loggingSink: "console",
      customEmailsEnabled: false,
    },
    "create",
  );

  assert.ok(steps.includes("feature-config"));
});

test("Valkey Admin ingress emits public hostname and BasicAuth users", () => {
  const config = cloneFixture("aws-self-hosted-minimal");
  config.features.cache = {
    valkeyAdmin: {
      enabled: true,
      exposure: "ingress",
      basicAuthUsers: ["admin:$2a$10$abcdefghijklmnopqrstuv"],
      allowedIPs: ["203.0.113.0/24"],
    },
    redisExporter: { enabled: true },
    kafkaExporter: { enabled: true },
  };

  const values = buildHelmValues(config) as Record<string, any>;
  const valkeyAdmin = values.rulebricks.cache.valkeyAdmin;

  assert.equal(valkeyAdmin.enabled, true);
  assert.equal(valkeyAdmin.exposure, "ingress");
  assert.equal(valkeyAdmin.ingress.enabled, true);
  assert.equal(valkeyAdmin.ingress.hostname, "valkey.rb.example.com");
  assert.deepEqual(valkeyAdmin.ingress.basicAuth.users, [
    "admin:$2a$10$abcdefghijklmnopqrstuv",
  ]);
  assert.deepEqual(valkeyAdmin.ingress.allowedIPs, ["203.0.113.0/24"]);
});

test("ClickHouse keeps recent logs and their indexes on the size-bounded PVC", (t) => {
  const candidates = [
    process.env.RULEBRICKS_CHART_DIR,
    path.resolve(process.cwd(), "../private/helm"),
    path.resolve(process.cwd(), "../helm"),
  ].filter(Boolean) as string[];
  const chartDir = candidates.find((candidate) =>
    fs.existsSync(path.join(candidate, "templates", "_defaults.tpl")),
  );

  if (!chartDir) {
    t.skip("Helm chart templates not available in this checkout");
    return;
  }

  const defaults = fs.readFileSync(
    path.join(chartDir, "templates", "_defaults.tpl"),
    "utf8",
  );
  const resetJob = fs.readFileSync(
    path.join(chartDir, "templates", "clickhouse-reset-job.yaml"),
    "utf8",
  );
  const clickhouseConfig = fs.readFileSync(
    path.join(chartDir, "templates", "clickhouse-config.yaml"),
    "utf8",
  );
  const clickhouseWorkload = fs.readFileSync(
    path.join(chartDir, "templates", "clickhouse-workload.yaml"),
    "utf8",
  );
  const bootstrapJob = fs.readFileSync(
    path.join(chartDir, "templates", "clickhouse-view-job.yaml"),
    "utf8",
  );

  assert.match(defaults, /rulebricks\.decision_logs_archive/);
  // Persistent mode creates the app's query surface directly as a MergeTree
  // table. Stateless mode may render the same name as an archive-backed view,
  // but there is no second recent/hot table or UNION query surface.
  assert.match(defaults, /CREATE TABLE IF NOT EXISTS rulebricks\.decision_logs/);
  assert.doesNotMatch(defaults, /decision_logs_recent/);
  assert.match(defaults, /PARTITION BY toYYYYMMDD\(timestamp\)/);
  assert.doesNotMatch(defaults, /storage_policy\s*=\s*'object_storage'/);
  assert.doesNotMatch(defaults, /TTL toDateTime\(timestamp\)/);
  assert.match(defaults, /min_free_disk_ratio_to_perform_insert\s*=\s*0\.2/);
  // Correlation columns are part of the single table and normalized by Vector.
  assert.match(defaults, /path_trace Nullable\(String\)/);
  assert.match(defaults, /\.path_trace = to_string\(\.path_trace\) \?\? null/);
  // log_id is the deterministic ORDER BY tiebreaker.
  assert.match(defaults, /log_id Nullable\(String\)/);
  assert.match(defaults, /\.log_id = to_string\(\.log_id\) \?\? uuid_v4\(\)/);
  assert.doesNotMatch(defaults, /decision_logs_parquet_/);
  assert.doesNotMatch(defaults, /<format>Parquet<\/format>/);
  assert.doesNotMatch(defaults, /minOrNull\(toUInt32\(partition\)\)/);
  assert.match(resetJob, /"helm\.sh\/hook": pre-upgrade/);
  assert.match(resetJob, /EXPECTED_GENERATION/);
  assert.match(resetJob, /DROP DATABASE IF EXISTS rulebricks/);
  assert.match(resetJob, /clickhouse_compatibility/);
  assert.match(clickhouseConfig, /<level>information<\/level>/);
  assert.match(clickhouseConfig, /<size>100M<\/size>/);
  assert.match(clickhouseConfig, /<count>3<\/count>/);
  assert.match(
    clickhouseWorkload,
    /- name: logs\s+emptyDir:\s+sizeLimit: 1Gi/,
  );
  assert.match(
    bootstrapJob,
    /- name: ENABLE_PROMQL\s+[\s\S]*?value: "false"/,
  );
});

test("BYO observability opt-out disables ClickStack and keeps export paths", () => {
  const config = cloneFixture("aws-tracing-elastic");
  const values = buildHelmValues(config) as Record<string, any>;

  assert.equal(values.global.clickstack.enabled, false);
  assert.equal(values.global.clickstack.clickhouse, undefined);
  assert.equal(values.clickstack.enabled, undefined);
  // BYO mode stays stateless and archive-only by default: no direct dual-write,
  // no ClickHouse credentials in Vector, decision logs served straight from
  // the object-storage archive view.
  assert.equal(values.clickhouse.persistence.enabled, false);
  assert.equal(values.clickhouse.cache, undefined);
  assert.equal(values.clickhouse.temp, undefined);
  assert.equal(values.vector.customConfig.sinks.decision_logs_clickhouse, undefined);
  assert.ok(values.vector.customConfig.sinks.decision_logs);
  assert.equal(
    values.vector.env.some((entry: { name?: string }) => entry.name === "CLICKHOUSE_PASSWORD"),
    false,
  );
  assert.equal(values.global.tracing.destination, "elastic");
  assert.deepEqual(
    values["kube-prometheus-stack"].prometheus.prometheusSpec.remoteWrite,
    [],
  );
});

test("BYO observability can explicitly keep persistent decision logs", () => {
  const config = cloneFixture("aws-tracing-elastic");
  config.clickhouse = {
    persistence: { enabled: true, size: "175Gi" },
  };

  const values = buildHelmValues(config) as Record<string, any>;

  assert.equal(values.global.clickstack.enabled, false);
  assert.equal(values.clickhouse.persistence.enabled, true);
  assert.equal(values.clickhouse.persistence.size, "175Gi");
  assert.equal(values.clickhouse.cache.size, "175Gi");
  assert.equal(values.clickhouse.decisionLogs, undefined);
  assert.equal(
    values.vector.customConfig.sinks.decision_logs_clickhouse.table,
    "decision_logs",
  );
  assert.equal(
    values.vector.customConfig.sinks.decision_logs_clickhouse.auth.user,
    "rulebricks",
  );
  assert.ok(values.vector.customConfig.sinks.decision_logs);
  assert.equal(
    values.vector.env.some(
      (entry: { name?: string }) => entry.name === "CLICKHOUSE_PASSWORD",
    ),
    true,
  );
});

test("upgrading the decision-log writer replaces its discard policy and keeps the Kafka group", () => {
  const config = cloneFixture("aws-tracing-elastic");
  config.clickhouse = { persistence: { enabled: true, size: "175Gi" } };
  const existing = buildHelmValues(config) as Record<string, any>;
  const source = existing.vector.customConfig.sources.kafka;
  source.auto_offset_reset = "latest";
  source.group_id = "existing-log-readers";
  const sink = existing.vector.customConfig.sinks.decision_logs_clickhouse;
  sink.acknowledgements = { enabled: false };
  sink.buffer = { type: "disk", max_size: 4 * 1024 ** 3, when_full: "drop_newest" };

  const values = buildDeployValues(existing, config) as Record<string, any>;
  const pipeline = values.vector.customConfig;
  assert.equal(pipeline.sources.kafka.group_id, "existing-log-readers");
  assert.equal(pipeline.sources.kafka.auto_offset_reset, "earliest");
  assert.deepEqual(pipeline.sinks.decision_logs_clickhouse.acknowledgements, { enabled: true });
  assert.deepEqual(pipeline.sinks.decision_logs_clickhouse.buffer, {
    type: "memory",
    max_size: 64 * 1024 ** 2,
    when_full: "block",
  });
});

test("persistent-to-stateless reconciliation removes only the owned ClickHouse sink", () => {
  const persistent = cloneFixture("aws-tracing-elastic");
  persistent.clickhouse = {
    persistence: { enabled: true, size: "175Gi" },
  };
  const existing = buildHelmValues(persistent) as Record<string, any>;
  existing.vector.customConfig.sinks.customer_sink = {
    type: "http",
    uri: "https://logs.customer.example",
  };

  const stateless = cloneFixture("aws-tracing-elastic");
  stateless.clickhouse = {
    persistence: { enabled: false, size: "175Gi" },
  };
  const values = buildDeployValues(existing, stateless) as Record<string, any>;

  assert.ok(values.vector.customConfig.sinks.decision_logs);
  assert.equal(
    values.vector.customConfig.sinks.decision_logs_clickhouse,
    undefined,
  );
  assert.deepEqual(values.vector.customConfig.sinks.customer_sink, {
    type: "http",
    uri: "https://logs.customer.example",
  });
  assert.equal(values.vector.customConfig.sinks.console, undefined);
});

interface KafkaTopicValues {
  name: string;
  partitions: number;
  replicas: number;
  config: Record<string, string>;
}

interface GeneratedKafkaValues {
  rulebricks: {
    hps: {
      workers: {
        solutionPartitions?: number;
        // Sizing (resources, keda min/max) is no longer emitted by the CLI; it
        // falls back to the chart defaults, so these are optional here.
        resources?: {
          requests: { cpu: string };
          limits: { cpu: string };
        };
        keda: { maxReplicaCount?: number; lagThreshold: number };
      };
    };
    app: { logging: { kafkaTopicPrefix?: string } };
  };
  kafka: {
    enabled: boolean;
    config: Record<string, string>;
    topics?: KafkaTopicValues[];
  };
  vector: {
    customConfig: {
      sources: {
        kafka: { librdkafka_options: Record<string, string> };
      };
    };
  };
}

function tierFixture(name: string): GeneratedKafkaValues {
  const entry = matrix.find((c) => c.name === name);
  assert.ok(entry, `missing matrix fixture ${name}`);
  return buildHelmValues(entry!.config) as unknown as GeneratedKafkaValues;
}

test("external MSK IAM topic-provisioning toggle maps to kafka.provisioning.enabled", () => {
  const entry = matrix.find((c) => c.name === "aws-external-kafka-msk");
  assert.ok(entry, "missing aws-external-kafka-msk fixture");

  // Default (provisionTopics unset): the chart provisions topics.
  const on = buildHelmValues(entry!.config) as unknown as {
    kafka: { provisioning?: { enabled?: boolean }; topics?: unknown[] };
  };
  assert.equal(on.kafka.provisioning?.enabled, true);

  // Locked-down: operator manages topics -> provisioning disabled, but the topic
  // list is still emitted (so it's documented; the Job just won't render).
  const cfg = JSON.parse(JSON.stringify(entry!.config));
  cfg.externalServices.kafka.external.provisionTopics = false;
  const off = buildHelmValues(cfg) as unknown as {
    kafka: { provisioning?: { enabled?: boolean }; topics?: unknown[] };
  };
  assert.equal(off.kafka.provisioning?.enabled, false);
  assert.equal(off.kafka.topics?.length, 3);
});

test("kafka-exporter defaults on wherever the chart can authenticate it", () => {
  // In-cluster: plaintext broker, exporter always works.
  const inCluster = buildHelmValues(
    cloneFixture("aws-self-hosted-minimal"),
  ) as Record<string, any>;
  assert.equal(inCluster.rulebricks.kafkaExporter.enabled, true);

  // External MSK IAM: opt-in - the exporter only supports IRSA, not the Pod
  // Identity associations the CLI creates (kafka_exporter#494).
  const msk = buildHelmValues(
    cloneFixture("aws-external-kafka-msk"),
  ) as Record<string, any>;
  assert.equal(msk.rulebricks.kafkaExporter.enabled, false);
  assert.equal(
    msk.rulebricks.kafkaExporter.brokers,
    "b-1.msk.example:9098,b-2.msk.example:9098",
  );

  // Explicit opt-in (IRSA users) is honored.
  const optIn = cloneFixture("aws-external-kafka-msk");
  optIn.features.cache = { kafkaExporter: { enabled: true } };
  const optInValues = buildHelmValues(optIn) as Record<string, any>;
  assert.equal(optInValues.rulebricks.kafkaExporter.enabled, true);

  // Static PLAIN/SCRAM with credentials: the chart inherits kafkaSasl into the
  // exporter, so it works out of the box.
  const staticSasl = buildHelmValues(
    cloneFixture("gcp-external-kafka"),
  ) as Record<string, any>;
  assert.equal(staticSasl.rulebricks.kafkaExporter.enabled, true);

  // Static mechanism without any credential to carry: stay opt-in.
  const noCreds = cloneFixture("gcp-external-kafka");
  (noCreds.externalServices!.kafka!.external!.sasl as any) = {
    mechanism: "plain",
  };
  const noCredsValues = buildHelmValues(noCreds) as Record<string, any>;
  assert.equal(noCredsValues.rulebricks.kafkaExporter.enabled, false);
});

test("MSK IAM config without a SASL region fails schema validation", () => {
  const cfg = cloneFixture("aws-external-kafka-msk");
  delete (cfg.externalServices!.kafka!.external!.sasl as any).region;
  const result = DeploymentConfigSchema.safeParse(cfg);
  assert.equal(result.success, false);
  assert.ok(
    result.error!.issues.some((issue) =>
      issue.path.join(".").endsWith("external.sasl.region"),
    ),
    JSON.stringify(result.error!.issues),
  );
});

test("in-cluster provisioning uses baseline partitions and the (empty) prefix", () => {
  // Tiers were removed: partition sizing is now a fixed baseline that mirrors
  // the chart defaults, identical across every in-cluster deployment.
  for (const fixtureName of [
    "aws-self-hosted-minimal",
    "gcp-self-hosted",
    "azure-workload-identity",
  ] as const) {
    const values = tierFixture(fixtureName);

    // In-cluster installs run UNPREFIXED; provisioning names must match.
    assert.equal(values.rulebricks.app.logging.kafkaTopicPrefix, "");
    assert.equal(values.kafka.enabled, true);

    const topics = values.kafka.topics!;
    const byName = Object.fromEntries(topics.map((t) => [t.name, t]));
    assert.deepEqual(
      Object.keys(byName).sort(),
      ["logs", "solution", "solution-response"],
      `${fixtureName}: topic names must be unprefixed`,
    );

    // Baseline partitions: the structural contract between provisioning,
    // workers.solutionPartitions, and the chart defaults.
    assert.equal(byName["solution"].partitions, 128);
    assert.equal(byName["solution-response"].partitions, 128);
    assert.equal(byName["logs"].partitions, 24);

    // Single in-cluster broker: every topic stays RF 1.
    assert.equal(byName["solution"].replicas, 1);
    assert.equal(byName["logs"].replicas, 1);

    // Payload envelope: 20 MiB items ride on 32 MiB execution topics, while
    // full request/response decision logs get a 64 MiB topic and broker cap.
    assert.equal(byName["solution"].config["max.message.bytes"], "33554432");
    assert.equal(
      byName["solution-response"].config["max.message.bytes"],
      "33554432",
    );
    assert.equal(byName["logs"].config["max.message.bytes"], "67108864");
    assert.equal(values.kafka.config["message.max.bytes"], "67108864");
    assert.equal(values.kafka.config["replica.fetch.max.bytes"], "134217728");
    assert.equal(
      values.kafka.config["replica.fetch.response.max.bytes"],
      "134217728",
    );

    const vectorKafka =
      values.vector.customConfig.sources.kafka.librdkafka_options;
    assert.deepEqual(vectorKafka, {
      "message.max.bytes": "67108864",
      "fetch.message.max.bytes": "1048576",
      "fetch.max.bytes": "134217728",
    });

    // MAX_WORKERS source must match the solution topic exactly.
    assert.equal(values.rulebricks.hps.workers.solutionPartitions, 128);

    // Sizing (worker replicas/resources, keda min/max) is no longer emitted;
    // it falls back to the chart defaults.
    assert.equal(values.rulebricks.hps.workers.resources, undefined);
    assert.equal(values.rulebricks.hps.workers.keda.maxReplicaCount, undefined);

    // Non-tier scale-out tuning is still emitted (aggressive early scale-out).
    assert.equal(values.rulebricks.hps.workers.keda.lagThreshold, 15);

    // num.partitions is decoupled from worker count (auto-create default only).
    assert.equal(
      values.kafka.config["num.partitions"],
      "12",
      `${fixtureName}: num.partitions must no longer track max workers`,
    );
  }
});

test("external MSK IAM populates topics for provisioning; other external Kafka stays customer-managed", () => {
  // AWS MSK IAM: the chart's kafka-topic-provision Job creates these on the
  // preconfigured provisioned broker through the proxy bridge, so they MUST be
  // populated. The 64 MiB logs profile intentionally excludes MSK Serverless.
  const msk = tierFixture("aws-external-kafka-msk");
  assert.equal(msk.kafka.enabled, false, "msk: kafka subchart off");
  assert.equal(
    msk.kafka.topics?.length ?? 0,
    3,
    "msk: topics populated so the provisioning Job can create them",
  );

  // GCP managed Kafka (no kafka-proxy bridge - a plain client reaches it
  // directly): topics remain customer-managed, so the CLI emits none.
  const gcp = tierFixture("gcp-external-kafka");
  assert.equal(gcp.kafka.enabled, false, "gcp: kafka subchart off");
  assert.equal(
    gcp.kafka.topics?.length ?? 0,
    0,
    "gcp: no managed topics for non-bridge external Kafka",
  );
});

test("invariant checker catches partition/worker and prefix drift", () => {
  const base = tierFixture("aws-self-hosted-minimal");

  // Healthy values pass.
  assert.deepEqual(validateValuesInvariants(base), []);

  // Workers above the partition ceiling.
  const tooManyWorkers = JSON.parse(JSON.stringify(base));
  tooManyWorkers.rulebricks.hps.workers.keda.maxReplicaCount =
    tooManyWorkers.rulebricks.hps.workers.solutionPartitions + 1;
  assert.ok(
    validateValuesInvariants(tooManyWorkers).some((e) =>
      e.includes("maxReplicaCount"),
    ),
  );

  // Prefixed provisioning names while the app runs unprefixed (the original
  // CLI/chart drift this guard exists for).
  const wrongPrefix = JSON.parse(JSON.stringify(base));
  for (const topic of wrongPrefix.kafka.topics) {
    topic.name = `com.rulebricks.${topic.name}`;
  }
  assert.ok(
    validateValuesInvariants(wrongPrefix).some((e) =>
      e.includes('must include "solution"'),
    ),
  );

  // Solution topic partitions diverging from solutionPartitions (MAX_WORKERS).
  const divergedPartitions = JSON.parse(JSON.stringify(base));
  divergedPartitions.kafka.topics[0].partitions += 8;
  assert.ok(
    validateValuesInvariants(divergedPartitions).some((e) =>
      e.includes("MAX_WORKERS"),
    ),
  );

  // Worker CPU request exceeding the limit is rejected (K8s would reject it).
  // The CLI no longer emits worker resources (chart defaults apply), but the
  // invariant must still catch a hand-edited values file that sets them wrong.
  const requestOverLimit = JSON.parse(JSON.stringify(base));
  requestOverLimit.rulebricks.hps.workers.resources = {
    requests: { cpu: "4000m" },
    limits: { cpu: "1000m" },
  };
  assert.ok(
    validateValuesInvariants(requestOverLimit).some((e) =>
      e.includes("must not exceed limit"),
    ),
  );

  // Retention caps exceeding the broker disk budget: a full disk halts the
  // broker AND the RPC path (observed live), so the sum of
  // partitions x retention.bytes must stay within 85% of storage.size.
  const oversizedRetention = JSON.parse(JSON.stringify(base));
  const logsTopic = oversizedRetention.kafka.topics.find(
    (t: { name: string }) => t.name === "logs",
  );
  assert.ok(logsTopic, "fixture must provision a logs topic");
  logsTopic.config["retention.bytes"] = String(4 * 1024 ** 3); // 24 x 4Gi = 96Gi >> 75Gi broker volume
  assert.ok(
    validateValuesInvariants(oversizedRetention).some((e) =>
      e.includes("kafka.storage.size"),
    ),
  );

  const collidingClickHousePrefix = JSON.parse(JSON.stringify(base));
  collidingClickHousePrefix.global.storage.paths.clickhouse =
    "/decision-logs/";
  assert.ok(
    validateValuesInvariants(collidingClickHousePrefix).some((e) =>
      e.includes("paths.clickhouse must be separate"),
    ),
  );
});

test("self-hosted deployments emit supabase.db.enabled so backup validation holds", () => {
  const selfHosted = matrix.find((c) => c.name === "aws-backup-enabled");
  assert.ok(selfHosted);
  const values = buildHelmValues(selfHosted!.config) as {
    supabase: { db: { enabled: boolean } };
    backup: { enabled: boolean };
  };
  assert.equal(values.backup.enabled, true);
  assert.equal(values.supabase.db.enabled, true);
});

test("external Postgres disables backups even with stale backup config", () => {
  const config = cloneFixture("aws-external-postgres");
  config.backup = {
    enabled: true,
    schedule: "0 2 * * *",
    retentionDays: 14,
  };

  const values = buildHelmValues(config) as {
    backup: { enabled: boolean; schedule: string; retentionDays: number };
  };

  assert.equal(values.backup.enabled, false);
  assert.equal(values.backup.schedule, "0 2 * * *");
  assert.equal(values.backup.retentionDays, 14);
});

test("storage wizard derives provider from selected cloud", () => {
  assert.equal(storageProviderForCloud("aws"), "s3");
  assert.equal(storageProviderForCloud("azure"), "azure-blob");
  assert.equal(storageProviderForCloud("gcp"), "gcs");
  assert.equal(storageProviderForCloud(null), "s3");
  assert.equal(storageRegionForCloud("aws", "us-east-1", "azure-blob", "eastus"), "us-east-1");
  assert.equal(storageRegionForCloud("azure", "eastus", "azure-blob", "eastus2"), "eastus2");
  assert.equal(storageRegionForCloud("gcp", "us-central1-a", undefined, "eastus"), "us-central1");
});

test("non-semver product versions are omitted from global.version", () => {
  const latest = matrix.find((c) => c.name === "aws-version-latest");
  assert.ok(latest);
  const values = buildHelmValues(latest!.config) as {
    global: { version?: string };
  };
  assert.equal(values.global.version, undefined);
});

test("semver product versions are emitted to global.version", () => {
  const base = matrix.find((c) => c.name === "aws-self-hosted-minimal");
  const values = buildHelmValues(base!.config) as {
    global: { version?: string };
  };
  assert.equal(values.global.version, "1.8.17");
});

test("resolveProductVersion prefers values/state over stale config", () => {
  assert.equal(
    resolveProductVersion({
      selected: "1.9.0",
      valuesVersion: "1.8.0",
      stateVersion: "1.8.0",
      configVersion: "1.5.0",
    }),
    "1.9.0",
  );
  assert.equal(
    resolveProductVersion({
      valuesVersion: "1.8.0",
      stateVersion: "1.8.0",
      configVersion: "1.5.0",
    }),
    "1.8.0",
  );
  assert.equal(
    resolveProductVersion({
      stateVersion: "1.8.0",
      configVersion: "1.5.0",
    }),
    "1.8.0",
  );
  assert.equal(
    resolveProductVersion({ configVersion: "1.5.0" }),
    "1.5.0",
  );
});

test("chart values regen with resolved product version does not revert app", () => {
  // Simulates: app upgraded to 1.8.0 in values.yaml, config.yaml still 1.5.0.
  // Upgrade must resolve to 1.8.0 and regenerate without overwriting it.
  const config = cloneFixture("aws-self-hosted-minimal");
  config.version = "1.5.0";
  const existing = {
    global: { version: "1.8.0" },
  };

  const staleMerged = buildDeployValues(existing, config) as {
    global: { version?: string };
  };
  assert.equal(
    staleMerged.global.version,
    "1.5.0",
    "stale config alone would overwrite live global.version",
  );

  const resolved = resolveProductVersion({
    valuesVersion: "1.8.0",
    stateVersion: "1.8.0",
    configVersion: config.version,
  });
  assert.equal(resolved, "1.8.0");
  const fixed = buildDeployValues(existing, { ...config, version: resolved! }) as {
    global: { version?: string };
  };
  assert.equal(fixed.global.version, "1.8.0");
});

test("owned values reconciliation switches ACS API email back to SMTP", () => {
  const previous = cloneFixture("azure-acs-api-email");
  const next = cloneFixture("azure-acs-api-email");
  next.smtp = {
    host: "smtp.example.com",
    port: 587,
    user: "smtp-user",
    pass: "smtp-pass",
    from: "no-reply@example.com",
    fromName: "Rulebricks",
  };

  const values = reconcileTransition(previous, next);
  assert.deepEqual(values.global.smtp, next.smtp);
  assert.equal(values.smtpRelay, undefined);
});

test("owned values reconciliation removes SSO provider fields when disabled", () => {
  const previous = cloneFixture("aws-all-features");
  const next = cloneFixture("aws-all-features");
  next.features.sso = { enabled: false };

  const values = reconcileTransition(previous, next);
  assert.deepEqual(values.global.sso, { enabled: false });
});

test("owned values reconciliation removes tracing, logging sinks, and TLS material", () => {
  const previous = cloneFixture("aws-tracing-and-app-logs");
  previous.tls = cloneFixture("azure-tls-provided").tls;
  previous.features.logging.sink = "datadog";
  previous.features.logging.bucket = "datadog-api-key";
  previous.features.logging.region = "datadoghq.com";

  const next = JSON.parse(JSON.stringify(previous)) as DeploymentConfig;
  delete next.features.tracing;
  delete next.features.logging.appLogs;
  next.features.logging.sink = "console";
  delete next.features.logging.bucket;
  delete next.features.logging.region;
  delete next.tls;

  const existing = buildHelmValues(previous) as Record<string, any>;
  assert.ok(existing.global.tlsPrivateCaBundle);
  existing.customOperatorBlock = { keep: true };
  existing.vector.customConfig.sinks.customer_archive = {
    type: "http",
    uri: "https://logs.customer.example",
  };
  existing.clickhouse.decisionLogs = { retentionDays: 30 };
  existing.clickstack.clickhouse.retentionDays = 7;
  existing.clickstack.clickhouse.ttl = "168h";

  const values = buildDeployValues(existing, next) as Record<string, any>;
  assert.equal(values.global.tracing, undefined);
  assert.deepEqual(values.traefik.tracing, {});
  assert.equal(values["vector-agent"].enabled, false);
  assert.deepEqual(values["vector-agent"].customConfig.sinks, {});
  assert.equal(values.vector.customConfig.sinks.datadog, undefined);
  assert.equal(values.vector.customConfig.sinks.console, undefined);
  assert.deepEqual(values.vector.customConfig.sinks.customer_archive, {
    type: "http",
    uri: "https://logs.customer.example",
  });
  assert.equal(values.clickhouse.decisionLogs, undefined);
  assert.equal(values.clickstack.clickhouse.retentionDays, undefined);
  assert.equal(values.clickstack.clickhouse.ttl, undefined);
  assert.equal(values.global.tlsPrivateCaBundle, undefined);
  assert.deepEqual(values.customOperatorBlock, { keep: true });

  const previousIssuer = cloneFixture("azure-tls-external-issuer");
  const nextIssuer = cloneFixture("azure-tls-external-issuer");
  delete nextIssuer.tls;
  const issuerValues = reconcileTransition(previousIssuer, nextIssuer);
  assert.equal(issuerValues.global.tlsIssuerRef, undefined);
});

test("owned values reconciliation switches external Redis back to embedded", () => {
  const previous = cloneFixture("aws-external-redis");
  const next = cloneFixture("aws-external-redis");
  next.externalServices!.redis = { mode: "embedded" };

  const values = reconcileTransition(previous, next);
  assert.equal(values.rulebricks.redis.enabled, undefined);
  assert.equal(values.rulebricks.redis.external, undefined);
  assert.equal(values.rulebricks.redis.persistence.enabled, true);
  assert.equal(values.rulebricks.redis.persistence.storageClass, "gp3");
});

test("owned values reconciliation switches external Postgres back to embedded", () => {
  const previous = cloneFixture("aws-external-postgres");
  const next = cloneFixture("aws-external-postgres");
  next.externalServices!.postgres = { mode: "embedded" };

  const existing = buildHelmValues(previous, {
    secretMode: "k8s",
    dbSslRootCert: "old-managed-db-ca",
  }) as Record<string, any>;
  existing.supabase.auth.environment.CUSTOM_OPERATOR_ENV = "keep";
  existing.customOperatorBlock = { keep: true };

  const values = buildDeployValues(existing, next, {
    secretMode: "k8s",
  }) as Record<string, any>;
  assert.equal(values.supabase.externalDatabase, undefined);
  assert.equal(values.migrations.externalDb, undefined);
  assert.equal(values.supabase.db.enabled, true);
  assert.equal(values.supabase.auth.environment.DB_SSL, undefined);
  assert.equal(values.supabase.rest.environment.DB_SSL, undefined);
  assert.equal(values.supabase.realtime.environment.DB_SSL, undefined);
  assert.equal(values.supabase.meta.environment.DB_SSL, undefined);
  assert.equal(values.supabase.auth.environment.CUSTOM_OPERATOR_ENV, "keep");
  assert.deepEqual(values.customOperatorBlock, { keep: true });
});

test("owned values reconciliation switches external Kafka back to embedded", () => {
  const previousMsk = cloneFixture("aws-external-kafka-msk");
  const nextMsk = cloneFixture("aws-external-kafka-msk");
  nextMsk.externalServices!.kafka = { mode: "embedded" };

  const existingMsk = buildHelmValues(previousMsk) as Record<string, any>;
  existingMsk.vector.extraContainers.push({
    name: "customer-sidecar",
    image: "customer/sidecar:1",
  });
  const mskValues = buildDeployValues(existingMsk, nextMsk) as Record<
    string,
    any
  >;
  assert.equal(mskValues.kafka.enabled, true);
  assert.equal(mskValues.rulebricks.app.logging.kafkaBrokers, "");
  assert.equal(mskValues.rulebricks.app.logging.kafkaTopic, "logs");
  assert.equal(mskValues.rulebricks.app.logging.kafkaTopicPrefix, "");
  assert.equal(mskValues.rulebricks.app.logging.kafkaSsl, undefined);
  assert.equal(mskValues.rulebricks.app.logging.kafkaSasl, undefined);
  assert.deepEqual(mskValues.kafkaBridge, { enabled: false });
  assert.deepEqual(mskValues.vector.extraContainers, [
    { name: "customer-sidecar", image: "customer/sidecar:1" },
  ]);

  // Direct SCRAM adds username/password to Vector's generated SASL map. They
  // must not survive when the source returns to embedded Kafka.
  const previousScram = cloneFixture("everything-external");
  const nextScram = cloneFixture("everything-external");
  nextScram.externalServices!.kafka = { mode: "embedded" };
  const scramValues = reconcileTransition(previousScram, nextScram);
  assert.deepEqual(scramValues.vector.customConfig.sources.kafka.sasl, {
    enabled: "${KAFKA_SASL_ENABLED:-false}",
    mechanism: "${KAFKA_SASL_MECHANISM:-PLAIN}",
  });
  assert.equal(scramValues.rulebricks.app.logging.kafkaSasl, undefined);
});

test("validateRemoteWriteConfig enforces per-destination requirements", () => {
  const azureNoClientId: RemoteWriteConfig = {
    destination: "azure-monitor",
    url: "https://example.monitor.azure.com/api/v1/write",
    authType: "managed-identity",
  };
  assert.ok(validateRemoteWriteConfig(azureNoClientId).length > 0);

  const azureUndefinedAuth: RemoteWriteConfig = {
    destination: "azure-monitor",
    url: "https://example.monitor.azure.com/api/v1/write",
  };
  assert.ok(
    validateRemoteWriteConfig(azureUndefinedAuth).length > 0,
    "undefined Azure authType should be treated as managed identity and require a client ID",
  );

  const ampNoRegion: RemoteWriteConfig = {
    destination: "aws-amp",
    url: "https://aps.example.com/api/v1/remote_write",
  };
  assert.ok(validateRemoteWriteConfig(ampNoRegion).length > 0);

  const validAzure: RemoteWriteConfig = {
    destination: "azure-monitor",
    url: "https://example.eastus.metrics.ingest.monitor.azure.com/dataCollectionRules/dcr-1/streams/Microsoft-PrometheusMetrics/api/v1/write?api-version=2023-04-24",
    authType: "managed-identity",
    clientId: "00000000-0000-0000-0000-000000000000",
  };
  assert.deepEqual(validateRemoteWriteConfig(validAzure), []);

  // A bare DCE host (missing the dataCollectionRules/streams path) is rejected.
  const azureBareHost: RemoteWriteConfig = {
    destination: "azure-monitor",
    url: "https://example.eastus-1.ingest.monitor.azure.com",
    authType: "workload-identity",
    clientId: "00000000-0000-0000-0000-000000000000",
    tenantId: "00000000-0000-0000-0000-000000000000",
  };
  assert.ok(
    validateRemoteWriteConfig(azureBareHost).some((e) =>
      e.includes("full DCE metrics-ingestion path"),
    ),
  );
});

test("DeploymentConfigSchema rejects incomplete Azure Monitor remote write", () => {
  const base = matrix.find((c) => c.name === "azure-remote-write-managed")!;
  const broken = {
    ...base.config,
    features: {
      ...base.config.features,
      monitoring: {
        enabled: true,
        destination: "azure-monitor" as const,
        remoteWrite: {
          destination: "azure-monitor" as const,
          url: "https://example.monitor.azure.com/api/v1/write",
          authType: "managed-identity" as const,
          // clientId intentionally omitted
        },
      },
    },
  };
  const result = DeploymentConfigSchema.safeParse(broken);
  assert.equal(result.success, false);
});

test("buildHelmValues throws on a hand-broken remote write config", () => {
  const base = matrix.find((c) => c.name === "azure-remote-write-managed")!;
  // Bypass Zod to simulate a hand-edited values/config reaching generation.
  const broken = JSON.parse(JSON.stringify(base.config));
  delete broken.features.monitoring.remoteWrite.clientId;
  assert.throws(() => buildHelmValues(broken));
});

test("Azure Monitor workload identity maps to azureAd.sdk (not workloadIdentity)", () => {
  const base = matrix.find((c) => c.name === "azure-remote-write-workload")!;
  const values = buildHelmValues(base.config) as {
    "kube-prometheus-stack"?: {
      prometheus?: {
        prometheusSpec?: {
          remoteWrite?: Array<{
            azureAd?: Record<string, unknown>;
          }>;
        };
      };
    };
  };
  const rw =
    values["kube-prometheus-stack"]?.prometheus?.prometheusSpec
      ?.remoteWrite?.[0];
  assert.ok(rw, "expected a remoteWrite entry");
  const azureAd = rw!.azureAd as
    | { cloud?: string; sdk?: { tenantId?: string }; workloadIdentity?: unknown }
    | undefined;
  // The prometheus-operator schema only accepts managedIdentity/oauth/sdk.
  assert.equal(azureAd?.workloadIdentity, undefined);
  assert.equal(
    azureAd?.sdk?.tenantId,
    "22222222-2222-2222-2222-222222222222",
  );
});

test("remote write URL is stripped of stray control characters", () => {
  const base = matrix.find((c) => c.name === "azure-remote-write-workload")!;
  const dirty = JSON.parse(JSON.stringify(base.config));
  // Simulate a CRLF-pasted DCE URL reaching generation.
  dirty.features.monitoring.remoteWrite.url =
    base.config.features.monitoring.remoteWrite!.url + "\r";
  const values = buildHelmValues(dirty) as {
    "kube-prometheus-stack"?: {
      prometheus?: {
        prometheusSpec?: { remoteWrite?: Array<{ url?: string }> };
      };
    };
  };
  const url =
    values["kube-prometheus-stack"]?.prometheus?.prometheusSpec
      ?.remoteWrite?.[0]?.url;
  assert.ok(url && !/[\r\n]/.test(url), "expected no carriage returns in url");
});

function vectorKafkaSasl(
  config: DeploymentConfig,
): Record<string, unknown> | undefined {
  const values = buildHelmValues(config) as {
    vector?: {
      customConfig?: {
        sources?: { kafka?: { sasl?: Record<string, unknown> } };
      };
    };
  };
  return values.vector?.customConfig?.sources?.kafka?.sasl;
}

test("vector kafka SASL never emits an empty-default credential (would render as YAML null)", () => {
  // Helm's toYaml drops the quotes around "${VAR:-}", so an empty default
  // interpolates to a bare value that YAML parses as null, which Vector rejects
  // at config load ("invalid type: unit value, expected any valid TOML value").
  for (const { name, config } of matrix) {
    const sasl = vectorKafkaSasl(config);
    assert.ok(sasl, `${name}: expected a vector kafka sasl block`);
    for (const key of ["username", "password"] as const) {
      const value = sasl![key];
      assert.ok(
        value === undefined ||
          (typeof value === "string" && !value.includes(":-")),
        `${name}: vector kafka sasl.${key}=${JSON.stringify(value)} would render as YAML null`,
      );
    }
  }
});

test("vector kafka SASL omits creds for in-cluster/bridge Kafka and sets them for direct SASL", () => {
  const inCluster = vectorKafkaSasl(
    matrix.find((c) => c.name === "aws-self-hosted-minimal")!.config,
  );
  assert.equal(inCluster?.username, undefined);
  assert.equal(inCluster?.password, undefined);

  const mskBridge = vectorKafkaSasl(
    matrix.find((c) => c.name === "aws-external-kafka-msk")!.config,
  );
  assert.equal(mskBridge?.username, undefined);
  assert.equal(mskBridge?.password, undefined);

  const directSasl = vectorKafkaSasl(
    matrix.find((c) => c.name === "gcp-external-kafka")!.config,
  );
  assert.equal(directSasl?.username, "${KAFKA_SASL_USERNAME}");
  assert.equal(directSasl?.password, "${KAFKA_SASL_PASSWORD}");
});

function vectorSinks(
  config: DeploymentConfig,
): Record<string, Record<string, unknown>> {
  const values = buildHelmValues(config) as {
    vector?: {
      customConfig?: { sinks?: Record<string, Record<string, unknown>> };
    };
  };
  return values.vector?.customConfig?.sinks ?? {};
}

test("durable decision-log sinks are not duplicated to Vector stdout", () => {
  for (const name of [
    "aws-self-hosted-minimal",
    "gcp-self-hosted",
    "azure-workload-identity",
  ]) {
    const sinks = vectorSinks(matrix.find((c) => c.name === name)!.config);
    assert.ok(sinks.decision_logs, `${name}: expected durable archive sink`);
    assert.equal(sinks.console, undefined, `${name}: unexpected console copy`);
  }
});

test("decision_logs sink writes zstd NDJSON (never parquet) for every cloud", () => {
  // Vector's azure_blob/gcs sinks have no parquet encoder and `parquet` is not a
  // valid encoding.codec; ClickHouse reads these blobs as JSONEachRow. zstd (not
  // gzip): decompression dominates ClickHouse's archive-scan cost and zstd
  // decodes 2-3x faster.
  for (const name of [
    "aws-self-hosted-minimal", // s3
    "gcp-self-hosted", // gcs
    "azure-workload-identity", // azure_blob
  ]) {
    const sink = vectorSinks(matrix.find((c) => c.name === name)!.config)
      .decision_logs;
    assert.ok(sink, `${name}: expected a decision_logs sink`);
    const encoding = sink.encoding as { codec?: string; except_fields?: string[] } | undefined;
    const framing = sink.framing as { method?: string } | undefined;
    assert.equal(encoding?.codec, "json", `${name}: encoding.codec`);
    assert.deepEqual(encoding?.except_fields, ["request_fields", "response_fields", "search_record_id"],
      `${name}: archive keeps original records without duplicating the local search index`);
    assert.equal(
      framing?.method,
      "newline_delimited",
      `${name}: framing.method`,
    );
    assert.equal(sink.compression, "zstd", `${name}: compression`);
    assert.equal(
      (sink.batch as { max_bytes?: number })?.max_bytes,
      DECISION_LOG_BATCH.max_bytes,
      `${name}: size-based flush`,
    );
    assert.equal(
      (sink.batch as { timeout_secs?: number })?.timeout_secs,
      30,
      `${name}: low-volume flush`,
    );
    assert.deepEqual(
      sink.acknowledgements,
      { enabled: true },
      `${name}: archive acknowledgements`,
    );
    assert.deepEqual(
      sink.buffer,
      { type: "memory", max_events: 500, when_full: "block" },
      `${name}: archive backpressure buffer`,
    );
    // azure_blob has no filename_extension field; its blob suffix comes from
    // Vector's Compression::extension() (".log.zst" for zstd - verified
    // against the pinned 0.57 source). aws_s3 and gcs support it. The
    // extension MUST end in .zst because the ClickHouse decision_logs named
    // collection globs *.{gz,zst} and relies on the extension for compression
    // auto-detection - files without it upload fine but never show up in the
    // app.
    if (sink.type === "azure_blob") {
      assert.equal(
        sink.filename_extension,
        undefined,
        `${name}: azure_blob must not set filename_extension`,
      );
    } else {
      assert.equal(
        sink.filename_extension,
        "ndjson.zst",
        `${name}: filename_extension`,
      );
    }
  }
});

test("vector normalize VRL promotes flow correlation fields from the decision blob", () => {
  // Keep-in-sync guard for rulebricks.vector.normalizeLogs in the chart's
  // _defaults.tpl: without the promotion, rows shipped through CLI-generated
  // Vector config would leave the flow_*/parallel_* columns NULL whenever a
  // producer emitted them only inside the decision JSON.
  const values = buildHelmValues(
    matrix.find((c) => c.name === "aws-self-hosted-minimal")!.config,
  ) as Record<string, any>;
  const source = values.vector.customConfig.transforms.normalize_logs
    .source as string;

  for (const line of [
    "_decision = parse_json(.decision) ?? {}",
    ".flow_execution_id = to_string(.flow_execution_id) ?? to_string(_decision.flowExecutionId) ?? null",
    ".flow_name = to_string(.flow_name) ?? to_string(_decision.flowName) ?? null",
    ".flow_slug = to_string(.flow_slug) ?? to_string(_decision.flowSlug) ?? null",
    ".flow_node_id = to_string(.flow_node_id) ?? to_string(_decision.flowNodeId) ?? null",
    ".parallel_execution_id = to_string(.parallel_execution_id) ?? to_string(_decision.parallelExecutionId) ?? null",
    ".parallel_path = to_string(.parallel_path) ?? to_string(_decision.parallelPath) ?? null",
    // Compressed path traces stored on flows-shaped / flow-trace records
    ".path_trace = to_string(.path_trace) ?? null",
    // Internal-only unique record id; Vector mints it for legacy producers
    ".log_id = to_string(.log_id) ?? uuid_v4()",
  ]) {
    assert.ok(source.includes(line), `normalize VRL missing: ${line}`);
  }
});

test("no vector sink uses the unsupported parquet codec or extension", () => {
  for (const { name, config } of matrix) {
    for (const [key, sink] of Object.entries(vectorSinks(config))) {
      const encoding = sink.encoding as { codec?: string } | undefined;
      assert.notEqual(
        encoding?.codec,
        "parquet",
        `${name}: sink ${key} uses unsupported codec parquet`,
      );
      assert.notEqual(
        sink.filename_extension,
        "parquet",
        `${name}: sink ${key} uses parquet filename_extension`,
      );
    }
  }
});

test("Grafana dashboard references only classified metric families", (t) => {
  const candidates = [
    process.env.RULEBRICKS_CHART_DIR,
    path.resolve(process.cwd(), "../private/helm"),
    path.resolve(process.cwd(), "../helm"),
  ].filter(Boolean) as string[];
  const dashboardPath = candidates
    .flatMap((candidate) => [
      path.join(candidate, "examples", "dashboards", "rulebricks-overview.json"),
      path.join(candidate, "dashboards", "rulebricks-overview.json"),
    ])
    .find((file) => fs.existsSync(file));
  if (!dashboardPath) {
    t.skip("Helm chart dashboard not available in this checkout");
    return;
  }

  const dashboard = JSON.parse(fs.readFileSync(dashboardPath, "utf8")) as {
    panels?: Array<{
      targets?: Array<{ expr?: string }>;
    }>;
  };

  const expressions = (dashboard.panels ?? [])
    .flatMap((panel) => panel.targets ?? [])
    .map((target) => target.expr)
    .filter((expr): expr is string => Boolean(expr));

  const knownFamilies = [
    // Rulebricks-owned metrics from app/HPS/worker code.
    /^rulebricks_app_(http_requests_total|http_request_duration_seconds_(bucket|sum|count)|http_rejections_total|frontend_errors_total|redis_operations_total|redis_operation_duration_seconds_(bucket|sum|count)|nodejs_.*)$/,
    /^rulebricks_hps_(http_requests_total|http_requests_in_flight|http_request_duration_seconds_(bucket|sum|count)|rejections_total|kafka_request_duration_seconds_(bucket|sum|count)|kafka_errors_total|bulk_items_total|decision_log_failures_total|decision_logs_total|decision_log_bytes_total|chunks_per_request_(bucket|sum|count)|chunk_failures_total|chunk_processing_ms_(bucket|sum|count)|chunk_cost_ms_per_item|chunk_cost_ms_per_byte|cache_items|cache_max_entries|cache_requests_total|redis_cache_operations_total|redis_cache_operation_duration_seconds_(bucket|sum|count)|nodejs_.*)$/,
    /^rulebricks_worker_(consumer_up|messages_total|processing_duration_seconds_(bucket|sum|count)|redis_cache_operations_total|redis_cache_operation_duration_seconds_(bucket|sum|count)|nodejs_.*)$/,
    // kube-prometheus-stack / cAdvisor / node-exporter families.
    /^container_(cpu_usage_seconds_total|memory_working_set_bytes|oom_events_total|cpu_cfs_throttled_periods_total|cpu_cfs_periods_total)$/,
    /^kube_(pod_container_status_restarts_total|pod_status_phase|pod_status_unschedulable|deployment_.*|horizontalpodautoscaler_.*)$/,
    /^kubelet_volume_stats_(used_bytes|capacity_bytes)$/,
    /^node_(cpu_seconds_total|memory_MemAvailable_bytes|memory_MemTotal_bytes|filesystem_avail_bytes|filesystem_size_bytes)$/,
    // Optional exporter families.
    /^redis_(up|commands_processed_total|connected_clients|memory_used_bytes|memory_max_bytes|keyspace_hits_total|keyspace_misses_total|evicted_keys_total)$/,
    /^kafka_(consumergroup_lag|log_log_size|network_requestchannel_requestqueuesize_value|network_requestchannel_responsequeuesize_value|server_brokertopicmetrics_total_failedproducerequestspersec_count|server_brokertopicmetrics_total_failedfetchrequestspersec_count)$/,
    /^traefik_(service_requests_total|service_request_duration_seconds_bucket)$/,
    /^ClickHouse(Metrics_Query|Metrics_MemoryTracking|ProfileEvents_Query)$/,
  ];

  const metricToken = /\b(?:rulebricks_[a-zA-Z0-9_:]+|container_[a-zA-Z0-9_:]+|kube_[a-zA-Z0-9_:]+|kubelet_[a-zA-Z0-9_:]+|node_[a-zA-Z0-9_:]+|redis_[a-zA-Z0-9_:]+|kafka_[a-zA-Z0-9_:]+|traefik_[a-zA-Z0-9_:]+|ClickHouse[a-zA-Z0-9_:]+)\b/g;
  const metrics = new Set<string>();
  for (const expr of expressions) {
    for (const match of expr.matchAll(metricToken)) {
      metrics.add(match[0]);
    }
  }

  const unknown = [...metrics].filter(
    (metric) => !knownFamilies.some((family) => family.test(metric)),
  );
  assert.deepEqual(unknown.sort(), []);
});

test("BYO tracing is disabled by default while ClickStack owns OTLP routing", () => {
  const values = buildHelmValues(
    matrix.find((c) => c.name === "aws-self-hosted-minimal")!.config,
  ) as Record<string, any>;
  assert.equal(values.global.tracing, undefined);
  assert.equal(values.traefik.tracing.otlp.enabled, true);
  assert.equal(values["vector-agent"].enabled, false);
});

test("tracing enabled wires global.tracing, traefik OTLP, and Elastic auth", () => {
  const values = buildHelmValues(
    matrix.find((c) => c.name === "aws-tracing-elastic")!.config,
  ) as Record<string, any>;

  assert.equal(values.global.tracing.enabled, true);
  assert.equal(
    values.global.tracing.elastic.endpoint,
    "https://rb-deployment.apm.us-east-1.aws.elastic-cloud.com:443",
  );
  assert.equal(values.global.tracing.elastic.authMode, "secret-token");
  assert.equal(
    values.global.tracing.elastic.secretToken,
    "elastic-apm-secret-token",
  );

  // Default destination is elastic when none is specified.
  assert.equal(values.global.tracing.destination, "elastic");

  // Traefik becomes the root span and points at the in-cluster collector.
  assert.equal(values.traefik.tracing.otlp.enabled, true);
  assert.match(
    values.traefik.tracing.otlp.http.endpoint as string,
    /-otel-collector:4318\/v1\/traces$/,
  );
});

test("tracing destination otlp wires a generic OTLP backend with bearer auth", () => {
  const values = buildHelmValues(
    matrix.find((c) => c.name === "aws-tracing-otlp")!.config,
  ) as Record<string, any>;

  assert.equal(values.global.tracing.enabled, true);
  assert.equal(values.global.tracing.destination, "otlp");
  assert.equal(values.global.tracing.elastic, undefined);
  assert.equal(
    values.global.tracing.otlp.endpoint,
    "https://otlp-gateway.example.com/otlp",
  );
  assert.equal(values.global.tracing.otlp.authMode, "bearer");
  assert.equal(values.global.tracing.otlp.token, "otlp-bearer-token");

  // Collector is still the in-cluster receiver; only the export target differs.
  assert.equal(values.traefik.tracing.otlp.enabled, true);
});

test("tracing destination azure-monitor wires the Application Insights backend", () => {
  const values = buildHelmValues(
    matrix.find((c) => c.name === "azure-tracing-azure-monitor")!.config,
  ) as Record<string, any>;

  assert.equal(values.global.tracing.enabled, true);
  assert.equal(values.global.tracing.destination, "azure-monitor");
  assert.equal(values.global.tracing.elastic, undefined);
  assert.match(
    values.global.tracing.azureMonitor.connectionString as string,
    /^InstrumentationKey=/,
  );
});

test("appLogs enabled produces a vector-agent with an elasticsearch sink", () => {
  const values = buildHelmValues(
    matrix.find((c) => c.name === "aws-app-logs-elasticsearch")!.config,
  ) as Record<string, any>;

  const agent = values["vector-agent"];
  assert.equal(agent.enabled, true);
  assert.equal(agent.role, "Agent");
  assertNoBareExistsToleration("vector-agent", agent.tolerations);
  assert.deepEqual(agent.tolerations, [
    BURST_POOL_TOLERATION,
    CRITICAL_ADDONS_TOLERATION,
  ]);
  assert.equal(
    agent.customConfig.sources.kubernetes_logs.type,
    "kubernetes_logs",
  );
  // The agent must not scrape the Vector pods: the aggregator re-emits decision
  // logs on stdout (ClickHouse-only) and self-scraping the agent would loop.
  assert.match(
    agent.customConfig.sources.kubernetes_logs.extra_label_selector as string,
    /notin \(vector,vector-agent\)/,
  );
  const sink = agent.customConfig.sinks.elasticsearch;
  assert.equal(sink.type, "elasticsearch");
  assert.deepEqual(sink.endpoints, [
    "https://rb-deployment.es.us-east-1.aws.elastic-cloud.com:9243",
  ]);
  assert.equal(sink.auth.strategy, "basic");
  assert.equal(sink.auth.user, "elastic");
});

test("operational DaemonSets use explicit safe tolerations", () => {
  const values = buildHelmValues(
    matrix.find((c) => c.name === "aws-self-hosted-minimal")!.config,
  ) as Record<string, any>;

  const prepullTolerations = values.rulebricks.hps.imagePrepull
    .tolerations as Toleration[];
  assertNoBareExistsToleration("imagePrepull", prepullTolerations);
  assert.deepEqual(prepullTolerations, [
    BURST_POOL_TOLERATION,
    CRITICAL_ADDONS_TOLERATION,
  ]);
});

test("install prewarm is enabled only where scale-down parks nodes (Azure)", () => {
  // Azure's burst pool uses Deallocate mode: parked VMs keep their disks, so
  // a one-shot prewarm leaves images cached for every future burst.
  const azure = buildHelmValues(
    matrix.find((c) => c.name === "azure-workload-identity")!.config,
  ) as Record<string, any>;
  assert.equal(azure.rulebricks.hps.warmup.prewarmOnInstall, true);

  // AWS nodegroups terminate instances on scale-down; prewarming buys nothing.
  const aws = buildHelmValues(
    matrix.find((c) => c.name === "aws-self-hosted-minimal")!.config,
  ) as Record<string, any>;
  assert.equal(aws.rulebricks.hps.warmup.prewarmOnInstall, false);
});

test("operational DaemonSet tolerations include ARM and burst pools explicitly", () => {
  const config = cloneFixture("azure-workload-identity");
  const appLogsConfig = cloneFixture("aws-app-logs-elasticsearch");
  config.infrastructure.arm64TolerationRequired = true;
  config.features.logging.appLogs = appLogsConfig.features.logging.appLogs;

  const values = buildHelmValues(config) as Record<string, any>;
  const expectedTolerations: Toleration[] = [
    {
      key: "kubernetes.io/arch",
      operator: "Equal",
      value: "arm64",
      effect: "NoSchedule",
    },
    BURST_POOL_TOLERATION,
  ];

  for (const [label, tolerations] of [
    ["imagePrepull", values.rulebricks.hps.imagePrepull.tolerations],
    ["clickstack-collector-agent", values.clickstack.collector.agent.tolerations],
  ] as Array<[string, Toleration[]]>) {
    assertNoBareExistsToleration(label, tolerations);
    for (const expected of expectedTolerations) {
      assertIncludesToleration(label, tolerations, expected);
    }
  }
});

test("worker metrics path/port are emitted for the worker ServiceMonitor", () => {
  const values = buildHelmValues(
    matrix.find((c) => c.name === "aws-self-hosted-minimal")!.config,
  ) as Record<string, any>;
  assert.equal(values.rulebricks.metrics.worker.path, "/metrics");
  assert.equal(values.rulebricks.metrics.worker.port, 3000);
});

test("invariant rejects enabled tracing without an Elastic endpoint", () => {
  const values = buildHelmValues(
    matrix.find((c) => c.name === "aws-tracing-elastic")!.config,
  ) as Record<string, any>;
  values.global.tracing.elastic.endpoint = "";
  const errors = validateValuesInvariants(values);
  assert.ok(
    errors.some((e) => e.includes("tracing.elastic.endpoint")),
    `expected a tracing endpoint invariant error, got: ${errors.join("; ")}`,
  );
});

test("external Postgres maps to supabase.externalDatabase with bootstrap creds", () => {
  const config = cloneFixture("aws-external-postgres");
  const values = buildHelmValues(config) as Record<string, any>;
  const sb = values.supabase;
  assert.equal(sb.enabled, true);
  // Bundled DB off; externalDatabase is the single switch.
  assert.equal(sb.db.enabled, false);
  assert.equal(sb.externalDatabase.enabled, true);
  assert.equal(
    sb.externalDatabase.host,
    "db.cluster-xxxx.us-east-1.rds.amazonaws.com",
  );
  assert.equal(sb.externalDatabase.port, 5432);
  // Bootstrap (one-time init) carries inline master creds + app role.
  assert.equal(sb.externalDatabase.bootstrap.enabled, true);
  assert.equal(sb.externalDatabase.bootstrap.masterUsername, "postgres");
  assert.equal(
    sb.externalDatabase.bootstrap.masterPassword,
    "master-pw-change-me",
  );
  // The shared service-role password the chart hands every service.
  assert.ok(typeof sb.secret.db.password === "string");
  assert.equal(sb.secret.db.database, "postgres");
  // Managed Postgres defaults to forced SSL (e.g. RDS rds.force_ssl=1), while
  // the chart defaults DB_SSL to disable; external mode must override it for
  // every service that dials the DB. Realtime takes a boolean-as-string.
  assert.equal(sb.auth.environment.DB_SSL, "require");
  assert.equal(sb.rest.environment.DB_SSL, "require");
  assert.equal(sb.meta.environment.DB_SSL, "require");
  assert.equal(sb.realtime.environment.DB_SSL, "true");
});

test("embedded Postgres does not override DB_SSL (in-cluster DB has no TLS)", () => {
  const config = cloneFixture("aws-self-hosted-minimal");
  const values = buildHelmValues(config) as Record<string, any>;
  const sb = values.supabase;
  assert.equal(sb.auth.environment, undefined);
  assert.equal(sb.rest.environment, undefined);
  assert.equal(sb.realtime.environment, undefined);
  assert.equal(sb.meta.environment, undefined);
});

test("external Postgres k8s secret mode keeps compatibility and uses secret refs", () => {
  const config = cloneFixture("aws-external-postgres");
  const values = buildHelmValues(config, { secretMode: "k8s" }) as Record<
    string,
    any
  >;
  const sb = values.supabase;

  assert.equal(sb.externalDatabase.enabled, true);
  // Keep inline host/port so older charts still render, while new charts prefer
  // the Secret keys below.
  assert.equal(
    sb.externalDatabase.host,
    "db.cluster-xxxx.us-east-1.rds.amazonaws.com",
  );
  assert.equal(sb.externalDatabase.port, 5432);
  assert.equal(sb.externalDatabase.secretRef, `${getReleaseName(config.name)}-supabase-db`);
  assert.deepEqual(sb.externalDatabase.secretRefKey, {
    host: "host",
    port: "port",
    username: "username",
    password: "password",
    database: "database",
  });
  assert.equal(
    sb.externalDatabase.bootstrap.secretRef,
    `${getReleaseName(config.name)}-supabase-db-bootstrap`,
  );
  assert.equal(sb.externalDatabase.bootstrap.masterPassword, undefined);
  assert.equal(sb.secret.db.secretRef, `${getReleaseName(config.name)}-supabase-db`);
  assert.deepEqual(sb.secret.db.secretRefKey, {
    host: "host",
    port: "port",
    username: "username",
    password: "password",
    database: "database",
  });
});

test("embedded Postgres still deploys the bundled database", () => {
  const config = cloneFixture("aws-self-hosted-minimal");
  const values = buildHelmValues(config) as Record<string, any>;
  assert.equal(values.supabase.db.enabled, true);
  assert.equal(values.supabase.externalDatabase, undefined);
});

import { buildDeploymentSecrets } from "./secrets.js";
import { deriveRealtimeSecrets } from "./helmValues.js";

test("k8s secret mode: secretRefs set, app secrets kept out of values (license stays inline for the pull secret)", () => {
  const config = cloneFixture("aws-self-hosted-minimal");
  const dbPw = config.database.supabaseDbPassword!;
  const jwt = config.database.supabaseJwtSecret!;
  const dashPw = config.database.supabaseDashboardPass!;
  const license = config.licenseKey;
  const values = buildHelmValues(config, { secretMode: "k8s" }) as Record<
    string,
    any
  >;
  const schemaResult = validateHelmValues(values);
  assert.ok(
    schemaResult.valid,
    `k8s secret-mode values should satisfy chart schema:\n${schemaResult.errors.join("\n")}`,
  );
  // secretRef seams point at the CLI-created Secrets
  assert.equal(values.global.secrets.secretRef, `${getReleaseName(config.name)}-app-secrets`);
  assert.equal(
    values.supabase.secret.db.secretRef,
    `${getReleaseName(config.name)}-supabase-db`,
  );
  assert.equal(
    values.supabase.secret.jwt.secretRef,
    `${getReleaseName(config.name)}-supabase-jwt`,
  );
  assert.equal(
    values.supabase.secret.dashboard.secretRef,
    `${getReleaseName(config.name)}-supabase-dashboard`,
  );
  assert.equal(
    values.supabase.secret.realtime.secretRef,
    `${getReleaseName(config.name)}-supabase-realtime`,
  );
  // Genuinely-sensitive app secrets are stripped (delivered via secretRef).
  assert.equal(values.global.supabase.jwtSecret, undefined);
  // These two MUST stay inline: the standard (unmodified) chart consumes them at
  // Helm TEMPLATE time with no secretRef seam.
  //  - licenseKey -> registry-secret.yaml builds the <release>-regcred pull
  //    secret. Stripping it => dckr_pat_evaluation => 401 on every private image.
  //  - anonKey (public) -> app-configmap.yaml NEXT_PUBLIC_SUPABASE_PUBLIC_KEY.
  assert.equal(values.global.licenseKey, license);
  assert.ok(
    values.global.supabase.anonKey,
    "public anonKey must remain inline in k8s mode for the app ConfigMap",
  );
  // Runtime seam: the app deployment injects the browser anon key from the
  // jwt Secret, keeping it in lockstep with Kong's consumer keys on rotation.
  assert.equal(
    values.global.supabase.secretRef,
    `${getReleaseName(config.name)}-supabase-jwt`,
  );
  assert.deepEqual(values.global.supabase.secretRefKey, { anonKey: "anonKey" });
  // The genuinely-sensitive app secrets never appear in the generated values.
  const dump = JSON.stringify(values);
  for (const [label, secret] of [
    ["db password", dbPw],
    ["jwt secret", jwt],
    ["dashboard password", dashPw],
  ] as const) {
    assert.ok(!dump.includes(secret), `${label} leaked into k8s-mode values`);
  }
});

test("k8s secret mode: SSO config validates against the chart schema", () => {
  // SSO clientId/clientSecret are redacted into the app Secret in k8s mode;
  // the chart schema must accept global.secrets.secretRef in place of the
  // inline values (delivered via envFrom).
  const config = cloneFixture("aws-all-features");
  const values = buildHelmValues(config, { secretMode: "k8s" }) as Record<
    string,
    any
  >;
  const result = validateHelmValues(values);
  assert.ok(
    result.valid,
    `k8s-mode SSO values should satisfy the chart schema:\n${result.errors.join("\n")}`,
  );
  assert.equal(values.global.sso.clientId, undefined);
  assert.equal(values.global.sso.clientSecret, undefined);
  assert.equal(values.global.secrets.secretRef, `${getReleaseName(config.name)}-app-secrets`);
});

test("k8s secret mode: managed Supabase config validates against the chart schema", () => {
  // Managed (Supabase Cloud) redacts the access token into the app Secret; the
  // schema must accept secretRef instead of an inline global.supabase.accessToken.
  const config = cloneFixture("aws-supabase-cloud");
  const values = buildHelmValues(config, { secretMode: "k8s" }) as Record<
    string,
    any
  >;
  const result = validateHelmValues(values);
  assert.ok(
    result.valid,
    `k8s-mode managed-Supabase values should satisfy the chart schema:\n${result.errors.join("\n")}`,
  );
  assert.equal(values.global.supabase.accessToken, undefined);
  assert.ok(values.global.supabase.url);
  assert.equal(values.global.secrets.secretRef, `${getReleaseName(config.name)}-app-secrets`);
  // Managed mode's runtime anon-key seam points at the consolidated app secret.
  assert.equal(
    values.global.supabase.secretRef,
    `${getReleaseName(config.name)}-app-secrets`,
  );
  assert.deepEqual(values.global.supabase.secretRefKey, {
    anonKey: "SUPABASE_ANON_KEY",
  });
});

test("inline secret mode keeps secrets in values (dev path)", () => {
  const config = cloneFixture("aws-self-hosted-minimal");
  const values = buildHelmValues(config, { secretMode: "inline" }) as Record<
    string,
    any
  >;
  assert.equal(
    values.supabase.secret.db.password,
    config.database.supabaseDbPassword,
  );
  // realtime keys derived (no shipped default) and present inline
  assert.ok(values.supabase.secret.realtime.secretKeyBase);
  assert.equal(values.supabase.secret.realtime.dbEncKey.length, 16);
  // no consolidated app secretRef in inline mode
  assert.equal(values.global.secrets?.secretRef ?? "", "");
});

test("buildDeploymentSecrets: app + supabase secrets with JWT-derived keys", () => {
  const config = cloneFixture("aws-self-hosted-minimal");
  const jwt = config.database.supabaseJwtSecret!;
  const byName = Object.fromEntries(
    buildDeploymentSecrets(config).map((s) => [s.name, s.stringData]),
  );
  const base = getReleaseName(config.name);
  assert.equal(byName[`${base}-app-secrets`].LICENSE_KEY, config.licenseKey);
  assert.equal(
    byName[`${base}-supabase-db`].password,
    config.database.supabaseDbPassword,
  );
  assert.equal(
    byName[`${base}-supabase-jwt`].anonKey,
    signSupabaseJwt("anon", jwt),
  );
  assert.equal(
    byName[`${base}-supabase-jwt`].serviceKey,
    signSupabaseJwt("service_role", jwt),
  );
  // realtime keys match the chart-side derivation + 16-byte DB_ENC_KEY
  const rt = deriveRealtimeSecrets(jwt);
  assert.equal(
    byName[`${base}-supabase-realtime`].SECRET_KEY_BASE,
    rt.secretKeyBase,
  );
  assert.equal(byName[`${base}-supabase-realtime`].DB_ENC_KEY.length, 16);
});

test("buildDeploymentSecrets includes external Postgres host/port and bootstrap creds", () => {
  const config = cloneFixture("aws-external-postgres");
  const byName = Object.fromEntries(
    buildDeploymentSecrets(config).map((s) => [s.name, s.stringData]),
  );
  const base = getReleaseName(config.name);

  assert.deepEqual(byName[`${base}-supabase-db`], {
    username: "postgres",
    password: config.database.supabaseDbPassword,
    database: "postgres",
    host: "db.cluster-xxxx.us-east-1.rds.amazonaws.com",
    port: "5432",
  });
  assert.deepEqual(byName[`${base}-supabase-db-bootstrap`], {
    "master-username": "postgres",
    "master-password": "master-pw-change-me",
    "service-password": config.database.supabaseDbPassword,
  });
});

test("external Postgres wires migrations.externalDb host/port for the migration hook", () => {
  // templates/migration-job.yaml reads DB_HOST from .Values.migrations.externalDb
  // (not supabase.externalDatabase). If unset, pg_isready gets an empty host and
  // the migrate hook hangs until Helm times out. Guards that regression.
  const config = cloneFixture("aws-external-postgres");
  const values = buildHelmValues(config, { secretMode: "k8s" }) as Record<
    string,
    any
  >;
  assert.ok(
    values.migrations?.externalDb,
    "migrations.externalDb must be set for external Postgres",
  );
  assert.ok(
    values.migrations.externalDb.host,
    "migration-hook DB_HOST must be non-empty",
  );
  assert.equal(
    values.migrations.externalDb.host,
    values.supabase.externalDatabase.host,
  );
  assert.equal(values.migrations.externalDb.port, "5432");
  // Migrations run as the master (bootstrap only sets service-role passwords, not
  // the master's), so DB_PASSWORD must come from the bootstrap Secret's
  // master-password, NOT the service password in <release>-supabase-db.
  assert.equal(
    values.migrations.externalDb.existingSecret,
    `${getReleaseName(config.name)}-supabase-db-bootstrap`,
  );
  assert.equal(values.migrations.externalDb.existingSecretKey, "master-password");
  // Bundled-Postgres deploys must NOT set it (chart uses the internal service).
  const internal = buildHelmValues(cloneFixture("aws-self-hosted-minimal"), {
    secretMode: "k8s",
  }) as Record<string, any>;
  assert.equal(internal.migrations?.externalDb, undefined);
});

test("supabase kong ingress carries Traefik websecure router annotations under TLS", () => {
  // The supabase subchart's kong ingress doesn't emit router.entrypoints/tls
  // itself, so Traefik only builds a web router and https://supabase.<domain>
  // 404s. The CLI must inject them (via the subchart's annotations passthrough).
  const config = cloneFixture("aws-self-hosted-minimal");
  const tls = buildHelmValues(config, {
    tlsEnabled: true,
    secretMode: "k8s",
  }) as Record<string, any>;
  const a = tls.supabase.kong.ingress.annotations;
  assert.equal(
    a["traefik.ingress.kubernetes.io/router.entrypoints"],
    "websecure",
  );
  assert.equal(a["traefik.ingress.kubernetes.io/router.tls"], "true");
  const notls = buildHelmValues(config, {
    tlsEnabled: false,
    secretMode: "k8s",
  }) as Record<string, any>;
  const b = notls.supabase.kong.ingress.annotations;
  assert.equal(b["traefik.ingress.kubernetes.io/router.entrypoints"], "web");
  assert.equal(b["traefik.ingress.kubernetes.io/router.tls"], "false");
});

test("automatic TLS bootstrap installs cert-manager before TLS resources", () => {
  const config = cloneFixture("aws-self-hosted-minimal");
  const values = buildHelmValues(config, {
    tlsEnabled: false,
    secretMode: "k8s",
  }) as Record<string, any>;

  assert.equal(values.global.tlsEnabled, false);
  assert.equal(values["cert-manager"].enabled, true);
  assert.equal(values.clusterIssuer.enabled, false);
});

// ===========================================================================
// Image registry / digest pinning (docker.io/rulebricks/* + global.imageRegistry)
// ===========================================================================

test("default image refs use the rulebricks/* split shape with no legacy hosts", () => {
  const config = cloneFixture("aws-self-hosted-minimal");
  const values = buildHelmValues(config) as Record<string, any>;

  // app/hps use the split { registry, repository } shape (host never in repo).
  assert.deepEqual(values.rulebricks.app.image.registry, "docker.io");
  assert.equal(values.rulebricks.app.image.repository, "rulebricks/app");
  assert.equal(values.rulebricks.hps.image.registry, "docker.io");
  assert.equal(values.rulebricks.hps.image.repository, "rulebricks/hps");

  // clickstack images keep the split shape too.
  assert.equal(values.clickstack.hyperdx.image.registry, "docker.io");
  assert.equal(values.clickstack.hyperdx.image.repository, "rulebricks/hyperdx");
  assert.equal(values.clickstack.collector.image.registry, "docker.io");
  assert.equal(
    values.clickstack.collector.image.repository,
    "rulebricks/clickstack-otel-collector",
  );
  assert.equal(values.clickstack.ferretdb.image.registry, "docker.io");
  assert.equal(
    values.clickstack.ferretdb.image.repository,
    "rulebricks/ferretdb",
  );
  assert.equal(
    values.clickstack.ferretdb.postgresImage.repository,
    "rulebricks/postgres-documentdb",
  );
  assert.equal(
    values["cluster-autoscaler"].image.repository,
    "docker.io/rulebricks/cluster-autoscaler",
  );
  // Derived from the bundled manifest snapshot so tag bumps don't break the test.
  assert.equal(
    values["cluster-autoscaler"].image.tag,
    bundledImageCatalog().image("cluster-autoscaler").tag,
  );

  // Whole-output guard: no dhi.io and no index.docker.io anywhere.
  const dump = JSON.stringify(values);
  assert.ok(!dump.includes("dhi.io"), "dhi.io must not appear in output");
  assert.ok(
    !dump.includes("index.docker.io"),
    "index.docker.io must not appear in output",
  );
  assert.ok(!dump.includes("grepplabs"), "grepplabs must not appear in output");
});

test("global.imageDigests is always present and threaded into global", () => {
  const config = cloneFixture("aws-self-hosted-minimal");
  const values = buildHelmValues(config) as Record<string, any>;
  assert.ok(
    values.global.imageDigests !== undefined,
    "global.imageDigests must be present",
  );
  assert.equal(typeof values.global.imageDigests, "object");
  // No imageRegistry override emitted when config.imageRegistry is unset.
  assert.equal(values.global.imageRegistry, undefined);
});

test("imageRegistry override rewrites every image host to the custom registry", () => {
  const config = cloneFixture("aws-self-hosted-minimal");
  config.imageRegistry = "myacr.azurecr.io";
  // Enable external-dns so its image block is emitted and can be asserted.
  config.dns = { provider: "route53", autoManage: true };
  const values = buildHelmValues(config) as Record<string, any>;
  const reg = "myacr.azurecr.io";

  // global passthrough
  assert.equal(values.global.imageRegistry, reg);

  // app / hps / clickstack / supabase split shapes
  assert.equal(values.rulebricks.app.image.registry, reg);
  assert.equal(values.rulebricks.app.image.repository, "rulebricks/app");
  assert.equal(values.rulebricks.hps.image.registry, reg);
  assert.equal(values.clickstack.hyperdx.image.registry, reg);
  assert.equal(values.clickstack.collector.image.registry, reg);
  assert.equal(values.clickstack.ferretdb.image.registry, reg);
  assert.equal(values.clickstack.ferretdb.postgresImage.registry, reg);
  assert.equal(values.supabase.db.image.registry, reg);

  // kube-prometheus-stack sub-images
  const kps = values["kube-prometheus-stack"];
  assert.equal(kps.prometheus.prometheusSpec.image.registry, reg);
  assert.equal(
    kps.prometheus.prometheusSpec.image.repository,
    "rulebricks/prometheus",
  );
  assert.equal(kps.alertmanager.alertmanagerSpec.image.registry, reg);
  assert.equal(
    kps.alertmanager.alertmanagerSpec.image.repository,
    "rulebricks/alertmanager",
  );
  assert.equal(kps.prometheusOperator.image.registry, reg);
  assert.equal(
    kps.prometheusOperator.image.repository,
    "rulebricks/prometheus-operator",
  );
  assert.equal(
    kps.prometheusOperator.prometheusConfigReloader.image.registry,
    reg,
  );
  assert.equal(
    kps.prometheusOperator.prometheusConfigReloader.image.repository,
    "rulebricks/prometheus-config-reloader",
  );
  assert.equal(
    kps.prometheusOperator.admissionWebhooks.patch.image.registry,
    reg,
  );
  assert.equal(
    kps.prometheusOperator.admissionWebhooks.patch.image.repository,
    "rulebricks/kube-webhook-certgen",
  );
  assert.equal(kps.grafana.image.registry, reg);
  assert.equal(kps.grafana.image.repository, "rulebricks/grafana");
  assert.equal(kps.grafana.sidecar.image.registry, reg);
  assert.equal(kps.grafana.sidecar.image.repository, "rulebricks/k8s-sidecar");
  assert.equal(kps["kube-state-metrics"].image.registry, reg);
  assert.equal(
    kps["kube-state-metrics"].image.repository,
    "rulebricks/kube-state-metrics",
  );
  assert.equal(kps["prometheus-node-exporter"].image.registry, reg);
  assert.equal(
    kps["prometheus-node-exporter"].image.repository,
    "rulebricks/node-exporter",
  );

  // cert-manager (registry + repository per component)
  const cm = values["cert-manager"];
  assert.equal(cm.image.registry, reg);
  assert.equal(cm.image.repository, "rulebricks/cert-manager-controller");
  assert.equal(cm.webhook.image.registry, reg);
  assert.equal(cm.webhook.image.repository, "rulebricks/cert-manager-webhook");
  assert.equal(cm.cainjector.image.registry, reg);
  assert.equal(
    cm.cainjector.image.repository,
    "rulebricks/cert-manager-cainjector",
  );
  assert.equal(cm.startupapicheck.image.registry, reg);
  assert.equal(
    cm.startupapicheck.image.repository,
    "rulebricks/cert-manager-startupapicheck",
  );
  assert.equal(cm.acmesolver.image.registry, reg);
  assert.equal(
    cm.acmesolver.image.repository,
    "rulebricks/cert-manager-acmesolver",
  );

  // traefik (registry + repository)
  assert.equal(values.traefik.image.registry, reg);
  assert.equal(values.traefik.image.repository, "rulebricks/traefik");

  // keda (global.image.registry host + per-comp repositories)
  assert.equal(values.keda.global.image.registry, reg);
  assert.equal(values.keda.image.keda.registry, reg);
  assert.equal(values.keda.image.keda.repository, "rulebricks/keda");
  assert.equal(
    values.keda.image.metricsApiServer.repository,
    "rulebricks/keda-metrics-apiserver",
  );
  assert.equal(
    values.keda.image.webhooks.repository,
    "rulebricks/keda-admission-webhooks",
  );

  // vector + external-dns + cluster-autoscaler (full-path repository incl. host)
  assert.equal(values.vector.image.repository, `${reg}/rulebricks/vector`);
  assert.equal(
    values["external-dns"].image.repository,
    `${reg}/rulebricks/external-dns`,
  );
  assert.equal(
    values["cluster-autoscaler"].image.repository,
    `${reg}/rulebricks/cluster-autoscaler`,
  );

  // Every image host is the custom registry: no docker.io image refs remain.
  const dump = JSON.stringify(values);
  assert.ok(!dump.includes("dhi.io"));
  assert.ok(!dump.includes("index.docker.io"));
  assert.ok(
    !dump.includes('"docker.io/rulebricks'),
    "no full docker.io/rulebricks path refs remain when overridden",
  );
});

test("AWS deploys match the cluster minor without changing the registry", async () => {
  const catalog = bundledImageCatalog();
  const aws = cloneFixture("aws-self-hosted-minimal");
  aws.imageRegistry = "mirror.example.com";
  const values = buildHelmValues(aws) as Record<string, any>;
  for (const minor of ["1.34", "1.35", "1.36"]) {
    await selectAutoscalerImage(values, catalog, async () => `v${minor}.8-eks-123`);
    const image = values["cluster-autoscaler"].image;
    assert.equal(image.repository, "mirror.example.com/rulebricks/cluster-autoscaler");
    assert.ok(image.tag.startsWith(`${minor}.`));
  }
  await assert.rejects(
    selectAutoscalerImage(values, catalog, async () => "v1.99.0"),
    /no cluster-autoscaler image/,
  );
  values["cluster-autoscaler"].enabled = false;
  await selectAutoscalerImage(values, catalog, async () => assert.fail("disabled"));
});

test("an AWS upgrade keeps autoscaling disabled until deploy checks identity", () => {
  const aws = cloneFixture("aws-self-hosted-minimal");
  const saved = buildHelmValues(aws, { clusterAutoscalerIdentityMissing: true });
  const updated = buildDeployValues(saved, aws);
  assert.deepEqual(updated["cluster-autoscaler"], { enabled: false });
  const verified = buildDeployValues(updated, aws, { clusterAutoscalerIdentityMissing: false });
  assert.deepEqual(verified["cluster-autoscaler"], buildHelmValues(aws)["cluster-autoscaler"]);
});

test("cluster-autoscaler enabled on AWS with cluster name + region, disabled elsewhere", () => {
  const aws = cloneFixture("aws-self-hosted-minimal");
  const awsValues = buildHelmValues(aws) as Record<string, any>;
  assert.deepEqual(awsValues["cluster-autoscaler"], {
    enabled: true,
    cloudProvider: "aws",
    autoDiscovery: { clusterName: aws.infrastructure.clusterName },
    awsRegion: aws.infrastructure.region,
    image: {
      repository: "docker.io/rulebricks/cluster-autoscaler",
      tag: bundledImageCatalog().image("cluster-autoscaler").tag,
      pullSecrets: [`${getReleaseName(aws.name)}-regcred`],
    },
  });

  // GKE/AKS node pools autoscale natively - the subchart must stay off.
  const gcp = cloneFixture("gcp-external-postgres");
  const gcpValues = buildHelmValues(gcp) as Record<string, any>;
  assert.deepEqual(gcpValues["cluster-autoscaler"], { enabled: false });

  // Without a cluster name the autoscaler cannot auto-discover ASGs.
  const noCluster = cloneFixture("aws-self-hosted-minimal");
  noCluster.infrastructure.clusterName = "";
  const noClusterValues = buildHelmValues(noCluster) as Record<string, any>;
  assert.deepEqual(noClusterValues["cluster-autoscaler"], { enabled: false });
});

test("per-chart imagePullSecrets are still emitted for private rulebricks/*", () => {
  const config = cloneFixture("aws-self-hosted-minimal");
  const values = buildHelmValues(config) as Record<string, any>;
  const expected = [{ name: `${getReleaseName(config.name)}-regcred` }];

  assert.deepEqual(values.global.imagePullSecrets, expected);
  assert.deepEqual(
    values["strimzi-kafka-operator"].image.imagePullSecrets,
    expected,
  );
  assert.deepEqual(values.traefik.deployment.imagePullSecrets, expected);
  assert.deepEqual(values.keda.imagePullSecrets, expected);
  assert.deepEqual(values.vector.image.pullSecrets, expected);
  assert.deepEqual(values["cluster-autoscaler"].image.pullSecrets, [
    `${getReleaseName(config.name)}-regcred`,
  ]);

  // global has no legacy dhi.io reference.
  assert.ok(!JSON.stringify(values.global).includes("dhi.io"));
});

test("external DB CA bundle: Azure gets embedded roots, GCP/embedded get none", async () => {
  // Azure Flexible Server forces TLS (require_secure_transport) and Studio's
  // per-request connection strings cannot carry sslmode, so the resolver must
  // hand postgres-meta the embedded public roots - no network fetch involved.
  const azure = cloneFixture("azure-external-postgres");
  const azureCa = await resolveExternalDbSslRootCert(azure);
  assert.equal(azureCa, AZURE_POSTGRES_CA_BUNDLE);
  // All three roots from Microsoft's CA-migration guidance.
  assert.equal((azureCa?.match(/BEGIN CERTIFICATE/g) ?? []).length, 3);

  // Hostname fallback for configs that omit the provider field.
  const noProvider = cloneFixture("azure-external-postgres");
  delete (noProvider.externalServices!.postgres!.external as { provider?: string })
    .provider;
  assert.equal(
    await resolveExternalDbSslRootCert(noProvider),
    AZURE_POSTGRES_CA_BUNDLE,
  );

  // Cloud SQL's server CA is private and per-instance: never auto-resolved.
  const gcp = cloneFixture("gcp-external-postgres");
  assert.equal(await resolveExternalDbSslRootCert(gcp), undefined);

  // Embedded (in-cluster) postgres: nothing to resolve.
  const embedded = cloneFixture("aws-self-hosted-minimal");
  assert.equal(await resolveExternalDbSslRootCert(embedded), undefined);

  // The resolved bundle flows through generation into the chart seam.
  const values = buildHelmValues(azure, { dbSslRootCert: azureCa }) as Record<
    string,
    any
  >;
  assert.equal(values.supabase.externalDatabase.sslRootCert, azureCa);
});

test("ACS API-key email: relay values, host override, empty creds (inline mode)", () => {
  const config = cloneFixture("azure-acs-api-email");
  // The stored host embeds a release name that may be stale (deployment
  // renamed since the wizard ran); generation must recompute it.
  config.smtp.host = "rulebricks-old-name-smtp-relay";
  const values = buildHelmValues(config, { secretMode: "inline" }) as Record<
    string,
    any
  >;

  const relayHost = `${getReleaseName(config.name)}-smtp-relay`;
  assert.equal(values.global.smtp.host, relayHost);
  assert.equal(values.global.smtp.port, 1025);
  // Credential-less by design: the relay ignores SMTP AUTH and GoTrue
  // refuses AUTH over plaintext to non-localhost hosts.
  assert.equal(values.global.smtp.user, "");
  assert.equal(values.global.smtp.pass, "");
  assert.equal(values.global.smtp.from, config.smtp.from);

  assert.equal(values.smtpRelay.enabled, true);
  assert.equal(values.smtpRelay.senderAddress, config.smtp.from);
  assert.equal(
    values.smtpRelay.connectionString,
    config.smtp.acsApi!.connectionString,
  );
  assert.equal(
    values.smtpRelay.image.repository,
    "rulebricks/smtp-acs-bridge",
  );
  assert.ok(values.smtpRelay.image.tag, "relay image tag resolves");

  // Inline relay values pass the chart schema: smtpRelay.enabled exempts the
  // empty global.smtp.user/pass from the inline SMTP-credentials rule while
  // licenseKey stays required.
  const result = validateHelmValues(values);
  assert.ok(
    result.valid,
    `inline relay values should satisfy the chart schema:\n${result.errors.join("\n")}`,
  );
});

test("ACS API-key email: k8s mode moves the connection string to the Secret seam", () => {
  const config = cloneFixture("azure-acs-api-email");
  const values = buildHelmValues(config, { secretMode: "k8s" }) as Record<
    string,
    any
  >;
  const names = deploymentSecretNames(config);

  assert.equal(values.smtpRelay.enabled, true);
  assert.equal(values.smtpRelay.connectionString, undefined);
  assert.deepEqual(values.smtpRelay.existingSecret, {
    name: names.smtpRelay,
    connectionStringKey: "connection-string",
  });
  // The supabase smtp secretRef stays on its usual seam (with EMPTY
  // username/password inside): dropping it would make the subchart render
  // its own Secret under the same name - an ownership conflict when
  // upgrading a deployment that already has the CLI/ESO-owned Secret.
  assert.deepEqual(values.supabase.secret.smtp, { secretRef: names.smtp });
  // The connection string never leaks into the redacted values.
  assert.ok(!JSON.stringify(values).includes("accesskey"));

  const result = validateHelmValues(values);
  assert.ok(
    result.valid,
    `k8s-mode relay values should satisfy the chart schema:\n${result.errors.join("\n")}`,
  );
});

test("ACS API-key email: config survives values import and wizard validation", () => {
  const config = cloneFixture("azure-acs-api-email");
  const values = buildHelmValues(config, { secretMode: "k8s" }) as Record<
    string,
    any
  >;

  // configure's values->config import keeps acsApi: the redacted values carry
  // only the existingSecret reference, the config remains the connection
  // string's source of truth.
  const imported = applyHelmValuesToConfig(config, values);
  assert.equal(
    imported.smtp.acsApi?.connectionString,
    config.smtp.acsApi!.connectionString,
  );
  assert.equal(imported.smtp.user, "");
  const parsed = DeploymentConfigSchema.safeParse(imported);
  assert.ok(
    parsed.success,
    `imported relay config should parse: ${
      parsed.success ? "" : JSON.stringify(parsed.error.issues, null, 2)
    }`,
  );

  // The wizard accepts empty SMTP creds in relay mode - and still requires
  // them for every other provider.
  const state = configToWizardState(imported);
  assert.equal(
    collectConfigIssues(state).some((issue) => issue.includes("SMTP")),
    false,
  );
  const nonRelay = configToWizardState(cloneFixture("aws-self-hosted-minimal"));
  assert.equal(
    collectConfigIssues({
      ...nonRelay,
      smtpUser: "",
      smtpPass: "",
    }).some((issue) => issue.includes("SMTP")),
    true,
  );

  // Rejects a config with empty creds but NO acsApi (zod superRefine).
  const broken = cloneFixture("azure-acs-api-email");
  delete broken.smtp.acsApi;
  const brokenResult = DeploymentConfigSchema.safeParse(broken);
  assert.equal(brokenResult.success, false);
  assert.ok(
    brokenResult.error!.issues.some(
      (issue) => issue.path.join(".") === "smtp.user",
    ),
  );
});
