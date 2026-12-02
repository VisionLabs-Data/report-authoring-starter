/**
 * Self-check: every `source_tables` entry is fully qualified.
 *
 * `source_tables` is the report's BigQuery ACCESS GRANT, not lineage documentation.
 * The report server matches each table the SQL touches against this list by
 * `project.dataset` prefix, so a two-part `dataset.table` entry can never match
 * anything — the report fails to render with "unauthorized table" even though the
 * table exists and the SQL is right.
 *
 * This is cheap to assert and expensive to resolve later: a client's data can span
 * several projects (pipeline output in the agency's, connector datasets in the
 * client's own), so the project cannot be recovered from config after the fact —
 * only from the query that was written beside it. Chained into `npm run build`, so
 * a two-part entry never reaches a sync.
 *
 *   npx tsx scripts/check-source-tables.ts
 */
import { readdir } from "fs/promises";
import { readFile } from "fs/promises";
import { existsSync } from "fs";
import { join, sep } from "path";

const bad: string[] = [];
let checked = 0;

// What counts as a broken walk, and what counts as an empty corpus. Paths here are
// relative to the working directory, so the one way to walk the wrong tree is to run
// from somewhere that is not the repo root — and that looks exactly like "no reports".
// So: no package.json here → fail. A missing clients/ folder → pass: git does not keep
// empty directories, so a repo whose only client (example-client) was deleted has no
// clients/ folder at all in a fresh checkout or CI. Anything else that stops a read
// (clients/ is a file, a folder we cannot read) → fail, because then we did not look.
if (!existsSync("package.json")) {
    console.error(`no package.json in ${process.cwd()} — run this from the repo root (npm run check does)`);
    process.exit(1);
}
const isMissing = (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOENT";
let clientDirs;
try {
    clientDirs = await readdir("clients", { withFileTypes: true });
} catch (e) {
    if (!isMissing(e)) {
        console.error(`cannot read clients/: ${(e as Error).message} — the walk is broken, not the corpus`);
        process.exit(1);
    }
    console.log("No clients/ folder yet — no reports to check.");
    process.exit(0);
}

for (const slug of clientDirs) {
    if (!slug.isDirectory()) continue;
    const dir = join("clients", slug.name, "reports");
    let entries: string[];
    try {
        entries = await readdir(dir);
    } catch (e) {
        if (isMissing(e)) continue; // a client with no reports yet
        console.error(`cannot read ${dir}: ${(e as Error).message} — the walk is broken, not the corpus`);
        process.exit(1);
    }
    for (const f of entries) {
        if (!f.endsWith(".report.json")) continue;
        let spec: { source_tables?: unknown };
        try {
            spec = JSON.parse(await readFile(join(dir, f), "utf8"));
        } catch (e) {
            bad.push(`${join(dir, f)} — not parseable JSON: ${(e as Error).message}`);
            continue;
        }
        checked++;
        for (const ref of (spec.source_tables ?? []) as string[]) {
            const t = String(ref).replace(/`/g, "").trim();
            // Only dotted entries are judged: this field is dual-purpose and holds PostHog
            // DASHBOARD IDS (e.g. "1290925") for a posthog report, which are not table refs.
            if (t.includes(".") && t.split(".").length !== 3) bad.push(`${join(dir, f)} — "${t}"`);
        }
    }
}

if (bad.length > 0) {
    console.error(`\n${bad.length} source_tables entr(ies) are not project.dataset.table:\n`);
    for (const b of bad) console.error(`  ✗ ${b}`);
    console.error(
        "\nUse the same fully-qualified ref your query's FROM clause uses. Do NOT assume\n" +
        "the client's configured project prefixes every dataset — connector datasets\n" +
        "(ads, GA4, CRM) commonly live in a different project than the Dataform output.\n"
    );
    process.exit(1);
}

if (checked === 0) {
    // Zero reports is a real state: a new agency's repo before its first report, or one
    // that removed example-client first. Failing it stopped that repo's CI before its
    // first sync (fresh-agency run, 2026-11-12). The guard this replaces caught a broken
    // walk, so keep that half: count the files a second, independent way, and fail only
    // when that count finds reports the walk above did not.
    const listed = (await readdir("clients", { recursive: true }))
        .map((p) => String(p).split(sep).join("/"))
        .filter((p) => /^[^/]+\/reports\/[^/]+\.report\.json$/.test(p));
    if (listed.length > 0) {
        console.error(`no reports checked, but ${listed.length} exist — the walk is broken, not the corpus`);
        process.exit(1);
    }
    console.log("No reports yet — nothing to check (a new repo, or every client is still empty).");
    process.exit(0);
}
console.log(`ALL PASS — every dotted source_tables entry in ${checked} reports is project.dataset.table`);
process.exit(0);
