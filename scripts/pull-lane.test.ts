import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, copyFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { applyPull, fetchPull, deletedReports, lifecycleReceipts, presentReports, isDeliverySync, type PullBody } from "./lib/pull-lane";
const client = "one", id = "tenant-one";
const meta = { id: "demo", title: "Demo", queries: {}, portal: { sync: true } };
const body = (): PullBody => ({ client: id, reports: [{ slug: "demo", report_meta: meta, files: { "template.html": "<h1>Demo</h1>", "report.json": JSON.stringify({ title: "Demo", description: "" }) } }] });
async function fixture(t: any) {
  const root = await mkdtemp(join(tmpdir(), "pull-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git("init"); git("config", "user.email", "test@example.com"); git("config", "user.name", "Test"); git("commit", "--allow-empty", "-m", "initial");
  const commit = () => { git("add", "."); git("commit", "-m", "fixture"); };
  return { root, git, commit };
}
test("pull creates metadata and source, and check compares bytes without writing", async t => {
  const { root } = await fixture(t);
  assert.equal(await applyPull(root, client, id, body(), true), 1);
  await assert.rejects(readFile(join(root, "clients/one/reports/demo.report.json")));
  assert.equal(await applyPull(root, client, id, body()), 1);
  assert.equal(await applyPull(root, client, id, body(), true), 0);
  assert.deepEqual(await presentReports(root, client), ["demo"]);
});
test("metadata refusal does not create a broken source directory", async t => {
  const { root } = await fixture(t); const b = body(); delete b.reports[0].report_meta;
  await assert.rejects(applyPull(root, client, id, b), /Complete .report.json/);
  await assert.rejects(readFile(join(root, "clients/one/reports/demo/template.html")));
});
test("archive/restore receipts are checked locally but acknowledged only from committed files", async t => {
  const { root, commit } = await fixture(t); await applyPull(root, client, id, body());
  await writeFile(join(root, "clients/one/reports/demo.report.html"), "x".repeat(1_100_000)); // larger than execFile's default buffer
  commit();
  const op = { report_id: "11111111-1111-4111-8111-111111111111", slug: "demo", action: "archive" as const, requested_at: "2026-11-12T00:00:00.000Z" };
  const b: PullBody = { client: id, reports: [], operations: [op] };
  assert.equal(await applyPull(root, client, id, b, true), 1);
  await applyPull(root, client, id, b);
  assert.equal(await applyPull(root, client, id, b, true), 0);
  assert.deepEqual(await lifecycleReceipts(root, client, id, b), []);
  commit();
  const [ack] = await lifecycleReceipts(root, client, id, b);
  assert.equal(ack.action, "archive"); assert.equal(ack.snapshot.files.length, 3);
  b.operations = [{ ...op, action: "restore", requested_at: "2026-11-12T01:00:00.000Z", snapshot: ack.snapshot }];
  assert.equal(await applyPull(root, client, id, b, true), 1);
  await applyPull(root, client, id, b);
  assert.equal(await applyPull(root, client, id, b, true), 0);
  assert.deepEqual(await lifecycleReceipts(root, client, id, b), []);
  commit(); assert.equal((await lifecycleReceipts(root, client, id, b))[0].action, "restore");
  assert.equal(await readFile(join(root, "clients/one/reports/demo/template.html"), "utf8"), "<h1>Demo</h1>");
});
test("missing snapshot, traversal, cross-client responses and symlinks refuse", async t => {
  const { root } = await fixture(t);
  await assert.rejects(applyPull(root, client, "other", body()), /client mismatch/);
  const bad = body(); bad.reports[0].files["../../evil.js"] = "bad";
  await assert.rejects(applyPull(root, client, id, bad), /unsupported/);
  await mkdir(join(root, "clients")); await symlink(tmpdir(), join(root, "clients/one"));
  await assert.rejects(applyPull(root, client, id, body()), /Symlinks/);
});
test("retrying an archive retains recovery files but requires a fresh committed receipt", async t => {
  const { root, commit } = await fixture(t); await applyPull(root, client, id, body()); commit();
  const operation = { report_id: "id", slug: "demo", action: "archive" as const, requested_at: "first" };
  const b: PullBody = { client: id, reports: [], operations: [operation] };
  await applyPull(root, client, id, b); commit();
  operation.requested_at = "retry";
  assert.deepEqual(await lifecycleReceipts(root, client, id, b), []);
  assert.equal(await applyPull(root, client, id, b, true), 1);
  await applyPull(root, client, id, b);
  assert.deepEqual(await lifecycleReceipts(root, client, id, b), []);
  commit(); assert.equal((await lifecycleReceipts(root, client, id, b))[0].requested_at, "retry");
});
test("restore without retained files refuses and leaves the repository unchanged", async t => {
  const { root } = await fixture(t);
  await assert.rejects(applyPull(root, client, id, { client: id, reports: [], operations: [{ report_id: "id", slug: "demo", action: "restore", requested_at: "now" }] }), /retained restore files missing/);
  await assert.rejects(readFile(join(root, "clients/one/.report-lifecycle/demo.json")));
});
test("deletion sweep excludes present but disabled reports and never invents prior ownership", () => {
  const b: PullBody = { client: id, reports: [], synced_reports: [{ slug: "removed" }, { slug: "disabled" }] };
  assert.deepEqual(deletedReports(b, ["disabled", "never-synced"]), ["removed"]);
  assert.deepEqual(deletedReports({ client: "another", reports: [] }, []), []);
});
test("mock HTTP checks tenant identity and does not swallow errors", async () => {
  let header = "";
  const http = (async (_url: any, init: any) => { header = init.headers["X-Client-Id"]; return new Response(JSON.stringify(body()), { status: 200 }); }) as typeof fetch;
  assert.equal((await fetchPull("https://example.test", "secret", id, http)).client, id); assert.equal(header, id);
  await assert.rejects(fetchPull("https://example.test", "secret", "wrong", http), /another client/);
  await assert.rejects(fetchPull("https://example.test", "secret", id, (async () => new Response(JSON.stringify({ error: "denied" }), { status: 403 })) as typeof fetch), /403/);
});
test("restore refuses overwrites and archive leaves unrelated files intact", async t => {
  const { root, commit } = await fixture(t); await applyPull(root, client, id, body());
  const other = join(root, "clients/one/reports/other.report.json"); await writeFile(other, JSON.stringify({ id: "other" })); commit();
  const op = { report_id: "11111111-1111-4111-8111-111111111111", slug: "demo", action: "archive" as const, requested_at: "2026-11-12T00:00:00.000Z" };
  const b: PullBody = { client: id, reports: [], operations: [op] }; await applyPull(root, client, id, b); commit();
  assert.equal(JSON.parse(await readFile(other, "utf8")).id, "other");
  const [ack] = await lifecycleReceipts(root, client, id, b);
  b.operations = [{ ...op, action: "restore", snapshot: ack.snapshot }];
  await mkdir(join(root, "clients/one/reports/demo")); await writeFile(join(root, "clients/one/reports/demo/template.html"), "new edit");
  await assert.rejects(applyPull(root, client, id, b), /overwrite/);
});

test("only publishing main CI can acknowledge lifecycle delivery", () => {
  const env = { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main", GITHUB_SHA: "abc" };
  assert.equal(isDeliverySync(env, "abc"), true);
  for (const change of [{ GITHUB_ACTIONS: "false" }, { GITHUB_EVENT_NAME: "pull_request" }, { GITHUB_REF: "refs/heads/feature" }, { GITHUB_SHA: "old" }]) assert.equal(isDeliverySync({ ...env, ...change }, "abc"), false);
});
test("sync CLI posts deletions only for missing previously synced reports, never on PR drafts", async t => {
  const { root, commit } = await fixture(t);
  const starter = join(import.meta.dirname!, "..");
  await mkdir(join(root, "scripts/lib"), { recursive: true });
  for (const file of ["sync.ts", "lib/pull-lane.ts", "lib/report-sync-core.ts"]) await copyFile(join(starter, "scripts", file), join(root, "scripts", file));
  await symlink(join(starter, "node_modules"), join(root, "node_modules"));
  await writeFile(join(root, "package.json"), '{"type":"module"}');
  await writeFile(join(root, "portal.config.json"), JSON.stringify({ portalApiUrl: "https://mock.test", clients: { one: { portalClientId: id }, other: { portalClientId: "foreign" } } }));
  await mkdir(join(root, "clients/one/reports"), { recursive: true });
  await writeFile(join(root, "clients/one/reports/disabled.report.json"), JSON.stringify({ id: "disabled", portal: { sync: false } }));
  await writeFile(join(root, "clients/one/client.config.json"), '{"name":"One"}');
  await writeFile(join(root, "mock.mjs"), `import {writeFileSync} from 'node:fs'; globalThis.fetch = async (url, init) => {
    if (init.headers['X-Client-Id'] !== 'tenant-one') throw Error('wrong client');
    if (url.endsWith('/pull')) return new Response(JSON.stringify({client:'tenant-one',reports:[],synced_reports:[{slug:'removed'},{slug:'disabled'}]}));
    writeFileSync('payload.json',init.body); return new Response(JSON.stringify({results:[]}));
  };`);
  const run = (...args: string[]) => execFileSync(process.execPath, ["--import", "tsx", "--import", "./mock.mjs", "scripts/sync.ts", "one", ...args], { cwd: root, encoding: "utf8", env: { ...process.env, REPORTING_SUITE_API_KEY: "test" } });
  await mkdir(join(root, "clients/one/reports/removed"));
  await writeFile(join(root, "clients/one/reports/removed.report.json"), JSON.stringify({ ...meta, id: "removed" }));
  await writeFile(join(root, "clients/one/reports/removed/template.html"), "original"); commit();
  await rm(join(root, "clients/one/reports/removed.report.json"));
  await rm(join(root, "clients/one/reports/removed"), { recursive: true }); commit();
  run();
  let payload = JSON.parse(await readFile(join(root, "payload.json"), "utf8"));
  assert.deepEqual(payload.deleted, ["removed"]); assert.equal(payload.deleted_snapshots.removed.files.length, 2); assert.deepEqual(payload.present, ["disabled"]); assert.deepEqual(payload.lifecycle, []);
  run("--draft"); payload = JSON.parse(await readFile(join(root, "payload.json"), "utf8")); assert.deepEqual(payload.deleted, []); assert.deepEqual(payload.lifecycle, []);
});
