import React, { useCallback, useEffect, useRef, useState } from "react";
import { Box, Text, useApp } from "ink";
import { platform } from "os";
import { readFileSync, promises as fs } from "fs";
import path from "path";
import { execa } from "execa";
import {
  BorderBox,
  Spinner,
  StatusLine,
  ThemeProvider,
  useTheme,
  useGatedInput,
  Logo,
  CommandApprovalProvider,
} from "../components/common/index.js";
import { DNSWaitScreen } from "../components/DNSWaitScreen.js";
import {
  loadDeploymentConfig,
  loadDeploymentState,
  loadHelmValues,
  getDeploymentDir,
  getHelmValuesPath,
  saveDeploymentState,
  updateDeploymentStatus,
} from "../lib/config.js";
import {
  fetchChartVersions,
  installOrUpgradeChart,
  upgradeChart,
  isHelmInstalled,
  latestReleaseStatus,
  getDeployedChartVersion,
  hasReleaseEverDeployed,
} from "../lib/helm.js";
import { assertValidHelmValues } from "../lib/validateValues.js";
import {
  isKubectlInstalled,
  checkClusterAccessible,
  waitForCertificatesReady,
} from "../lib/kubernetes.js";
import {
  updateKubeconfig,
  checkAuroraLogicalReplication,
  checkAzureKeyVaultDataPlaneAccess,
  checkAcsCustomEmailDomainLinked,
  checkAcsSmtpRoleAssignment,
  ensureAzurePostgresLogicalReplication,
  findAzureDnsZone,
  resolveAzureExternalDnsReferences,
  getAzureSubscriptionId,
  getAzureTenantId,
  mirrorImagesToAcr,
  mirrorChartToAcr,
  planAcrImports,
  assertAcrMirrorSucceeded,
  chartOciRef,
  helmRegistryLoginToAcr,
  shouldMirrorToAcr,
} from "../lib/cloudCli.js";
import {
  deriveConventionalAzureExternalDnsClientId,
  detectProvisionedSecretsBackend,
  ensureWorkloadIdentityFederation,
  formatFederationDeniedWarning,
  verifyClusterAutoscalerIdentity,
  verifyManualKafkaAssociations,
  wantsManagedDns,
} from "../lib/workloadIdentity.js";
import {
  deriveTlsEnabled,
  generateHelmValuesPreservingEdits,
  updateHelmValuesForTLS,
} from "../lib/helmValues.js";
import { resolveImageCatalog } from "../lib/imageCatalog.js";
import {
  ensureNamespace,
  applyDeploymentSecrets,
  applyExternalDnsAzureConfig,
  applyProvidedTlsSecrets,
} from "../lib/secrets.js";
import {
  planTlsSecrets,
  parseCertificate,
  TlsSecretPlan,
} from "../lib/tlsCerts.js";
import { setupExternalSecrets } from "../lib/eso.js";
import { normalizeVersion } from "../lib/dockerHub.js";
import {
  planTlsInstall,
  runInstallSequence,
  secretModeForConfig,
  shouldResumeDnsTlsSetup,
  SecretMode,
} from "../lib/deploySequence.js";
import { CommandDeniedError } from "../lib/commandApproval.js";
import {
  DeploymentConfig,
  DeploymentState,
  isSupportedDnsProvider,
  getNamespace,
  getReleaseName,
} from "../types/index.js";

interface DeployCommandProps {
  name: string;
  skipDns?: boolean;
  version?: string;
  regenerateValues?: boolean;
  assumeDnsConfigured?: boolean;
  // When true, secrets are written inline into values.yaml (dev/direct-chart).
  // Default (false): the config's secrets backend decides - "eso" (cloud
  // secrets manager synced by the External Secrets Operator, the default) or
  // "k8s" (CLI-created cluster Secrets, the "cluster" backend). Either way
  // the generated values carry only secretRef references.
  inlineSecrets?: boolean;
  // ESO backends only: force a full deploy and immediate refresh. Known
  // CLI-owned keys reconcile on every deploy; unknown customer keys survive.
  syncSecrets?: boolean;
  // Bypass DNS/TLS resume detection and run the complete deployment pipeline.
  forceFull?: boolean;
}

function getConfigProductVersion(config: DeploymentConfig): string {
  return config.version;
}

async function getDeploymentFileModificationTimes(name: string): Promise<{
  configModifiedAtMs?: number;
  valuesModifiedAtMs?: number;
}> {
  try {
    const [configStats, valuesStats] = await Promise.all([
      fs.stat(path.join(getDeploymentDir(name), "config.yaml")),
      fs.stat(getHelmValuesPath(name)),
    ]);
    return {
      configModifiedAtMs: configStats.mtimeMs,
      valuesModifiedAtMs: valuesStats.mtimeMs,
    };
  } catch {
    // Missing/unreadable files make the resume decision fail closed.
    return {};
  }
}

type DeployStep =
  | "loading"
  | "preflight"
  | "federation"
  | "kubeconfig"
  | "helm-install"
  | "cert-check"
  | "dns-wait"
  | "helm-upgrade-tls"
  | "complete"
  | "error";

interface StepStatus {
  preflight: "pending" | "running" | "success" | "error" | "skipped";
  federation: "pending" | "running" | "success" | "error" | "skipped";
  kubeconfig: "pending" | "running" | "success" | "error" | "skipped";
  helmInstall: "pending" | "running" | "success" | "error" | "skipped";
  certCheck: "pending" | "running" | "success" | "error" | "skipped";
  dnsConfig: "pending" | "running" | "success" | "error" | "skipped";
  helmUpgradeTls: "pending" | "running" | "success" | "error" | "skipped";
}

function DeployCommandInner({
  name,
  skipDns,
  version,
  regenerateValues = true,
  assumeDnsConfigured = false,
  inlineSecrets = false,
  syncSecrets = false,
  forceFull = false,
}: DeployCommandProps) {
  const { exit } = useApp();
  const { colors } = useTheme();
  const [step, setStep] = useState<DeployStep>("loading");
  const [config, setConfig] = useState<DeploymentConfig | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [useExternalDns, setUseExternalDns] = useState(false);
  const [tlsWarning, setTlsWarning] = useState<string | null>(null);
  const [federationWarning, setFederationWarning] = useState<string | null>(null);
  const [autoscalerWarning, setAutoscalerWarning] = useState<string | null>(null);
  const [dnsWarning, setDnsWarning] = useState<string | null>(null);
  const [secretsWarning, setSecretsWarning] = useState<string | null>(null);
  const [smtpWarning, setSmtpWarning] = useState<string | null>(null);
  const [resumingDnsTls, setResumingDnsTls] = useState(false);
  const [status, setStatus] = useState<StepStatus>({
    preflight: "pending",
    federation: "pending",
    kubeconfig: "pending",
    helmInstall: "pending",
    certCheck: "pending",
    dnsConfig: "pending",
    helmUpgradeTls: "pending",
  });
  // Chart source for this run: OCI ref + pinned version. In full-mirror mode
  // the chart is imported into the deployment's registry and installed from
  // there, pinned to the resolved version (an unpinned install would take the
  // registry's highest tag, which a shared ACR may carry from another
  // deployment). A ref, not state: it's resolved mid-run and read by later
  // callbacks (the TLS-flip upgrade) without re-rendering.
  const chartSourceRef = useRef<{ chartRef?: string; version?: string }>({
    version,
  });
  const certificateWaitAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    runDeployment();
  }, []);

  useGatedInput((input) => {
    if (step === "cert-check" && input.toLowerCase() === "s") {
      certificateWaitAbortRef.current?.abort();
    }
  });

  const markRunning = (key: keyof StepStatus) => {
    setStatus((s) => ({ ...s, [key]: "running" }));
  };

  const markSuccess = (key: keyof StepStatus) => {
    setStatus((s) => ({ ...s, [key]: "success" }));
  };

  const handleDnsComplete = useCallback(async () => {
    if (!config) return;

    try {
      // Non-auto issuance: TLS has been live since the first install (no
      // ACME involved), so confirming DNS needs no TLS flip or upgrade.
      // External-issuer mode still waits on its Certificates going Ready;
      // provided certificates have nothing to issue at all.
      if (config.tls && config.tls.mode !== "auto") {
        const externalIssuer = config.tls.mode === "external-issuer";
        setStatus((s) => ({
          ...s,
          dnsConfig: "success",
          helmUpgradeTls: "skipped",
          certCheck: externalIssuer ? "running" : "skipped",
        }));
        if (externalIssuer) {
          setStep("cert-check");
          await verifyCertificates(getNamespace(config.name));
        }
        await markRunningState(config, getNamespace(config.name));
        setStep("complete");
        setTimeout(() => exit(), 5000);
        return;
      }

      setStep("helm-upgrade-tls");
      setStatus((s) => ({
        ...s,
        dnsConfig: "success",
        helmUpgradeTls: "running",
      }));

      await updateHelmValuesForTLS(name, true);

      const namespace = getNamespace(config.name);
      const releaseName = getReleaseName(config.name);

      // Manual DNS setup can leave this process waiting longer than ACR's
      // short-lived exposed token remains valid. Refresh the helm registry
      // login immediately before the delayed TLS upgrade.
      if (shouldMirrorToAcr(config)) {
        const registry = config.imageRegistry!;
        await helmRegistryLoginToAcr(
          registry.split(".")[0],
          registry,
          config.imageRegistryResourceId,
        );
      }

      await upgradeChart(name, {
        releaseName,
        namespace,
        version: chartSourceRef.current.version,
        chartRef: chartSourceRef.current.chartRef,
        wait: true,
      });

      setStatus((s) => ({ ...s, helmUpgradeTls: "success", certCheck: "running" }));
      setStep("cert-check");
      await verifyCertificates(namespace);

      await markRunningState(config, namespace);
      setStep("complete");
      setTimeout(() => exit(), 5000);
    } catch (err) {
      await failDeployment(err, "TLS upgrade failed");
    }
  }, [config, name, version, exit]);

  const handleDnsSkip = useCallback(async () => {
    if (!config) return;

    setStatus((s) => ({
      ...s,
      dnsConfig: "skipped",
      helmUpgradeTls: "skipped",
      certCheck: "skipped",
    }));

    const namespace = getNamespace(config.name);
    const productVersion = getConfigProductVersion(config);
    await updateDeploymentStatus(name, "waiting-dns", {
      application: {
        version: productVersion,
        chartVersion: chartSourceRef.current.version || "latest",
        namespace,
        url: `https://${config.domain}`,
      },
    });

    setStep("complete");
    setTimeout(() => exit(), 5000);
  }, [config, name, version, exit]);

  async function runDeployment() {
    try {
      const cfg = await loadDeploymentConfig(name);
      setConfig(cfg);

      const externalDnsEnabled =
        cfg.dns.autoManage && isSupportedDnsProvider(cfg.dns.provider);
      setUseExternalDns(externalDnsEnabled);
      // Non-auto TLS issuance (external issuer or provided certificates) has
      // no ACME dependency, so TLS is on from the very first install even
      // when DNS is managed manually.
      const tlsMode = cfg.tls?.mode ?? "auto";
      const tlsProvided = tlsMode === "provided";

      const existingState = await loadDeploymentState(name);
      const state: DeploymentState = existingState || {
        name,
        version: version || "latest",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        status: "deploying",
      };

      // Preserve a pending existing status until resume detection completes,
      // but create state up front for a first deploy so preflight failures are
      // still recorded by failDeployment().
      if (!existingState) {
        await saveDeploymentState(name, state);
      }

      setStep("preflight");
      markRunning("preflight");
      await runCorePreflightChecks(cfg);

      const explicitFullDeploy =
        forceFull ||
        Boolean(version) ||
        inlineSecrets ||
        syncSecrets ||
        !regenerateValues;
      const shouldProbeResume =
        !explicitFullDeploy &&
        !externalDnsEnabled &&
        !assumeDnsConfigured &&
        !skipDns;
      let deployedChartVersion: string | undefined;
      let resumeDnsTls = false;

      if (shouldProbeResume) {
        const [fileTimes, releaseStatus, chartVersion, existingValues] =
          await Promise.all([
            getDeploymentFileModificationTimes(name),
            latestReleaseStatus(getReleaseName(cfg.name), getNamespace(cfg.name)),
            getDeployedChartVersion(
              getReleaseName(cfg.name),
              getNamespace(cfg.name),
            ),
            loadHelmValues(name),
          ]);
        deployedChartVersion = chartVersion;
        // A version changed in config since the last deploy (e.g. via the
        // configure menu) must not resume: that would skip the Helm upgrade
        // and, in full-mirror mode, the mirroring of the new version's images.
        const deployedProductVersion =
          existingState?.application?.version ?? "";
        resumeDnsTls =
          Boolean(deployedChartVersion) &&
          shouldResumeDnsTlsSetup({
            forceFull: false,
            valuesExist: existingValues !== null,
            releaseStatus,
            deploymentStatus: existingState?.status,
            tlsEnabled: deriveTlsEnabled(existingValues),
            versionChanged:
              deployedProductVersion !== "" &&
              cfg.version !== "" &&
              normalizeVersion(deployedProductVersion) !==
                normalizeVersion(cfg.version),
            ...fileTimes,
          });
      }

      if (resumeDnsTls) {
        chartSourceRef.current = {
          chartRef: chartOciRef(cfg),
          version: deployedChartVersion,
        };
        await saveDeploymentState(name, {
          ...state,
          status: "waiting-dns",
          updatedAt: new Date().toISOString(),
        });
        setResumingDnsTls(true);
        setStatus((s) => ({
          ...s,
          preflight: "success",
          federation: "skipped",
          helmInstall: "success",
          dnsConfig: "running",
        }));
        setStep("dns-wait");
        return;
      }

      await saveDeploymentState(name, { ...state, status: "deploying" });
      setStep("preflight");
      await runDeploymentPreflightChecks(cfg);
      // Bring-your-own certificates: read and validate the PEM files now
      // (key pairing, expiry, SAN coverage of every served hostname) so a
      // gap fails here with the exact missing hostname instead of surfacing
      // as a TLS handshake error after install.
      let tlsSecretPlan: TlsSecretPlan = { entries: [], warnings: [] };
      if (tlsProvided) {
        tlsSecretPlan = planTlsSecrets(cfg, getReleaseName(cfg.name));
        if (tlsSecretPlan.warnings.length > 0) {
          setTlsWarning(tlsSecretPlan.warnings.join("\n"));
        }
      }
      // External issuer: probe that the referenced issuer actually exists so
      // a typo'd name surfaces now instead of as Certificates stuck in
      // Pending. Fail-open (warn) - the CRD may be unreadable to this
      // principal, or use naming this probe cannot derive.
      if (tlsMode === "external-issuer" && cfg.tls?.issuer?.name) {
        const issuer = cfg.tls.issuer;
        const resource = `${(issuer.kind || "ClusterIssuer").toLowerCase()}.${issuer.group || "cert-manager.io"}`;
        try {
          await execa("kubectl", ["get", resource, issuer.name]);
        } catch (probeError) {
          setTlsWarning(
            `Could not confirm the certificate issuer "${issuer.name}" (${resource}) exists: ` +
              `${probeError instanceof Error ? probeError.message.split("\n")[0] : String(probeError)}. ` +
              "If certificates stay Pending after install, verify the issuer name/kind with your platform team.",
          );
        }
      }
      // Private CA: confirm the root bundle is readable and parseable before
      // it gets baked into the values.
      if (tlsMode !== "auto" && cfg.tls?.caTrust === "private") {
        try {
          parseCertificate(readFileSync(cfg.tls.caBundleFile ?? "", "utf8"));
        } catch {
          throw new Error(
            `Cannot read or parse the private root CA bundle at: ${cfg.tls.caBundleFile}. ` +
              "It must be a PEM file containing your corporate root (and any intermediates).",
          );
        }
      }
      markSuccess("preflight");

      // Ensure the per-namespace workload-identity trust exists. cluster-setup
      // creates the deployment-independent identity; this wires it to this
      // deployment's ServiceAccounts so one cluster can host many deployments.
      setStep("federation");
      markRunning("federation");
      try {
        const federation = await ensureWorkloadIdentityFederation(cfg);
        // Cloud IAM refused some creates: continue (matching the approval-
        // denied path below) and hand the exact commands to the operator.
        if (federation.denied && federation.denied.length > 0) {
          setFederationWarning(formatFederationDeniedWarning(federation.denied));
        }
        setStatus((s) => ({
          ...s,
          federation:
            federation.skipped || (federation.denied?.length ?? 0) > 0
              ? "skipped"
              : "success",
        }));
      } catch (federationError) {
        if (!(federationError instanceof CommandDeniedError)) {
          throw federationError;
        }
        setFederationWarning(
          "Workload identity setup was skipped because a cloud CLI command was denied. Continuing assumes you created the trust manually.",
        );
        setStatus((s) => ({
          ...s,
          federation: "skipped",
        }));
      }

      setStep("helm-install");
      markRunning("helmInstall");

      const namespace = getNamespace(cfg.name);
      const releaseName = getReleaseName(cfg.name);
      const tlsInstallPlan = planTlsInstall({
        tlsMode,
        externalDnsEnabled,
        assumeDnsConfigured,
        releaseEverDeployed: await hasReleaseEverDeployed(
          releaseName,
          namespace,
        ),
      });

      // Resolve the infrastructure image tags from the chart's own
      // images/manifest.yaml for the exact chart version being installed
      // (--chart-version, or whatever the registry currently serves). Resolved
      // once so both TLS generation phases use the same catalog.
      const imageCatalog = await resolveImageCatalog(version);

      // Mirrored registry: copy the full image set (this catalog's pins plus
      // the app-tier images for the configured version) AND the helm chart
      // into the registry before anything references it. Missing artifacts
      // block the deploy here with the failed refs instead of surfacing as
      // ImagePullBackOff or a failed chart pull.
      if (shouldMirrorToAcr(cfg)) {
        const registry = cfg.imageRegistry!;
        const registryName = registry.split(".")[0];
        const mirror = await mirrorImagesToAcr(
          registryName,
          cfg.licenseKey,
          planAcrImports(imageCatalog.entries(), cfg.version),
          cfg.imageRegistryResourceId,
        );
        assertAcrMirrorSucceeded(
          registry,
          mirror,
          "Mirroring deployment images",
        );

        // Pin the chart to a concrete release: resolve "latest" upstream,
        // import exactly that version, and install it from the registry.
        const helmChartVersion =
          version ||
          imageCatalog.chartVersion ||
          (await fetchChartVersions())[0]?.version;
        if (!helmChartVersion || helmChartVersion === "unknown") {
          throw new Error(
            `Could not resolve the chart version to mirror into ${registry}. ` +
              "Retry with --chart-version <version>.",
          );
        }
        const chartMirror = await mirrorChartToAcr(
          registryName,
          helmChartVersion,
          cfg.imageRegistryResourceId,
        );
        assertAcrMirrorSucceeded(
          registry,
          chartMirror,
          `Mirroring helm chart ${helmChartVersion}`,
        );
        // helm pulls the mirrored chart from this machine, so log its
        // registry client in (cluster nodes use the kubelet identity).
        await helmRegistryLoginToAcr(
          registryName,
          registry,
          cfg.imageRegistryResourceId,
        );
        chartSourceRef.current = {
          chartRef: chartOciRef(cfg),
          version: helmChartVersion,
        };
      }

      // The config's secrets backend decides the mode (ESO by default);
      // --inline-secrets remains the explicit dev/direct-chart escape hatch.
      const secretMode: SecretMode = inlineSecrets
        ? "inline"
        : secretModeForConfig(cfg);

      // Cluster-setup provisions a managed secrets backend (Key Vault /
      // Secrets Manager + a reader identity) when its secrets toggle is on.
      // Running in plain cluster-secrets mode against such a cluster is
      // almost always a config gap (hand-written or exported configs skip
      // the wizard's recommendation), so say it out loud - without blocking,
      // since cluster secrets are still a supported mode.
      if (secretMode === "k8s") {
        try {
          const provisionedBackend = await detectProvisionedSecretsBackend(cfg);
          if (provisionedBackend) {
            setSecretsWarning(
              `This deploy stores secrets as plain Kubernetes Secrets, but the cluster was provisioned with ${provisionedBackend}. ` +
                `To use it, set secrets.backend in the deployment config (rulebricks configure ${name}) and redeploy.`,
            );
          }
        } catch (secretsProbeError) {
          if (!(secretsProbeError instanceof CommandDeniedError)) {
            throw secretsProbeError;
          }
        }
      }

      // Secret seeding runs FROM THIS MACHINE via `az keyvault secret set`,
      // and enterprise vaults commonly disable public network access
      // (allowKeyVaultPublicAccess=false + private endpoint, the
      // cluster-setup production default). Probe the vault's data plane now
      // so the deploy stops with guidance instead of failing midway through
      // the install with a raw Azure error.
      if (
        secretMode === "eso" &&
        cfg.secrets?.backend === "azure-key-vault" &&
        cfg.secrets.azure?.vaultName
      ) {
        try {
          const probe = await checkAzureKeyVaultDataPlaneAccess(
            cfg.secrets.azure.vaultName,
          );
          if (!probe.ok) {
            const vault = cfg.secrets.azure.vaultName;
            if (probe.reason === "network") {
              throw new Error(
                [
                  `Key Vault "${vault}" rejected data-plane access from this machine - it appears to be network-restricted (public access disabled / private endpoint only).`,
                  "Secret seeding runs from the machine executing this deploy, so either:",
                  "  • Run the deploy from a network that can reach the vault's private endpoint (VPN, peering, or a jump host in the VNet), or",
                  "  • Temporarily allow this machine's IP on the vault firewall (az keyvault network-rule add), or",
                  "  • Pre-seed the secret entries from a trusted network, then re-run the deploy.",
                  probe.detail ? `\nAzure said: ${probe.detail}` : "",
                ].join("\n"),
              );
            }
            throw new Error(
              [
                `Key Vault "${vault}" denied this principal's data-plane access (RBAC).`,
                "Seeding secrets requires the Key Vault Secrets Officer role on the vault.",
                "  • cluster-setup grants it to keyVaultWriterPrincipalIds - add your object ID there, or",
                "  • Assign it directly: az role assignment create --role \"Key Vault Secrets Officer\" --assignee <your-object-id> --scope <vault-resource-id>",
                probe.detail ? `\nAzure said: ${probe.detail}` : "",
              ].join("\n"),
            );
          }
        } catch (probeError) {
          if (!(probeError instanceof CommandDeniedError)) {
            throw probeError;
          }
          // Denied probe: assume access and let seeding surface any issue.
        }
      }

      // Never ship a known-crashlooping autoscaler: when neither the
      // conventional cluster-setup role nor an existing association backs the
      // fixed "cluster-autoscaler" SA, disable it in the generated values and
      // say so instead of stalling helm --wait for the full timeout.
      let clusterAutoscalerIdentityMissing = false;
      try {
        const autoscalerIdentity = await verifyClusterAutoscalerIdentity(cfg);
        if (!autoscalerIdentity.ok) {
          clusterAutoscalerIdentityMissing = true;
          setAutoscalerWarning(
            `Node autoscaling is disabled for this deploy: no IAM credentials found for the cluster-autoscaler. ` +
              `Provision the ${cfg.infrastructure.clusterName}-cluster-autoscaler role (cluster-setup stack) or create a ` +
              `Pod Identity association for the "cluster-autoscaler" service account in ${namespace}, then redeploy.`,
          );
        }
      } catch (autoscalerError) {
        if (!(autoscalerError instanceof CommandDeniedError)) {
          throw autoscalerError;
        }
        // Denied cloud lookups: keep the autoscaler enabled and assume
        // manually-managed credentials, matching the federation fallback.
      }

      // Azure automatic DNS: external-dns's provider needs the workload
      // identity's client ID (values annotations) and an azure.json Secret
      // (subscription + zone resource group). All three are derivable from
      // the cluster-setup conventions; fail-open so a missing identity only
      // means external-dns can't write records (the deploy still proceeds).
      let externalDnsAzureClientId: string | undefined;
      let externalDnsAzureConfig:
        | { tenantId: string; subscriptionId: string; resourceGroup: string }
        | undefined;
      if (externalDnsEnabled && wantsManagedDns(cfg, "azure")) {
        try {
          const exactReferences =
            cfg.infrastructure.azureDnsZoneId &&
            cfg.infrastructure.azureExternalDnsIdentityId
              ? await resolveAzureExternalDnsReferences(
                  cfg.infrastructure.azureDnsZoneId,
                  cfg.infrastructure.azureExternalDnsIdentityId,
                )
              : null;
          const [tenantId, fallback] = await Promise.all([
            getAzureTenantId(),
            exactReferences
              ? Promise.resolve(null)
              : Promise.all([
                  deriveConventionalAzureExternalDnsClientId(cfg),
                  getAzureSubscriptionId(),
                  findAzureDnsZone(cfg.domain?.toLowerCase() ?? ""),
                ]),
          ]);
          const clientId = exactReferences?.clientId || fallback?.[0];
          const subscriptionId =
            exactReferences?.subscriptionId || fallback?.[1];
          const resourceGroup =
            exactReferences?.resourceGroup ||
            fallback?.[2]?.resourceGroup ||
            cfg.infrastructure.azureResourceGroup;
          if (clientId && subscriptionId && tenantId && resourceGroup) {
            externalDnsAzureClientId = clientId;
            externalDnsAzureConfig = { tenantId, subscriptionId, resourceGroup };
          } else {
            setDnsWarning(
              "Automatic DNS may not work: the selected Azure DNS zone or external-dns identity could not be resolved. " +
                "Copy their full IDs from the prerequisites handoff into infrastructure.azureDnsZoneId and infrastructure.azureExternalDnsIdentityId, or manage records manually.",
            );
          }
        } catch (dnsError) {
          if (!(dnsError instanceof CommandDeniedError)) {
            throw dnsError;
          }
        }
      }

      await runInstallSequence(
        {
          regenerateValues,
          tlsEnabled: tlsInstallPlan.initialTlsEnabled,
          secretMode,
        },
        {
          // Merge-preserving generation: config-driven values are refreshed
          // while manual values.yaml edits and configure-only changes survive.
          generateValues: (tlsEnabled, mode) =>
            generateHelmValuesPreservingEdits(cfg, {
              tlsEnabled,
              secretMode: mode,
              images: imageCatalog,
              clusterAutoscalerIdentityMissing,
              externalDnsAzureClientId,
            }),
          validateValues: ensureGeneratedValuesValid,
          ensureNamespace: () => ensureNamespace(namespace),
          applySecrets: async () => {
            await applyDeploymentSecrets(cfg, namespace);
            if (externalDnsAzureConfig) {
              await applyExternalDnsAzureConfig(namespace, externalDnsAzureConfig);
            }
            if (tlsSecretPlan.entries.length > 0) {
              await applyProvidedTlsSecrets(namespace, tlsSecretPlan.entries);
            }
          },
          setupExternalSecrets: async () => {
            const { seeded } = await setupExternalSecrets(cfg, {
              images: imageCatalog,
              overwriteSecrets: syncSecrets,
            });
            const secretWarnings: string[] = [];
            // Sync succeeded, so the entries exist (pre-seeded by the
            // platform); just flag that this machine could not write them.
            if (seeded.denied.length > 0) {
              secretWarnings.push(
                `${seeded.denied.length} secret entr${seeded.denied.length === 1 ? "y was" : "ies were"} not writable from this machine (access denied); existing platform values were used: ${seeded.denied.join(", ")}`,
              );
            }
            if (seeded.retained.length > 0) {
              secretWarnings.push(
                `Obsolete ExternalSecret consumers were detached; remote vault entries were left untouched (if present): ${seeded.retained.join(", ")}`,
              );
            }
            if (secretWarnings.length > 0) {
              setSecretsWarning(secretWarnings.join(" "));
            }
            // external-dns's azure.json is provider plumbing, not an
            // application secret - the chart mounts it unconditionally when
            // Azure DNS is auto-managed, so skipping it here leaves the
            // external-dns pod stuck in ContainerCreating on a missing
            // Secret until the helm --wait times out.
            if (externalDnsAzureConfig) {
              await applyExternalDnsAzureConfig(namespace, externalDnsAzureConfig);
            }
            // TLS material is ingress plumbing, not an application secret -
            // it goes straight to Kubernetes even in ESO mode.
            if (tlsSecretPlan.entries.length > 0) {
              await applyProvidedTlsSecrets(namespace, tlsSecretPlan.entries);
            }
          },
          installChart: () =>
            installOrUpgradeChart(name, {
              releaseName,
              namespace,
              version: chartSourceRef.current.version,
              chartRef: chartSourceRef.current.chartRef,
              wait: true,
            }),
        },
      );

      if (tlsInstallPlan.enableTlsAfterInstall) {
        // Helm cannot wait between applying a dependency's Deployment and
        // custom resources validated by that dependency's webhook. On the
        // first auto-TLS install, the initial phase deliberately withholds the
        // ClusterIssuer/Certificates while installing cert-manager. --wait
        // returns only after its webhook is ready, so this upgrade is safe.
        markSuccess("helmInstall");
        setStep("helm-upgrade-tls");
        markRunning("helmUpgradeTls");
        await updateHelmValuesForTLS(name, true);

        if (shouldMirrorToAcr(cfg)) {
          const registry = cfg.imageRegistry!;
          await helmRegistryLoginToAcr(
            registry.split(".")[0],
            registry,
            cfg.imageRegistryResourceId,
          );
        }

        await upgradeChart(name, {
          releaseName,
          namespace,
          version: chartSourceRef.current.version,
          chartRef: chartSourceRef.current.chartRef,
          wait: true,
        });
        markSuccess("helmUpgradeTls");
      }

      if (externalDnsEnabled) {
        setStatus((s) => ({
          ...s,
          helmInstall: "success",
          dnsConfig: "skipped",
          helmUpgradeTls: tlsInstallPlan.enableTlsAfterInstall
            ? "success"
            : "skipped",
          certCheck: tlsProvided ? "skipped" : "running",
        }));

        // Provided certificates have no ACME issuance to wait on - the TLS
        // secrets were applied before the install.
        if (!tlsProvided) {
          setStep("cert-check");
          await verifyCertificates(namespace);
        }
        await markRunningState(cfg, namespace);
        setStep("complete");
        setTimeout(() => exit(), 5000);
        return;
      }

      markSuccess("helmInstall");

      if (assumeDnsConfigured) {
        setStatus((s) => ({
          ...s,
          dnsConfig: "skipped",
          helmUpgradeTls: tlsInstallPlan.enableTlsAfterInstall
            ? "success"
            : "skipped",
          certCheck: tlsProvided ? "skipped" : "running",
        }));
        if (!tlsProvided) {
          setStep("cert-check");
          await verifyCertificates(namespace);
        }
        await markRunningState(cfg, namespace);
        setStep("complete");
        setTimeout(() => exit(), 5000);
        return;
      }

      if (skipDns) {
        setStatus((s) => ({
          ...s,
          dnsConfig: "skipped",
          helmUpgradeTls: "skipped",
          certCheck: "skipped",
        }));
        const productVersion = getConfigProductVersion(cfg);
        await updateDeploymentStatus(name, "waiting-dns", {
          application: {
            version: productVersion,
            chartVersion: chartSourceRef.current.version || "latest",
            namespace,
            url: `https://${cfg.domain}`,
          },
        });
        setStep("complete");
        setTimeout(() => exit(), 5000);
        return;
      }

      await updateDeploymentStatus(name, "waiting-dns");
      setStep("dns-wait");
      markRunning("dnsConfig");
    } catch (err) {
      await failDeployment(err, "Unknown error");
    }
  }

  // Guardrail: validate the values we're about to install against the chart's
  // bundled schema. Catches reused/hand-edited values too (regenerateValues=false).
  async function ensureGeneratedValuesValid(): Promise<void> {
    const values = await loadHelmValues(name);
    if (values) {
      assertValidHelmValues(values);
    }
  }

  async function runCorePreflightChecks(cfg: DeploymentConfig): Promise<void> {
    const [helm, kubectl] = await Promise.all([
      isHelmInstalled(),
      isKubectlInstalled(),
    ]);

    if (!helm) {
      throw new Error("Helm is not installed. Please install Helm first.");
    }

    if (!kubectl) {
      throw new Error("kubectl is not installed. Please install kubectl first.");
    }

    let clusterError = await checkClusterAccessible();
    if (
      clusterError &&
      cfg.infrastructure.provider &&
      cfg.infrastructure.region &&
      cfg.infrastructure.clusterName
    ) {
      try {
        setStep("kubeconfig");
        setStatus((s) => ({
          ...s,
          preflight: "success",
          kubeconfig: "running",
        }));

        await updateKubeconfig(
          cfg.infrastructure.provider,
          cfg.infrastructure.clusterName,
          cfg.infrastructure.region,
          {
            gcpProjectId: cfg.infrastructure.gcpProjectId,
            azureResourceGroup: cfg.infrastructure.azureResourceGroup,
          },
        );

        clusterError = await checkClusterAccessible();
        if (!clusterError) {
          markSuccess("kubeconfig");
        }
      } catch (kubeconfigError) {
        if (kubeconfigError instanceof CommandDeniedError) {
          clusterError = await checkClusterAccessible();
          if (!clusterError) {
            markSuccess("kubeconfig");
            return;
          }
        }
        const kubeconfigMsg =
          kubeconfigError instanceof Error
            ? kubeconfigError.message
            : "Unknown error";
        throw new Error(
          `Cannot access Kubernetes cluster and kubeconfig refresh failed:\n` +
            `Cluster error: ${clusterError}\n` +
            `Kubeconfig error: ${kubeconfigMsg}`,
        );
      }
    }

    if (clusterError) {
      throw new Error(`Cannot access Kubernetes cluster:\n${clusterError}`);
    }

    setStatus((s) => ({
      ...s,
      kubeconfig: s.kubeconfig === "success" ? "success" : "skipped",
    }));
  }

  async function runDeploymentPreflightChecks(
    cfg: DeploymentConfig,
  ): Promise<void> {
    // External AWS Aurora needs logical replication for Supabase Realtime - a
    // static cluster parameter bootstrap.sql can't set - so catch it here before
    // a long deploy ends in a Realtime crashloop. Fail-open: the check returns
    // "unknown" (and we proceed) on any ambiguity; we only block when the
    // parameter is definitively off.
    const pg = cfg.externalServices?.postgres;
    if (
      pg?.mode === "external" &&
      pg.external?.provider === "aws" &&
      pg.external.host
    ) {
      const lr = await checkAuroraLogicalReplication(
        pg.external.host,
        cfg.infrastructure.region,
      );
      if (lr.status === "disabled") {
        const pgName = lr.parameterGroup ?? "<db-cluster-parameter-group>";
        throw new Error(
          "External Aurora Postgres has logical replication DISABLED" +
            (lr.parameterGroup ? ` (parameter group ${lr.parameterGroup})` : "") +
            ". Supabase Realtime requires it, and rds.logical_replication is a " +
            "static parameter the chart's bootstrap cannot set. Enable it, then " +
            "reboot the writer, before deploying:\n" +
            `  aws rds modify-db-cluster-parameter-group --db-cluster-parameter-group-name ${pgName} \\\n` +
            '    --parameters "ParameterName=rds.logical_replication,ParameterValue=1,ApplyMethod=pending-reboot"\n' +
            "  aws rds reboot-db-instance --db-instance-identifier <writer-instance>\n" +
            "(If the cluster uses a default parameter group, create a custom one first and attach it.)",
        );
      }
    }

    // Azure Flexible Server: cluster-setup configures wal_level=logical, but
    // static parameters only apply after a server restart that ARM cannot
    // perform. Self-heal instead of documenting a manual step: restart when
    // the change is pending (the database is idle on a first deploy; no-op on
    // every later one). A denied or unconfirmed restart blocks the deploy
    // rather than leaving Realtime on a pending static parameter.
    if (
      pg?.mode === "external" &&
      pg.external?.provider === "azure" &&
      pg.external.host &&
      cfg.infrastructure.azureResourceGroup
    ) {
      const serverName = pg.external.host.split(".")[0];
      const wal = await ensureAzurePostgresLogicalReplication(
        pg.external.host,
        cfg.infrastructure.azureResourceGroup,
      );
      if (wal.status === "wrong-value") {
        throw new Error(
          `External Azure Postgres has wal_level=${wal.value}; Supabase Realtime requires "logical". ` +
            "Set it and restart the server before deploying:\n" +
            `  az postgres flexible-server parameter set --resource-group ${cfg.infrastructure.azureResourceGroup} --server-name ${serverName} --name wal_level --value logical\n` +
            `  az postgres flexible-server restart --resource-group ${cfg.infrastructure.azureResourceGroup} --name ${serverName}`,
        );
      }
      if (wal.status === "restart-required") {
        throw new Error(
          `Azure Postgres has wal_level=logical but still requires a successful server restart. ` +
            `Ask an operator with Microsoft.DBforPostgreSQL/flexibleServers/restart/action on the server to restart it before deploying.` +
            (wal.detail ? ` Azure said: ${wal.detail}` : ""),
        );
      }
      if (wal.status === "unknown") {
        throw new Error(
          `The CLI could not verify the Azure Postgres wal_level restart state.` +
            (wal.detail ? ` Azure said: ${wal.detail}` : "") +
            " Confirm wal_level=logical with no pending restart before deploying.",
        );
      }
    }

    // ACS branded-domain verification/linking belongs to the prerequisite
    // owner. The CLI checks readiness without mutating shared messaging
    // resources and blocks before an unhelpful send-time failure.
    if (
      cfg.infrastructure.provider === "azure" &&
      cfg.smtp?.host === "smtp.azurecomm.net" &&
      cfg.smtp.from &&
      cfg.infrastructure.azureResourceGroup
    ) {
      // Verify the SMTP Entra app access before continuing. The CLI never
      // writes this organization-owned role assignment.
      if (cfg.smtp.user) {
        const role = await checkAcsSmtpRoleAssignment(cfg.smtp.user, {
          communicationServiceId:
            cfg.smtp.azure?.communicationServiceId,
          entraApplicationId: cfg.smtp.azure?.entraApplicationId,
        });
        if (role.status === "needs-review" && role.requirement) {
          setSmtpWarning(
            `Email sends may fail: the built-in ACS SMTP role was not found. Ask the platform team to confirm whether ` +
              `service principal ${role.requirement.principalId} already has a custom role with ` +
              `${role.requirement.customRoleActions.join(", ")} on ${role.requirement.scope}; if not, grant ` +
              `"${role.requirement.builtInRole}" or that custom role.`,
          );
        }
        if (role.status === "unknown") {
          const requirement = role.requirement
            ? ` Confirm that service principal ${role.requirement.principalId} has "${role.requirement.builtInRole}" or the documented custom permissions on ${role.requirement.scope}.`
            : ' Confirm the SMTP username, ACS resource, and Entra application, then have the platform team verify "Communication and Email Service Owner" or an equivalent custom role.';
          setSmtpWarning(
            `Email sends may fail: the CLI could not verify ACS SMTP access.${requirement}` +
              (role.detail ? ` Azure said: ${role.detail}` : ""),
          );
        }
        if (role.status === "no-app") {
          throw new Error(
            `The email SMTP app (client ID ${role.detail}) was not found in this tenant. ` +
              "Ask the platform team to create or approve the Entra application and its service principal, then create an ACS SMTP Username linked to it and select that username in Rulebricks.",
          );
        }
        if (role.status === "no-service-principal") {
          throw new Error(
            `The email SMTP Entra application (client ID ${role.detail}) exists, but its service principal is missing from this tenant. ` +
              "Ask the platform team to provision the enterprise application/service principal, grant its documented ACS role, and confirm the selected SMTP Username is Ready to use.",
          );
        }
      }

      const acs = await checkAcsCustomEmailDomainLinked(
        cfg.smtp.from,
        cfg.infrastructure.azureResourceGroup,
        cfg.smtp.user,
        cfg.smtp.azure?.communicationServiceId,
      );
      if (acs.status === "not-verified") {
        throw new Error(
          `The email sender domain "${acs.domain}" is not verified with Azure Communication Services (pending: ${acs.detail}). ` +
            "Verification belongs to the prerequisites deployment (cluster-setup/azure/prerequisites.bicep):\n" +
            "  • Run its emailInitiateVerificationCommands outputs (or ask whoever deployed the prerequisites to), wait for Verified, then re-run this deploy.\n" +
            "  • If the domain is hosted outside the delegated zone, publish its emailVerificationRecords output at your DNS provider first.\n" +
            "  • Or set smtp.from back to the Azure-managed sender (the emailSenderAddress output) to send immediately.",
        );
      }
      if (acs.status === "not-linked") {
        throw new Error(
          `The verified email sender domain "${acs.domain}" is not linked to the selected Azure Communication Services resource. ` +
            "Ask the platform team to run the prerequisites deployment's emailLinkBrandedDomainCommand, then re-run this deploy.",
        );
      }
      if (acs.status === "unknown") {
        throw new Error(
          `The CLI could not verify that the ACS sender domain is ready.${
            acs.detail ? ` Azure said: ${acs.detail}` : ""
          } Ask the platform team to confirm that the domain is verified and linked before deploying.`,
        );
      }
    }

    // AWS MSK IAM without Pod Identity credentials wedges the topic-provision
    // pre-install hook until the helm timeout ("no EC2 IMDS role found"), so
    // fail in seconds here instead. Deploy covers the common case itself by
    // deriving the cluster-setup role (<cluster>-data-access, or the earlier
    // <cluster>-rulebricks name); this only fires
    // when that role is absent AND no manually-managed associations exist.
    const kafkaIdentity = await verifyManualKafkaAssociations(cfg);
    if (!kafkaIdentity.ok) {
      const namespace = getNamespace(cfg.name);
      const cluster = cfg.infrastructure.clusterName;
      const region = cfg.infrastructure.region;
      throw new Error(
        "External Kafka uses AWS MSK IAM, but no Pod Identity credentials are " +
          "available for these service accounts:\n" +
          kafkaIdentity.missing.map((sa) => `  - ${namespace}/${sa}`).join("\n") +
          "\nWithout them, topic provisioning and HPS cannot reach the broker " +
          "and the install hangs until the helm timeout.\n\n" +
          `The cluster-setup role (${cluster}-data-access) was not found (or its ` +
          "trust policy does not allow pods.eks.amazonaws.com), and no existing " +
          "Pod Identity associations cover these service accounts.\n\n" +
          "Fix one of:\n" +
          "  - Run the Rulebricks AWS cluster-setup stack, which provisions the " +
          `${cluster}-data-access role deploy binds automatically.\n` +
          "  - Set externalServices.kafka.external.identity.awsRoleArn in " +
          "config.yaml to a Pod Identity-capable role with MSK access.\n" +
          "  - Create the associations yourself, e.g.:\n" +
          kafkaIdentity.missing
            .map(
              (sa) =>
                `      aws eks create-pod-identity-association --cluster-name ${cluster} \\\n` +
                `        --namespace ${namespace} --service-account ${sa} \\\n` +
                `        --role-arn <role-arn> --region ${region}`,
            )
            .join("\n"),
      );
    }
  }

  async function verifyCertificates(namespace: string): Promise<void> {
    const controller = new AbortController();
    certificateWaitAbortRef.current = controller;
    try {
      await waitForCertificatesReady(namespace, {
        signal: controller.signal,
      });
      if (controller.signal.aborted) {
        setStatus((s) => ({ ...s, certCheck: "skipped" }));
        setTlsWarning(
          "TLS certificate readiness check skipped. Certificates may still be issuing; check them later with `rulebricks status`.",
        );
      } else {
        markSuccess("certCheck");
      }
    } catch {
      setStatus((s) => ({ ...s, certCheck: "error" }));
      setTlsWarning(
        "TLS certificates are still being issued. HTTPS may not be available yet.",
      );
    } finally {
      if (certificateWaitAbortRef.current === controller) {
        certificateWaitAbortRef.current = null;
      }
    }
  }

  async function markRunningState(
    cfg: DeploymentConfig,
    namespace: string,
  ): Promise<void> {
    const productVersion = getConfigProductVersion(cfg);
    await updateDeploymentStatus(name, "running", {
      application: {
        version: productVersion,
        chartVersion: chartSourceRef.current.version || "latest",
        namespace,
        url: `https://${cfg.domain}`,
      },
    });
  }

  async function failDeployment(err: unknown, fallback: string): Promise<void> {
    const message = err instanceof Error ? err.message : fallback;
    setError(message);
    setStep("error");
    setStatus((s) => ({
      ...s,
      preflight: step === "preflight" ? "error" : s.preflight,
      federation: step === "federation" ? "error" : s.federation,
      helmInstall: step === "helm-install" ? "error" : s.helmInstall,
      helmUpgradeTls:
        step === "helm-upgrade-tls" ? "error" : s.helmUpgradeTls,
    }));
    await updateDeploymentStatus(name, "failed");
  }

  if (step === "error") {
    const errorLines = error?.split("\n") || ["Unknown error"];

    return (
      <BorderBox title="Deployment Failed">
        <Box flexDirection="column" marginY={1}>
          <Text color={colors.error} bold>
            ✗ Error
          </Text>
          <Box flexDirection="column" marginTop={1}>
            {errorLines.map((line, i) => (
              <Text
                key={i}
                color={line.startsWith("  •") ? colors.muted : colors.error}
              >
                {line}
              </Text>
            ))}
          </Box>
        </Box>
      </BorderBox>
    );
  }

  if (step === "dns-wait" && config) {
    return (
      <DNSWaitScreen
        domain={config.domain}
        selfHostedSupabase={config.database.type === "self-hosted"}
        builtInObservability={
          config.features.observability?.clickstack?.enabled ?? true
        }
        valkeyAdminIngress={
          config.features.cache?.valkeyAdmin?.enabled === true &&
          config.features.cache.valkeyAdmin.exposure === "ingress"
        }
        valkeyAdminHostname={config.features.cache?.valkeyAdmin?.hostname}
        namespace={getNamespace(config.name)}
        resumeExistingDeployment={resumingDnsTls}
        onComplete={handleDnsComplete}
        onSkip={handleDnsSkip}
      />
    );
  }

  if (step === "complete") {
    const dnsSkipped =
      status.dnsConfig === "skipped" &&
      !useExternalDns &&
      !assumeDnsConfigured;
    const tlsMode = config?.tls?.mode ?? "auto";
    const nonAutoTls = tlsMode !== "auto";
    const tlsPending = dnsSkipped && !nonAutoTls;

    return (
      <BorderBox title="Deployment Complete">
        <Box flexDirection="column" marginY={1}>
          <Text color={colors.success} bold>
            ✓ Rulebricks deployed successfully!
          </Text>

          <Box marginTop={1} flexDirection="column">
            <Text>
              URL:{" "}
              <Text color={colors.accent}>
                https://{config?.domain}/auth/signup
              </Text>
            </Text>
            {useExternalDns && (
              <Text color={colors.muted}>
                DNS records will be created automatically by external-dns
              </Text>
            )}
            {nonAutoTls && (
              <Text color={colors.success}>
                TLS: enabled (
                {tlsMode === "provided"
                  ? "provided certificates"
                  : "external certificate issuer"}
                )
              </Text>
            )}
            {tlsPending && (
              <Box marginTop={1}>
                <Text color={colors.warning}>
                  ⚠ TLS not configured. Run `rulebricks deploy {name}` again
                  after DNS setup.
                </Text>
              </Box>
            )}
            {dnsSkipped && nonAutoTls && (
              <Box marginTop={1}>
                <Text color={colors.warning}>
                  ⚠ DNS validation skipped. TLS is already enabled; run
                  `rulebricks deploy {name}` again to verify DNS records.
                </Text>
              </Box>
            )}
            {tlsWarning && (
              <Box marginTop={1}>
                <Text color={colors.warning}>⚠ {tlsWarning}</Text>
              </Box>
            )}
            {federationWarning && (
              <Box marginTop={1}>
                <Text color={colors.warning}>⚠ {federationWarning}</Text>
              </Box>
            )}
            {autoscalerWarning && (
              <Box marginTop={1}>
                <Text color={colors.warning}>⚠ {autoscalerWarning}</Text>
              </Box>
            )}
            {dnsWarning && (
              <Box marginTop={1}>
                <Text color={colors.warning}>⚠ {dnsWarning}</Text>
              </Box>
            )}
            {secretsWarning && (
              <Box marginTop={1}>
                <Text color={colors.warning}>⚠ {secretsWarning}</Text>
              </Box>
            )}
            {smtpWarning && (
              <Box marginTop={1}>
                <Text color={colors.warning}>⚠ {smtpWarning}</Text>
              </Box>
            )}
          </Box>

          <Box marginTop={1} flexDirection="column">
            <Text bold>Next steps:</Text>
            <Text color={colors.muted}> • Visit the URL to complete setup</Text>
            <Text color={colors.muted}>
              {" "}
              • Run `rulebricks status {name}` to check deployment health
            </Text>
            {tlsPending && (
              <Text color={colors.muted}>
                {" "}
                • Configure DNS and re-run deploy to enable TLS
              </Text>
            )}
            {dnsSkipped && nonAutoTls && (
              <Text color={colors.muted}>
                {" "}
                • Re-run deploy to verify DNS records
              </Text>
            )}
          </Box>

          <Box marginTop={1} flexDirection="column">
            <Text color={colors.muted} dimColor>
              Tip: If the URL isn't accessible yet, your local DNS may need time
              to propagate.
            </Text>
            <Text color={colors.muted} dimColor>
              Flush DNS cache: {getDnsFlushCommand()}
            </Text>
          </Box>
        </Box>
      </BorderBox>
    );
  }

  const helmInstallLabel = useExternalDns
    ? "Helm chart installation (with TLS)"
    : "Helm chart installation";

  // The federation step does the cloud-appropriate per-namespace identity wiring;
  // label it for the cluster's cloud so it's clear what's happening.
  const federationLabel =
    config?.infrastructure.provider === "aws"
      ? "EKS Pod Identity associations"
      : config?.infrastructure.provider === "gcp"
        ? "Workload Identity bindings"
        : config?.infrastructure.provider === "azure"
          ? "Azure federated identity credentials"
          : "Workload identity setup";

  return (
    <BorderBox title={`Deploying ${name}`}>
      <Box flexDirection="column" marginY={1}>
        <StatusLine status={status.preflight} label="Preflight checks" />
        <StatusLine
          status={status.kubeconfig}
          label="Kubernetes configuration"
        />
        <StatusLine status={status.federation} label={federationLabel} />
        {federationWarning && (
          <Box marginLeft={2}>
            <Text color={colors.warning}>{federationWarning}</Text>
          </Box>
        )}
        {autoscalerWarning && (
          <Box marginLeft={2}>
            <Text color={colors.warning}>{autoscalerWarning}</Text>
          </Box>
        )}
        {dnsWarning && (
          <Box marginLeft={2}>
            <Text color={colors.warning}>{dnsWarning}</Text>
          </Box>
        )}
        {secretsWarning && (
          <Box marginLeft={2}>
            <Text color={colors.warning}>{secretsWarning}</Text>
          </Box>
        )}
        {smtpWarning && (
          <Box marginLeft={2}>
            <Text color={colors.warning}>{smtpWarning}</Text>
          </Box>
        )}
        <StatusLine status={status.helmInstall} label={helmInstallLabel} />
        {!useExternalDns && (
          <>
            <StatusLine status={status.dnsConfig} label="DNS configuration" />
            <StatusLine
              status={status.helmUpgradeTls}
              label="TLS configuration"
            />
          </>
        )}
        <StatusLine
          status={status.certCheck}
          label="TLS certificate verification"
        />

        <Box marginTop={1}>
          <Spinner label={getStepLabel(step, useExternalDns)} />
        </Box>
        {step === "cert-check" && (
          <Box flexDirection="column" marginLeft={2}>
            <Text color={colors.muted} dimColor>
              Readiness is checked through Kubernetes; public URL access is not
              required.
            </Text>
            <Text color={colors.muted} dimColor>
              Press S to skip waiting for certificate readiness.
            </Text>
          </Box>
        )}
      </Box>
    </BorderBox>
  );
}

function getDnsFlushCommand(): string {
  switch (platform()) {
    case "darwin":
      return "sudo dscacheutil -flushcache && sudo killall -HUP mDNSResponder";
    case "win32":
      return "ipconfig /flushdns";
    default:
      return "sudo systemd-resolve --flush-caches";
  }
}

function getStepLabel(step: DeployStep, useExternalDns: boolean): string {
  switch (step) {
    case "loading":
      return "Loading configuration...";
    case "preflight":
      return "Running preflight checks...";
    case "kubeconfig":
      return "Refreshing kubeconfig...";
    case "helm-install":
      return useExternalDns
        ? "Installing Helm chart with TLS..."
        : "Installing Helm chart...";
    case "dns-wait":
      return "Waiting for DNS configuration...";
    case "helm-upgrade-tls":
      return "Enabling TLS certificates...";
    case "cert-check":
      return "Verifying TLS certificates...";
    default:
      return "Processing...";
  }
}

export function DeployCommand(props: DeployCommandProps) {
  return (
    <ThemeProvider theme="deploy">
      <Logo />
      <CommandApprovalProvider>
        <DeployCommandInner {...props} />
      </CommandApprovalProvider>
    </ThemeProvider>
  );
}
