import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { spawnSync } from "node:child_process";

const script = resolve("scripts/update-starter.ts");
const tsx = resolve("node_modules/.bin/tsx");

function tree(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "update-starter-"));
  for (const [p, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), body);
  }
  return dir;
}
const git = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" });
function commitAll(dir: string) {
  git(dir, "init", "-q");
  git(dir, "add", "-A");
  git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
}
function run(cwd: string, ...args: string[]) {
  const r = spawnSync(tsx, [script, ...args], { cwd, encoding: "utf8", env: { ...process.env, GITHUB_TOKEN: "" } });
  return { code: r.status, out: r.stdout + r.stderr };
}

const manifest = (files: string[], extra: object = {}) =>
  JSON.stringify({ files: ["starter.manifest.json", ...files], merge: ["package.json"], ...extra });

function starter(files: Record<string, string>, list = Object.keys(files), extra: object = {}) {
  const dir = tree({
    "package.json": JSON.stringify({ scripts: { sync: "tsx scripts/sync.ts", "update-starter": "tsx scripts/update-starter.ts" }, dependencies: { tsx: "^4.20.0" } }),
    "starter.manifest.json": manifest(list, extra),
    ...files,
  });
  commitAll(dir);
  return dir;
}
function agency(files: Record<string, string> = {}) {
  const dir = tree({
    "package.json": JSON.stringify({ scripts: { sync: "old", mine: "echo mine" }, dependencies: { tsx: "^4.19.0", lodash: "1" } }),
    "scripts/sync.ts": "old sync",
    "clients/acme/reports/r.report.json": "{\"mine\":true}",
    "portal.config.json": "{\"mine\":true}",
    ...files,
  });
  commitAll(dir);
  return dir;
}

test("--dry-run lists changes and writes nothing", () => {
  const s = starter({ "scripts/sync.ts": "new sync", "scripts/lib/new.ts": "x" });
  const a = agency();
  const r = run(a, "--source", s, "--dry-run");
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /updated\s+scripts\/sync\.ts/);
  assert.match(r.out, /added\s+scripts\/lib\/new\.ts/);
  assert.match(r.out, /package\.json\s+scripts\.update-starter: added/);
  assert.match(r.out, /Dry run/);
  assert.equal(readFileSync(join(a, "scripts/sync.ts"), "utf8"), "old sync");
  assert.equal(existsSync(join(a, ".starter-version")), false);
});

test("apply overwrites starter files, merges package.json, keeps the agency's own, records the commit", () => {
  const s = starter({ "scripts/sync.ts": "new sync", "scripts/run.sh": "#!/bin/sh\n" });
  spawnSync("chmod", ["+x", join(s, "scripts/run.sh")]);
  const a = agency();
  const r = run(a, "--source", s);
  assert.equal(r.code, 0, r.out);
  assert.equal(readFileSync(join(a, "scripts/sync.ts"), "utf8"), "new sync");
  assert.ok(statSync(join(a, "scripts/run.sh")).mode & 0o100, "executable bit kept");
  assert.equal(readFileSync(join(a, "clients/acme/reports/r.report.json"), "utf8"), "{\"mine\":true}");
  assert.equal(readFileSync(join(a, "portal.config.json"), "utf8"), "{\"mine\":true}");
  const pkg = JSON.parse(readFileSync(join(a, "package.json"), "utf8"));
  assert.equal(pkg.scripts.sync, "tsx scripts/sync.ts");
  assert.equal(pkg.scripts.mine, "echo mine");
  assert.equal(pkg.dependencies.tsx, "^4.20.0");
  assert.equal(pkg.dependencies.lodash, "1");
  assert.match(r.out, /npm install/);
  const v = JSON.parse(readFileSync(join(a, ".starter-version"), "utf8"));
  assert.equal(v.commit, git(s, "rev-parse", "HEAD").stdout.trim());
  // Second run: nothing to do.
  commitAll(a);
  assert.match(run(a, "--source", s).out, /Already up to date/);
});

test("a dirty working tree is refused unless --force", () => {
  const s = starter({ "scripts/sync.ts": "new sync" });
  const a = agency();
  writeFileSync(join(a, "scripts/sync.ts"), "local edit");
  const r = run(a, "--source", s);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /uncommitted changes/);
  assert.equal(readFileSync(join(a, "scripts/sync.ts"), "utf8"), "local edit");
  assert.equal(run(a, "--source", s, "--force").code, 0);
  assert.equal(readFileSync(join(a, "scripts/sync.ts"), "utf8"), "new sync");
});

test("a manifest naming a protected path is refused before anything is written", () => {
  for (const p of ["clients/acme/reports/r.report.json", "portal.config.json", ".env", "../escape"]) {
    const s = starter({ "scripts/sync.ts": "new sync" }, ["scripts/sync.ts", p]);
    const a = agency();
    const r = run(a, "--source", s);
    assert.equal(r.code, 1, `${p}: ${r.out}`);
    assert.match(r.out, /Refusing/);
    assert.equal(readFileSync(join(a, "scripts/sync.ts"), "utf8"), "old sync");
  }
});

test("retired starter files are removed", () => {
  const s = starter({}, [], { retired: ["scripts/gone.ts"] });
  const a = agency({ "scripts/gone.ts": "x" });
  const r = run(a, "--source", s);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /removed\s+scripts\/gone\.ts/);
  assert.equal(existsSync(join(a, "scripts/gone.ts")), false);
});

test("an older repo can bootstrap: the freshly downloaded script alone does not count as dirty", () => {
  const s = starter({ "scripts/sync.ts": "new sync" });
  const a = agency();
  writeFileSync(join(a, "scripts/update-starter.ts"), "downloaded");
  const r = run(a, "--source", s);
  assert.equal(r.code, 0, r.out);
  assert.equal(readFileSync(join(a, "scripts/sync.ts"), "utf8"), "new sync");
});
