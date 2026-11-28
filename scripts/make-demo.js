#!/usr/bin/env node
'use strict';
/* Generates a deterministic, fully synthetic demo graph (no real people, repos or companies). */
const fs = require('fs');
const path = require('path');
const { heuristicSynth } = require('../src/synth');

const ANCHOR = Date.parse('2026-11-01T00:00:00Z');
let seed = 20261101;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];

const PEOPLE = ['Priya Raman', 'Marcus Webb', 'Elena Sokolova', 'Tomás Herrera', 'Aiko Tanaka', 'Devon Brooks',
  'Nadia Haddad', 'Jonas Lindqvist', 'Grace Okafor', 'Sam Whitfield', 'Mei-Ling Chou', 'Rafael Costa',
  'Hannah Bauer', 'Imran Qureshi', 'Lucía Ferrer', 'Owen Pratt', 'Zara Abdi', 'Victor Nguyen',
  'Beth Kowalski', 'Kenji Mori', 'Amara Eze', 'Dmitri Volkov'].map((name) => ({
  id: name.toLowerCase().replace(/[^a-z]+/g, '-').replace(/^-|-$/g, ''), handle: name.toLowerCase().replace(/[^a-z]+/g, '-').replace(/^-|-$/g, ''), name
}));

// Each story is one real-feeling body of work. Roles decide who gets which artifacts.
const STORIES = [
  { repo: 'auth-service', prs: [
      ['Migrate session tokens to OAuth2 with dual-write and shadow reads', 'Moves login from legacy cookie sessions to OAuth2 access tokens with zero downtime. Writes both formats for 30 days, shadow-reads the new path, and flips per cohort behind a flag. Rollback is a flag flip.', ['services/auth/', 'migrations/']],
      ['Cut over remaining mobile clients to OIDC token exchange', 'Final cutover for iOS and Android. Dual-write window closed after parity checks stayed at 100% for 14 days.', ['services/auth/', 'clients/mobile/']]],
    review: 'The dual-write window needs an explicit exit criterion. I would add a parity metric per cohort and refuse to flip until it holds for two weeks. Also check the token refresh path: old cookies carry no refresh semantics so mobile will hit a thundering herd at cutover. Stagger by cohort and add jitter.',
    doc: ['RFC: Zero-downtime session migration', 'Expand and contract plan for moving session auth to OAuth2. Covers dual-write, shadow reads, cohort rollout, rollback, and the parity metric that gates each step.'] },
  { repo: 'telemetry-ingest', prs: [
      ['Backpressure-aware MQTT bridge from device fleet to cloud stream', 'Hardware-to-cloud telemetry path. Gateways buffer to flash during uplink loss, the bridge applies per-device rate limits, and the cloud side writes to Kinesis with partition keys by device cohort.', ['bridge/mqtt/', 'infra/streams/']],
      ['Add OTA firmware update channel to telemetry gateway', 'Staged firmware rollout over the same MQTT session with signed manifests and automatic rollback if heartbeat is lost for 3 intervals.', ['bridge/mqtt/', 'firmware/ota/']]],
    review: 'Device clocks drift, so event time cannot be trusted for ordering. Stamp at the gateway and carry both. For constrained uplinks, batch with a size cap rather than a time cap or you will blow the flash buffer during long outages.',
    doc: ['Design: Edge-to-cloud telemetry constraints', 'Covers intermittent connectivity, flash buffering, clock drift, backpressure, and cost per device per month for the cloud stream.'] },
  { repo: 'ledger-db', prs: [
      ['Shard payments ledger by tenant with online backfill', 'Postgres logical replication into 16 shards keyed by tenant. Backfill runs online with throttling and checksum verification. Cross-repo change touches billing-api and reporting.', ['db/shards/', 'billing/']],
      ['Cross-repo migration: move reporting reads to shard-aware client', 'Updates reporting-service and billing-api to the shard-aware client. Feature flag per tenant, verified with shadow reads.', ['reporting/', 'billing/']]],
    review: 'Checksums on the backfill should be per-tenant ranges, not whole-table, or one slow tenant stalls verification. Also add a kill switch that pauses replication without dropping the slot.',
    doc: ['RFC: Tenant sharding for the ledger', 'Shard key selection, rebalancing, cross-shard queries, and the cutover runbook.'] },
  { repo: 'payments-api', prs: [
      ['Hotfix: stop retry storm on payment provider timeouts', 'Production incident Sev1. Exponential retries without jitter amplified a provider timeout into 40x load. Adds jittered backoff, a retry budget per merchant, and a circuit breaker. Rollback tested.', ['services/payments/']],
      ['Add retry budgets and idempotency keys to settlement worker', 'Follow-up from the incident postmortem. Settlement worker now enforces idempotency keys and a global retry budget.', ['workers/settlement/']]],
    review: 'The breaker should open on error ratio over a window, not a raw count, or low-traffic merchants will never trip it. Please also emit a metric when the retry budget is exhausted so on-call sees it before customers do.',
    doc: ['Postmortem: Payment provider timeout storm', 'Timeline, contributing factors, and the retry-budget design that came out of it.'] },
  { repo: 'notify', prs: [
      ['Initial implementation of notification service', 'New service from scratch: templating, per-channel delivery workers, user preference store, and a delivery log. Greenfield, designed for email, push, and SMS adapters.', ['services/notify/', 'workers/']],
      ['Add webhook connector and delivery retries to notify', 'Integration adapter for customer webhooks with signed payloads and exponential retry.', ['services/notify/', 'connectors/']]],
    review: 'Preferences should be resolved at send time, not enqueue time, or a user who opts out after enqueue still gets the message. Keep the template renderer pure so it can be unit tested without the queue.',
    doc: ['Design doc: Notification service architecture', 'Greenfield architecture: channels, preference resolution, delivery guarantees, and why we chose at-least-once with dedupe.'] },
  { repo: 'platform-infra', prs: [
      ['Autoscale build and batch pools to cut Kubernetes cost', 'Replaces fixed node pools with autoscaling and spot capacity for batch. Helm and Terraform changes. Cuts idle spend by roughly a third in the first month.', ['infra/k8s/', 'infra/terraform/']],
      ['Introduce pod disruption budgets and priority classes', 'Prevents autoscaler churn from evicting latency-sensitive services.', ['infra/k8s/']]],
    review: 'Spot interruptions need a drain hook or batch jobs will lose in-flight work. Set priority classes so the autoscaler scales down batch before it touches serving pods.',
    doc: ['Runbook: Kubernetes capacity and cost', 'How autoscaling, spot, and disruption budgets interact, with the dashboards to watch.'] },
  { repo: 'observability', prs: [
      ['Roll out OpenTelemetry tracing across services', 'Adds OpenTelemetry SDK with tail-based sampling, trace-linked logs, and a collector deployment. Metrics pipeline moved to the same collector.', ['otel/', 'services/']],
      ['Add SLO dashboards and burn-rate alerts', 'Prometheus burn-rate alerting for the top 12 user journeys.', ['dashboards/', 'alerts/']]],
    review: 'Head-based sampling will drop the rare slow traces you actually want. Use tail-based sampling at the collector and keep a small always-sample rule for errors.',
    doc: ['Guide: Tracing conventions', 'Span naming, attributes, cardinality limits, and sampling policy.'] },
  { repo: 'mobile-app', prs: [
      ['Offline-first sync engine with conflict resolution', 'Local database with an operation log, per-field merge, and background sync for iOS and Android. Conflicts resolved by field-level last-writer-wins with server-side overrides for money fields.', ['sync/', 'ios/', 'android/']],
      ['Reduce sync payload size with delta encoding', 'Delta encoding on the operation log cut cellular data use significantly.', ['sync/']]],
    review: 'Field-level merge is right, but money fields should never auto-merge. Surface the conflict. Also test clock skew between devices, since last-writer-wins depends on it.',
    doc: ['Design: Offline sync model', 'Operation log, merge rules, and failure modes for long offline periods.'] },
  { repo: 'data-pipelines', prs: [
      ['Backfill 3 years of events with idempotent Airflow DAGs', 'Rewrites ingestion as idempotent batch tasks so reruns are safe, then backfills history in partitioned windows with dbt checks.', ['dags/', 'dbt/']],
      ['Add data-quality gates to ingestion pipeline', 'Row-count and schema-drift checks block bad batches before they reach the warehouse.', ['dags/', 'checks/']]],
    review: 'Partition windows should align to the source system retention or a late backfill silently drops rows. Make every task safe to rerun before you scale the backfill.',
    doc: ['Runbook: Backfilling safely', 'Idempotency rules, partition sizing, and verification queries.'] },
  { repo: 'security-platform', private: true, prs: [
      ['Automated secrets rotation with KMS and short-lived credentials', 'Rotates service credentials via Vault with KMS-wrapped keys. Removes long-lived secrets from CI. Includes a threat model for the rotation path.', ['vault/', 'ci/']],
      ['Add key rotation drills and break-glass procedure', 'Quarterly rotation drills and a documented break-glass flow.', ['vault/', 'docs/']]],
    review: 'Rotation must tolerate overlapping validity or you will take down consumers mid-rotation. Add a canary consumer that fails loudly before the old key is revoked.',
    doc: ['Threat model: Secrets rotation', 'Assets, trust boundaries, and abuse cases for the rotation pipeline.'] },
  { repo: 'search-service', prs: [
      ['Hybrid BM25 and vector retrieval with reranker', 'Adds an embedding index alongside BM25 and a lightweight reranker. Relevance evaluated against a labeled query set, p99 latency kept under budget with a cache.', ['search/index/', 'search/rank/']],
      ['Incremental embedding refresh to avoid full reindex', 'Only re-embeds changed documents and checkpoints progress.', ['search/index/']]],
    review: 'Evaluate on a held-out query set before shipping. Offline relevance gains often vanish on tail queries. Also watch embedding model upgrades, since they invalidate the whole index.',
    doc: ['Design: Hybrid retrieval', 'Why hybrid, how we evaluate relevance, and the reindex strategy.'] },
  { repo: 'build-tools', prs: [
      ['Remote build cache and flaky test quarantine for the monorepo', 'Introduces a remote cache and a quarantine lane for flaky tests. CI p50 dropped from 31 to 12 minutes.', ['build/', 'ci/']],
      ['Shard CI test suites by historical duration', 'Balances shards using timing data from previous runs.', ['ci/']]],
    review: 'Cache keys must include toolchain versions or you will serve stale artifacts after an upgrade. Quarantine needs an owner and an expiry date, otherwise it becomes a graveyard.',
    doc: ['Guide: Working in the monorepo', 'Build layout, cache behavior, and how to debug a cache miss.'] },
  { repo: 'public-api', prs: [
      ['API versioning with deprecation headers and sunset policy', 'Adds date-based API versions, Sunset and Deprecation headers, and a usage report so account teams can chase stragglers before breaking changes land.', ['api/versions/', 'docs/']],
      ['Schema evolution checks in CI for OpenAPI changes', 'Blocks breaking changes without a version bump.', ['api/', 'ci/']]],
    review: 'The usage report should group by API key, not by endpoint, or support cannot tell which customer is still on the old shape. Give a long sunset window for anything on mobile.',
    doc: ['RFC: Versioning and deprecation policy', 'Rules for breaking changes, notice periods, and the migration toolkit.'] }
];

function iso(daysAgo) { return new Date(ANCHOR - daysAgo * 86400000).toISOString(); }

const artifacts = [];
let n = 100;
STORIES.forEach((s) => {
  const crew = [];
  while (crew.length < 3) { const p = pick(PEOPLE); if (!crew.includes(p)) crew.push(p); }
  const [lead, second, reviewer] = crew;
  // Spread work across 3 years so recency matters: some stories are old, some fresh.
  const age = Math.floor(rnd() * 900) + 20;
  const mk = (type, person, title, summary, paths, daysAgo, ref) => {
    const a = { id: s.repo + ':' + (n++), type, repo: s.repo, person: person.id, title, summary, paths: paths || [], date: iso(daysAgo), ref };
    const syn = heuristicSynth(a);
    a.capabilities = syn.capabilities; if (syn.context) a.context = syn.context;
    artifacts.push(a);
  };
  mk('pr', lead, s.prs[0][0], s.prs[0][1], s.prs[0][2], age, s.repo + '#' + (n + 300));
  mk('doc', lead, s.doc[0], s.doc[1], ['docs/rfcs/'], age + 12, s.repo + '/docs/rfcs');
  mk('pr', second, s.prs[1][0], s.prs[1][1], s.prs[1][2], Math.max(5, age - 25), s.repo + '#' + (n + 301));
  mk('review', reviewer, 'Review on: ' + s.prs[0][0], s.review, s.prs[0][2], age + 2, s.repo + '#' + (n + 300));
  mk('review', second, 'Review on: ' + s.prs[0][0], s.review.split('. ')[0] + '. I would also add a staged rollout with a kill switch.', s.prs[0][2], age + 3, s.repo + '#' + (n + 300));
});

// Filler: small unrelated PRs so the corpus is not only the highlights.
const FILLER = ['Bump dependencies and fix lint', 'Fix typo in onboarding copy', 'Add unit tests for date formatting', 'Update README for local setup', 'Rename internal helper for clarity'];
for (let i = 0; i < 40; i++) {
  const s = pick(STORIES), p = pick(PEOPLE);
  artifacts.push({ id: s.repo + ':' + (n++), type: 'pr', repo: s.repo, person: p.id, title: pick(FILLER), summary: 'Small maintenance change.',
    paths: ['misc/'], date: iso(Math.floor(rnd() * 700) + 3), ref: s.repo + '#' + (n + 700), capabilities: [] });
}

const repos = {};
STORIES.forEach((s) => { repos[s.repo] = { private: !!s.private }; });

const graph = { schema: 1, source: 'demo', org: 'northwind-demo (synthetic)', generated: new Date(ANCHOR).toISOString(), repos, people: PEOPLE,
  artifacts, optOut: ['owen-pratt'] };

const dataDir = path.join(__dirname, '..', 'data');
fs.writeFileSync(path.join(dataDir, 'demo-graph.json'), JSON.stringify(graph, null, 1));
fs.writeFileSync(path.join(dataDir, 'demo-graph.js'), 'window.INSITE_DEMO = ' + JSON.stringify(graph) + ';\n');
console.log('Wrote demo graph: ' + artifacts.length + ' artifacts, ' + PEOPLE.length + ' people, 1 opted out.');
