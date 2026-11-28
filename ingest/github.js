#!/usr/bin/env node
'use strict';
/*
 * Read-only GitHub ingest. Builds graph.json from merged PRs, PR review threads and docs/RFC authorship.
 *
 *   GITHUB_TOKEN=... node ingest/github.js --org my-org --since 2025-06-01 --out graph.json
 *
 * Token scope: a fine-grained token with read-only "Contents", "Pull requests" and "Metadata".
 * What is read:   PR title, PR description, changed file paths, review/inline comment text, docs paths.
 * What is NOT read: diffs, commit counts, line counts, approvals/rejections, anything from Issues or HR systems.
 */
const fs = require('fs');
const { heuristicSynth, llmSynth } = require('../src/synth');

const API = 'https://api.github.com';
const DOC_PATH = /^(docs?|rfcs?|adr|architecture)\//i;
const MIN_REVIEW_CHARS = 200;
const TRIVIAL = /^(lgtm|looks good( to me)?|\+1|ship it|approved?|:shipit:|nit:?)[\s.!]*$/i;

function makeClient({ token, fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  async function get(url) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await fetchImpl(url.startsWith('http') ? url : API + url, {
        headers: { accept: 'application/vnd.github+json', authorization: 'Bearer ' + token, 'x-github-api-version': '2022-11-28', 'user-agent': 'insite-ingest' }
      });
      if (res.status === 403 || res.status === 429) {
        const reset = Number(res.headers.get('x-ratelimit-reset') || 0) * 1000;
        const wait = Math.min(Math.max(reset - Date.now(), 1000), 60000);
        await sleep(wait);
        continue;
      }
      if (!res.ok) throw new Error('GitHub ' + res.status + ' for ' + url);
      return res;
    }
    throw new Error('GitHub rate limit did not clear for ' + url);
  }
  async function pages(url, max = 5) {
    const out = [];
    let next = url;
    for (let i = 0; i < max && next; i++) {
      const res = await get(next);
      out.push(...(await res.json()));
      const link = res.headers.get('link') || '';
      const m = link.match(/<([^>]+)>;\s*rel="next"/);
      next = m ? m[1] : null;
    }
    return out;
  }
  return { get, pages };
}

function cleanBody(body) {
  return String(body || '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/- \[[ xX]\][^\n]*/g, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, 700);
}

function pathTopology(files) {
  const dirs = new Set();
  files.forEach((f) => {
    const parts = f.split('/');
    dirs.add(parts.length > 2 ? parts.slice(0, 2).join('/') + '/' : parts.length > 1 ? parts[0] + '/' : f);
  });
  return Array.from(dirs).slice(0, 12);
}

async function ingestOrg({ org, token, since, maxPrsPerRepo = 100, fetchImpl, sleep, synth = 'heuristic', apiKey, log = () => {} }) {
  const gh = makeClient({ token, fetchImpl, sleep });
  const sinceMs = Date.parse(since);
  const repos = (await gh.pages('/orgs/' + org + '/repos?type=all&per_page=100'))
    .filter((r) => !r.archived && !r.fork);
  const people = new Map();
  const artifacts = [];
  const repoMeta = {};
  const person = (u) => { if (u && u.login && u.type !== 'Bot') people.set(u.login, { id: u.login, handle: u.login }); return u && u.login && u.type !== 'Bot' ? u.login : null; };

  for (const repo of repos) {
    repoMeta[repo.name] = { private: !!repo.private };
    log('repo ' + repo.name);
    const prs = (await gh.pages('/repos/' + org + '/' + repo.name + '/pulls?state=closed&sort=updated&direction=desc&per_page=100', Math.ceil(maxPrsPerRepo / 100)))
      .filter((p) => p.merged_at && Date.parse(p.merged_at) >= sinceMs).slice(0, maxPrsPerRepo);

    for (const pr of prs) {
      const base = '/repos/' + org + '/' + repo.name + '/pulls/' + pr.number;
      const author = person(pr.user);
      const files = (await gh.pages(base + '/files?per_page=100', 1)).map((f) => f.filename);
      const paths = pathTopology(files);
      if (author) {
        artifacts.push({ id: repo.name + '#' + pr.number, type: 'pr', repo: repo.name, person: author, title: pr.title,
          summary: cleanBody(pr.body), paths, date: pr.merged_at, url: pr.html_url });
        const docFiles = files.filter((f) => DOC_PATH.test(f));
        if (docFiles.length) {
          artifacts.push({ id: repo.name + '#' + pr.number + ':doc', type: 'doc', repo: repo.name, person: author,
            title: 'Docs: ' + pr.title, summary: cleanBody(pr.body) + ' ' + docFiles.slice(0, 3).join(' '), paths: pathTopology(docFiles),
            date: pr.merged_at, url: pr.html_url });
        }
      }
      // Review threads: group by reviewer, keep only substantive text.
      const reviews = await gh.pages(base + '/reviews?per_page=100', 1);
      const inline = await gh.pages(base + '/comments?per_page=100', 1);
      const byReviewer = new Map();
      const add = (u, text, url) => {
        const login = person(u);
        const t = String(text || '').trim();
        if (!login || login === author || !t || TRIVIAL.test(t)) return;
        const cur = byReviewer.get(login) || { texts: [], url };
        cur.texts.push(t); byReviewer.set(login, cur);
      };
      reviews.forEach((r) => add(r.user, r.body, r.html_url));
      inline.forEach((c) => add(c.user, c.body, c.html_url));
      for (const [login, { texts, url }] of byReviewer) {
        const joined = texts.join(' ').replace(/\s+/g, ' ');
        if (joined.length < MIN_REVIEW_CHARS) continue;
        artifacts.push({ id: repo.name + '#' + pr.number + ':review:' + login, type: 'review', repo: repo.name, person: login,
          title: 'Review on: ' + pr.title, summary: joined.slice(0, 700), paths, date: pr.merged_at, url: url || pr.html_url });
      }
    }
  }

  for (const a of artifacts) {
    const s = synth === 'llm' ? await llmSynth(a, { apiKey, fetchImpl }) : heuristicSynth(a);
    a.capabilities = s.capabilities;
    if (s.context) a.context = s.context;
  }
  return { schema: 1, source: 'github', org, generated: new Date().toISOString(), repos: repoMeta,
    people: Array.from(people.values()), artifacts, optOut: [] };
}

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) if (argv[i].startsWith('--')) o[argv[i].slice(2)] = argv[++i];
  return o;
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  const token = process.env.GITHUB_TOKEN;
  if (!a.org || !token) { console.error('Usage: GITHUB_TOKEN=... node ingest/github.js --org ORG [--since YYYY-MM-DD] [--out graph.json] [--max-prs 100] [--synth heuristic|llm] [--optout file.json]'); process.exit(1); }
  const since = a.since || new Date(Date.now() - 365 * 86400000).toISOString().slice(0, 10);
  const graph = await ingestOrg({ org: a.org, token, since, maxPrsPerRepo: Number(a['max-prs'] || 100), synth: a.synth || 'heuristic',
    apiKey: process.env.ANTHROPIC_API_KEY, log: (m) => console.error(m) });
  if (a.optout) graph.optOut = JSON.parse(fs.readFileSync(a.optout, 'utf8'));
  fs.writeFileSync(a.out || 'graph.json', JSON.stringify(graph, null, 2));
  console.error('Wrote ' + graph.artifacts.length + ' artifacts for ' + graph.people.length + ' people.');
}

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
module.exports = { ingestOrg, makeClient, cleanBody, pathTopology };
