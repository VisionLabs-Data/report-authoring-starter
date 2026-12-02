import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, statSync, renameSync, symlinkSync, linkSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { spawnSync } from "node:child_process";

const script = resolve("scripts/update-starter.ts");
const tsx = resolve("node_modules/.bin/tsx");

const fixtures: string[] = [];
after(() => { for (const dir of fixtures) rmSync(dir, { recursive: true, force: true }); });

function tree(files: Record<string, string>) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "update-starter-test-"));
  fixtures.push(dir);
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

test("protected names, files outside starter-owned locations and non-canonical paths are refused", () => {
  for (const p of ["clients/acme/reports/r.report.json", "ClIeNtS/acme/x", "PORTAL.CONFIG.JSON", ".ENV", "agency.txt", ".github/CODEOWNERS", "..", "../escape", "scripts/../portal.config.json", "scripts//x", "scripts/./x", "scripts\\x", "/scripts/x"]) {
    const s = starter({ "scripts/sync.ts": "new sync" }, ["scripts/sync.ts", p]);
    const a = agency();
    const r = run(a, "--source", s);
    assert.equal(r.code, 1, `${p}: ${r.out}`);
    assert.match(r.out, /Refusing/);
    assert.equal(readFileSync(join(a, "scripts/sync.ts"), "utf8"), "old sync");
  }
});

test("case aliases in the manifest are refused before anything is written", () => {
  const s = starter({ "scripts/sync.ts": "new sync" }, ["scripts/sync.ts", "scripts/SYNC.ts"]);
  const a = agency();
  const r = run(a, "--source", s, "--force");
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /overlapping paths/);
  assert.equal(readFileSync(join(a, "scripts/sync.ts"), "utf8"), "old sync");
});

test("a destination scripts symlink cannot redirect writes into a client's reports", () => {
  const s = starter({ "scripts/r.report.json": "overwrite" });
  const a = agency();
  renameSync(join(a, "scripts"), join(a, "old-scripts"));
  symlinkSync("clients/acme/reports", join(a, "scripts"), "dir");
  const r = run(a, "--source", s, "--force");
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /scripts is a symlink/);
  assert.equal(readFileSync(join(a, "clients/acme/reports/r.report.json"), "utf8"), "{\"mine\":true}");
  assert.equal(existsSync(join(a, ".starter-version")), false);
});

test("destination leaf symlinks, including metadata and retired paths, refuse the entire update", () => {
  for (const path of ["scripts/run.ts", "scripts/gone.ts", ".starter-version", "starter.manifest.json", "package.json"]) {
    const s = starter({ "scripts/sync.ts": "new sync", "scripts/run.ts": "new" }, undefined, { retired: ["scripts/gone.ts"] });
    const a = agency();
    rmSync(join(a, path), { force: true });
    symlinkSync(join(a, "portal.config.json"), join(a, path));
    const r = run(a, "--source", s, "--force");
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /is a symlink/);
    assert.equal(readFileSync(join(a, "scripts/sync.ts"), "utf8"), "old sync");
    assert.equal(readFileSync(join(a, "portal.config.json"), "utf8"), "{\"mine\":true}");
  }
});

test("a hard-linked destination cannot overwrite an agency file by another name", () => {
  const s = starter({ "scripts/sync.ts": "new sync", "scripts/run.ts": "new" });
  const a = agency();
  linkSync(join(a, "portal.config.json"), join(a, "scripts/run.ts"));
  const r = run(a, "--source", s, "--force");
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /is a hard-linked file/);
  assert.equal(readFileSync(join(a, "scripts/sync.ts"), "utf8"), "old sync");
  assert.equal(readFileSync(join(a, "portal.config.json"), "utf8"), "{\"mine\":true}");
});

test("source symlinks are refused at the root, in directories, and for files and metadata", () => {
  for (const path of ["scripts/lib", "scripts/lib/new.ts", "starter.manifest.json", "package.json", "."]) {
    const s = starter({ "scripts/sync.ts": "new sync", "scripts/lib/new.ts": "new" });
    const a = agency();
    const original = path === "." ? s : join(s, path);
    const moved = join(tree({}), "original");
    renameSync(original, moved);
    symlinkSync(moved, original, path === "." || path === "scripts/lib" ? "dir" : "file");
    const r = run(a, "--source", s, "--force");
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /is a symlink/);
    assert.equal(readFileSync(join(a, "scripts/sync.ts"), "utf8"), "old sync");
    assert.equal(existsSync(join(a, ".starter-version")), false);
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
