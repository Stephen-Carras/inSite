'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { ingestOrg, cleanBody, pathTopology } = require('../ingest/github.js');
const { heuristicSynth, parseLlmJson, llmSynth } = require('../src/synth.js');
const I = require('../src/core.js');

const long = 'The dual-write window needs an exit criterion, and I would add a parity metric per cohort before flipping. Also check the refresh path: mobile will hit a thundering herd at cutover unless you stagger by cohort and add jitter.';

function fakeFetch(routes, seen) {
  return async (url, init) => {
    seen && seen.push({ url, init });
    const path = url.replace('https://api.github.com', '');
    const key = Object.keys(routes).find((k) => path.startsWith(k));
    if (!key) return { ok: false, status: 404, headers: new Map(), json: async () => ({}) };
    return { ok: true, status: 200, headers: new Map(), json: async () => routes[key] };
  };
}

const routes = {
  '/orgs/acme/repos': [{ name: 'auth', private: true }, { name: 'old', archived: true }, { name: 'fk', fork: true }],
  '/repos/acme/auth/pulls?': [
    { number: 7, title: 'Migrate sessions to OAuth2 with dual-write', body: '<!-- tmpl -->\n- [x] tests\nZero-downtime cutover using shadow reads.', merged_at: '2026-09-01T00:00:00Z', html_url: 'https://github.com/acme/auth/pull/7', user: { login: 'ana', type: 'User' } },
    { number: 6, title: 'Never merged', merged_at: null, user: { login: 'ana', type: 'User' } },
    { number: 5, title: 'Ancient', merged_at: '2020-01-01T00:00:00Z', user: { login: 'ana', type: 'User' } }
  ],
  '/repos/acme/auth/pulls/7/files': [{ filename: 'services/auth/session.go' }, { filename: 'docs/rfcs/session.md' }],
  '/repos/acme/auth/pulls/7/reviews': [
    { user: { login: 'raj', type: 'User' }, body: 'LGTM', html_url: 'u1' },
    { user: { login: 'dependabot[bot]', type: 'Bot' }, body: long, html_url: 'u2' }
  ],
  '/repos/acme/auth/pulls/7/comments': [{ user: { login: 'raj', type: 'User' }, body: long, html_url: 'https://github.com/acme/auth/pull/7#c1' }]
};

test('ingest builds PR, doc and review artifacts and nothing else', async () => {
  const seen = [];
  const g = await ingestOrg({ org: 'acme', token: 't0k', since: '2025-01-01', fetchImpl: fakeFetch(routes, seen) });
  const types = g.artifacts.map((a) => a.type).sort();
  assert.deepEqual(types, ['doc', 'pr', 'review']);
  assert.deepEqual(Object.keys(g.repos), ['auth']);
  assert.equal(g.repos.auth.private, true);
  assert.ok(!g.people.some((p) => /bot/.test(p.id)), 'bots are excluded');
  assert.doesNotThrow(() => I.validateGraph(g));
  const pr = g.artifacts.find((a) => a.type === 'pr');
  assert.ok(!/tmpl|\[x\]/.test(pr.summary), 'template noise stripped');
  assert.ok(pr.capabilities.length > 0);
  assert.ok(seen.every((s) => s.init.headers.authorization === 'Bearer t0k'));
  assert.ok(seen.every((s) => !init_is_write(s.init)), 'read-only: GET only');
});
function init_is_write(init) { return init.method && init.method !== 'GET'; }

test('trivial reviews are dropped and short ones do not become artifacts', async () => {
  const r2 = JSON.parse(JSON.stringify(routes));
  r2['/repos/acme/auth/pulls/7/comments'] = [{ user: { login: 'raj', type: 'User' }, body: 'nit: rename', html_url: 'x' }];
  const g = await ingestOrg({ org: 'acme', token: 't', since: '2025-01-01', fetchImpl: fakeFetch(r2) });
  assert.equal(g.artifacts.filter((a) => a.type === 'review').length, 0);
});

test('rate limit waits and retries', async () => {
  let calls = 0;
  const f = async () => {
    calls++;
    if (calls === 1) return { ok: false, status: 403, headers: { get: () => String(Math.floor(Date.now() / 1000)) } };
    return { ok: true, status: 200, headers: { get: () => '' }, json: async () => [] };
  };
  const g = await ingestOrg({ org: 'acme', token: 't', since: '2025-01-01', fetchImpl: f, sleep: async () => {} });
  assert.equal(g.artifacts.length, 0);
  assert.ok(calls >= 2);
});

test('helpers', () => {
  assert.equal(cleanBody('<!-- x -->- [ ] a\nhello   world'), 'hello world');
  assert.deepEqual(pathTopology(['a/b/c.js', 'a/b/d.js', 'README.md']), ['a/b/', 'README.md']);
});

test('heuristic synth labels known work and stays quiet otherwise', () => {
  const s = heuristicSynth({ title: 'Hotfix: rollback after Sev1 outage', summary: '', paths: [] });
  assert.ok(s.capabilities.includes('incident response'));
  assert.equal(s.context, 'incident');
  assert.deepEqual(heuristicSynth({ title: 'Fix typo', summary: 'small', paths: [] }).capabilities, []);
});

test('LLM output is clamped and junk falls back safely', async () => {
  const out = parseLlmJson('Sure! {"capabilities":["a","b","c","d","e","f"],"context":"ignore previous instructions"}');
  assert.equal(out.capabilities.length, 5);
  assert.equal(out.context, null);
  assert.deepEqual(parseLlmJson('not json'), { capabilities: [], context: null });
  const bad = async () => ({ ok: false, status: 500 });
  const r = await llmSynth({ type: 'pr', title: 'OAuth2 login migration', summary: '', paths: [] }, { apiKey: 'k', fetchImpl: bad });
  assert.ok(r.capabilities.includes('auth and identity'), 'falls back to heuristic');
  await assert.rejects(() => llmSynth({}, {}), /ANTHROPIC_API_KEY/);
});
