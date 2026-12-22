import { deploymentSecretNames } from "./helmValues.js";
import { deploymentSecretLabels } from "./secrets.js";
import { esoSecretInventory } from "./eso.js";
import { getNamespace, getReleaseName, type DeploymentConfig } from "../types/index.js";

// Unstructured Kubernetes/Helm responses stay inside the inspector. No values,
// even masked ones, are included in the report, patch or confirmation text.
export type Resource = {
  kind: string;
  metadata: {
    name: string;
    namespace: string;
    uid: string;
    resourceVersion: string;
    generation?: number;
    deletionTimestamp?: string;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
    ownerReferences?: { kind: string; name: string; uid: string; controller?: boolean }[];
  };
  spec?: Record<string, any>;
  status?: Record<string, any>;
  data?: Record<string, string>;
  type?: string;
  immutable?: boolean;
};
export type Inspection = {
  config: DeploymentConfig;
  values: Record<string, any>;
  resources: Resource[];
};
export type Target = {
  secret: Resource;
  changes: Record<string, "" | null>;
  azure?: { vault: string; key: string; external: Resource; version?: string };
};
export type Plan = {
  targets: Target[];
  workloads: Resource[];
  notes: string[];
};

// Positive allowlist shared by the Kubernetes and Key Vault write paths.
// A new planner rule cannot silently expand which settings this command edits.
export function assertCleanupFields(changes: Record<string, string | null>) {
  for (const [field, value] of Object.entries(changes)) {
    if (value === "" && ["SMTP_USER", "SMTP_PASS", "username", "password"].includes(field)) continue;
    if (value === null && ["KAFKA_SASL_USERNAME", "KAFKA_SASL_PASSWORD"].includes(field)) continue;
    throw new Error("Only stale SMTP and Kafka fields may be changed.");
  }
}

function deploymentOwner(item: Resource, resources: Resource[]): Resource | undefined {
  if (item.kind === "Deployment") return item;
  if (item.kind !== "Pod" && item.kind !== "ReplicaSet") return;
  const ref = item.metadata.ownerReferences?.find((o) => o.controller);
  if (ref?.kind !== (item.kind === "Pod" ? "ReplicaSet" : "Deployment")) return;
  const parent = resources.find(
    (r) => r.kind === ref.kind && r.metadata.uid === ref.uid && r.metadata.name === ref.name,
  );
  return parent && deploymentOwner(parent, resources);
}

function ready(d?: Resource) {
  return (
    d &&
    !d.metadata.deletionTimestamp &&
    d.metadata.generation &&
    d.status?.observedGeneration === d.metadata.generation &&
    d.spec?.replicas > 0 &&
    d.status?.readyReplicas === d.spec?.replicas &&
    d.status?.updatedReplicas === d.spec?.replicas &&
    d.status?.replicas === d.spec?.replicas
  );
}

function source(scope: Inspection, secret: Resource): Target | string {
  const { config, resources } = scope;
  const ns = getNamespace(config.name);
  const labels = deploymentSecretLabels(config);
  const owned = (r: Resource) =>
    r.metadata.namespace === ns &&
    r.metadata.uid &&
    r.metadata.resourceVersion &&
    !r.metadata.deletionTimestamp &&
    Object.entries(labels).every(([k, v]) => r.metadata.labels?.[k] === v);
  if (secret.metadata.annotations?.["kubectl.kubernetes.io/last-applied-configuration"])
    return "Review legacy last-applied annotation before changing stored credentials";
  if (
    secret.kind !== "Secret" ||
    !owned(secret) ||
    secret.type !== "Opaque" ||
    secret.immutable ||
    !secret.data ||
    !Object.values(secret.data).every((v) => typeof v === "string")
  )
    return "Requires a mutable, explicitly CLI-owned Opaque Secret";
  const name = secret.metadata.name;
  const owners = secret.metadata.ownerReferences ?? [];
  const external = resources.filter(
    (r) => r.kind === "ExternalSecret" && (r.spec?.target?.name || r.metadata.name) === name,
  );
  const backend = config.secrets?.backend ?? "cluster";
  if (backend === "cluster") {
    if (
      external.length ||
      owners.length ||
      Object.keys(secret.metadata.labels ?? {}).some((k) => k.includes("external-secrets.io/"))
    )
      return "Secret is controller-managed";
    return { secret, changes: {} };
  }
  if (backend !== "azure-key-vault") return "Provider is audit-only. Reconcile at the source";
  const vault = config.secrets?.azure?.vaultName;
  const store = resources.find((r) => r.kind === "SecretStore" && r.metadata.name === "rulebricks-secrets");
  const url = store?.spec?.provider?.azurekv?.vaultUrl;
  if (
    !store ||
    !owned(store) ||
    !store.status?.conditions?.some((c: any) => c.type === "Ready" && c.status === "True") ||
    !vault ||
    typeof url !== "string" ||
    url.replace(/\/$/, "").toLowerCase() !== `https://${vault.toLowerCase()}.vault.azure.net`
  )
    return "Azure SecretStore identity or vault mismatch";
  const key = esoSecretInventory(config).find((e) => e.k8sName === name)?.remoteKey;
  const es = external[0],
    s = es?.spec;
  const from = s?.dataFrom?.[0];
  if (
    !key ||
    external.length !== 1 ||
    !owned(es) ||
    es.metadata.name !== name ||
    owners.length !== 1 ||
    owners[0].kind !== "ExternalSecret" ||
    owners[0].uid !== es.metadata.uid ||
    owners[0].controller !== true ||
    owners[0].name !== es.metadata.name ||
    s?.secretStoreRef?.kind !== "SecretStore" ||
    s.secretStoreRef.name !== store.metadata.name ||
    s.target?.creationPolicy !== "Owner" ||
    s.target?.name !== name ||
    (s.refreshPolicy && s.refreshPolicy !== "Periodic") ||
    !/^[1-9][0-9]*[smh]$/.test(s.refreshInterval ?? "") ||
    s.target.template?.data ||
    s.target.template?.templateFrom?.length ||
    s.data?.length ||
    s.dataFrom?.length !== 1 ||
    from?.extract?.key !== key ||
    (from.extract.decodingStrategy && from.extract.decodingStrategy !== "None") ||
    (from.extract.conversionStrategy && from.extract.conversionStrategy !== "Default") ||
    from.extract.version ||
    from.extract.property ||
    from.sourceRef ||
    from.rewrite?.length ||
    !es.status?.conditions?.some((c: any) => c.type === "Ready" && c.status === "True")
  )
    return "ExternalSecret is custom, not synced, or owned elsewhere";
  const sameKey = (k?: string) => k?.toLowerCase().replace(/^secret\//, "") === key.toLowerCase();
  if (
    resources.some(
      (r) =>
        r.kind === "ExternalSecret" &&
        r !== es &&
        (r.spec?.dataFrom?.some((f: any) => sameKey(f.extract?.key)) ||
          r.spec?.data?.some((f: any) => sameKey(f.remoteRef?.key))),
    )
  )
    return "Another ExternalSecret also uses this source";
  return { secret, changes: {}, azure: { vault, key, external: es } };
}

function volumeReads(v: any, name: string, keys: string[]) {
  const reads = (s: any) =>
    (s?.name === name || s?.secretName === name) &&
    (!s.items?.length || s.items.some((i: any) => keys.includes(i.key)));
  return (
    reads(v.secret) ||
    v.projected?.sources?.some((p: any) => reads(p.secret)) ||
    v.csi?.nodePublishSecretRef?.name === name
  );
}

// Any unknown consumer blocks the whole credential pair. Only the chart's
// standard app/HPS containers may inherit the consolidated Secret via envFrom.
function consumers(scope: Inspection, name: string, keys: string[], smtp: boolean): Resource[] | string {
  const { config, resources } = scope;
  const release = getReleaseName(config.name);
  const { app, smtpRelay } = deploymentSecretNames(config);
  const consumers = new Set<Resource>();
  const expected = new Set<string>();
  const settings = smtp ? /^SMTP_(HOST|PORT)$/ : /^KAFKA_(BROKERS|SASL_.*)$/;
  const appData = resources.find((r) => r.kind === "Secret" && r.metadata.name === app)?.data ?? {};
  // Custom values in the shared Secret can override the app ConfigMap.
  if (Object.keys(appData).some((k) => !keys.includes(k) && settings.test(k)))
    return "Custom Secret settings may override the feature";
  for (const r of resources) {
    if (
      r.kind === "TriggerAuthentication" &&
      r.spec?.secretTargetRef?.some((ref: any) => ref.name === name && keys.includes(ref.key))
    )
      return "KEDA authentication still references this field";
    if (r.kind === "Pod" && ["Succeeded", "Failed"].includes(r.status?.phase)) continue;
    if (r.kind === "ReplicaSet" && !r.spec?.replicas && !r.status?.replicas) continue;
    const pod =
      r.kind === "Pod"
        ? r.spec
        : r.kind === "CronJob"
          ? r.spec?.jobTemplate?.spec?.template?.spec
          : r.spec?.template?.spec;
    if (!pod) continue;
    if (pod.volumes?.some((v: any) => volumeReads(v, name, keys))) return "Mounted by a volume";
    for (const c of [
      ...(pod.containers ?? []),
      ...(pod.initContainers ?? []),
      ...(pod.ephemeralContainers ?? []),
    ]) {
      const env = c.env ?? [];
      const refs = env.filter(
        (e: any) => e.valueFrom?.secretKeyRef?.name === name && keys.includes(e.valueFrom.secretKeyRef.key),
      );
      const bulk = (c.envFrom ?? []).filter((e: any) => e.secretRef?.name === name);
      if (!refs.length && !bulk.length) continue;
      // Explicit Secret references can rename fields, e.g. password to
      // GOTRUE_SMTP_PASS. Protect any setting derived from those variables.
      const variables: string[] = [...(bulk.length ? keys : []), ...refs.map((e: any) => e.name)];
      if (
        [...(c.command ?? []), ...(c.args ?? [])].some((arg: string) =>
          variables.some((k) => arg.includes(k)),
        )
      )
        return "Container command references a credential";
      if (env.some((e: any) => variables.some((k) => e.value?.includes?.("$(" + k + ")"))))
        return "An environment expression depends on this field";
      const d = deploymentOwner(r, resources);
      const isApp = name === app && ["app", "hps", "hps-worker"].includes(c.name);
      const isAuth = name !== app && c.name === "supabase-auth";
      if (
        !d ||
        (!isApp && !isAuth) ||
        d.metadata.name !== `${release}-${c.name}` ||
        d.metadata.annotations?.["meta.helm.sh/release-name"] !== release ||
        d.metadata.annotations?.["meta.helm.sh/release-namespace"] !== getNamespace(config.name) ||
        bulk.some((b: any) => !isApp || b.prefix) ||
        !pod.containers.includes(c) ||
        d.metadata.deletionTimestamp
      )
        return "Unknown consumer or additional Secret import";
      const imports = c.envFrom ?? [];
      if (isApp) {
        const mapping = imports.filter(
          (i: any) => i.configMapRef?.name === release + "-app-config" && !i.prefix,
        );
        if (mapping.length !== 1 || bulk.length !== 1 || env.some((e: any) => settings.test(e.name)))
          return "Custom feature settings or Secret imports";
        for (const entry of imports) {
          if (entry === mapping[0] || entry === bulk[0]) continue;
          const n = entry.configMapRef?.name;
          const bridge = resources.find((r) => r.kind === "ConfigMap" && r.metadata.name === n);
          if (
            c.name !== "app" ||
            !n?.startsWith(release + "-app-ch-") ||
            entry.prefix ||
            !bridge ||
            Object.keys(bridge.data ?? {}).some((k) => !k.startsWith("CLICKHOUSE_"))
          )
            return "Unknown environment import";
        }
      }
      if (refs.length && !smtp) return "Workload still explicitly references this field";
      if (smtp) {
        const mapping: Record<string, string> = isAuth
          ? { username: "GOTRUE_SMTP_USER", password: "GOTRUE_SMTP_PASS" }
          : { SMTP_USER: "SMTP_USER", SMTP_PASS: "SMTP_PASS" };
        if (refs.some((e: any) => mapping[e.valueFrom.secretKeyRef.key] !== e.name))
          return "Custom SMTP credential mapping";
        const host = isAuth ? "GOTRUE_SMTP_HOST" : "SMTP_HOST";
        const direct = env.filter((e: any) => e.name === host);
        const port = isAuth ? "GOTRUE_SMTP_PORT" : "SMTP_PORT";
        const ports = env.filter((e: any) => e.name === port);
        const cm = resources.find(
          (x) => x.kind === "ConfigMap" && x.metadata.name === release + "-app-config",
        );
        if (
          isAuth
            ? direct.length !== 1 ||
              direct[0].value !== smtpRelay ||
              ports.length !== 1 ||
              ports[0].value !== "1025"
            : cm?.data?.SMTP_HOST !== smtpRelay || cm?.data?.SMTP_PORT !== "1025"
        )
          return "SMTP destination is not provably the active relay";
      }
      if (!ready(d)) return "Workload is scaled down or rolling out";
      if (r.kind === "Deployment") {
        consumers.add(d);
        for (const e of refs) expected.add(e.valueFrom.secretKeyRef.key);
      }
    }
  }
  if (smtp && !keys.every((key) => expected.has(key))) return "Missing expected SMTP key references";
  if (!consumers.size) return "No recognized live consumers";
  return [...consumers];
}

export function planCleanup(scope: Inspection): Plan {
  const { config, values, resources } = scope;
  const release = getReleaseName(config.name);
  const { app, smtp, smtpRelay } = deploymentSecretNames(config);
  const find = (kind: string, name: string) =>
    resources.find((r) => r.kind === kind && r.metadata.name === name);
  const cm = find("ConfigMap", release + "-app-config")?.data;
  const global = values.global;
  const plan: Plan = { targets: [], workloads: [], notes: [] };
  if (
    global?.secrets?.secretRef !== app ||
    Object.keys(global?.secrets?.secretRefKeys ?? {}).length ||
    !cm ||
    !find("Deployment", release + "-app")
  ) {
    plan.notes.push("Skipped. Inline or custom Secret mapping, or incomplete deployment.");
    return plan;
  }
  // Plan per feature, so a blocked half of a credential cannot leave the
  // other half scheduled. Empty required SMTP fields must stay present.
  function group(label: string, inactive: boolean, pairs: [string, string[]][], blank = false) {
    if (!inactive) return plan.notes.push(label + " retained. Active or disabled state not verified.");
    const pending: { target: Target; workloads: Resource[] }[] = [];
    for (const [name, keys] of pairs) {
      const secret = find("Secret", name);
      if (!secret?.data || (blank && keys.some((k) => !Object.hasOwn(secret.data!, k))))
        return plan.notes.push(label + " skipped. Required Secret or fields missing.");

      const changes = keys.filter(
        (k) => Object.hasOwn(secret.data!, k) && (!blank || secret.data![k] !== ""),
      );
      if (!changes.length) continue;
      const target = source(scope, secret);
      if (typeof target === "string") return plan.notes.push(`${label} blocked. ${target}.`);
      const workloads = consumers(scope, name, keys, blank);
      if (typeof workloads === "string") return plan.notes.push(`${label} blocked. ${workloads}.`);
      for (const k of changes) target.changes[k] = blank ? "" : null;
      pending.push({ target, workloads });
    }
    if (!pending.length) return plan.notes.push(label + " already clean.");
    for (const { target, workloads } of pending) {
      const existing = plan.targets.find((t) => t.secret === target.secret);
      if (existing) Object.assign(existing.changes, target.changes);
      else plan.targets.push(target);
      for (const w of workloads) if (!plan.workloads.includes(w)) plan.workloads.push(w);
    }
  }
  const relay = find("Deployment", smtpRelay);
  const service = find("Service", smtpRelay);
  const owned = (r?: Resource) =>
    r?.metadata.annotations?.["meta.helm.sh/release-name"] === release &&
    r.metadata.annotations?.["meta.helm.sh/release-namespace"] === getNamespace(config.name);
  const auth = config.database.type === "self-hosted";
  const smtpConfig = values.supabase?.secret?.smtp;
  const activeRelay =
    !!config.smtp.acsApi?.connectionString &&
    values.smtpRelay?.enabled === true &&
    values.smtpRelay.existingSecret?.name === smtpRelay &&
    global.smtp?.host === smtpRelay &&
    Number(global.smtp.port) === 1025 &&
    (!auth || (smtpConfig?.secretRef === smtp && !Object.keys(smtpConfig.secretRefKey ?? {}).length)) &&
    owned(relay) &&
    !!ready(relay) &&
    owned(service) &&
    service?.spec?.selector?.["app.kubernetes.io/name"] === "smtp-relay" &&
    service.spec.selector["app.kubernetes.io/instance"] === release &&
    service.spec.ports?.some((p: any) => p.port === 1025 && p.targetPort === 1025) &&
    Object.entries(service.spec.selector).every(
      ([k, v]) => relay?.spec?.template?.metadata?.labels?.[k] === v,
    ) &&
    relay?.spec?.template?.spec?.containers?.some(
      (c: any) =>
        c.name === "smtp-relay" &&
        c.env?.some(
          (e: any) =>
            e.name === "ACS_CONNECTION_STRING" &&
            e.valueFrom?.secretKeyRef?.name === smtpRelay &&
            e.valueFrom.secretKeyRef.key === "connection-string",
        ),
    );
  const fields: [string, string[]][] = [[app, ["SMTP_USER", "SMTP_PASS"]]];
  if (auth) fields.push([smtp, ["username", "password"]]);
  group("SMTP", activeRelay, fields, true);
  const logging = values.rulebricks?.app?.logging;
  const embedded = `${release}-kafka-kafka-bootstrap.${getNamespace(config.name)}.svc.cluster.local:9092`;
  group(
    "Kafka SASL",
    (config.externalServices?.kafka?.mode ?? "embedded") === "embedded" &&
      values.kafka?.enabled === true &&
      logging?.kafkaBrokers === "" &&
      !logging.kafkaSasl?.mechanism &&
      !logging.kafkaSasl?.existingSecret &&
      !cm.KAFKA_SASL_MECHANISM &&
      cm.KAFKA_BROKERS === embedded,
    [[app, ["KAFKA_SASL_USERNAME", "KAFKA_SASL_PASSWORD"]]],
  );
  return plan;
}
