import { readFile, writeFile, mkdir, readdir, lstat, rm, chmod } from "node:fs/promises";
import { join, dirname, resolve, relative } from "node:path";
import { execFileSync } from "node:child_process";
import { specHash, assembleFromFiles } from "./report-sync-core";

const SLUG = /^[a-z0-9][a-z0-9-]{0,80}$/;
const SOURCE = /^(template\.html|styles\.css|[a-z0-9][a-z0-9._-]{0,80}\.js)$/;
export interface Snapshot { repo: string; branch: string; head: string; files: { path: string; mode: string; base64: string }[] }
export interface Operation { report_id: string; slug: string; action: "archive" | "restore"; requested_at: string; snapshot?: Snapshot; error?: string }
export interface PulledReport { slug: string; files: Record<string, string>; report_meta?: Record<string, any>; create_error?: string }
export interface PullBody { client: string; reports: PulledReport[]; operations?: Operation[]; synced_reports?: { slug: string }[] }
interface Receipt extends Operation { client: string; snapshot: Snapshot }
const receiptPath = (root: string, client: string, slug: string) => join(root, "clients", client, ".report-lifecycle", `${slug}.json`);
function slug(value: string) { if (!SLUG.test(value)) throw new Error("Invalid client/report slug"); }
function snapshotRepo(root: string): string {
  try {
    const remote = execFileSync("git", ["remote", "get-url", "origin"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const path = remote.startsWith("git@github.com:") ? remote.slice("git@github.com:".length)
      : new URL(remote).hostname === "github.com" ? new URL(remote).pathname.slice(1) : "";
    const repo = path.replace(/\.git$/, "");
    if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) return repo; // never retain URL credentials
  } catch { /* A genuinely offline checkout has no connected repository identity. */ }
  return "pull/offline";
}
async function exists(path: string) { try { await lstat(path); return true; } catch (e: any) { if (e.code === "ENOENT") return false; throw e; } }
async function safe(root: string, path: string) {
  const rel = relative(resolve(root), resolve(path));
  if (rel.startsWith("..") || rel.startsWith("/")) throw new Error("Path escapes repository");
  let current = resolve(root);
  for (const part of ["", ...rel.split("/")]) {
    current = join(current, part);
    if (await exists(current) && (await lstat(current)).isSymbolicLink()) throw new Error("Symlinks are not supported by pull");
  }
}
async function put(root: string, path: string, bytes: Buffer | string) {
  await safe(root, path); await mkdir(dirname(path), { recursive: true }); await writeFile(path, bytes);
}
function allowed(path: string, client: string, report: string) {
  const prefix = `clients/${client}/reports/${report}`;
  return !/[\\\x00-\x1f]/.test(path) && !path.split("/").some(p => !p || p === "." || p === "..")
    && (path === `${prefix}.report.json` || path === `${prefix}.report.html` || path.startsWith(`${prefix}/`));
}
async function reportFiles(root: string, client: string, report: string): Promise<Snapshot["files"]> {
  const files: Snapshot["files"] = [];
  const walk = async (path: string) => {
    await safe(root, path);
    if (!await exists(path)) return;
    const st = await lstat(path);
    if (st.isDirectory()) { for (const name of (await readdir(path)).sort()) await walk(join(path, name)); }
    else if (st.isFile()) files.push({ path: relative(root, path), mode: st.mode & 0o111 ? "100755" : "100644", base64: (await readFile(path)).toString("base64") });
    else throw new Error("Unsupported report file type");
  };
  const prefix = join(root, "clients", client, "reports", report);
  for (const path of [`${prefix}.report.json`, `${prefix}.report.html`, prefix]) await walk(path);
  return files.sort((a, b) => a.path.localeCompare(b.path));
}
function validSnapshot(s: Snapshot, client: string, report: string) {
  if (!s?.files?.length || s.files.some(f => !allowed(f.path, client, report) || !["100644", "100755"].includes(f.mode)
    || Buffer.from(f.base64, "base64").toString("base64") !== f.base64) || new Set(s.files.map(f => f.path)).size !== s.files.length) throw new Error("Invalid retained snapshot");
  const meta = s.files.find(f => f.path.endsWith(`/${report}.report.json`));
  if (!meta) throw new Error("Removal requires original .report.json for restoration");
  const parsed = JSON.parse(Buffer.from(meta.base64, "base64").toString());
  if (parsed.id !== report || parsed.portal?.sync !== true) throw new Error("Lifecycle target is not a syncable report");
  if (parsed.html_source && parsed.html_source !== `${report}.report.html`) throw new Error("Pull lifecycle does not support shared HTML dependencies");
  const prefix = `clients/${client}/reports/${report}`;
  const hasHtml = s.files.some(f => f.path === `${prefix}.report.html` || f.path === `${prefix}/template.html`);
  const queryOnly = !parsed.html_source && parsed.queries && typeof parsed.queries === "object" && !Array.isArray(parsed.queries) && Object.keys(parsed.queries).length > 0;
  if (!hasHtml && !queryOnly) throw new Error("Complete report source or queries required for reversible removal");
}
/** A source-only snapshot may gain exactly its canonical build output, never different HTML. */
function withoutGeneratedHtml(files: Snapshot["files"], snapshot: Snapshot, client: string, report: string) {
  const prefix = `clients/${client}/reports/${report}`;
  const builtPath = `${prefix}.report.html`;
  if (snapshot.files.some(f => f.path === builtPath)) return files;
  const source = Object.fromEntries(snapshot.files.filter(f => f.path.startsWith(`${prefix}/`) && SOURCE.test(f.path.slice(prefix.length + 1)))
    .map(f => [f.path.slice(prefix.length + 1), Buffer.from(f.base64, "base64").toString("utf8")]));
  const built = files.find(f => f.path === builtPath);
  return built?.mode === "100644" && Buffer.from(built.base64, "base64").toString("utf8") === assembleFromFiles(source)
    ? files.filter(f => f.path !== builtPath) : files;
}

export async function fetchPull(base: string, key: string, clientId: string, http: typeof fetch = fetch): Promise<PullBody> {
  const response = await http(`${base.replace(/\/+$/, "")}/v1/report-authoring/pull`, { headers: { Authorization: `Bearer ${key}`, "X-Client-Id": clientId } });
  const body = await response.json();
  if (!response.ok) throw new Error(`Pull failed (${response.status}): ${body.error ?? "unknown"}`);
  if (body.client !== clientId || !Array.isArray(body.reports)) throw new Error("Pull response belongs to another client or is invalid");
  return body;
}

/** Returns the number of unapplied reports/operations. --check never writes or acknowledges. */
export async function applyPull(root: string, client: string, clientId: string, body: PullBody, check = false) {
  slug(client); if (body.client !== clientId) throw new Error("Pull client mismatch");
  let pending = 0;
  const reportsDir = join(root, "clients", client, "reports");
  await safe(root, reportsDir);
  for (const r of body.reports) {
    slug(r.slug);
    const metaPath = join(reportsDir, `${r.slug}.report.json`);
    await safe(root, metaPath);
    let meta: any;
    if (await exists(metaPath)) meta = JSON.parse(await readFile(metaPath, "utf8"));
    else {
      if (!r.report_meta) throw new Error(`${r.slug}: ${r.create_error ?? "Complete .report.json required to create report"}`);
      meta = structuredClone(r.report_meta);
    }
    if (meta.id !== r.slug || meta.portal?.sync !== true) throw new Error(`${r.slug}: metadata id or portal.sync mismatch`);
    if (meta.html_source && (typeof meta.html_source !== "string" || !/^[a-z0-9][a-z0-9-]{0,80}\.report\.html$/.test(meta.html_source))) throw new Error(`${r.slug}: unsafe html_source`);
    const desired = new Map<string, string>();
    for (const [name, content] of Object.entries(r.files)) {
      if (name === "report.json") {
        const edit = JSON.parse(content);
        if (typeof edit.title === "string") meta.title = edit.title;
        if (typeof edit.description === "string") meta.description = edit.description;
      } else if (SOURCE.test(name)) desired.set(join(reportsDir, r.slug, name), content);
      else if (name === `${r.slug}.report.html`) desired.set(join(reportsDir, name), content);
      else throw new Error(`${r.slug}: unsupported source file ${name}`);
    }
    // Preserve original metadata bytes when its semantic value did not change.
    const oldMeta = await exists(metaPath) ? await readFile(metaPath, "utf8") : null;
    desired.set(metaPath, oldMeta && specHash(JSON.parse(oldMeta)) === specHash(meta) ? oldMeta : `${JSON.stringify(meta, null, 2)}\n`);
    const sourcePrefix = `clients/${client}/reports/${r.slug}/`;
    const removed = (await reportFiles(root, client, r.slug)).filter(f => f.path.startsWith(sourcePrefix)
      && SOURCE.test(f.path.slice(sourcePrefix.length)) && !desired.has(join(root, f.path)));
    let changed = removed.length > 0;
    for (const [path, bytes] of desired) {
      await safe(root, path);
      if (!await exists(path) || await readFile(path, "utf8") !== bytes) changed = true;
    }
    if (changed) {
      pending++;
      if (!check) {
        for (const [path, bytes] of desired) await put(root, path, bytes);
        for (const f of removed) await rm(join(root, f.path));
      }
    }
  }
  for (const op of body.operations ?? []) {
    slug(op.slug);
    if (op.error) throw new Error(`${op.slug}: ${op.error}`);
    if (!["archive", "restore"].includes(op.action)) throw new Error("Unknown lifecycle operation");
    const path = receiptPath(root, client, op.slug);
    await safe(root, path);
    const old: Receipt | undefined = await exists(path) ? JSON.parse(await readFile(path, "utf8")) : undefined;
    const same = old?.client === clientId && old.report_id === op.report_id && old.requested_at === op.requested_at && old.action === op.action;
    const actual = await reportFiles(root, client, op.slug);
    // A portal retry gets a new request timestamp. If files are already gone, keep the
    // prior recovery bytes but write a new receipt; never acknowledge the old request.
    const recoverPrior = op.action === "archive" && old?.action === "archive"
      && old.client === clientId && old.report_id === op.report_id;
    const snapshot = op.snapshot ?? (same || recoverPrior ? old?.snapshot : undefined);
    if (op.action === "restore" && !snapshot) throw new Error(`${op.slug}: retained restore files missing`);
    if (snapshot) validSnapshot(snapshot, client, op.slug);
    const matches = op.action === "archive" ? actual.length === 0 : specHash(withoutGeneratedHtml(actual, snapshot!, client, op.slug)) === specHash([...snapshot!.files].sort((a,b) => a.path.localeCompare(b.path)));
    if (matches && same) continue;
    pending++;
    if (check) continue;
    if (op.action === "archive") {
      // Refuse shared dependencies rather than damaging a sibling report.
      for (const name of await exists(reportsDir) ? await readdir(reportsDir) : []) {
        if (name.endsWith(".report.json") && name !== `${op.slug}.report.json`) {
          const sibling = join(reportsDir, name); await safe(root, sibling);
          if (JSON.parse(await readFile(sibling, "utf8")).html_source === `${op.slug}.report.html`) throw new Error("Removal would break a sibling's shared HTML dependency");
        }
      }
      const retained = snapshot ?? { repo: snapshotRepo(root), branch: "main", head: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(), files: actual };
      validSnapshot(retained, client, op.slug);
      if (snapshot && actual.some(f => !retained.files.some(s => s.path === f.path && s.mode === f.mode && s.base64 === f.base64))) throw new Error("Report changed since the removal receipt was written");
      // Commit this recovery receipt with the removal. CI uploads it before confirming archive.
      await put(root, path, `${JSON.stringify({ ...op, client: clientId, snapshot: retained }, null, 2)}\n`);
      const prefix = join(reportsDir, op.slug);
      for (const target of [`${prefix}.report.json`, `${prefix}.report.html`, prefix]) { await safe(root, target); await rm(target, { recursive: true, force: true }); }
    } else {
      if (withoutGeneratedHtml(actual, snapshot!, client, op.slug).some(f => !snapshot!.files.some(s => s.path === f.path && s.base64 === f.base64 && s.mode === f.mode))) throw new Error("Restore would overwrite repository changes");
      for (const f of snapshot!.files) { await put(root, join(root, f.path), Buffer.from(f.base64, "base64")); await chmod(join(root, f.path), f.mode === "100755" ? 0o755 : 0o644); }
      await put(root, path, `${JSON.stringify({ ...op, client: clientId }, null, 2)}\n`);
    }
  }
  return pending;
}

/** Missing metadata, not a failed/disabled report build, means removed. The server returns only prior sync-owned rows. */
export function deletedReports(body: PullBody, present: string[]): string[] {
  return (body.synced_reports ?? []).map(r => { slug(r.slug); return r.slug; }).filter(s => !present.includes(s));
}
/** Recover original files from this binding's git history before a repo deletion can archive anything. */
export async function deletedSnapshots(root: string, client: string, clientId: string, deleted: string[]) {
  slug(client);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, maxBuffer: 50 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
  const out: Record<string, Snapshot> = {};
  for (const report of deleted) {
    slug(report);
    const prefix = `clients/${client}/reports/${report}`;
    const metaPath = `${prefix}.report.json`;
    if (git("ls-tree", "--name-only", "HEAD", "--", metaPath).length || await exists(join(root, metaPath))) throw new Error(`${report}: commit the metadata removal before syncing deletion`);
    const commits = git("rev-list", "--max-count=100", "HEAD", "--", metaPath).toString("utf8").trim().split("\n").filter(Boolean);
    let snapshot: Snapshot | undefined;
    for (const change of commits) {
      // Use the tree immediately BEFORE removal, not the last metadata edit: source
      // may have changed many times without touching .report.json.
      let sha = change;
      if (!git("ls-tree", "--name-only", sha, "--", metaPath).length) {
        const parent = git("rev-list", "--parents", "-1", sha).toString("utf8").trim().split(" ")[1];
        if (!parent || !git("ls-tree", "--name-only", parent, "--", metaPath).length) continue;
        sha = parent;
      }
      const binding = JSON.parse(git("show", `${sha}:portal.config.json`).toString("utf8"));
      if (binding.clients?.[client]?.portalClientId !== clientId) throw new Error(`${report}: historical files belong to another client binding`);
      const entries = git("ls-tree", "-rz", sha, "--", metaPath, `${prefix}.report.html`, prefix).toString("utf8").split("\0").filter(Boolean);
      const files = entries.map(entry => {
        const [header, path] = entry.split("\t");
        const [mode, type, blob] = header.split(" ");
        if (type !== "blob" || !["100644", "100755"].includes(mode) || !allowed(path, client, report)) throw new Error(`${report}: unsupported historical file`);
        return { path, mode, base64: git("cat-file", "blob", blob).toString("base64") };
      });
      snapshot = { repo: snapshotRepo(root), branch: "main", head: sha, files };
      validSnapshot(snapshot, client, report);
      break;
    }
    if (!snapshot) throw new Error(`${report}: complete git history required for reversible deletion (fetch full history, then retry)`);
    out[report] = snapshot;
  }
  return out;
}

export async function presentReports(root: string, client: string): Promise<string[]> {
  slug(client); const dir = join(root, "clients", client, "reports"); await safe(root, dir);
  if (!await exists(dir)) return [];
  const names = await readdir(dir);
  return names.filter(n => n.endsWith(".report.json")).map(n => { const s = n.slice(0, -12); slug(s); return s; });
}

/** The shipped workflow publishes only main. PR previews and local syncs never acknowledge lifecycle work. */
export function isDeliverySync(env: NodeJS.ProcessEnv, sha: string | undefined) {
  return env.GITHUB_ACTIONS === "true" && ["push", "workflow_dispatch"].includes(env.GITHUB_EVENT_NAME ?? "")
    && env.GITHUB_REF === "refs/heads/main" && !!sha && env.GITHUB_SHA === sha;
}

/** A committed receipt and committed matching files are the only acknowledgement. Dirty/untracked work never counts. */
export async function lifecycleReceipts(root: string, client: string, clientId: string, body: PullBody) {
  const out: Array<Omit<Receipt, "slug" | "client">> = [];
  for (const op of body.operations ?? []) {
    slug(op.slug);
    const path = receiptPath(root, client, op.slug); await safe(root, path);
    if (!await exists(path)) continue;
    const rel = relative(root, path);
    let committed: string;
    try { committed = execFileSync("git", ["show", `HEAD:${rel}`], { cwd: root, encoding: "utf8", maxBuffer: 50 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] }); } catch { continue; }
    const receipt: Receipt = JSON.parse(committed);
    if (receipt.client !== clientId || receipt.report_id !== op.report_id || receipt.requested_at !== op.requested_at || receipt.action !== op.action) continue;
    validSnapshot(receipt.snapshot, client, op.slug);
    const prefix = `clients/${client}/reports/${op.slug}`;
    const tracked = execFileSync("git", ["ls-tree", "-r", "--name-only", "HEAD", "--", `${prefix}.report.json`, `${prefix}.report.html`, prefix], { cwd: root, encoding: "utf8", maxBuffer: 50 * 1024 * 1024 }).trim().split("\n").filter(Boolean);
    if (op.action === "archive") { if (tracked.length || (await reportFiles(root, client, op.slug)).length) continue; }
    else {
      const headFiles = tracked.map(path => ({ path,
        base64: execFileSync("git", ["show", `HEAD:${path}`], { cwd: root, maxBuffer: 50 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] }).toString("base64"),
        mode: execFileSync("git", ["ls-tree", "HEAD", "--", path], { cwd: root, encoding: "utf8" }).slice(0, 6),
      }));
      const digest = (files: Snapshot["files"]) => specHash([...files].sort((a, b) => a.path.localeCompare(b.path)));
      const expected = digest(receipt.snapshot.files);
      if (digest(withoutGeneratedHtml(headFiles, receipt.snapshot, client, op.slug)) !== expected) continue;
      const actual = await reportFiles(root, client, op.slug);
      if (digest(withoutGeneratedHtml(actual, receipt.snapshot, client, op.slug)) !== expected)
        throw new Error(`${op.slug}: working files differ from the retained restore snapshot; do not acknowledge rebuilt or edited bytes`);
    }
    out.push({ report_id: receipt.report_id, action: receipt.action, requested_at: receipt.requested_at, snapshot: receipt.snapshot });
  }
  return out;
}
