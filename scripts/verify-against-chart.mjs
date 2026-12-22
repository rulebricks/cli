#!/usr/bin/env node
// End-to-end verification: render every config in the matrix against the real
// Helm chart with `helm template`, which runs the chart's values.schema.json
// validation AND template rendering. This catches both schema drift and
// "value not actually consumed / renders wrong" issues that a schema-only
// check cannot.
//
// Usage:
//   npm run verify-chart -- --chart=/path/to/helm
//   RULEBRICKS_CHART_DIR=/path/to/helm npm run verify-chart
//   npm run verify-chart -- --chart=/path/to/helm --build-deps
//
// Requires `helm` and the chart's dependencies (run once with --build-deps, or
// `helm dependency build` in the chart dir). Defaults chart dir to ../helm.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { buildConfigMatrix } from "../dist/lib/configFixtures.js";
import { buildHelmValues } from "../dist/lib/helmValues.js";
import { ImageCatalog, parseImageManifest } from "../dist/lib/imageCatalog.js";

const cliRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function arg(flag) {
  return process.argv.find((a) => a.startsWith(`${flag}=`))?.slice(flag.length + 1);
}

const chartDir =
  arg("--chart") ||
  process.env.RULEBRICKS_CHART_DIR ||
  path.resolve(cliRoot, "../helm");
const buildDeps = process.argv.includes("--build-deps");

function run(cmd, args, opts = {}) {
  // helm template output for full-featured configs exceeds the 1 MiB default
  // (ENOBUFS); 64 MiB comfortably fits every rendered manifest set.
  return execFileSync(cmd, args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    ...opts,
  });
}

function helmAvailable() {
  try {
    run("helm", ["version", "--short"]);
    return true;
  } catch {
    return false;
  }
}

// How we can run `vector validate`: a local binary if present, else Docker with
// the same image selected by the supplied chart manifest.
function vectorRunner() {
  try {
    run("vector", ["--version"]);
    return "local";
  } catch {
    /* no local binary */
  }
  try {
    run("docker", ["version", "--format", "{{.Server.Version}}"]);
    return "docker";
  } catch {
    /* no docker */
  }
  return null;
}

// Run `vector validate` (WITHOUT --no-environment, so transforms/VRL are
// actually compiled) on a config file. Dummy SASL env so external direct-SASL
// configs that reference ${KAFKA_SASL_USERNAME} don't fail on an unset var.
// The kubernetes_logs source also requires its node name outside Kubernetes.
function runVectorValidate(mode, file) {
  const env = {
    ...process.env,
    KAFKA_SASL_USERNAME: "ci-validate",
    KAFKA_SASL_PASSWORD: "ci-validate",
    VECTOR_SELF_NODE_NAME: "ci-validate-node",
    // Match generateVectorEnv for these trusted fixtures. Vector 0.57+
    // otherwise treats the Kafka boolean placeholders as literal strings.
    VECTOR_DANGEROUSLY_ALLOW_ENV_VAR_INTERPOLATION: "true",
  };
  if (mode === "local") {
    run("vector", ["validate", file], { env });
  } else {
    run("docker", [
      "run", "--rm",
      "-e", "KAFKA_SASL_USERNAME=ci-validate",
      "-e", "KAFKA_SASL_PASSWORD=ci-validate",
      "-e", "VECTOR_SELF_NODE_NAME=ci-validate-node",
      "-e", "VECTOR_DANGEROUSLY_ALLOW_ENV_VAR_INTERPOLATION=true",
      "-v", `${file}:/c/vector.yaml:ro`,
      imageCatalog.image("vector").ref, "validate", "/c/vector.yaml",
    ]);
  }
}

function offlineSources(sources) {
  return Object.fromEntries(
    Object.entries(sources ?? {}).map(([name, source]) => {
      if (source?.type === "kubernetes_logs") {
        return [name, { type: "demo_logs", format: "json" }];
      }
      return [name, source];
    }),
  );
}

// Pull every rendered ConfigMap that carries a Vector config (data["vector.yaml"]).
function extractVectorConfigs(renderedYaml) {
  const configs = [];
  for (const doc of YAML.parseAllDocuments(renderedYaml)) {
    const obj = doc.toJSON();
    const content = obj?.kind === "ConfigMap" && obj?.data?.["vector.yaml"];
    if (typeof content === "string") {
      configs.push({ name: obj.metadata?.name ?? "vector", content });
    }
  }
  return configs;
}

// Validates the rendered Vector config. Two layers:
//  1. A dependency-free regex guard for empty-default env interpolations
//     ("${VAR:-}") that fold to YAML null and crash config load.
//  2. A real `vector validate` of an isolated sources+transforms+console-sink
//     config. Dropping the cloud sinks avoids offline object-store auth, while
//     still COMPILING the VRL transforms (which --no-environment would skip) -
//     this is what catches a normalize_logs/VRL that has folded to one line.
function checkVectorConfig(name, renderedYaml, runner) {
  const configs = extractVectorConfigs(renderedYaml);
  const problems = [];

  for (const { name: cmName, content } of configs) {
    const emptyDefaults = [...new Set(content.match(/\$\{[^}]*:-\}/g) || [])];
    if (emptyDefaults.length) {
      problems.push(
        `${cmName}: empty-default interpolation(s) render as YAML null: ${emptyDefaults.join(", ")}`,
      );
    }

    if (!runner) continue;

    let parsed;
    try {
      parsed = YAML.parse(content);
    } catch (err) {
      problems.push(`${cmName}: vector.yaml is not parseable YAML: ${err.message}`);
      continue;
    }

    const transforms = parsed?.transforms ?? {};
    if (Object.keys(transforms).length === 0) continue;

    // Isolate sources + transforms with a console sink so VRL compiles without
    // needing cloud-storage credentials/network. Sources that need Kubernetes
    // API access are replaced by offline dummy sources with the same input name.
    const minimal = {
      sources: offlineSources(parsed.sources),
      transforms,
      sinks: {
        _ci_validate: {
          type: "console",
          inputs: Object.keys(transforms),
          encoding: { codec: "json" },
        },
      },
    };
    const file = path.join(tmpDir, `${name}-${cmName}-validate.yaml`);
    fs.writeFileSync(file, YAML.stringify(minimal));
    try {
      runVectorValidate(runner, file);
    } catch (err) {
      const msg = (err.stderr || err.stdout || err.message || "")
        .toString()
        .trim();
      problems.push(`${cmName}: vector validate failed:\n${msg}`);
    }
  }

  if (problems.length) {
    console.error(`  FAIL ${name} (vector config)`);
    for (const problem of problems) {
      for (const line of problem.split("\n")) console.error(`       ${line}`);
    }
    return false;
  }
  return true;
}

if (!helmAvailable()) {
  console.error("helm is not installed or not on PATH; skipping chart verification.");
  process.exit(1);
}

if (!fs.existsSync(path.join(chartDir, "Chart.yaml"))) {
  console.error(`No Chart.yaml found in ${chartDir}.`);
  console.error("Pass --chart=<helm repo> or set RULEBRICKS_CHART_DIR.");
  process.exit(1);
}

// Resolve image tags from the chart checkout's own images/manifest.yaml (the
// SSOT the deploy path reads out of the published tarball), so values are
// verified against the exact tags this chart revision expects.
const manifestPath = path.join(chartDir, "images", "manifest.yaml");
if (!fs.existsSync(manifestPath)) {
  console.error(`No images/manifest.yaml found in ${chartDir}.`);
  console.error("The chart checkout is missing its image manifest (SSOT).");
  process.exit(1);
}
const imageCatalog = new ImageCatalog(
  parseImageManifest(fs.readFileSync(manifestPath, "utf8"), manifestPath),
  { source: "chart" },
);

if (buildDeps) {
  console.log(`Building chart dependencies in ${chartDir} ...`);
  try {
    run("helm", ["dependency", "build", chartDir], { stdio: "inherit" });
  } catch (err) {
    console.error("helm dependency build failed:", err.message);
    process.exit(1);
  }
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rb-verify-"));
const matrix = buildConfigMatrix();
let failures = 0;

const vectorMode = vectorRunner();
console.log(
  vectorMode
    ? `Vector config validation: enabled (${vectorMode})`
    : "Vector config validation: skipped (no vector binary or docker; regex guard only)",
);

for (const { name, config } of matrix) {
  const values = buildHelmValues(config, { images: imageCatalog });
  const valuesPath = path.join(tmpDir, `${name}.yaml`);
  fs.writeFileSync(valuesPath, YAML.stringify(values));

  try {
    const rendered = run("helm", [
      "template",
      `rb-${name}`,
      chartDir,
      "--namespace",
      "rulebricks-verify",
      "--values",
      valuesPath,
    ]);
    if (checkVectorConfig(name, rendered, vectorMode)) {
      console.log(`  ok   ${name}`);
    } else {
      failures += 1;
    }
  } catch (err) {
    failures += 1;
    const stderr = (err.stderr || err.message || "").toString().trim();
    console.error(`  FAIL ${name}`);
    for (const line of stderr.split("\n")) {
      console.error(`       ${line}`);
    }
    if (/missing in charts|found in Chart.yaml, but missing/.test(stderr)) {
      console.error(
        "       (chart dependencies not built - rerun with --build-deps)",
      );
      break;
    }
  }
}

fs.rmSync(tmpDir, { recursive: true, force: true });

if (failures > 0) {
  console.error(`\n${failures} config(s) failed chart rendering.`);
  process.exit(1);
}
console.log(`\nAll ${matrix.length} configs rendered cleanly against the chart.`);
