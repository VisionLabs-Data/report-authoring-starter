import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { execFileSync } from "node:child_process";
import { applyPull, deletedSnapshots, lifecycleReceipts, type PullBody, type Snapshot } from "./lib/pull-lane";
const client = "one", id = "tenant";
const meta = { id: "demo", title: "Demo", queries: {}, portal: { sync: true } };
const body = (): PullBody => ({ client: id, reports: [{ slug: "demo", report_meta: meta, files: { "template.html": "original" } }] });
async function fixture(t: any) {
  const root = await mkdtemp(join(tmpdir(), "review-pull-")); t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git("init"); git("config", "user.email", "test@example.com"); git("config", "user.name", "Test");
  await writeFile(join(root, "portal.config.json"), JSON.stringify({ clients: { one: { portalClientId: id } } }));
  await applyPull(root, client, id, body());
  const commit = () => { git("add", "."); git("commit", "-m", "fixture"); }; commit();
  const put = async (path: string, text: string | Buffer) => { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), text); };
  return { root, git, commit, put };
}
test("ordinary pull deletes only missing immediate source children, preserving nested helpers/styles/assets", async t => {
  const { root, put } = await fixture(t);
  for (const name of ["assets/helper.js", "assets/styles.css", "assets/image.bin", "stale.js"]) await put(`clients/one/reports/demo/${name}`, "keep unless top-level");
  const b = body(); b.reports[0].files["template.html"] = "edited";
  await applyPull(root, client, id, b);
  for (const name of ["assets/helper.js", "assets/styles.css", "assets/image.bin"]) assert.equal(await readFile(join(root, "clients/one/reports/demo", name), "utf8"), "keep unless top-level");
  await assert.rejects(readFile(join(root, "clients/one/reports/demo/stale.js")));
});
for (const retry of [false, true]) test(`interrupted removal resumes an exact remaining subset (new request=${retry})`, async t => {
  const { root, put } = await fixture(t);
  const op = { report_id: "report", slug: "demo", action: "archive" as const, requested_at: "first" };
  const b: PullBody = { client: id, reports: [], operations: [op] };
  await applyPull(root, client, id, b);
  const path = join(root, "clients/one/.report-lifecycle/demo.json");
  const saved = JSON.parse(await readFile(path, "utf8"));
  // Recreate the post-crash state: receipt and source remain, metadata was removed.
  await put("clients/one/reports/demo/template.html", "original");
  if (retry) op.requested_at = "retry";
  await applyPull(root, client, id, b);
  await assert.rejects(readFile(join(root, "clients/one/reports/demo/template.html")));
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")).snapshot, saved.snapshot);
});
for (const extra of [false, true]) test(`partial removal refuses changed/additional files (additional=${extra})`, async t => {
  const { root, put } = await fixture(t);
  const b: PullBody = { client: id, reports: [], operations: [{ report_id: "report", slug: "demo", action: "archive", requested_at: "first" }] };
  await applyPull(root, client, id, b);
  await put(`clients/one/reports/demo/${extra ? "added.js" : "template.html"}`, "new work");
  b.operations![0].requested_at = "retry";
  await assert.rejects(applyPull(root, client, id, b), /changed/);
  assert.equal(await readFile(join(root, `clients/one/reports/demo/${extra ? "added.js" : "template.html"}`), "utf8"), "new work");
});
test("repo deletion retains historical bytes and modes for a later no-connected-repo restore", async t => {
  const { root, commit, put, git } = await fixture(t);
  git("remote", "add", "origin", "https://fixture-token@github.com/Owner/reports.git");
  await put("clients/one/reports/demo/assets/binary.bin", Buffer.from([0, 255, 1]));
  await chmod(join(root, "clients/one/reports/demo/assets/binary.bin"), 0o755); commit();
  await rm(join(root, "clients/one/reports/demo.report.json")); await rm(join(root, "clients/one/reports/demo"), { recursive: true }); commit();
  const { demo: snapshot } = await deletedSnapshots(root, client, id, ["demo"]);
  assert.equal(snapshot.repo, "Owner/reports"); assert.equal(JSON.stringify(snapshot).includes("fixture-token"), false);
  assert.equal(snapshot.files.find(f => f.path.endsWith("binary.bin"))?.mode, "100755");
  await applyPull(root, client, id, { client: id, reports: [], operations: [{ report_id: "report", slug: "demo", action: "restore", requested_at: "now", snapshot }] });
  assert.deepEqual(await readFile(join(root, "clients/one/reports/demo/assets/binary.bin")), Buffer.from([0, 255, 1]));
});
test("repo deletion refuses absent history and historical foreign client bindings", async t => {
  const { root, commit } = await fixture(t);
  await assert.rejects(deletedSnapshots(root, client, id, ["never-existed"]), /history/);
  await rm(join(root, "clients/one/reports/demo.report.json")); commit();
  await assert.rejects(deletedSnapshots(root, client, "foreign", ["demo"]), /another client/);
});
for (const built of [false, true]) test(`restore validates working tree after CI build (retained built=${built})`, async t => {
  const { root, commit, put } = await fixture(t);
  if (built) { await put("clients/one/reports/demo.report.html", "old builder output"); commit(); }
  const b: PullBody = { client: id, reports: [], operations: [{ report_id: "report", slug: "demo", action: "archive", requested_at: "first" }] };
  await applyPull(root, client, id, b); commit();
  const snapshot: Snapshot = JSON.parse(await readFile(join(root, "clients/one/.report-lifecycle/demo.json"), "utf8")).snapshot;
  b.operations = [{ ...b.operations![0], action: "restore", requested_at: "restore", snapshot }];
  await applyPull(root, client, id, b); commit();
  await put("clients/one/reports/demo.report.html", "different builder output");
  await assert.rejects(lifecycleReceipts(root, client, id, b), /working files differ/);
  await put("clients/one/reports/demo.report.html", built ? "old builder output" : "original");
  assert.equal((await lifecycleReceipts(root, client, id, b)).length, 1);
  assert.equal(await applyPull(root, client, id, b, true), 0);
  if (!built) { commit(); assert.equal((await lifecycleReceipts(root, client, id, b)).length, 1); }
});
