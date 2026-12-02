/**
 * Update this repo's starter-owned files (scripts, CI workflows, skills) to the latest
 * report-authoring-starter, without touching anything that is yours.
 *
 * A repo made from the template gets a COPY of the starter's scripts, and nothing
 * updates that copy: an agency that started in August still runs August's
 * report-sync-core.ts, sync.yml and skills, and finds out when the portal changes under
 * them. This fetches the starter and overwrites exactly the files its
 * starter.manifest.json lists — never clients/**, portal.config.json, .env, README.md,
 * CLAUDE.md or .mcp.json. The manifest comes from the version being APPLIED, so a file the
 * starter adds later arrives with it.
 *
 *   npm run update-starter                 # latest default branch
 *   npm run update-starter -- --dry-run    # show what would change, write nothing
 *   npm run update-starter -- --ref <branch|tag|sha>
 *   npm run update-starter -- --force      # allow a dirty working tree
 *   npm run update-starter -- --source <dir>  # a local starter checkout instead of GitHub
 *
 * The starter is public; GITHUB_TOKEN / GH_TOKEN / `gh auth token` are used when present
 * (rate limits, or a private fork via --repo owner/name). The applied commit is recorded
 * in .starter-version — commit it with the update.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync, statSync, chmodSync, mkdirSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, normalize, isAbsolute } from "node:path";

const DEFAULT_REPO = "VisionLabs-Data/report-authoring-starter";
const VERSION_FILE = ".starter-version";
const MANIFEST = "starter.manifest.json";

/** Paths no manifest may name. Checked against the manifest being applied, every run. */
const PROTECTED: RegExp[] = [
  /^clients(\/|$)/,
  /^portal\.config\.json$/,
  /^\.env(?!\.example$)/,
  /^README\.md$/,
  /^CLAUDE\.md$/,
  /^\.mcp\.json$/,
  /^\.starter-version$/,
  /^\.git(\/|$)/,
  /^node_modules(\/|$)/,
  /^package-lock\.json$/,
];

type Manifest = { files: string[]; merge?: string[]; retired?: string[] };

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const has = (name: string) => process.argv.includes(name);
function die(msg: string): never {
  console.error(msg);
  process.exit(1);
}

const dryRun = has("--dry-run");
const force = has("--force");
const repo = arg("--repo") ?? DEFAULT_REPO;
const refArg = arg("--ref");
const sourceArg = arg("--source");
const ROOT = process.cwd();

if (!existsSync(join(ROOT, "package.json"))) die(`No package.json in ${ROOT} — run this from your repo root.`);

/** Porcelain lines, minus this script itself freshly downloaded (how an older repo bootstraps). */
function dirty(porcelain: string): string {
  return porcelain.split("\n").filter((l) => l.trim() && l !== "?? scripts/update-starter.ts").join("\n");
}

// ── 1. Clean tree. The update is reviewed as a git diff, so it must not mix with yours.
const status = spawnSync("git", ["status", "--porcelain"], { cwd: ROOT, encoding: "utf8" });
if (status.status !== 0) {
  if (!force && !dryRun) die("Not a git repository (or git is missing), so the update could not be reviewed or undone. Re-run with --force to apply anyway.");
} else if (dirty(status.stdout) && !dryRun) {
  if (!force) die(`Your working tree has uncommitted changes:\n${dirty(status.stdout)}\nCommit or stash them first, so the update is its own reviewable diff — or re-run with --force.`);
  console.warn("Working tree is dirty; continuing because of --force.");
}

// ── 2. Get the starter.
function token(): string | undefined {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  if (process.env.GH_TOKEN) return process.env.GH_TOKEN;
  const gh = spawnSync("gh", ["auth", "token"], { encoding: "utf8" });
  return gh.status === 0 && gh.stdout.trim() ? gh.stdout.trim() : undefined;
}

async function gh(path: string, accept: string, auth: string | undefined): Promise<Response> {
  const headers: Record<string, string> = { Accept: accept, "User-Agent": "update-starter" };
  if (auth) headers.Authorization = `Bearer ${auth}`;
  let res = await fetch(`https://api.github.com${path}`, { headers });
  // A stale token in the environment should not block a public repo.
  if (res.status === 401 && auth) {
    delete headers.Authorization;
    res = await fetch(`https://api.github.com${path}`, { headers });
  }
  return res;
}

async function fetchStarter(): Promise<{ dir: string; commit: string; ref: string; repo: string }> {
  if (sourceArg) {
    if (!existsSync(join(sourceArg, MANIFEST))) die(`--source ${sourceArg} has no ${MANIFEST}.`);
    const rev = spawnSync("git", ["rev-parse", "HEAD"], { cwd: sourceArg, encoding: "utf8" });
    return { dir: sourceArg, commit: rev.status === 0 ? rev.stdout.trim() : "local", ref: "local", repo: sourceArg };
  }
  const auth = token();
  let ref = refArg;
  if (!ref) {
    const r = await gh(`/repos/${repo}`, "application/vnd.github+json", auth);
    if (!r.ok) die(`Could not read ${repo} (HTTP ${r.status}). If it is private, set GITHUB_TOKEN or run \`gh auth login\`.`);
    ref = ((await r.json()) as { default_branch: string }).default_branch;
  }
  const c = await gh(`/repos/${repo}/commits/${encodeURIComponent(ref)}`, "application/vnd.github.sha", auth);
  if (!c.ok) die(`Could not resolve ${repo}@${ref} (HTTP ${c.status}).`);
  const commit = (await c.text()).trim();
  const t = await gh(`/repos/${repo}/tarball/${commit}`, "application/vnd.github+json", auth);
  if (!t.ok) die(`Could not download ${repo}@${commit} (HTTP ${t.status}).`);
  const work = mkdtempSync(join(tmpdir(), "update-starter-"));
  const tgz = join(work, "starter.tgz");
  writeFileSync(tgz, Buffer.from(await t.arrayBuffer()));
  const x = spawnSync("tar", ["-xzf", tgz, "-C", work], { encoding: "utf8" });
  if (x.status !== 0) die(`Could not unpack the starter tarball: ${x.stderr}`);
  const top = readdirSync(work, { withFileTypes: true }).find((e) => e.isDirectory());
  if (!top) die("The starter tarball was empty.");
  return { dir: join(work, top.name), commit, ref, repo };
}

// ── 3. Validate the manifest before touching anything.
function loadManifest(dir: string): Manifest {
  if (!existsSync(join(dir, MANIFEST))) die(`${starter.repo}@${starter.commit} has no ${MANIFEST} — that starter version predates update-starter. Pick a newer --ref.`);
  const m = JSON.parse(readFileSync(join(dir, MANIFEST), "utf8")) as Manifest;
  const all = [...(m.files ?? []), ...(m.merge ?? []), ...(m.retired ?? [])];
  for (const p of all) {
    const n = normalize(p).split("\\").join("/");
    if (isAbsolute(p) || n.startsWith("../") || n !== p) die(`Refusing: ${MANIFEST} names an unsafe path "${p}".`);
    if (PROTECTED.some((re) => re.test(p))) die(`Refusing: ${MANIFEST} names "${p}", which belongs to you, not the starter. Nothing was changed.`);
  }
  for (const p of m.merge ?? []) if (p !== "package.json") die(`Refusing: don't know how to merge "${p}".`);
  return m;
}

/** Set the starter's own package.json keys; keep every key the agency added. */
function mergePackageJson(ours: any, theirs: any): { merged: any; changes: string[]; depsChanged: boolean } {
  const merged = structuredClone(ours);
  const changes: string[] = [];
  let depsChanged = false;
  for (const section of ["scripts", "dependencies", "devDependencies", "engines"]) {
    for (const [k, v] of Object.entries((theirs[section] ?? {}) as Record<string, string>)) {
      const before = merged[section]?.[k];
      if (before === v) continue;
      merged[section] = { ...(merged[section] ?? {}), [k]: v };
      changes.push(`${section}.${k}: ${before === undefined ? "added" : `${before} → ${v}`}`);
      if (section.endsWith("ependencies")) depsChanged = true;
    }
  }
  return { merged, changes, depsChanged };
}

const starter = await fetchStarter();
const manifest = loadManifest(starter.dir);

const added: string[] = [];
const updated: string[] = [];
const removed: string[] = [];
let unchanged = 0;
const writes: Array<() => void> = [];

for (const p of manifest.files) {
  const src = join(starter.dir, p);
  if (!existsSync(src)) die(`Refusing: ${MANIFEST} lists "${p}" but the starter has no such file.`);
  const dst = join(ROOT, p);
  const next = readFileSync(src);
  const mode = statSync(src).mode & 0o777;
  if (existsSync(dst)) {
    const same = readFileSync(dst).equals(next) && (statSync(dst).mode & 0o777) === mode;
    if (same) { unchanged++; continue; }
    updated.push(p);
  } else added.push(p);
  writes.push(() => {
    mkdirSync(dirname(dst), { recursive: true });
    writeFileSync(dst, next);
    chmodSync(dst, mode);
  });
}

for (const p of manifest.retired ?? []) {
  if (!existsSync(join(ROOT, p))) continue;
  removed.push(p);
  writes.push(() => rmSync(join(ROOT, p)));
}

let pkgChanges: string[] = [];
let depsChanged = false;
if ((manifest.merge ?? []).includes("package.json")) {
  const ours = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const theirs = JSON.parse(readFileSync(join(starter.dir, "package.json"), "utf8"));
  const r = mergePackageJson(ours, theirs);
  pkgChanges = r.changes;
  depsChanged = r.depsChanged;
  if (pkgChanges.length) writes.push(() => writeFileSync(join(ROOT, "package.json"), JSON.stringify(r.merged, null, 2) + "\n"));
}

// ── 4. Report, then (unless --dry-run) write.
const previous = existsSync(join(ROOT, VERSION_FILE))
  ? (JSON.parse(readFileSync(join(ROOT, VERSION_FILE), "utf8")) as { commit?: string }).commit
  : undefined;
console.log(`Starter ${starter.repo}@${starter.ref} → ${starter.commit}${previous ? ` (this repo was on ${previous})` : " (no .starter-version yet)"}`);
for (const p of added) console.log(`  added     ${p}`);
for (const p of updated) console.log(`  updated   ${p}`);
for (const p of removed) console.log(`  removed   ${p}`);
for (const c of pkgChanges) console.log(`  package.json  ${c}`);
console.log(`  ${unchanged} starter file(s) already current.`);

if (writes.length === 0 && previous === starter.commit) {
  console.log("Already up to date.");
  process.exit(0);
}
if (dryRun) {
  console.log("Dry run — nothing written.");
  process.exit(0);
}
for (const w of writes) w();
writeFileSync(
  join(ROOT, VERSION_FILE),
  JSON.stringify({ repo: starter.repo, ref: starter.ref, commit: starter.commit, appliedAt: new Date().toISOString() }, null, 2) + "\n",
);
console.log(`Wrote ${VERSION_FILE}. Review with \`git diff\`, run \`npm run check\`, then commit.`);
if (depsChanged) console.log("Dependencies changed: run `npm install` and commit package-lock.json too (CI's `npm ci` needs them in sync).");
process.exit(0);
