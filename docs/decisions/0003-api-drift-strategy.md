# ADR-0003: openFDA API drift strategy

- **Status:** Accepted
- **Date:** 2026-09-23
- **Deciders:** knorby (via planning session)

## Context

openFDA is a live, evolving API:

- It publishes **no machine-readable field schemas** (`/fields.json`-style
  resources do not exist). The field references are HTML pages generated
  from the openFDA docs, which can drift from what the API actually returns.
- The endpoint inventory is **not fixed**: datasets appear (e.g.
  `transparency/crl`, `research/tobacco*`, `other/unii` all postdate the
  original API) and paths sometimes differ from the docs slugs
  (`device/pma` vs. "premarketapproval", `drug/shortages` vs.
  "drugshortages").
- Field sets inside records change over time as FDA adds or retires fields.

The client promises full coverage of every endpoint with a low-maintenance
maintenance model (no runtime dependencies, hand-written priority models).

## Decision

Three complementary mechanisms, ordered by leverage:

1. **Generic path escape hatch (architectural).** `client.search(path)` and
   `client.count(path)` accept *any* `"noun/endpoint"` string, not just
   registry members. A brand-new endpoint is usable on day one without a
   client release; typed namespaces are conveniences, never gates.

2. **Manifest + probe discovery (`scripts/discover-endpoints.mjs`).** The
   machine-readable `download.json` manifest enumerates candidate
   noun/endpoint pairs; each candidate is probed live to confirm it is a
   real search endpoint. The script diffs live reality against the
   committed `ENDPOINTS` registry (`NEW`/`GONE`/`OK`). With
   `--fail-on-diff`, status 2 signals confirmed drift; an unavailable,
   rate-limited, or inconclusive probe exits 1 instead of marking a
   registered endpoint gone.

3. **Sample-based shape snapshots with existence-verified removals
   (`scripts/capture-shapes.mjs`).** Since no schema source exists, drift
   detection samples a few records per endpoint and records the *skeleton*
   (recursively alphabetical keys + scalar kinds, no values) in
   `tests/shapes/*.json`. Serialization sorts every object key so record
   merge order cannot create ordering churn. Fields observed in the sample
   but absent from the snapshot are newly observed additions; they may be
   sparse fields the previous sample missed. A snapshot branch missing from
   the sample is only a candidate removal: the script searches
   `_exists_:<field>` and retains the branch when matching records exist.
   Only zero-match `NOT_FOUND` confirms removal. Null values are neutral
   during type merging so nullable fields do not alternate between their
   scalar type and `mixed`. Snapshots double as living documentation for the
   ~20 endpoints without hand-written models.

These run together in the scheduled **api-drift workflow**
(`.github/workflows/api-drift.yml`, weekly cron + manual dispatch): discovery
report → shape diff → snapshot regeneration on drift → live test tripwire → a
review PR via SHA-pinned `peter-evans/create-pull-request` only on confirmed
drift, or an issue when the live tripwire fails. The PR carries a fixed
`.changeset/openfda-drift.md` patch changeset; reusing one path prevents
duplicate changesets when the bot branch is updated. HTTP 404 responses to
base shape probes are reviewable endpoint drift (a removed route or empty
dataset); other probe failures stop the workflow. Removal verification runs
only after the base endpoint capture succeeds, where its `NOT_FOUND` 404
means the field has no matches. Rate limits, server errors, and malformed
verification responses are inconclusive and exit 1. No diagnostic report is
committed on routine runs.

## Consequences

- **Human adjudication, no auto-merge.** Drift PRs collect evidence; a
  maintainer decides whether typed models need updating. FDA occasionally
  changes things in ways a bot cannot adjudicate.
- **GitHub disables cron workflows after 60 days of repository
  inactivity.** This workflow's own PR/issue traffic usually keeps the repo
  active, but it may need a manual "re-enable" after a quiet period.
- **Additive drift is tolerated at runtime.** All model fields are optional
  and the client never strips or validates unknown fields, so new API fields
  flow through harmlessly; snapshots catch them so the *types* stay
  worthwhile.
- **Sparse fields and snapshot noise.** Rare fields may still be added to a
  snapshot later when a sample first observes them, because additions are
  sample-based. Removals do not depend on sample completeness: existence
  queries preserve sparse branches that a sample misses. Retained branches
  keep their previously recorded shape, and null values do not trigger type
  churn. Snapshot changes should still be reviewed with the field references
  in hand.
- **Patch release cadence.** Every drift PR queues a patch release through
  Changesets. A maintainer merges the drift PR first and the resulting Version
  Packages PR second; neither step is automated, and direct `package.json`
  edits are not used for drift releases.
- **Keyless budget.** The drift run makes ~35 base requests + ~11 live-test
  requests per week, plus one existence request per missing snapshot branch
  found by sampling. Existence requests are grouped by missing branch rather
  than leaf and share the probe spacing. Rate limits stop the run as
  inconclusive instead of creating a false drift PR; `OPENFDA_API_KEY` can be
  added as a repository secret for higher limits.
