import assert from "node:assert/strict";
import test from "node:test";
import { inspectAzureEntry, updateAzureEntry, type Runner } from "./cleanupAzure.js";

const vault = "fixture-vault";
const key = "fixture-app";
const url = `https://${vault}.vault.azure.net/secrets/${key}`;
const prior = url + "/" + "a".repeat(32);
const next = url + "/" + "b".repeat(32);
const fields = {
  SMTP_PASS: "old",
  KAFKA_SASL_PASSWORD: "unused",
  SSO_CLIENT_ID: "keep-id",
  SSO_CLIENT_SECRET: "keep-secret",
  CUSTOM: 'private: "你好"\n',
};
const data = Object.fromEntries(
  Object.entries(fields).map(([k, v]) => [k, Buffer.from(v).toString("base64")]),
);
const changes = { SMTP_PASS: "", KAFKA_SASL_PASSWORD: null };
const attributes = { enabled: true, exp: Math.floor(Date.now() / 1000) + 3600, nbf: 1 };
const metadata = { attributes, contentType: "application/json", tags: { customer: "private" } };
const entry = {
  ...metadata,
  id: prior,
  value: JSON.stringify(fields),
  attributes: { ...attributes, created: 5, updated: 20, recoveryLevel: "Recoverable" },
};

// The fake records only calls made to it. No cloud tooling or credentials.
function fixture() {
  const calls: Array<{ tool: string; args: string[]; input?: string }> = [];
  let current: Record<string, unknown> = entry;
  const run: Runner = async (tool, args, input) => {
    calls.push({ tool, args, input });
    if (args[2] === "get") return JSON.stringify(current);
    current = { ...JSON.parse(input!), id: next };
    return JSON.stringify(next);
  };
  return {
    run,
    calls,
    set: (value: Record<string, unknown>) => {
      current = value;
    },
  };
}

test("preflight is read-only and only a versioned, in-sync Azure secret can be changed", async () => {
  const { calls, run } = fixture();
  const version = await inspectAzureEntry(vault, key, data, run);
  assert.equal(version, prior);
  assert.equal(calls.length, 1);
  await updateAzureEntry(vault, key, data, changes, version, run);
  assert.deepEqual(
    calls.map((c) => c.args[2]),
    ["get", "get", "put", "get"],
  );
  for (const { tool, args, input } of calls) {
    assert.equal(tool, "az");
    assert.equal(args[0], "rest");
    assert.equal(args[args.indexOf("--url") + 1], url + "?api-version=2025-07-01");
    assert.doesNotMatch(args.join(" "), /private|CUSTOM|unused|--value|--file/);
    if (args[2] === "get") assert.equal(input, undefined);
  }
  const { args, input } = calls[2];
  assert.equal(args[args.indexOf("--body") + 1], "@-");
  assert.equal(args[args.indexOf("--query") + 1], "id");
  const { value, ...written } = JSON.parse(input!);
  assert.deepEqual(written, metadata);
  assert.deepEqual(JSON.parse(value), {
    SMTP_PASS: "",
    SSO_CLIENT_ID: fields.SSO_CLIENT_ID,
    SSO_CLIENT_SECRET: fields.SSO_CLIENT_SECRET,
    CUSTOM: fields.CUSTOM,
  });
});

test("reject unsafe endpoints, disabled or managed entries and malformed JSON without leaking values", async () => {
  const { run, calls, set } = fixture();
  await assert.rejects(inspectAzureEntry("fake.example", key, data, run));
  await assert.rejects(inspectAzureEntry(vault, "nested/path", data, run));
  assert.equal(calls.length, 0);
  for (const patch of [
    { id: prior.replace(vault, "other-vault") },
    { id: prior.replace(key, "other-key") },
    { id: url },
    { managed: true },
    { kid: "private" },
    { tags: { wrong: 1 } },
    { attributes: { enabled: false } },
    { attributes: {} },
    { attributes: { enabled: true, exp: 1 } },
    { attributes: { enabled: true, exp: "private" } },
    { attributes: { enabled: true, nbf: attributes.exp } },
    { value: "private" },
    { value: "[]" },
    { value: '{"CUSTOM":{"nested":true}}' },
    { value: '{"CUSTOM":"private",' + entry.value.slice(1) },
  ]) {
    set({ ...entry, ...patch });
    await assert.rejects(
      inspectAzureEntry(vault, key, data, run),
      (error) => error instanceof Error && !error.message.includes("private"),
    );
  }
  assert.ok(calls.every((c) => c.args[2] === "get"));
});

test("drift, invalid actions and no-ops never write a new version", async () => {
  const { run, calls, set } = fixture();
  const version = await inspectAzureEntry(vault, key, data, run);
  const invalid: Record<string, string | null>[] = [
    { SMTP_PASS: "different" },
    { missing: null },
    { SSO_CLIENT_ID: null },
    { ...changes, SSO_CLIENT_SECRET: "" },
    { ...changes, SMTP_PASS: null, CUSTOM: null },
  ];
  for (const change of invalid) {
    await assert.rejects(updateAzureEntry(vault, key, data, change, version, run));
  }
  await updateAzureEntry(vault, key, data, {}, version, run);
  for (const modified of [{ ...data, CUSTOM: "" }, { ...data, extra: "" }, { CUSTOM: data.CUSTOM }]) {
    await assert.rejects(updateAzureEntry(vault, key, modified, changes, version, run), /differ/);
  }
  set({ ...entry, id: next });
  await assert.rejects(updateAzureEntry(vault, key, data, changes, version, run), /version changed/);
  assert.ok(calls.every((c) => c.args[2] === "get"));
});

test("ambiguous writes and version, data or metadata drift on readback stop without retry", async () => {
  for (const fail of ["write", "read", "version", "data", "tags"]) {
    const mock = fixture();
    let writes = 0;
    const run: Runner = async (tool, args, input) => {
      if (args[2] === "put") {
        writes++;
        if (fail === "write") throw new Error("private");
      } else if (writes) {
        if (fail === "read") return "private";
        const patch =
          fail === "version" ? { id: prior } : fail === "data" ? { value: entry.value } : { tags: {} };
        return JSON.stringify({ ...JSON.parse(await mock.run(tool, args)), ...patch });
      }
      return mock.run(tool, args, input);
    };
    await assert.rejects(
      updateAzureEntry(vault, key, data, changes, prior, run),
      (error) =>
        error instanceof Error &&
        /outcome unknown|verify/.test(error.message) &&
        !error.message.includes("private"),
    );
    assert.equal(writes, 1);
  }
});
