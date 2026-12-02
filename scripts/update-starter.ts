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
import { lstatSync, mkdtempSync, readFileSync, writeFileSync, chmodSync, mkdirSync, rmSync, readdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, parse, resolve, sep } from "node:path";

const DEFAULT_REPO = "VisionLabs-Data/report-authoring-starter";
const VERSION_FILE = ".starter-version";
const MANIFEST = "starter.manifest.json";

/** Of the root files, only these may be copied as-is. All other root names (in any case)
 * are forbidden, except package.json in the merge list. */
const OWNED = [
  /^(\.env\.example|starter\.manifest\.json)$/,
  /^scripts\/.+$/,
  /^\.github\/workflows\/[^/]+\.ya?ml$/,
  /^\.claude\/skills\/[^/]+\/.+$/,
];

type Manifest = { files: string[]; merge?: string[]; retired?: string[] };

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const has = (name: string) => process.argv.includes(name);
function die(msg: string): never {
  throw new Error(msg);
}

function inspectPath(root: string, parts: string[], kind: "file" | "directory") {
  let path = root;
  for (let i = 0; i < parts.length; i++) {
    path = join(path, parts[i]);
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (!entry) return undefined;
    if (entry.isSymbolicLink()) die(`Refusing: ${path} is a symlink.`);
    if (i < parts.length - 1 || kind === "directory") {
      if (!entry.isDirectory()) die(`Refusing: ${path} is not a directory.`);
    } else {
      if (!entry.isFile()) die(`Refusing: ${path} is not a regular file.`);
      if (entry.nlink > 1) die(`Refusing: ${path} is a hard-linked file.`);
      return entry;
    }
  }
  return lstatSync(path, { throwIfNoEntry: false });
}

function requireDirectory(path: string) {
  const { root } = parse(path);
  if (!inspectPath(root, path.slice(root.length).split(sep).filter(Boolean), "directory")) {
    die(`Refusing: ${path} is not a directory.`);
  }
}

function inspectFile(root: string, path: string) {
  return inspectPath(root, path.split("/"), "file");
}

const dryRun = has("--dry-run");
const force = has("--force");
const repo = arg("--repo") ?? DEFAULT_REPO;
const refArg = arg("--ref");
const sourceArg = arg("--source");
const ROOT = process.cwd();

/** Porcelain lines, minus this script itself freshly downloaded (how an older repo bootstraps). */
function dirty(porcelain: string): string {
  return porcelain.split("\n").filter((l) => l.trim() && l !== "?? scripts/update-starter.ts").join("\n");
}

// ── 1. Clean tree. The update is reviewed as a git diff, so it must not mix with yours.
function checkWorkingTree() {
  requireDirectory(ROOT);
  if (!inspectFile(ROOT, "package.json")) die(`No package.json in ${ROOT} — run this from your repo root.`);
  const status = spawnSync("git", ["status", "--porcelain"], { cwd: ROOT, encoding: "utf8" });
  if (status.status !== 0) {
    if (!force && !dryRun) die("Not a git repository (or git is missing), so the update could not be reviewed or undone. Re-run with --force to apply anyway.");
  } else if (dirty(status.stdout) && !dryRun) {
    if (!force) die(`Your working tree has uncommitted changes:\n${dirty(status.stdout)}\nCommit or stash them first, so the update is its own reviewable diff — or re-run with --force.`);
    console.warn("Working tree is dirty; continuing because of --force.");
  }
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

type Starter = { dir: string; commit: string; ref: string; repo: string };
let downloadDir: string | undefined;

async function fetchStarter(): Promise<Starter> {
  if (sourceArg) {
    const dir = resolve(sourceArg);
    requireDirectory(dir);
    const rev = spawnSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" });
    return { dir, commit: rev.status === 0 ? rev.stdout.trim() : "local", ref: "local", repo: sourceArg };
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
  // Resolve the OS temp base (e.g. /var on macOS) before creating our own work dir.
  const work = downloadDir = mkdtempSync(join(realpathSync(tmpdir()), "update-starter-"));
  const tgz = join(work, "starter.tgz");
  writeFileSync(tgz, Buffer.from(await t.arrayBuffer()));
  const x = spawnSync("tar", ["-xzf", tgz, "-C", work], { encoding: "utf8" });
  if (x.status !== 0) die(`Could not unpack the starter tarball: ${x.stderr}`);
  const top = readdirSync(work, { withFileTypes: true }).find((e) => e.isDirectory());
  if (!top) die("The starter tarball was empty.");
  return { dir: join(work, top.name), commit, ref, repo };
}

// ── 3. Validate the manifest before touching anything.
function isCanonicalPath(value: unknown): value is string {
  // No backslashes, empty, dot or dot-dot components, drive letters, or
  // filesystem-dependent punctuation/normalization. Hidden names are root-only.
  return typeof value === "string" && value.split("/").every((part, i) =>
    part && !/[^A-Za-z0-9._-]/.test(part) && !part.endsWith(".") && (i === 0 || !part.startsWith(".")));
}

function loadManifest(starter: Starter): Manifest {
  const { dir } = starter;
  requireDirectory(dir);
  if (!inspectFile(dir, MANIFEST)) die(`${starter.repo}@${starter.commit} has no ${MANIFEST} — that starter version predates update-starter. Pick a newer --ref.`);
  const m = JSON.parse(readFileSync(join(dir, MANIFEST), "utf8")) as Manifest;
  if (!m || !Array.isArray(m.files) || (m.merge !== undefined && !Array.isArray(m.merge)) || (m.retired !== undefined && !Array.isArray(m.retired))) {
    die(`Refusing: ${MANIFEST} must use arrays for files, merge and retired.`);
  }
  const seen = new Set<string>();
  for (const [list, paths] of Object.entries({ files: m.files, merge: m.merge ?? [], retired: m.retired ?? [] })) {
    for (const p of paths) {
      if (!isCanonicalPath(p)) {
        die(`Refusing: ${MANIFEST} names an unsafe path ${JSON.stringify(p)}.`);
      }
      if (list === "merge" ? p !== "package.json" : !OWNED.some((pattern) => pattern.test(p))) {
        die(`Refusing: ${MANIFEST} names "${p}", which is not an allowed starter-owned path for ${list}.`);
      }
      const key = p.toLowerCase();
      if ([...seen].some((other) => key === other || key.startsWith(other + "/") || other.startsWith(key + "/"))) {
        die(`Refusing: ${MANIFEST} lists overlapping paths at "${p}".`);
      }
      seen.add(key);
    }
  }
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

function update(starter: Starter) {
  const manifest = loadManifest(starter);

  const added: string[] = [];
  const updated: string[] = [];
  const removed: string[] = [];
  let unchanged = 0;
  const writes: Array<() => void> = [];

  for (const p of manifest.files) {
    const src = join(starter.dir, p);
    const source = inspectFile(starter.dir, p);
    if (!source) die(`Refusing: ${MANIFEST} lists "${p}" but the starter has no such file.`);
    const destination = inspectFile(ROOT, p);
    const dst = join(ROOT, p);
    const next = readFileSync(src);
    const mode = source.mode & 0o777;
    if (destination) {
      const same = readFileSync(dst).equals(next) && (destination.mode & 0o777) === mode;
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
    if (!inspectFile(ROOT, p)) continue;
    removed.push(p);
    writes.push(() => rmSync(join(ROOT, p)));
  }

  let pkgChanges: string[] = [];
  let depsChanged = false;
  if ((manifest.merge ?? []).includes("package.json")) {
    if (!inspectFile(starter.dir, "package.json")) die("The starter has no package.json to merge.");
    if (!inspectFile(ROOT, "package.json")) die("The destination has no package.json to merge.");
    const ours = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    const theirs = JSON.parse(readFileSync(join(starter.dir, "package.json"), "utf8"));
    const r = mergePackageJson(ours, theirs);
    pkgChanges = r.changes;
    depsChanged = r.depsChanged;
    if (pkgChanges.length) writes.push(() => writeFileSync(join(ROOT, "package.json"), JSON.stringify(r.merged, null, 2) + "\n"));
  }

  // ── 4. Report, then (unless --dry-run) write.
  const previous = inspectFile(ROOT, VERSION_FILE)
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
    return;
  }
  if (dryRun) {
    console.log("Dry run — nothing written.");
    return;
  }
  for (const w of writes) w();
  writeFileSync(
    join(ROOT, VERSION_FILE),
    JSON.stringify({ repo: starter.repo, ref: starter.ref, commit: starter.commit, appliedAt: new Date().toISOString() }, null, 2) + "\n",
  );
  console.log(`Wrote ${VERSION_FILE}. Review with \`git diff\`, run \`npm run check\`, then commit.`);
  if (depsChanged) console.log("Dependencies changed: run `npm install` and commit package-lock.json too (CI's `npm ci` needs them in sync).");
}

try {
  checkWorkingTree();
  update(await fetchStarter());
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
} finally {
  if (downloadDir) rmSync(downloadDir, { recursive: true, force: true });
}
