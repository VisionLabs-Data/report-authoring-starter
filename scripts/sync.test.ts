import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { cp, mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

// A report whose .report.json says portal.visible_in_portal: false must say so to the portal; one that is silent
// must send null (leave the portal's setting alone), never a default that would re-show a hidden report.
test("sync sends portal.visible_in_portal as the whitelisted visible_in_portal field", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "sync-visible-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await cp(join(import.meta.dirname!, "."), join(root, "scripts"), { recursive: true });
  await symlink(join(import.meta.dirname!, "..", "node_modules"), join(root, "node_modules"));
  const bodies: any[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      bodies.push(JSON.parse(raw));
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true, results: [] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { port } = server.address() as { port: number };
  await writeFile(join(root, "portal.config.json"), JSON.stringify({ portalApiUrl: `http://127.0.0.1:${port}`, apiKeyEnv: "TEST_SYNC_KEY", clients: { acme: { portalClientId: "client-1" } } }));
  const reports = join(root, "clients", "acme", "reports");
  await mkdir(reports, { recursive: true });
  const report = (id: string, portal: Record<string, unknown>) =>
    writeFile(join(reports, `${id}.report.json`), JSON.stringify({ id, title: id, source_tables: [], queries: {}, portal: { sync: true, ...portal } }));
  await report("hidden", { visible_in_portal: false });
  await report("shown", { visible_in_portal: true });
  await report("silent", {});
  // --draft: no pull request and no commit, so the only request is the sync POST.
  await promisify(execFile)(process.execPath, ["--import", "tsx", join(root, "scripts", "sync.ts"), "--draft"], {
    cwd: root, env: { ...process.env, TEST_SYNC_KEY: "test-only-key" },
  });
  assert.equal(bodies.length, 1);
  const sent = Object.fromEntries(bodies[0].reports.map((r: any) => [r.slug, r.visible_in_portal]));
  assert.deepEqual(sent, { hidden: false, shown: true, silent: null });
});
