import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const script = resolve("scripts/check-source-tables.ts");
const tsx = resolve("node_modules/.bin/tsx");
function run(files: Record<string, string>, opts: { clientsDir?: boolean; packageJson?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "source-tables-"));
  if (opts.clientsDir !== false) mkdirSync(join(dir, "clients"));
  if (opts.packageJson !== false) writeFileSync(join(dir, "package.json"), "{}");
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), body);
  }
  const r = spawnSync(tsx, [script], { cwd: dir, encoding: "utf8" });
  return { dir, code: r.status, out: r.stdout + r.stderr };
}

test("a repo with no reports yet passes, so a new agency's CI can run its first sync", () => {
  const r = run({ "clients/acme/client.config.json": "{}", "clients/acme/reports/.gitkeep": "" });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /No reports yet/);
});

test("an empty clients/ folder passes", () => {
  assert.equal(run({}).code, 0);
});

test("no clients/ folder at all passes — git drops it once example-client is deleted", () => {
  const r = run({}, { clientsDir: false });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /No clients\/ folder yet/);
});

test("run outside the repo root fails instead of passing an empty walk", () => {
  const r = run({ "clients/acme/reports/r.report.json": "{}" }, { packageJson: false });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /repo root/);
});

test("clients/ that is not a readable folder fails", () => {
  const r = run({ clients: "not a folder" }, { clientsDir: false });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /walk is broken/);
});

test("an unreadable reports/ folder fails", { skip: process.getuid?.() === 0 }, () => {
  const dir = mkdtempSync(join(tmpdir(), "source-tables-"));
  writeFileSync(join(dir, "package.json"), "{}");
  mkdirSync(join(dir, "clients/acme/reports"), { recursive: true });
  writeFileSync(join(dir, "clients/acme/reports/r.report.json"), "{}");
  chmodSync(join(dir, "clients/acme/reports"), 0o000);
  try {
    const r = spawnSync(tsx, [script], { cwd: dir, encoding: "utf8" });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout + r.stderr, /walk is broken/);
  } finally {
    chmodSync(join(dir, "clients/acme/reports"), 0o755);
  }
});

test("reports are still checked: a two-part source table fails", () => {
  const spec = (tables: string[]) => JSON.stringify({ id: "r", source_tables: tables });
  assert.equal(run({ "clients/acme/reports/r.report.json": spec(["p.d.t"]) }).code, 0);
  const bad = run({ "clients/acme/reports/r.report.json": spec(["d.t"]) });
  assert.equal(bad.code, 1);
  assert.match(bad.out, /not project\.dataset\.table/);
});
