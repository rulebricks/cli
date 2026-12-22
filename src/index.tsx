#!/usr/bin/env node
import { createRequire } from "node:module";
import { Command } from "commander";
import { render } from "ink";
import React from "react";
import chalk from "chalk";

import {
  InitWizard,
  printWizardCompletion,
  type WizardCompletion,
} from "./commands/init.js";
import { renderFullScreen } from "./components/common/index.js";
import { DeployCommand } from "./commands/deploy.js";
import { ConfigureCommand } from "./commands/configure.js";
import { UpgradeCommand } from "./commands/upgrade.js";
import { DestroyCommand } from "./commands/destroy.js";
import { StatusCommand } from "./commands/status.js";
import { ListCommand } from "./commands/list.js";
import { LogsCommand } from "./commands/logs.js";
import { CloneCommand } from "./commands/clone.js";
import { OpenCommand } from "./commands/open.js";
import { BenchmarkCommand } from "./commands/benchmark.js";
import { BackupCommand } from "./commands/backup.js";
import { cleanupStaleConfigCommand } from "./commands/cleanupStaleConfig.js";
import { aksEncryptCommand } from "./commands/aksEncrypt.js";
import { RestoreCommand } from "./commands/restore.js";
import {
  HostLinkCommand,
  HostUnlinkCommand,
} from "./commands/host.js";
import { listDeployments, deploymentExists } from "./lib/config.js";
import { importValuesFile } from "./lib/valuesImport.js";
import { syncValuesFile } from "./lib/valuesSync.js";
import { validateDeploymentName } from "./types/index.js";
import { pickChoice } from "./components/common/ChoicePicker.js";

const require = createRequire(import.meta.url);
const packageJson = require("../package.json") as { version: string };

const VERSION = packageJson.version;

const program = new Command();

program
  .name("rulebricks")
  .description("CLI for deploying and managing private Rulebricks instances")
  .version(VERSION);

// Init command - interactive configuration wizard
program
  .command("init")
  .description("Initialize a new Rulebricks deployment configuration")
  .argument("[name]", "Deployment name")
  .option(
    "-n, --name <name>",
    "Deployment name (alternative to positional argument)",
  )
  .action(async (name, options) => {
    const deploymentName = name || options.name;
    if (deploymentName) {
      const nameError = validateDeploymentName(deploymentName);
      if (nameError) {
        console.error(
          chalk.red(`Invalid deployment name "${deploymentName}": ${nameError}`),
        );
        process.exit(1);
      }
    }
    let completion: WizardCompletion | null = null;
    // The wizard runs on the alternate screen buffer; the summary is printed
    // to the regular terminal after it restores.
    await renderFullScreen(
      <InitWizard
        initialName={deploymentName}
        onSaveComplete={(result) => {
          completion = result;
        }}
      />,
    );
    if (completion) {
      printWizardCompletion(completion);
    } else {
      console.log(chalk.dim("Cancelled — no changes were saved."));
    }
  });

// Deploy command
program
  .command("deploy")
  .description("Deploy Rulebricks to your cluster")
  .argument("[name]", "Deployment name")
  .option("--chart-version <version>", "Specific chart version to deploy")
  .option("--version <version>", "Deprecated alias for --chart-version")
  .option(
    "--full",
    "Run the complete deployment pipeline instead of resuming DNS/TLS setup",
  )
  .option(
    "--inline-secrets",
    "Write secrets inline into values.yaml instead of using the configured secrets backend (dev clusters only)",
  )
  .option(
    "--sync-secrets",
    "Force a full deploy and immediate ESO refresh (CLI-owned keys reconcile automatically; unknown customer keys are preserved)",
  )
  .action(async (name, options) => {
    const deploymentName = name || (await selectDeployment("deploy"));
    if (!deploymentName) {
      console.error(
        chalk.red('No deployments found. Run "rulebricks init" first.'),
      );
      process.exit(1);
    }

    const { waitUntilExit } = render(
      <DeployCommand
        name={deploymentName}
        version={options.chartVersion || options.version}
        inlineSecrets={options.inlineSecrets}
        syncSecrets={options.syncSecrets}
        forceFull={options.full}
      />,
    );
    await waitUntilExit();
  });

// Configure command
program
  .command("configure")
  .description(
    "Update an existing deployment configuration and optionally apply it",
  )
  .argument("[name]", "Deployment name")
  .action(async (name) => {
    const deploymentName = name || (await selectDeployment("configure"));
    if (!deploymentName) {
      console.error(
        chalk.red('No deployments found. Run "rulebricks init" first.'),
      );
      process.exit(1);
    }

    let completion: WizardCompletion | null = null;
    await renderFullScreen(
      <ConfigureCommand
        name={deploymentName}
        onSaveComplete={(result) => {
          completion = result;
        }}
      />,
    );
    const savedCompletion = completion as WizardCompletion | null;
    if (savedCompletion) {
      printWizardCompletion(savedCompletion);
      if (savedCompletion.applyAfterSave) {
        const { waitUntilExit } = render(
          <DeployCommand name={savedCompletion.name} forceFull />,
        );
        await waitUntilExit();
      }
    } else {
      console.log(chalk.dim("Cancelled — no changes were saved."));
    }
  });

// Upgrade command
program
  .command("upgrade")
  .description("Upgrade Rulebricks app and/or infrastructure chart version")
  .argument("[name]", "Deployment name")
  .option("--version <version>", "Target app version (skips app picker)")
  .option(
    "--chart-version <version>",
    "Target chart version (skips chart picker)",
  )
  .option("--dry-run", "Preview changes without applying")
  .option(
    "--force-conflicts",
    "After an actual Helm 4 SSA conflict, allow one retry that takes field ownership",
  )
  .action(async (name, options) => {
    const deploymentName = name || (await selectDeployment("upgrade"));
    if (!deploymentName) {
      console.error(
        chalk.red('No deployments found. Run "rulebricks init" first.'),
      );
      process.exit(1);
    }

    const { waitUntilExit } = render(
      <UpgradeCommand
        name={deploymentName}
        targetVersion={options.version}
        targetChartVersion={options.chartVersion}
        dryRun={options.dryRun}
        forceConflicts={options.forceConflicts}
      />,
    );
    await waitUntilExit();
  });

// Destroy command
program
  .command("destroy")
  .description("Destroy a Rulebricks deployment")
  .argument("[name]", "Deployment name")
  .option("--config", "Also delete local configuration files")
  .option("-f, --force", "Skip confirmation")
  .option(
    "--purge",
    "Force removal of cluster-shared CRDs (cert-manager/keda/strimzi/prometheus); by default they're removed only when this is the last Rulebricks deployment on the cluster",
  )
  .action(async (name, options) => {
    // For destroy, require explicit deployment name
    if (!name) {
      const deployments = await listDeployments();
      if (deployments.length === 0) {
        console.error(
          chalk.red('No deployments found. Run "rulebricks init" first.'),
        );
      } else {
        console.error(chalk.red("Please specify a deployment to destroy.\n"));
        console.log("Available deployments:");
        for (const d of deployments) {
          console.log(`  ${chalk.yellow("•")} ${d}`);
        }
        console.log(`\nUsage: ${chalk.cyan("rulebricks destroy <name>")}`);
      }
      process.exit(1);
    }

    const { waitUntilExit } = render(
      <DestroyCommand
        name={name}
        config={options.config}
        force={options.force}
        purge={options.purge}
      />,
    );
    await waitUntilExit();
  });

// Status command
program
  .command("status")
  .description("Show deployment status")
  .argument("[name]", "Deployment name")
  .action(async (name) => {
    const deploymentName = name || (await selectDeployment("show status for"));
    if (!deploymentName) {
      console.error(
        chalk.red('No deployments found. Run "rulebricks init" first.'),
      );
      process.exit(1);
    }

    const { waitUntilExit } = render(<StatusCommand name={deploymentName} />);
    await waitUntilExit();
  });

// Logs command
program
  .command("logs")
  .description("View component logs")
  .argument("[name]", "Deployment name")
  .argument(
    "[component]",
    "Component: app, hps, workers, kafka, supabase, traefik",
  )
  .option("-f, --follow", "Follow log output (default: true)")
  .option("--no-follow", "Show logs once without following")
  .option("-t, --tail <lines>", "Number of lines to show", "100")
  .option("-s, --split", "Show logs in split-pane view (side-by-side columns)")
  .action(async (name, component, options) => {
    const deploymentName = name || (await selectDeployment("view logs for"));
    if (!deploymentName) {
      console.error(
        chalk.red('No deployments found. Run "rulebricks init" first.'),
      );
      process.exit(1);
    }

    const { waitUntilExit } = render(
      <LogsCommand
        name={deploymentName}
        component={component}
        follow={options.follow}
        tail={parseInt(options.tail, 10)}
        split={options.split}
      />,
    );
    await waitUntilExit();
  });

// List command
program
  .command("list")
  .description("List all deployments")
  .action(async () => {
    const { waitUntilExit } = render(<ListCommand />);
    await waitUntilExit();
  });

// Clone command
program
  .command("clone")
  .description("Clone an existing deployment configuration")
  .argument("<source>", "Source deployment name")
  .argument("<target>", "New deployment name")
  .action(async (source, target) => {
    const nameError = validateDeploymentName(target);
    if (nameError) {
      console.error(
        chalk.red(`Invalid deployment name "${target}": ${nameError}`),
      );
      process.exit(1);
    }
    const { waitUntilExit } = render(
      <CloneCommand source={source} target={target} />,
    );
    await waitUntilExit();
  });

// Open command
program
  .command("open")
  .description("Open deployment files in your editor")
  .argument("<name>", "Deployment name")
  .option("--config", "Open config.yaml only")
  .option("--values", "Open values.yaml only")
  .action(async (name, options) => {
    // Validate deployment exists before rendering
    const exists = await deploymentExists(name);
    if (!exists) {
      console.error(chalk.red(`Deployment "${name}" not found.`));
      const deployments = await listDeployments();
      if (deployments.length > 0) {
        console.log("\nAvailable deployments:");
        for (const d of deployments) {
          console.log(`  ${chalk.yellow("•")} ${d}`);
        }
      }
      process.exit(1);
    }

    const target = options.config
      ? "config"
      : options.values
        ? "values"
        : "all";

    const { waitUntilExit } = render(
      <OpenCommand name={name} target={target} />,
    );
    await waitUntilExit();
  });

// Benchmark command
program
  .command("benchmark")
  .description("Run load tests against a Rulebricks deployment")
  .argument("[name]", "Deployment name (optional)")
  .action(async (name) => {
    const { waitUntilExit } = render(<BenchmarkCommand name={name} />);
    await waitUntilExit();
  });

// Backup command
program
  .command("backup")
  .description("Run an on-demand database backup")
  .argument("[name]", "Deployment name")
  .action(async (name) => {
    const deploymentName = name || (await selectDeployment("back up"));
    if (!deploymentName) {
      console.error(
        chalk.red('No deployments found. Run "rulebricks init" first.'),
      );
      process.exit(1);
    }

    const { waitUntilExit } = render(<BackupCommand name={deploymentName} />);
    await waitUntilExit();
  });

// Restore command
program
  .command("restore")
  .description("Restore the database from a backup")
  .argument("[name]", "Deployment name")
  .action(async (name) => {
    const deploymentName = name || (await selectDeployment("restore"));
    if (!deploymentName) {
      console.error(
        chalk.red('No deployments found. Run "rulebricks init" first.'),
      );
      process.exit(1);
    }

    const { waitUntilExit } = render(<RestoreCommand name={deploymentName} />);
    await waitUntilExit();
  });

// One-time operations run explicitly, independently of deploy and upgrade.
const operations = program
  .command("operations")
  .description("Run one-time infrastructure and maintenance tasks");

operations.allowExcessArguments(false).action(() => operations.help());
operations.addCommand(aksEncryptCommand(pickChoice));
operations.addCommand(cleanupStaleConfigCommand(selectDeployment));

// Deploy host commands
const hostCommand = program
  .command("host")
  .description("Manage a VM that runs Rulebricks deployment commands");

hostCommand
  .command("link")
  .description("Link an Azure VM and grant its managed identity deploy access")
  .argument("[name]", "Deployment name")
  .action(async (name) => {
    const deploymentName = name || (await selectDeployment("link a deploy host"));
    if (!deploymentName) {
      console.error(
        chalk.red('No deployments found. Run "rulebricks init" first.'),
      );
      process.exit(1);
    }

    const { waitUntilExit } = render(
      <HostLinkCommand name={deploymentName} />,
    );
    await waitUntilExit();
  });

hostCommand
  .command("unlink")
  .description("Unlink a deploy host and remove CLI-created role assignments")
  .argument("[name]", "Deployment name")
  .action(async (name) => {
    const deploymentName =
      name || (await selectDeployment("unlink a deploy host"));
    if (!deploymentName) {
      console.error(
        chalk.red('No deployments found. Run "rulebricks init" first.'),
      );
      process.exit(1);
    }

    const { waitUntilExit } = render(
      <HostUnlinkCommand name={deploymentName} />,
    );
    await waitUntilExit();
  });

// Values commands (vocabulary / dynamic values)
const valuesCommand = program
  .command("values")
  .description("Manage vocabulary (dynamic values) on a Rulebricks instance");

valuesCommand
  .command("import")
  .description(
    "Import a JSON dictionary of vocabulary values (flat or nested) in idempotent chunks",
  )
  .argument("<file>", "Path to a JSON file of key-value pairs")
  .requiredOption(
    "--url <url>",
    "Instance URL (e.g. https://rulebricks.example.com)",
  )
  .option(
    "--api-key <key>",
    "API key (defaults to the RULEBRICKS_API_KEY environment variable)",
  )
  .action(async (file, options) => {
    const apiKey = options.apiKey || process.env.RULEBRICKS_API_KEY;
    if (!apiKey) {
      console.error(
        chalk.red(
          "An API key is required. Pass --api-key or set RULEBRICKS_API_KEY.",
        ),
      );
      process.exit(1);
    }

    try {
      const started = Date.now();
      const result = await importValuesFile({
        filePath: file,
        url: options.url,
        apiKey,
        onProgress: ({ processed, total, chunk, chunkCount }) => {
          const pct = Math.round((processed / Math.max(total, 1)) * 100);
          process.stdout.write(
            `\r${chalk.dim(`Chunk ${chunk}/${chunkCount}`)}  ${processed.toLocaleString()}/${total.toLocaleString()} values (${pct}%)   `,
          );
        },
      });
      const seconds = ((Date.now() - started) / 1000).toFixed(1);
      process.stdout.write("\n");
      console.log(
        chalk.green(
          `Imported ${result.processed.toLocaleString()} values in ${seconds}s ` +
            `(${result.created.toLocaleString()} created, ${result.updated.toLocaleString()} updated, ${result.chunkCount} chunks).`,
        ),
      );
    } catch (error) {
      process.stdout.write("\n");
      console.error(
        chalk.red(
          `Import failed: ${error instanceof Error ? error.message : error}`,
        ),
      );
      console.error(
        chalk.dim(
          "Chunks already uploaded were applied; re-running the same import is safe (upserts are idempotent).",
        ),
      );
      process.exit(1);
    }
  });

valuesCommand
  .command("sync")
  .description(
    "Make a collection exactly equal to a JSON dictionary: values in the file are upserted, values missing from it are archived (or hard-deleted with --permanently-delete)",
  )
  .argument("<file>", "Path to a JSON file of the collection's desired members")
  .requiredOption(
    "--collection <path>",
    'Collection to sync (e.g. "Medical Codes"); keys in the file are relative to it',
  )
  .requiredOption(
    "--url <url>",
    "Instance URL (e.g. https://rulebricks.example.com)",
  )
  .option(
    "--api-key <key>",
    "API key (defaults to the RULEBRICKS_API_KEY environment variable)",
  )
  .option(
    "--permanently-delete",
    "Hard-delete removed values instead of archiving them (removals still referenced anywhere are archived and reported)",
  )
  .option(
    "--dry-run",
    "Preview the full diff without writing anything (single-request syncs only)",
  )
  .action(async (file, options) => {
    const apiKey = options.apiKey || process.env.RULEBRICKS_API_KEY;
    if (!apiKey) {
      console.error(
        chalk.red(
          "An API key is required. Pass --api-key or set RULEBRICKS_API_KEY.",
        ),
      );
      process.exit(1);
    }

    try {
      const started = Date.now();
      const result = await syncValuesFile({
        filePath: file,
        url: options.url,
        apiKey,
        collection: options.collection,
        permanentlyDelete: options.permanentlyDelete === true,
        dryRun: options.dryRun === true,
        onProgress: ({ processed, total, chunk, chunkCount }) => {
          const pct = Math.round((processed / Math.max(total, 1)) * 100);
          process.stdout.write(
            `\r${chalk.dim(`Chunk ${chunk}/${chunkCount}`)}  ${processed.toLocaleString()}/${total.toLocaleString()} values (${pct}%)   `,
          );
        },
      });
      const seconds = ((Date.now() - started) / 1000).toFixed(1);
      process.stdout.write("\n");
      const verb = result.dryRun ? "Would sync" : "Synced";
      console.log(
        chalk.green(
          `${verb} "${options.collection}" in ${seconds}s: ` +
            `${result.created.toLocaleString()} created, ${result.updated.toLocaleString()} updated, ` +
            `${result.unchanged.toLocaleString()} unchanged, ${result.archived.toLocaleString()} archived, ` +
            `${result.deleted.toLocaleString()} deleted.`,
        ),
      );
      for (const blocked of result.blocked.slice(0, 10)) {
        console.log(
          chalk.yellow(`  archived instead of deleted: ${blocked.name} (${blocked.reason})`),
        );
      }
      if (result.blocked.length > 10) {
        console.log(chalk.yellow(`  ...and ${result.blocked.length - 10} more`));
      }
      for (const failure of result.errors.slice(0, 10)) {
        console.log(chalk.red(`  skipped: ${failure.name} (${failure.error})`));
      }
      if (result.errors.length > 10) {
        console.log(chalk.red(`  ...and ${result.errors.length - 10} more`));
      }
      if (result.errors.length > 0 && !result.dryRun) {
        process.exit(2);
      }
    } catch (error) {
      process.stdout.write("\n");
      console.error(
        chalk.red(
          `Sync failed: ${error instanceof Error ? error.message : error}`,
        ),
      );
      console.error(
        chalk.dim(
          "Nothing was removed: the sweep only runs when a sync completes. Re-running the same sync is safe.",
        ),
      );
      process.exit(1);
    }
  });

/**
 * Resolves a deployment name when none was given on the command line.
 * - 0 deployments: returns null (callers print the "run init first" error)
 * - 1 deployment: auto-selects it
 * - multiple: renders an interactive picker; Esc exits cleanly
 */
async function selectDeployment(action: string): Promise<string | null> {
  const deployments = await listDeployments();

  if (deployments.length === 0) {
    return null;
  }

  if (deployments.length === 1) {
    return deployments[0];
  }

  const selection = await pickChoice(
    `Select a deployment to ${action}`,
    deployments.map((name) => ({ label: name, value: name })),
  );

  if (selection === null) {
    // User cancelled the picker; not an error.
    console.log(chalk.gray("Cancelled."));
    process.exit(0);
  }

  return selection;
}

program.parse();
