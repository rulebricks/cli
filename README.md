![Banner](./banner.png)

The Rulebricks CLI is a management utility for configuring and deploying private Rulebricks instances onto Kubernetes clusters you already control.

It focuses on generating valid Rulebricks configuration values, sizing the application from the selected cluster's available resources, and deploying the Helm chart.

## Installation

```bash
npm install -g @rulebricks/cli
```

## Prerequisites

You must have a valid **Rulebricks license key**
to deploy using this CLI. You will be
requested for this key during project
configuration.

You must also have an **available Kubernetes cluster** to deploy to. You can use the `cluster-setup` directory to easily create a standalone cluster for Rulebricks. These resources satisfy the minimum cluster requirements, role/identity resources, and object storage buckets required for a production deployment, and double as documentation for teams looking to deploy Rulebricks to an existing cluster.

Rulebricks requires TLS. You will require either external-dns on your cluster to automatically add DNS records, or you will need **access** to manually add **DNS records** for the subdomain(s) where you would like to access your private deployment from.

Finally, you will need to have the following tools installed and ready on your machine:

- **Node.js** >= 20
- **kubectl** - Kubernetes CLI
- **Helm** >= 3.0
- Cloud CLI (`aws`, `gcloud`, or `az`) configured for your provider if you want the wizard to discover clusters or refresh kubeconfig
- **kubelogin** (Azure only, when you enable Entra ID RBAC): `brew install Azure/kubelogin/kubelogin`

Enterprise network posture note: if you select a private AKS API server or disable public Key Vault access, run the CLI from a network that can reach the cluster's VNet (VPN, peering, or a jump host). The deploy preflight checks both and reports what is unreachable.

## Cluster Setup

Create or select a Kubernetes cluster before running the CLI wizard. If you need a starting point, use the templates in `cluster-setup/`. Each cloud has its own CloudFormation, Bicep, or Terraform implementation and independent toggles for managed Kafka, Redis, and PostgreSQL. Those services run in-cluster until enabled. Monitoring destinations are configured later by the CLI wizard and Helm values.

```bash
# AWS: optional access check, then create EKS with CloudFormation
AWS_REGION=us-east-1 bash cluster-setup/aws/check-aws-prereqs.sh
aws cloudformation create-stack \
  --stack-name rulebricks-cluster \
  --region us-east-1 \
  --template-body file://cluster-setup/aws/rulebricks-cluster.cfn.yaml \
  --parameters file://cluster-setup/aws/parameters.json \
  --capabilities CAPABILITY_NAMED_IAM

# Azure: create/use the resource group, then prerequisites -> access -> main
az login
az account set --subscription <subscription-id>
# Run this only when you have subscription-level resourceGroups/write.
# Otherwise use the resource group supplied by your platform team.
az group create --name rulebricks-rg --location eastus
# Fill the required network/identity choices in this file before deploying.
az deployment group create \
  --name rulebricks-prerequisites \
  --resource-group rulebricks-rg \
  --parameters cluster-setup/azure/parameters.prerequisites.bicepparam
# Complete the roleRequirements handoff, then copy mainDeploymentParameters.
# Fill the required output IDs and API-server CIDRs before deploying main.
az deployment group create \
  --name rulebricks \
  --resource-group rulebricks-rg \
  --parameters cluster-setup/azure/parameters.bicepparam
# See cluster-setup/azure/CHECKLIST.md for the pre-CLI access handoff.

# GCP: optional access check, then create GKE with Terraform
GCP_REGION=us-central1 bash cluster-setup/gcp/check-gke-prereqs.sh
# Follow cluster-setup/gcp/README.md for the terraform commands.
```

Each cloud's README documents parameters, deployed resources, operator
handoffs, and cleanup guidance where applicable.

After the cluster exists, update kubeconfig, then run `rulebricks init`. The wizard can also refresh kubeconfig for EKS, GKE, or AKS when provider details are available.

## Quick Start

```bash
# Configuration wizard (generates values.yaml)
rulebricks init

# Deploy to your cluster
rulebricks deploy my-deployment
```

The generated Helm values pin one Rulebricks product version under
`global.version`. That single semantic version selects the app, HPS, and HPS
worker images together.

## Main Commands

| Command                     | Description                              |
| --------------------------- | ---------------------------------------- |
| `rulebricks init`           | Interactive setup wizard                 |
| `rulebricks configure [name]` | Update a saved deployment configuration |
| `rulebricks deploy [name]`  | Deploy to Kubernetes                     |
| `rulebricks upgrade [name]` | Upgrade to a new version                 |
| `rulebricks operations`  | One-time maintenance tasks                  |
| `rulebricks destroy [name]` | Remove a deployment                      |
| `rulebricks status [name]`  | Show deployment health                   |
| `rulebricks logs [name]`    | Inspect services                         |
| `rulebricks open [name]`    | Open the generated configuration files   |
| `rulebricks backup [name]`  | Run an on-demand database backup         |
| `rulebricks restore [name]` | Restore the database from object storage |
| `rulebricks values import <file>` | Bulk-import a JSON dictionary of vocabulary values |

Use `rulebricks -h` to explore all commands, and add `-h` to any command to learn more about a particular command's options.

`rulebricks configure` saves configuration changes locally. Select **apply**
when prompted to deploy them immediately; otherwise run
`rulebricks deploy <name>` afterward. Runtime environment changes such as the
administrator email do not reach existing pods until that deploy completes.

### Cleaning up stale configuration

Run the preview from the deployment host using its saved configuration and
the kubeconfig for the installed release. The default is read-only.

```bash
rulebricks operations cleanup-stale-config <name> --dry-run
rulebricks operations cleanup-stale-config <name> --apply --restart
```

Use `--context <context>` to select a different Kubernetes context. The CLI
checks the configured cluster name, installed Helm revision, live workload
references, ownership and current Secret data. The preview prints field
names and affected deployments. It never tests a password against a provider.
A scanner label, credential age or a difference from a local value is
insufficient evidence of obsolescence.

| Confirmed deployment state | Allowed cleanup |
| --- | --- |
| Active ACS API relay serving App and self-hosted Auth where applicable | Keep their required SMTP username and password keys present with empty values |
| Embedded Kafka using the chart broker without external SASL | Remove the unused app Kafka SASL username and password |

Direct SMTP, external brokers, custom mappings, unknown consumers
and ambiguous ownership block the corresponding changes. **SSO settings are
always excluded**, even when SSO is disabled. The command preserves SSO client
IDs and secrets, JWT, Supabase service, database, relay and custom fields. It never deletes
a Secret object. Deployment files, historical logs, provider versions and
credentials at the issuer are outside this operation.

The CLI can patch its own cluster Secrets and update dedicated Azure Key Vault
JSON entries that match their ready External Secrets Operator (ESO) targets.
Other providers and user-managed stores require review at the source. For Azure,
sign in with access to get and set the affected vault entries. Verify they have
no consumers outside this namespace. Pause concurrent writers and rotations.
Key Vault creates a new version of the whole entry, preserving unrelated
fields including SSO values. It has no atomic compare-and-set. The CLI
rechecks the version before writing, preserves unrelated fields, requests an ESO
refresh and verifies the result. Earlier versions remain available.

With `--apply`, review the plan and type the confirmation. The CLI rechecks
the plan after confirmation. Kubernetes changes use UID and resource-version
preconditions. Changes across multiple Secrets are separate writes. If a write
or rollout fails, check each target before retrying. With `--restart`, affected
Deployments restart one at a time, which can interrupt active requests.
Without it, use your normal rollout procedure to replace existing pods.
An empty plan will not trigger restarts.

### Importing vocabulary at scale

`rulebricks values import` streams a large (flat or nested) JSON dictionary into an instance's values API in idempotent chunks, with progress and throughput reporting:

```bash
rulebricks values import vocabulary.json \
  --url https://rulebricks.example.com \
  --api-key $RULEBRICKS_API_KEY
```

Chunks upsert by value name, so re-running an interrupted import is always safe. Million-scale imports typically complete in minutes.

## Monitoring

Self-hosted deployments enable Prometheus monitoring by default. The wizard only asks whether you want to configure a Prometheus `remote_write` destination; you can skip that step if you do not yet have AWS Managed Prometheus, Azure Monitor managed Prometheus, Grafana Cloud, or another remote-write-compatible backend ready.

By default, generated Helm values install `kube-prometheus-stack`, scrape Kubernetes and cluster metrics, and add Rulebricks scrape targets for:

- App/admin API health: request counts, latency histograms, coarse rejection counts, and frontend error counts.
- HPS rule-engine traffic: request counts, latency histograms, coarse rejection counts, Kafka worker wait time, bulk/parallel item volume, and memory cache stats.
- Supporting infrastructure where available: Kafka JMX, ClickHouse metrics when ClickHouse is enabled, and Traefik's Prometheus endpoint. Traefik's ServiceMonitor remains an explicit opt-in after Prometheus Operator CRDs are installed.

Metrics intentionally use low-cardinality labels such as route template, method, status class, operation, and rejection reason. They do not include API keys, users, organizations, IP addresses, raw URLs, rule slugs, flow slugs, or exception messages.

Useful PromQL examples:

```promql
histogram_quantile(0.95, sum(rate(rulebricks_hps_http_request_duration_seconds_bucket[5m])) by (le, route))
sum(rate(rulebricks_hps_rejections_total[5m])) by (route, reason)
histogram_quantile(0.95, sum(rate(rulebricks_hps_kafka_request_duration_seconds_bucket[5m])) by (le, operation))
sum(rate(rulebricks_hps_bulk_items_total[5m])) by (operation)
sum(rate(rulebricks_app_frontend_errors_total[5m])) by (source)
```

## Object Storage and Backups

The wizard collects one shared object storage backend for every deployment. Rulebricks uses separate prefixes for the decision-log archive (`decision-logs/`) and self-hosted database backups (`db-backups/`).

Database backups are optional for self-hosted Supabase deployments. When enabled, the Helm chart schedules Barman base backups according to the configured cron schedule and retention window. You can also run `rulebricks backup <name>` to trigger an on-demand backup, or `rulebricks restore <name>` to list backups in object storage and interactively restore one after confirmation.

## Decision-log and ClickHouse Storage

In persistent mode, `clickhouse.persistence.size` sets the volume for recent decision logs and ClickStack telemetry. Under disk pressure the chart removes the oldest data parts with their indexes. Object storage holds the long-term decision-log archive used by timestamped trace links. With ClickStack disabled, deployments can use the stateless archive view or enable the PVC explicitly.

Vector uses one Kafka consumer group for the archive and recent logs. It retries a temporary ClickHouse write failure and holds the offset until both destinations accept the event. An extended outage can delay new archive files. Kafka’s configured retention bounds how far the writer can fall behind.

A chart upgrade from the former object-backed ClickHouse layout rebuilds its disposable tables on the PVC. The separate raw archive remains available. Helm rollback cannot restore a discarded ClickHouse cache.

## Infrastructure Image Versions

The CLI does not pin infrastructure image tags (Kafka, Supabase, ClickStack, Vector, etc.) in its source. The [Helm chart](https://github.com/rulebricks/helm)'s `images/manifest.yaml` is the single source of truth, and it ships inside every published chart tarball. At values-generation time the CLI resolves the manifest for the exact chart version being installed (with a local cache under `~/.rulebricks/cache/image-manifests/`), so CVE-driven tag bumps in the chart never require a CLI release. A snapshot bundled at build time (`npm run sync-images`) is used only as an offline fallback; the next online deploy re-resolves live data. The app, HPS, and HPS worker images are governed by `global.version` (a user setting) and are unaffected.

## Notes

There are a uniquely wide variety of customization options this CLI makes available (multi-cloud, hybrid vs. self-hosted database deployment, custom email templates, etc.), and not all combinations have been validated.

If you encounter any issue deploying your private Rulebricks cluster, please [email us](mailto:support@rulebricks.com) or [open an issue](https://github.com/rulebricks/cli/issues) and we will follow up promptly. If you are particularly familiar with helm/k8s, you are also free to review generated values.yaml files and reconcile them with our [Helm chart](https://github.com/rulebricks/helm).
