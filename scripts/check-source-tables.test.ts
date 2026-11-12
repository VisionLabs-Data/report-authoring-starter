import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const script = resolve("scripts/check-source-tables.ts");
const tsx = resolve("node_modules/.bin/tsx");
function run(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "source-tables-"));
  mkdirSync(join(dir, "clients"));
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), body);
  }
  const r = spawnSync(tsx, [script], { cwd: dir, encoding: "utf8" });
  return { code: r.status, out: r.stdout + r.stderr };
}

test("a repo with no reports yet passes, so a new agency's CI can run its first sync", () => {
  const r = run({ "clients/acme/client.config.json": "{}", "clients/acme/reports/.gitkeep": "" });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /No reports yet/);
});

test("a repo with no client folder at all passes", () => {
  assert.equal(run({}).code, 0);
});

test("reports are still checked: a two-part source table fails", () => {
  const spec = (tables: string[]) => JSON.stringify({ id: "r", source_tables: tables });
  assert.equal(run({ "clients/acme/reports/r.report.json": spec(["p.d.t"]) }).code, 0);
  const bad = run({ "clients/acme/reports/r.report.json": spec(["d.t"]) });
  assert.equal(bad.code, 1);
  assert.match(bad.out, /not project\.dataset\.table/);
});
