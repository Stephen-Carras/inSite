'use strict';
const test = require('node:test');
const assert = require('node:assert');
const I = require('../src/core.js');
const graph = require('../data/demo-graph.json');
const now = Date.parse(graph.generated);
const names = (r) => r.results.map((x) => x.person.id);

test('demo graph validates', () => { assert.doesNotThrow(() => I.validateGraph(graph)); });

test('top result for a known story is the person who did that work', () => {
  const r = I.rank(graph, 'hotfix retry storm payment provider timeouts', { now });
  const topArtifact = r.results[0].evidence[0].artifact;
  assert.equal(topArtifact.repo, 'payments-api');
});

test('every result carries receipts', () => {
  const r = I.rank(graph, 'offline mobile sync', { now });
  assert.ok(r.results.length > 0);
  r.results.forEach((x) => { assert.ok(x.evidence.length >= 1); assert.ok(x.evidence[0].artifact.id); });
});

test('ACL: artifacts from unreadable repos never surface', () => {
  const all = I.rank(graph, 'secrets rotation kms', { now });
  assert.ok(all.results.some((x) => x.evidence.some((e) => e.artifact.repo === 'security-platform')));
  const open = Object.keys(graph.repos).filter((r) => !graph.repos[r].private);
  const limited = I.rank(graph, 'secrets rotation kms', { now, viewer: { repos: open } });
  limited.results.forEach((x) => x.evidence.forEach((e) => assert.notEqual(e.artifact.repo, 'security-platform')));
});

test('opt-out removes a person entirely, even with a perfect match', () => {
  const g = JSON.parse(JSON.stringify(graph));
  const target = I.rank(g, 'zero downtime session migration oauth', { now }).results[0].person.id;
  g.optOut = [target];
  assert.ok(!names(I.rank(g, 'zero downtime session migration oauth', { now })).includes(target));
});

test('recency: the same work scores lower when older', () => {
  const mk = (date) => ({ people: [{ id: 'a', handle: 'a' }], artifacts: [{ id: '1', type: 'pr', repo: 'r', person: 'a', title: 'kafka consumer rebalancing', summary: 'fix', date, capabilities: [] }] });
  const fresh = I.rank(mk('2026-10-01'), 'kafka rebalancing', { now }).results[0].score;
  const old = I.rank(mk('2023-10-01'), 'kafka rebalancing', { now }).results[0].score;
  assert.ok(fresh > old * 2);
});

test('docs and reviews outweigh a PR with identical text', () => {
  const base = { repo: 'r', person: 'a', title: 'rate limiter design', summary: 'token bucket', date: '2026-10-01', capabilities: [] };
  const score = (type) => I.rank({ people: [{ id: 'a', handle: 'a' }], artifacts: [Object.assign({ id: type, type }, base)] }, 'rate limiter', { now }).results[0].score;
  assert.ok(score('doc') > score('review'));
  assert.ok(score('review') > score('pr'));
});

test('single-artifact matches are labelled thin', () => {
  const r = I.rank({ people: [{ id: 'a', handle: 'a' }], artifacts: [{ id: '1', type: 'pr', repo: 'r', person: 'a', title: 'grpc gateway', summary: 'x', date: '2026-10-01' }] }, 'grpc gateway', { now });
  assert.equal(r.results[0].confidence, 'thin');
});

test('vanity metrics are rejected at load time', () => {
  ['loc', 'commits', 'additions', 'rating', 'review_outcome', 'performance_review'].forEach((k) => {
    const g = { people: [{ id: 'a', handle: 'a' }], artifacts: [{ id: '1', type: 'pr', repo: 'r', person: 'a', title: 't', date: '2026-01-01', [k]: 5 }] };
    assert.throws(() => I.validateGraph(g), /forbidden field/);
  });
});

test('malformed graphs are rejected', () => {
  assert.throws(() => I.validateGraph({ people: [], artifacts: [{ id: '1', type: 'pr', repo: 'r', person: 'ghost', title: 't', date: '2026-01-01' }] }), /unknown person/);
  assert.throws(() => I.validateGraph({ people: [{ id: 'a' }], artifacts: [{ id: '1', type: 'bogus', repo: 'r', person: 'a', title: 't', date: '2026-01-01' }] }), /unknown type/);
});

test('empty and stop-word-only queries return nothing instead of everyone', () => {
  assert.equal(I.rank(graph, '', { now }).results.length, 0);
  assert.equal(I.rank(graph, 'who has experience with', { now }).results.length, 0);
});

test('there is no way to rank without a query', () => {
  assert.equal(typeof I.rankAll, 'undefined');
  assert.equal(typeof I.leaderboard, 'undefined');
});
