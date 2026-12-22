import test from "node:test";
import assert from "node:assert/strict";
import { cleanupStaleConfig } from "./cleanupStaleConfig.js";
import { planCleanup, type Resource } from "../lib/staleConfigCleanup.js";
import { deploymentSecretNames } from "../lib/helmValues.js";
import { buildConfigMatrix } from "../lib/configFixtures.js";
import { buildDeploymentSecrets, deploymentSecretLabels } from "../lib/secrets.js";
import { esoSecretInventory } from "../lib/eso.js";

function fixture() {
  const config = buildConfigMatrix().find((c) => c.name === "azure-acs-api-email")!.config;
  config.secrets = { backend: "cluster" };
  config.name = "qa";
  const release = "rulebricks-qa";
  const names = deploymentSecretNames(config);
  const { app, smtp, smtpRelay } = names;
  const resources: Resource[] = [];
  const obj = (kind: string, name: string, spec?: any) => {
    const r: Resource = {
      kind,
      metadata: {
        name,
        namespace: release,
        uid: "id-" + name + kind,
        resourceVersion: "1",
        generation: 1,
        annotations: { "meta.helm.sh/release-name": release, "meta.helm.sh/release-namespace": release },
        labels: deploymentSecretLabels(config),
      },
      spec,
    };
    resources.push(r);
    return r;
  };
  const secret = (name: string, keys: string[]) => {
    const r = obj("Secret", name);
    r.type = "Opaque";
    r.data = Object.fromEntries(keys.map((k) => [k, Buffer.from("canary-" + k).toString("base64")]));
    return r;
  };
  const appSecret = secret(app, [
    "SMTP_USER",
    "SMTP_PASS",
    "SSO_CLIENT_ID",
    "SSO_CLIENT_SECRET",
    "JWT_SECRET",
    "KAFKA_SASL_USERNAME",
    "KAFKA_SASL_PASSWORD",
    "SUPABASE_SERVICE_KEY",
    "CUSTOM",
  ]);
  const smtpSecret = secret(smtp, ["username", "password", "custom"]);
  const cm = obj("ConfigMap", release + "-app-config");
  cm.data = {
    SMTP_HOST: smtpRelay,
    SMTP_PORT: "1025",
    KAFKA_BROKERS: release + "-kafka-kafka-bootstrap." + release + ".svc.cluster.local:9092",
  };
  const bridge = obj("ConfigMap", release + "-app-ch-1");
  bridge.data = { CLICKHOUSE_DECISION_LOGS_MODE: "clickhouse" };
  const from = (secret: string, key: string, name = key) => ({
    name,
    valueFrom: { secretKeyRef: { name: secret, key } },
  });
  const dep = (name: string, env: any[], envFrom: any[] = []) => {
    const r = obj("Deployment", release + "-" + name, {
      replicas: 1,
      template: { metadata: {}, spec: { containers: [{ name, env, envFrom }] } },
    });
    r.status = { observedGeneration: 1, readyReplicas: 1, updatedReplicas: 1, replicas: 1 };
    return r;
  };
  const imports = [{ configMapRef: { name: cm.metadata.name } }, { secretRef: { name: app } }];
  const main = dep(
    "app",
    [from(app, "SMTP_USER"), from(app, "SMTP_PASS")],
    [imports[0], { configMapRef: { name: bridge.metadata.name, optional: true } }, imports[1]],
  );
  const worker = dep("hps-worker", [], imports);
  const auth = dep("supabase-auth", [
    { name: "GOTRUE_SMTP_HOST", value: smtpRelay },
    { name: "GOTRUE_SMTP_PORT", value: "1025" },
    from(smtp, "username", "GOTRUE_SMTP_USER"),
    from(smtp, "password", "GOTRUE_SMTP_PASS"),
  ]);
  const relay = dep("smtp-relay", [from(smtpRelay, "connection-string", "ACS_CONNECTION_STRING")]);
  const selector = { "app.kubernetes.io/name": "smtp-relay", "app.kubernetes.io/instance": release };
  relay.spec!.template.metadata.labels = selector;
  obj("Service", smtpRelay, { selector, ports: [{ port: 1025, targetPort: 1025 }] });
  const values: any = {
    global: { secrets: { secretRef: app }, sso: { enabled: false }, smtp: { host: smtpRelay, port: 1025 } },
    supabase: { secret: { smtp: { secretRef: smtp } } },
    smtpRelay: { enabled: true, existingSecret: { name: smtpRelay } },
    kafka: { enabled: true },
    rulebricks: { app: { logging: { kafkaBrokers: "" } } },
  };
  return {
    config,
    values,
    resources,
    cm,
    bridge,
    appSecret,
    smtpSecret,
    main,
    worker,
    auth,
    relay,
    names,
    obj,
    from,
  };
}

test("allows only SMTP blanks and removal of embedded Kafka SASL fields", () => {
  const f = fixture();
  const plan = planCleanup(f);
  assert.deepEqual(
    plan.targets.map((t) => t.changes),
    [
      {
        SMTP_USER: "",
        SMTP_PASS: "",
        KAFKA_SASL_USERNAME: null,
        KAFKA_SASL_PASSWORD: null,
      },
      { username: "", password: "" },
    ],
  );
  assert.deepEqual(plan.workloads, [f.main, f.worker, f.auth]);
  assert.doesNotMatch(JSON.stringify(plan.notes), /canary/);
});

test("direct SMTP and external Kafka are protected by both configuration and live checks", () => {
  const f = fixture();
  f.config.smtp.acsApi = undefined;
  f.config.externalServices = { kafka: { mode: "external" } };
  assert.equal(planCleanup(f).targets.length, 0);
  const g = fixture();
  g.values.kafka.enabled = false;
  g.values.smtpRelay.enabled = false;
  assert.equal(planCleanup(g).targets.length, 0);
});

test("a custom SMTP mapping, bad host, unready relay or missing half blocks the pair", () => {
  for (const mutate of [
    (f: ReturnType<typeof fixture>) => delete f.smtpSecret.data!.username,
    (f: ReturnType<typeof fixture>) =>
      (f.auth.spec!.template.spec.containers[0].env[0].value = "direct.example.org"),
    (f: ReturnType<typeof fixture>) => (f.values.supabase.secret.smtp.secretRefKey = { password: "custom" }),
    (f: ReturnType<typeof fixture>) => (f.relay.status!.readyReplicas = 0),
    (f: ReturnType<typeof fixture>) => (f.cm.data!.SMTP_PORT = "465"),
    (f: ReturnType<typeof fixture>) => (f.smtpSecret.immutable = true),
  ]) {
    const f = fixture();
    mutate(f);
    const t = planCleanup(f).targets;
    assert.equal(t.length, 1);
    assert(!("SMTP_PASS" in t[0].changes));
  }
});

test("unknown owners, unrelated controllers, envFrom, volumes and unexpected settings block writes", () => {
  for (const mutate of [
    (f: ReturnType<typeof fixture>) => (f.appSecret.metadata.labels = {}),
    (f: ReturnType<typeof fixture>) =>
      (f.appSecret.metadata.ownerReferences = [{ kind: "ExternalSecret", name: "owned", uid: "other" }]),
    (f: ReturnType<typeof fixture>) =>
      f.obj("CronJob", "custom", {
        jobTemplate: {
          spec: {
            template: {
              spec: {
                initContainers: [{ name: "custom", envFrom: [{ secretRef: { name: f.names.app } }] }],
              },
            },
          },
        },
      }),
    (f: ReturnType<typeof fixture>) =>
      f.obj("Pod", "standalone", {
        volumes: [{ projected: { sources: [{ secret: { name: f.names.app } }] } }],
      }),
    (f: ReturnType<typeof fixture>) => (f.bridge.data!.KAFKA_BROKERS = "unknown"),
    (f: ReturnType<typeof fixture>) => (f.values.global.secrets.secretRefKeys = { smtpPass: "CUSTOM" }),
    (f: ReturnType<typeof fixture>) =>
      f.worker.spec!.template.spec.containers[0].envFrom.push({ secretRef: { name: "other" } }),
    (f: ReturnType<typeof fixture>) => (f.config.secrets = { backend: "byo-secret-store" as const }),
  ]) {
    const f = fixture();
    mutate(f);
    assert.equal(planCleanup(f).targets.length, 0);
  }
});

test("an active reference vetoes removal even with the feature disabled", () => {
  const f = fixture();
  f.auth.spec!.template.spec.containers[0].env.push(
    f.from(f.names.app, "SSO_CLIENT_SECRET", "GOTRUE_EXTERNAL_AZURE_SECRET"),
  );
  f.obj("TriggerAuthentication", "keda", {
    secretTargetRef: [{ name: f.names.app, key: "KAFKA_SASL_PASSWORD" }],
  });
  const app = planCleanup(f).targets[0];
  assert.deepEqual(app.changes, { SMTP_USER: "", SMTP_PASS: "" });
  const g = fixture();
  g.worker.spec!.template.spec.containers[0].env.push({ name: "KAFKA_SASL_MECHANISM", value: "plain" });
  assert(!("KAFKA_SASL_PASSWORD" in planCleanup(g).targets[0].changes));
});

test("custom sign-in settings referencing SMTP or Kafka variables block the corresponding cleanup", () => {
  const f = fixture();
  f.auth.spec!.template.spec.containers[0].env.push({
    name: "GOTRUE_EXTERNAL_AZURE_SECRET",
    value: "$(GOTRUE_SMTP_PASS)",
  });
  f.main.spec!.template.spec.containers[0].env.push({
    name: "SSO_CLIENT_SECRET",
    value: "$(KAFKA_SASL_PASSWORD)",
  });
  assert.deepEqual(planCleanup(f).targets, []);
});

test("redeployment cannot re-seed stale credentials retained under embedded Kafka", () => {
  const f = fixture();
  f.config.externalServices = {
    kafka: {
      mode: "embedded",
      external: { sasl: { mechanism: "plain", username: "test", password: "fixture" } },
    },
  };
  const fields = () => buildDeploymentSecrets(f.config).find((t) => t.name === f.names.app)!.stringData;
  assert.equal(fields().KAFKA_SASL_PASSWORD, undefined);
  f.config.externalServices.kafka!.mode = "external";
  assert.equal(fields().KAFKA_SASL_PASSWORD, "fixture");
});

function simulate(f = fixture()) {
  const logs: string[] = [],
    writes: string[] = [],
    argv: string[] = [];
  const io = {
    log: (s: string) => logs.push(s),
    pause: async () => {},
    confirm: async () => true,
    load: async () => f.config,
    run: async (tool: string, args: string[], input?: string) => {
      argv.push([tool, ...args].join(" "));
      if (tool === "helm")
        return JSON.stringify(args[0] === "history" ? [{ status: "deployed", revision: 1 }] : f.values);
      assert.equal(tool, "kubectl");
      const [action, kind, id] = args.slice(5);
      if (action === "config") return "rulebricks-cluster";
      if (action === "api-resources")
        return "externalsecrets.external-secrets.io\ntriggerauthentications.keda.sh";
      if (action === "get" && kind.includes(","))
        return JSON.stringify({
          items: f.resources.filter((r) => !["ConfigMap", "Secret", "Service"].includes(r.kind)),
        });
      if (action === "get")
        return JSON.stringify(
          f.resources.find((r) => r.metadata.name === id && r.kind.toLowerCase() === kind.split(".")[0]),
        );
      if (action === "patch") {
        writes.push(kind + " " + id);
        const r = f.resources.find((r) => r.metadata.name === id && r.kind.toLowerCase() === kind)!;
        const patch = JSON.parse(args[args.indexOf("-p") + 1]);
        assert.equal(patch[0].value, r.metadata.uid);
        assert.equal(patch[1].value, kind === "secret" ? r.metadata.resourceVersion : r.metadata.generation);
        if (kind === "secret")
          for (const op of patch.slice(2)) {
            const k = op.path.split("/")[2];
            if (op.op === "remove") delete r.data![k];
            else {
              assert.equal(op.value, "");
              r.data![k] = "";
            }
          }
        return "";
      }
      if (action === "rollout") return "";
      throw Error("unexpected command");
    },
  };
  return { f, logs, writes, argv, io };
}
const options = { context: "qa" };
test("preview reads only, apply verifies scoped patches and restarts, repeated run is empty", async () => {
  const { io, writes, logs, argv, f } = simulate();
  const before = { ...f.appSecret.data };
  await cleanupStaleConfig("qa", options, io);
  assert.deepEqual([...writes], []);
  await cleanupStaleConfig("qa", { ...options, apply: true, restart: true }, io);
  assert.equal(writes.filter((s) => s.startsWith("deployment")).length, 3);
  assert.equal(writes.filter((s) => s.startsWith("secret")).length, 2);
  for (const k of ["SSO_CLIENT_ID", "SSO_CLIENT_SECRET", "JWT_SECRET", "SUPABASE_SERVICE_KEY", "CUSTOM"])
    assert.equal(f.appSecret.data![k], before[k]);
  assert.equal(f.appSecret.data!.SMTP_PASS, "");
  assert(!("KAFKA_SASL_PASSWORD" in f.appSecret.data!));
  await cleanupStaleConfig("qa", { ...options, apply: true }, io);
  assert.equal(writes.length, 5);
  const trace = [...logs, ...argv].join(" ");
  for (const v of Object.values(before)) assert(!trace.includes(v));
  assert.doesNotMatch(trace, /canary|SSO_CLIENT/);
});
test("SSO alone never prompts, writes or restarts, regardless of local or deployed SSO state", async () => {
  for (const local of [false, true])
    for (const deployed of [false, true]) {
      const { f, io, logs, writes } = simulate();
      f.config.features.sso.enabled = local;
      f.values.global.sso.enabled = deployed;
      if (deployed) f.cm.data!.SSO_ENABLED = "1";
      for (const k of ["SMTP_USER", "SMTP_PASS"]) f.appSecret.data![k] = "";
      for (const k of ["username", "password"]) f.smtpSecret.data![k] = "";
      for (const k of ["KAFKA_SASL_USERNAME", "KAFKA_SASL_PASSWORD"]) delete f.appSecret.data![k];
      const before = { ...f.appSecret.data };
      io.confirm = async () => assert.fail("unexpected confirmation");
      await cleanupStaleConfig("qa", { ...options, apply: true, restart: true }, io);
      assert.deepEqual(f.appSecret.data, before);
      assert.deepEqual(writes, []);
      assert.doesNotMatch(logs.join(" "), /SSO/i);
    }
});
test("context errors, cancellation, races and malformed CLI output never cause a write or expose secrets", async () => {
  for (const mode of ["cluster", "cancel", "resourceVersion", "feature", "parse", "access"]) {
    const { io, writes, logs, f } = simulate();
    if (mode === "cluster") f.config.infrastructure.clusterName = "different";
    if (mode === "cancel") io.confirm = async () => false;
    if (mode === "resourceVersion")
      io.confirm = async () => {
        f.appSecret.metadata.resourceVersion = "2";
        return true;
      };
    if (mode === "feature")
      io.confirm = async () => {
        f.values.kafka.enabled = false;
        return true;
      };
    if (mode === "parse" || mode === "access")
      io.run = async () => {
        if (mode === "access") throw Error("canary");
        return "canary";
      };
    await assert.rejects(
      cleanupStaleConfig("qa", { ...options, apply: true }, io),
      (e) => e instanceof Error && !e.message.includes("canary"),
    );
    assert.equal(writes.length, 0);
    assert(!logs.join("").includes("canary"));
  }
});

test("Azure requires the exact Ready ESO binding to a dedicated Key Vault entry", () => {
  const f = fixture();
  f.config.secrets = { backend: "azure-key-vault", azure: { vaultName: "example-vault" } };
  const store = f.obj("SecretStore", "rulebricks-secrets", {
    provider: { azurekv: { vaultUrl: "https://example-vault.vault.azure.net" } },
  });
  store.status = { conditions: [{ type: "Ready", status: "True" }] };
  const key = esoSecretInventory(f.config).find((e) => e.k8sName === f.names.app)!.remoteKey;
  const ext = f.obj("ExternalSecret", f.names.app, {
    secretStoreRef: { name: store.metadata.name, kind: "SecretStore" },
    refreshInterval: "1h",
    target: { name: f.names.app, creationPolicy: "Owner" },
    dataFrom: [{ extract: { key } }],
  });
  ext.status = store.status;
  f.appSecret.metadata.ownerReferences = [
    { controller: true, kind: "ExternalSecret", uid: ext.metadata.uid, name: ext.metadata.name },
  ];
  const plan = planCleanup(f);
  assert.equal(plan.targets[0]?.azure?.key, key);
  assert(!("SMTP_PASS" in plan.targets[0].changes)); // Supabase SMTP lacks ownership
  ext.spec!.refreshPolicy = "CreatedOnce";
  assert.equal(planCleanup(f).targets.length, 0);
  ext.spec!.refreshPolicy = "Periodic";
  f.obj("ExternalSecret", "other", { dataFrom: [{ extract: { key: "secret/" + key.toUpperCase() } }] });
  assert.equal(planCleanup(f).targets.length, 0);
});

test("Azure changes only the source bundle, refreshes ESO and confirms synchronization", async () => {
  const { io, f, writes, argv, logs } = simulate();
  // Only Kafka SASL fields are stale in this case. The SMTP relay already has blank fields.
  for (const k of ["SMTP_PASS", "SMTP_USER"]) f.appSecret.data![k] = "";
  for (const k of ["password", "username"]) f.smtpSecret.data![k] = "";
  f.config.secrets = { backend: "azure-key-vault", azure: { vaultName: "qa-vault" } };
  const store = f.obj("SecretStore", "rulebricks-secrets", {
    provider: { azurekv: { vaultUrl: "https://qa-vault.vault.azure.net" } },
  });
  store.status = { conditions: [{ type: "Ready", status: "True" }] };
  const key = esoSecretInventory(f.config).find((e) => e.k8sName === f.names.app)!.remoteKey;
  const ext = f.obj("ExternalSecret", f.names.app, {
    secretStoreRef: { name: store.metadata.name, kind: "SecretStore" },
    refreshInterval: "1h",
    target: { name: f.names.app, creationPolicy: "Owner" },
    dataFrom: [{ extract: { key } }],
  });
  ext.status = store.status;
  f.appSecret.metadata.ownerReferences = [
    { controller: true, kind: "ExternalSecret", uid: ext.metadata.uid, name: ext.metadata.name },
  ];
  const before = { ...f.appSecret.data };
  const url = "https://qa-vault.vault.azure.net/secrets/" + key + "/";
  let id = url + "1".repeat(32);
  let vault = Object.fromEntries(
    Object.entries(before).map(([k, v]) => [k, Buffer.from(v, "base64").toString()]),
  );
  const base = io.run;
  let versions = 0,
    syncs = 0;
  io.run = async (tool, args, input) => {
    if (tool === "az") {
      assert(!args.join(" ").includes("canary"));
      assert(args.includes(url.slice(0, -1) + "?api-version=2025-07-01"));
      if (args[2] === "put") {
        assert(args.includes("@-"));
        versions++;
        id = url + "2".repeat(32);
        vault = JSON.parse(JSON.parse(input!).value);
        return JSON.stringify(id);
      }
      return JSON.stringify({ id, attributes: { enabled: true }, value: JSON.stringify(vault) });
    }
    if (args.includes("annotate")) {
      assert(args.includes("--resource-version=1"));
      syncs++;
      f.appSecret.data = Object.fromEntries(
        Object.entries(vault).map(([k, v]) => [k, Buffer.from(v).toString("base64")]),
      );
      return "";
    }
    if (args.includes("secretstore.external-secrets.io")) return JSON.stringify(store);
    return base(tool, args, input);
  };
  await cleanupStaleConfig("qa", options, io);
  assert.equal(versions, 0);
  await cleanupStaleConfig("qa", { ...options, apply: true }, io);
  assert.equal(versions, 1);
  assert.equal(syncs, 1);
  assert.deepEqual(writes, []);
  assert.equal(f.appSecret.data!.JWT_SECRET, before.JWT_SECRET);
  assert.equal(f.appSecret.data!.CUSTOM, before.CUSTOM);
  for (const k of ["SSO_CLIENT_ID", "SSO_CLIENT_SECRET"]) {
    assert.equal(f.appSecret.data![k], before[k]);
    assert.equal(vault[k], Buffer.from(before[k], "base64").toString());
  }
  assert.equal(vault.KAFKA_SASL_PASSWORD, undefined);
  assert(![...logs, ...argv].join("").includes("canary"));
});
test("refuses to run with conflicting flags, a paused rollout or a legacy cached Secret", async () => {
  const { f, io, writes } = simulate();
  await assert.rejects(cleanupStaleConfig("qa", { ...options, dryRun: true, apply: true }, io), /Choose/);
  f.main.spec!.paused = true;
  await assert.rejects(cleanupStaleConfig("qa", { ...options, restart: true, apply: true }, io), /paused/);
  f.appSecret.metadata.annotations!["kubectl.kubernetes.io/last-applied-configuration"] = "canary";
  assert.equal(planCleanup(f).targets.length, 0);
  assert.equal(writes.length, 0);
});
