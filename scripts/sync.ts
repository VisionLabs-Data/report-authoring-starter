/**
 * Sync built reports to the portal.
 *
 * For each client folder (clients/{slug}/), reads client.config.json and every
 * reports/*.report.json with portal.sync === true, pairs each with its built
 * {id}.report.html, and POSTs the batch to the portal's authenticated sync
 * endpoint. The portal owns rendering, conflict detection (portal-side edits
 * are flagged, never clobbered), and AI context extraction.
 *
 * Usage:
 *   npm run sync                       # sync all clients (publish)
 *   npm run sync -- --draft            # sync as DRAFTS (returns preview URLs)
 *   npm run sync -- --force            # sync an older checkout on purpose (skips the order check)
 *   npm run sync -- acme-co            # one client
 *   npm run sync -- acme-co --draft
 *
 * Requires .env: REPORTING_SUITE_API_KEY (agency key with reports:read/write/publish/archive).
 * Client mapping + portal URL live in portal.config.json.
 */

import { readFile, readdir, stat } from "fs/promises";
import { existsSync } from "fs";
import { join } from "path";
import { execFileSync } from "child_process";
import { reportVisibleInPortal, specHash } from "./lib/report-sync-core";
import { fetchPull, presentReports, deletedReports, deletedSnapshots, lifecycleReceipts, isDeliverySync } from "./lib/pull-lane";
import "dotenv/config";

/**
 * A report's editable source, keyed by bare filename — the same names the portal's
 * write_report_file accepts (template.html, styles.css, *.js). Absent directory or no
 * matching files → undefined, which the portal reads as "this report has no split
 * source" rather than "its source is empty".
 */
async function readSourceFiles(dir: string, meta: ReportMeta): Promise<Record<string, string> | undefined> {
  const KEEP = /^(template\.html|styles\.css|[a-z0-9][a-z0-9._-]{0,80}\.js)$/;
  let names: string[];
  try { names = await readdir(dir); } catch { return undefined; }
  const out: Record<string, string> = {};
  for (const name of names.sort()) {
    if (!KEEP.test(name)) continue;
    out[name] = await readFile(join(dir, name), "utf-8");
  }
  if (Object.keys(out).length === 0) return undefined;
  // The report's title and description, as an editable file. They render at the top
  // of the report but live in <id>.report.json, not in template.html — so without
  // this an agent asked to change that text cannot find it and reports it already
  // gone. Sent DERIVED so the portal's baseline matches the repo, which is what
  // makes an edit coming back through `npm run pull` a real diff.
  out["report.json"] = `${JSON.stringify({ title: meta.title ?? "", description: meta.description ?? "" }, null, 2)}\n`;
  return out;
}

const ROOT = join(import.meta.dirname!, "..");
const CLIENTS_BASE = join(ROOT, "clients");

interface PortalConfig {
  portalApiUrl: string;
  apiKeyEnv?: string;
  /** repo client slug → portal client binding */
  clients: Record<string, { portalClientId: string }>;
}

interface ReportMeta {
  id: string;
  title: string;
  description?: string;
  source_tables?: string[];
  html_source?: string;
  queries?: Record<string, { sql: string; cache_ttl?: string }>;
  portal?: { sync?: boolean; category?: string; status?: "draft" | "published"; visible_in_portal?: boolean } | null;
  [k: string]: unknown;
}

async function exists(p: string): Promise<boolean> {
  try { await stat(p); return true; } catch { return false; }
}

/**
 * The commit this checkout is at. Sent with a publishing sync so the portal can skip a
 * run that arrives out of order: a workflow run for an older commit that starts late
 * would otherwise put its older reports live over a newer commit's (it happened once,
 * an 11-minute-late run). The portal compares commit times and skips a strictly older
 * one. `--force` leaves it out, for the rare deliberate sync of an older checkout.
 */
function headCommit(): { sha: string; committed_at: string } | undefined {
  try {
    const [sha, committed_at] = execFileSync("git", ["log", "-1", "--format=%H %cI"], { cwd: ROOT, encoding: "utf8" }).trim().split(" ");
    return sha && committed_at ? { sha, committed_at } : undefined;
  } catch {
    return undefined; // not a git checkout: sync as before, unordered
  }
}

async function main() {
  const args = process.argv.slice(2);
  const draft = args.includes("--draft");
  const commit = draft || args.includes("--force") ? undefined : headCommit();
  const clientFilter = args.find((a) => !a.startsWith("--"));

  const portalCfg = JSON.parse(await readFile(join(ROOT, "portal.config.json"), "utf-8")) as PortalConfig;
  const apiKey = process.env[portalCfg.apiKeyEnv || "REPORTING_SUITE_API_KEY"];
  if (!apiKey) {
    // No key + no real client bindings = the template repo itself (or a fresh copy before
    // setup), where CI has no secret and there is nothing to sync anyway — exit 0 so the
    // starter's own pushes stay green. The moment ONE real binding exists this is a real
    // misconfiguration and must fail loudly: an agency that forgot the secret would otherwise
    // merge "successful" runs that shipped nothing.
    const anyReal = Object.values(portalCfg.clients ?? {}).some(
      (b) => b?.portalClientId && !b.portalClientId.startsWith("REPLACE-"),
    );
    if (!anyReal) {
      console.log(
        `No ${portalCfg.apiKeyEnv || "REPORTING_SUITE_API_KEY"} and no client is bound in portal.config.json — nothing to sync (template state). Set the secret + a real portalClientId to arm syncing.`,
      );
      process.exit(0);
    }
    console.error(`Missing ${portalCfg.apiKeyEnv || "REPORTING_SUITE_API_KEY"} — set it in .env (agency key with reports:read/write/publish/archive).`);
    process.exit(1);
  }
  const base = portalCfg.portalApiUrl.replace(/\/+$/, "");

  const clientDirs = clientFilter
    ? [clientFilter]
    // No clients/ folder is a repo with no clients yet (git keeps no empty folders), not an error.
    : existsSync(CLIENTS_BASE)
      ? (await readdir(CLIENTS_BASE, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name)
      : [];

  let hadError = false;

  for (const slug of clientDirs) {
    const binding = portalCfg.clients[slug];
    // The shipped example still carries its placeholder. Say so in its own words:
    // "no portalClientId" is also what a real misconfiguration prints, and a [skip]
    // line you see on every run is a [skip] line you stop reading.
    if (binding?.portalClientId?.startsWith("REPLACE-")) {
      console.log(`[skip] ${slug}: still the template placeholder — bind it to a real portal client id, or delete clients/${slug}/ and its entry in portal.config.json`);
      continue;
    }
    if (!binding?.portalClientId) {
      console.log(`[skip] ${slug}: no portalClientId in portal.config.json — add it under clients.${slug}`);
      continue;
    }

    const clientDir = join(CLIENTS_BASE, slug);
    let clientConfig: Record<string, unknown> = {};
    try {
      clientConfig = JSON.parse(await readFile(join(clientDir, "client.config.json"), "utf-8"));
    } catch {
      console.log(`[warn] ${slug}: no client.config.json (syncing reports only)`);
    }

    const reportsDir = join(clientDir, "reports");
    // No reports/ yet is fine — the POST below still REGISTERS the client. Bailing
    // here was half of a chicken-and-egg: client_config rides on the sync request, so
    // a freshly bound client with only a client.config.json never registered, and
    // get_client_schema kept answering "run the repo's sync once" to someone who just
    // had. The other half is `reports.length === 0`, below.
    const hasReportsDir = await exists(reportsDir);
    if (!hasReportsDir) console.log(`[info] ${slug}: no reports/ yet — registering the client only`);

    const pulled = draft ? undefined : await fetchPull(base, apiKey, binding.portalClientId);
    const present = await presentReports(ROOT, slug);
    const deleted = pulled ? deletedReports(pulled, present) : [];
    const deleted_snapshots = await deletedSnapshots(ROOT, slug, binding.portalClientId, deleted);
    const lifecycle = pulled && isDeliverySync(process.env, commit?.sha) ? await lifecycleReceipts(ROOT, slug, binding.portalClientId, pulled) : [];
    const reports: Array<Record<string, unknown>> = [];
    for (const f of hasReportsDir ? await readdir(reportsDir) : []) {
      if (!f.endsWith(".report.json")) continue;
      const meta = JSON.parse(await readFile(join(reportsDir, f), "utf-8")) as ReportMeta;
      if (meta.portal?.sync !== true) { console.log(`[skip] ${slug}/${meta.id}: portal.sync is not true`); continue; }
      // The starter's example queries point at a project that does not exist. Syncing them
      // publishes a report that can never load to a real client's portal (it did, on a
      // fresh agency's first `npm run sync`, 2026-10-07).
      const placeholder = JSON.stringify([meta.source_tables ?? [], meta.queries ?? {}]).includes("your-gcp-project");
      if (placeholder) { console.log(`[skip] ${slug}/${meta.id}: still points at your-gcp-project — replace the table refs with real ones from get_client_schema`); continue; }
      if (meta.id !== f.replace(/\.report\.json$/, "")) {
        console.error(`[error] ${slug}/${f}: "id" must equal the filename`);
        hadError = true;
        continue;
      }

      // Built HTML: {id}.report.html (from npm run build), or an explicit html_source file.
      const htmlFile = meta.html_source || `${meta.id}.report.html`;
      let html: string | null = null;
      try { html = await readFile(join(reportsDir, htmlFile), "utf-8"); }
      catch { console.log(`[warn] ${slug}/${meta.id}: no built HTML (${htmlFile}) — run \`npm run build\` first; syncing metadata only`); }

      reports.push({
        slug: meta.id,
        name: meta.title?.trim() || meta.id,
        description: meta.description ?? null,
        category: meta.portal?.category ?? null,
        // Per-report publish state: the report's own `portal.status` governs
        // (default "published"), unless the run forces drafts globally (--draft,
        // e.g. CI on a PR). So a report you're not ready to ship sets
        // `portal.status: "draft"` and stays a draft even on a publish run.
        status: draft ? "draft" : (meta.portal?.status ?? "published"),
        // `portal.visible_in_portal: false` publishes the report hidden from the client's portal list. Null (the
        // field absent) leaves the portal's own visibility setting alone, so existing reports sync as before.
        visible_in_portal: reportVisibleInPortal(meta),
        report_type: "other",
        bigquery_tables: meta.source_tables ?? [],
        report_meta: meta,
        html_content: html,
        // The report's SOURCE, alongside the build output. Without it the portal holds
        // only built HTML, so Studio's file editor has nothing to open ("this report has
        // no editable source files") and `npm run pull` can never have anything to
        // return — the repo-as-arbiter loop stays open at this end.
        source_files: await readSourceFiles(join(reportsDir, meta.id), meta),
        // Hash of the whole parsed .report.json — the portal uses this for
        // conflict detection (identical algorithm on both sides).
        spec_hash: specHash(meta),
      });
    }

    // Zero reports still POSTs — that request is what registers the client (see above).
    // Without a client.config.json there is genuinely nothing to send, so skip that.
    if (reports.length === 0 && deleted.length === 0 && lifecycle.length === 0 && Object.keys(clientConfig).length === 0) {
      console.log(`[skip] ${slug}: no reports and no client.config.json — nothing to send`);
      continue;
    }
    if (reports.length === 0) console.log(`[info] ${slug}: no syncable reports — registering the client so its schema resolves`);

    const res = await fetch(`${base}/v1/report-authoring/sync`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
        "X-Client-Id": binding.portalClientId,
      },
      body: JSON.stringify({ client: slug, client_config: clientConfig, reports, deleted, deleted_snapshots, present, lifecycle, ...(commit ? { commit } : {}) }),
    });

    const body = (await res.json().catch(() => ({}))) as {
      stale?: boolean;
      results?: Array<{ slug: string; action: string; previewUrl?: string; reason?: string; error?: string }>;
      error?: string;
    };
    if (!res.ok) {
      console.error(`[error] ${slug}: sync failed (${res.status}): ${body?.error ?? "unknown"}`);
      hadError = true;
      continue;
    }

    if (body.stale) console.log(`[stale] ${slug}: a newer commit is already synced, so this run changed nothing`);
    for (const r of body.results ?? []) {
      const extra = r.previewUrl ? `\n         preview: ${r.previewUrl}` : r.reason ? ` (${r.reason})` : r.error ? ` — ${r.error}` : "";
      console.log(`[${r.action}] ${slug}/${r.slug}${extra}`);
      // A conflict published NOTHING. Printing it and exiting 0 made push-to-publish
      // report success on a merge that shipped nothing — a green check on main with
      // the report still on its old build. Only `skip` is a benign non-publish.
      if (r.action === "error" || r.action === "conflict") hadError = true;
      if (r.action === "conflict") console.log(`         portal-side edits detected — nothing was published for this report`);
    }
  }

  if (hadError) process.exit(1);
}

main().catch((err) => {
  console.error("Sync failed:", err);
  process.exit(1);
});
