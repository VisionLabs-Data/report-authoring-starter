# Agency Reports

Author fully custom, data-driven client reports with Claude Code — freehand HTML/CSS/JS,
version-controlled in this repo, rendered on your agency's own report host, and embedded
in each client's Reporting Suite portal. The portal's AI assistant automatically understands
every report you ship (its queries, tables, and description sync with it).

## Setup (once)

The fastest path is the portal's onboarding page (**Admin → Onboarding → Reports**). It
connects the repo, creates the key, and writes `portal.config.json` for you. By hand:

1. **Connect this repo to the portal.** Admin → Settings → GitHub → install the Portal app
   on your GitHub account, then pick this repo. From then on, edits made in the Studio
   (and reports built there) are committed straight into this repo by `reporting-portal[bot]`,
   and CI publishes them. Without this, Studio edits wait in a queue for `npm run pull`.
2. **API key.** Admin → Onboarding → Reports → **Create key** grants an agency key with
   `reports:read`, `reports:write`, `reports:publish`, `reports:archive`, and `clients:write`. One key, three jobs: the MCP connection (`.mcp.json`), the local
   `npm run sync` / `npm run pull`, and CI. It is shown once.
3. **Configure.** `cp .env.example .env` and paste the key into `REPORTING_SUITE_API_KEY`.
   The portal URL is already wired in `.mcp.json` and `portal.config.json`. Never commit `.env`.
4. **CI secret.** `gh secret set REPORTING_SUITE_API_KEY -R <owner>/<repo>` (or Settings →
   Secrets → Actions on GitHub). The workflow is already in `.github/workflows/sync.yml`:
   a PR touching `clients/**` syncs as drafts with preview URLs, a merge to `main` publishes.
5. **Bind a client.** In `portal.config.json`, map each `clients/{slug}` folder to its portal
   client id (the onboarding page prints this block filled in, or ask Claude Code to
   *"create a client named Acme Co"* and use the id it returns).
6. **Install and register.** `npm install` (Node 22+), then `npm run sync -- <slug>` once per
   client. The first sync is what tells the portal your `gcp_project_id` and `datasets`,
   which is what `get_client_schema` reads. A client with only a `client.config.json`
   registers fine; the example report is `portal.sync: false` so nothing placeholder ships.
7. **Connect BigQuery — once for the whole agency.** Portal admin → **Settings →
   Integrations → BigQuery**, paste your GCP service account's JSON key. Every client
   inherits it, so this is not a per-client step; a client only needs its own key (Clients →
   the client → Integrations) if you want it isolated in its own project. Until one is set,
   `get_client_schema` returns nothing and answers "BigQuery credentials are not configured
   for this client". (The project id is read from the key — you cannot paste a key from one
   project and a project id from another.)
8. **Modelled data (optional).** If this client needs a transform layer rather than raw
   synced tables, see **[Dataform](#dataform-modelled-data-optional)** below. Reports work
   fine without it.

No DNS or hosting setup, and nothing to wait for: your reports render on
`<your-agency-slug>-reports.mythicdata.io`, issued when your agency is created. It is on a
zone we own, so the certificate and DNS already exist. If `npm run sync` ever answers *"your
agency has no report host yet"*, your agency predates that and a platform admin enables it
in one click — nothing on your side changes.

## Managing clients from Claude Code

With the **Clients (write)** capability on your key, Claude Code can create and manage the
agency's clients over MCP — handy for first-run bootstrapping:

- `create_client` — *"create a client named Acme Co"* → returns its `id` (use it in
  `portal.config.json`) and `slug`.
- `update_client` — rename, change description / access mode / timezone, or un-archive.
- `archive_client` — soft-delete (hide from the portal; reversible).

These are **metadata only** — BigQuery/PostHog/AI credentials and branding are set in the
portal admin, and `clients:write` is restricted to agency-scoped keys. Once a client has its
BigQuery integration configured in the portal, its reports can query live data.

## Scopes for build, sync and pull

The one key in your `.env` powers **both** the MCP connection (`.mcp.json`) and the sync
script (`scripts/sync.ts`). Publishing and archiving need separate explicit grants:

| Scope | Unlocks |
|-------|---------|
| `reports:read` | The authoring reads — `list_components`, `get_client_schema`, `validate_query` — plus `list_reports`. This is what Claude Code uses to plan against the client's real schema and dry-run queries before you build. |
| `reports:write` | Save a draft or run draft sync. It does not grant publishing or archiving. |
| `reports:publish` | Publish reports through sync, MCP or HTTP. Never implicitly granted by write. |
| `reports:archive` | Archive reports and consume queued archive/restore operations. Restore requires an agency key. Never implicitly granted by write. |

**This repo needs an agency-scoped key.** The sync route rejects client-scoped keys.
The explicit scopes and the key's run-as user's permissions still apply. A read-only or
draft-only key receives no lifecycle operations or deletion candidates.

`reports:write` is **staff-grantable only** (not client self-serve) — creating the key
this repo needs is an agency-admin action in the portal.

**Targeting a client.** The key is agency-wide; the client is chosen per request. The
sync script sends the portal client id (from `portal.config.json`'s `portalClientId`
binding) as the `X-Client-Id` header; over MCP, `select_client` picks it per session.
Your `clients/{slug}` folder name is just a local label — the binding is the real link.

## Daily loop

Open this folder in Claude Code and ask for a report (after setup step 5 — the client
must be registered before Claude can read its schema):

> Build a revenue overview for Acme Co — monthly trend, KPI row, top products table.

Claude plans against the client's real BigQuery schema (via the built-in MCP tools),
writes the report source under `clients/acme-co/reports/`, then:

```bash
npm run build -- acme-co            # assemble split files → .report.html
npm run sync -- acme-co --draft     # push as draft → prints a preview URL
npm run sync -- acme-co             # publish → visible in the client's portal
```

Drafts update in place — iterate with edit → build → sync --draft until the preview
looks right. Publishing is explicit. Portal-side edits are never overwritten (the sync
flags a conflict instead).

## Edits made in the portal (`npm run pull`)

With the repo connected through the Portal app (setup step 1) you rarely need this: Studio
edits are committed into this repo for you, merged three-way against `main`, and CI
publishes them. `npm run pull` is the lane for a repo that is NOT connected.

Reports synced from this repo stay editable in the portal's AI Studio — but the repo is
the arbiter, so an edit there does **not** go live. The portal stages the edited source
and marks the report as ahead of the repo; nothing changes for the client until the repo
produces a new build.

```bash
npm run pull                  # apply edits, creates and queued archive/restore work
git diff                      # review metadata, source, removals AND recovery receipts
git add clients && git commit # keep clients/*/.report-lifecycle/*.json with the changes
# Push or merge to main. Its CI build + sync publishes and confirms delivery.
```

`npm run pull -- --check` writes nothing. It compares the checkout to the queued bytes
and lifecycle operations, so applied-but-not-yet-synced work passes and unapplied work
fails. The PR workflow already runs it.

- **Create:** writes `<slug>.report.json` and the source directory. The gateway supplies
  retained repo metadata, or metadata for a genuinely query-free raw-file report. If it
  cannot supply a valid spec, pull refuses that report rather than inventing queries.
  Build before syncing: native adoption refuses missing or mismatched built HTML and keeps
  the existing live report and pending handoff. Ordinary pulls preserve nested assets.
- **Archive:** removes only `<slug>.report.json`, `<slug>.report.html` and `<slug>/`.
  A recovery receipt under `clients/<client>/.report-lifecycle/<slug>.json` keeps the exact
  original bytes and modes. Commit it with the removal. It contains report source, not
  credentials, and must be treated like the original report files. Shared HTML dependencies,
  symlinks and changed files against an existing retained snapshot are refused. Interrupted
  removal can resume from an exact remaining subset of the receipt, including after a
  portal retry; changed or additional files are never deleted by a retry.
- **Restore:** staff request restore in the portal after archive is confirmed. Pull writes
  the retained files back, refusing to overwrite changes. Commit the new receipt too.
- **Acknowledgement:** pull does not acknowledge anything. Only the main push/manual
  GitHub Actions publishing job sends committed, matching receipts with its sync. Local
  sync, PR drafts and `--force` do not confirm lifecycle delivery. The gateway checks the
  tenant, permission, operation timestamp and inventory, retains the archive in Artifacts,
  then marks delivery confirmed. Restore also checks the actual sync payload and writes
  restored content and confirmation atomically. Both HEAD and working files must match:
  if CI rebuilds retained HTML differently, restore stays pending and fails. A source-only
  snapshot may gain only the canonical build output of its retained source.
  A retry is safe. With no connected GitHub App, the CI key
  is the authority for this inventory, just as it is for published HTML.

Do not delete recovery receipts until the operation is confirmed. They can remain in git.
The shipped workflow and delivery check target `main`; if you rename the default branch,
update both `.github/workflows/sync.yml` and `isDeliverySync` in `scripts/lib/pull-lane.ts`.
Missing archive history produces a refusal, not an empty restore.

**Deleting in the repo:** publishing sync fetches prior synced report slugs for this client
and sends `deleted` only for those whose `.report.json` is now absent. Present-but-disabled,
never-synced, portal-native and other-client reports are not deletion candidates. PR draft
syncs send no deletions. The sync also retains the complete historical report tree from
immediately before metadata removal, bound to the same portal client. Source-only commits
between metadata edits are included. CI checks out full history (`fetch-depth: 0`); in a
shallow local clone, fetch full history before syncing a deletion. Missing recoverable
history or a failed Artifacts write refuses the archive. This makes repo-origin deletions
restorable even without a connected GitHub App. Re-adding a repo-deleted report revives it;
re-adding files never silently undoes a portal archive.

## Dataform (modelled data, optional)

Reports can query whatever Airbyte syncs into BigQuery. When you want a modelling layer on
top of that — cleaned `staging_*` tables, reporting-ready `main_*` tables — each client gets
its own Dataform pipeline, driven from this repo. Full detail is in the **dataform-pipeline**
skill; the shape is:

**Once for the agency:**

```bash
scripts/dataform-gcp-setup.sh <your-gcp-project>     # APIs, service agent, GitHub PAT, IAM
```

**Per client:**

```bash
# 1. author models in clients/<slug>/dataform/, commit on main
npm run dataform:sync -- <slug>       # publish them to the dataform/<slug> branch
scripts/dataform-gcp-client.sh <slug> # create the GCP repo + release/workflow configs
# 2. paste the path it prints into clients/<slug>/client.config.json as dataform_repository
npm run sync -- <slug>                # register it with the portal
```

Two things worth knowing up front:

- **Each client's models live on their own `dataform/<slug>` branch**, published from
  `clients/<slug>/dataform/` by `npm run dataform:sync`. That is not a style choice: GCP
  Dataform requires `workflow_settings.yaml` at the repository *root* and cannot be pointed
  at a subdirectory. Never edit those branches — they are generated output, rebuilt from the
  committed folder's tree, so anything you commit there is lost on the next sync.
- **`dataform_repository` is what makes the portal transform anything.** Leave it empty and
  the nightly run syncs sources, transforms nothing, and still reports **succeeded** — look
  at the `Dataform:` line, which says `SKIPPED`, not the run status.

The portal owns the schedule (`scripts/dataform-gcp-client.sh` deliberately creates the
workflow config *without* a cron), so runs happen after that client's Airbyte syncs land
rather than at a fixed hour that might beat them.

## Continuous sync (GitHub Actions)

`.github/workflows/sync.yml` runs the same build + sync on every change under
`clients/**`, so you can drive the whole loop from git instead of your terminal:

| Event | What runs | Result |
|-------|-----------|--------|
| **PR** touching `clients/**` | `npm run sync -- --draft` | Everything synced as **drafts** — preview URLs in the job log, nothing client-visible. Review the report before merging. |
| **Merge to `main`** | `npm run sync` | **Publishes**, honoring each report's `portal.status`. |

Two things to set up on GitHub (once):

1. **Secret** — `Settings → Secrets and variables → Actions` → add
   `REPORTING_SUITE_API_KEY` (your agency key with read, write, publish and archive grants).
2. **Optional approval gate** — if your GitHub plan supports required environment
   reviewers, configure a protected `production` environment and add
   `environment: production` to the publish job. The shipped workflow has no approval
   gate and publishes automatically on main. An unprotected environment does not
   require approval. Per-report `portal.status: "draft"` keeps unfinished reports hidden.

## Updating this starter

Your repo is a copy of the starter, and nothing updates that copy on its own. To bring the
starter-owned files (scripts, the vendored `scripts/lib/*` helpers, CI workflows, skills)
up to the latest starter:

```bash
npm run update-starter -- --dry-run   # list what would change; writes nothing
npm run update-starter                # apply it
git diff                              # review, then: npm install (if it says so), npm run check
git add -A && git commit -m "Update starter"
```

- **What it touches:** exactly the files in the starter's `starter.manifest.json`, plus your
  `package.json` — where it only sets the starter's own `scripts` / `dependencies` /
  `devDependencies` / `engines` keys and keeps anything you added. It **never** touches
  `clients/**`, `portal.config.json`, `.env`, `README.md`, `CLAUDE.md` or `.mcp.json`. It
  refuses paths outside starter-owned locations and symlinks in any source or destination
  path it uses, even with `--force`. Files the starter retired are deleted.
- **Clean tree first.** It refuses if you have uncommitted changes, so the update is its own
  reviewable diff (`--force` overrides). If you had edited a starter-owned script, `git diff`
  shows your edit being replaced; re-apply it or keep yours with `git checkout -- <file>`.
- **Version record.** The applied starter commit is written to `.starter-version`. Commit it.
- **Options:** `--ref <branch|tag|sha>` (default: the starter's default branch),
  `--repo <owner/name>`, `--source <dir>` (a local starter checkout). The starter is public;
  `GITHUB_TOKEN`, `GH_TOKEN` or a logged-in `gh` are used when present.
- **Repos older than this script** (made before 2026-12) don't have it yet. Fetch it once,
  then run it — the downloaded file alone does not count as a dirty tree:

  ```bash
  curl -fsSL https://raw.githubusercontent.com/VisionLabs-Data/report-authoring-starter/main/scripts/update-starter.ts -o scripts/update-starter.ts
  npx tsx scripts/update-starter.ts --dry-run
  npx tsx scripts/update-starter.ts
  ```

When the starter changes alongside the portal, deploy the compatible gateway first, then
update this template, then the agency forks. Old starter versions still sync with the new
gateway, but do not consume lifecycle operations or detect deleted reports. Custom clients that already send `deleted`
must now also send `deleted_snapshots`; missing recovery files refuse the archive.

`report-sync-core.ts` comes from reporting-suite's `packages/report-sync-core/src/index.ts`.
`report-builder.ts` comes from `reports-service/src/lib/report-builder.ts`. Both are exact
copies. In a reporting-suite checkout, run `node scripts/check-starter-vendor.mjs <starter-path>`
to verify them. Its CI pins their source hashes so a source change requires re-vendoring.
`npm test` runs offline temp-directory and mocked-HTTP tests, also included in `npm run check`.

## What's in the box

- `clients/example-client/` — a working example report to copy from
- `scripts/build-reports.ts` / `scripts/sync.ts` — the whole toolchain (no server to run)
- `scripts/update-starter.ts` + `starter.manifest.json` — `npm run update-starter` pulls
  the latest starter-owned files into this repo (see **Updating this starter**)
- `.claude/skills/` — the authoring skills: **report-planner**, **report-builder**
  (split-file + runtime reference), **dataviz**, **authoring-workflow**, and
  **dataform-pipeline** (the modelling layer)
- `scripts/dataform-*.sh` — the Dataform toolchain: one-time agency GCP setup, per-client
  repo creation, and publishing each client's models to the branch GCP reads
- `.github/workflows/dataform-compile.yml` — compiles every client's models on PR and
  publishes them on merge
- `.mcp.json` — the portal MCP connection (client selection, schema exploration,
  query validation, plus the portal's chat-authoring tools)

## Report anatomy (30 seconds)

`clients/{slug}/reports/{id}.report.json` — metadata + **named SQL queries** (BigQuery,
`@date_start`/`@date_end` params) + filters + `portal: { sync, status, category }`:

- `portal.sync` — `true` to include this report in `npm run sync`; anything else skips it.
- `portal.status` — `"published"` (default) or `"draft"`. A draft report syncs but stays
  hidden from the client (preview-only), even on a publish run / merge to `main` — set it
  while a report is still in progress, flip to `"published"` when it's ready. The `--draft`
  sync flag is a global override that forces every report to draft regardless.
- `portal.category` — optional grouping label in the portal.
- `portal.visible_in_portal` — optional. `false` publishes the report but leaves it out of the
  client's portal list; `true` lists it. Leave it out to keep whatever the portal has set.

`clients/{slug}/reports/{id}/` — your freehand source: `template.html` (body HTML),
`styles.css`, `01-*.js`. The platform wraps it with the base design system, Chart.js,
and a data runtime: declarative bindings (`.vl-metric`, `.vl-chart`, `.vl-table-wrapper`)
or `VL.onData("query", rows => ...)` for anything custom. See the report-builder skill
for the full reference.
