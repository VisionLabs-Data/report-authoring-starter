import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { applyPull, fetchPull } from "./lib/pull-lane";
import "dotenv/config";

const ROOT = join(import.meta.dirname!, "..");
async function main() {
  const args = process.argv.slice(2);
  const check = args.includes("--check");
  const config = JSON.parse(await readFile(join(ROOT, "portal.config.json"), "utf8"));
  const key = process.env[config.apiKeyEnv || "REPORTING_SUITE_API_KEY"];
  const bound = Object.entries(config.clients).filter(([, b]: any) => b?.portalClientId && !b.portalClientId.startsWith("REPLACE-"));
  if (!key) {
    if (!bound.length) { console.log("No bound clients or API key: template state, nothing to pull."); return; }
    throw new Error(`Missing ${config.apiKeyEnv || "REPORTING_SUITE_API_KEY"}`);
  }
  const only = args.filter(a => !a.startsWith("--"));
  let pending = 0;
  for (const [client, binding] of bound as [string, { portalClientId: string }][]) {
    if (only.length && !only.includes(client)) continue;
    const body = await fetchPull(config.portalApiUrl, key, binding.portalClientId);
    const count = await applyPull(ROOT, client, binding.portalClientId, body, check);
    console.log(`[${check && count ? "pending" : "ok"}] ${client}: ${count} report edit(s)/operation(s) ${check ? "unapplied" : "applied"}`);
    pending += count;
  }
  if (check && pending) throw new Error("Run npm run pull, review and commit ALL changes including .report-lifecycle recovery receipts.");
  if (!check && pending) console.log("Review the diff and commit all changes, including clients/*/.report-lifecycle/*.json. Push and let CI sync confirm delivery. Pull alone never confirms it.");
}
main().catch(error => { console.error(error); process.exitCode = 1; });
