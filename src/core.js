/*
 * inSite core: ranking over an execution graph. No dependencies.
 * Runs in the browser (window.InSite) and in Node (require).
 *
 * Design rules baked into the code, not just the docs:
 *  1. Evidence-first: every ranked person carries the artifacts that justify the rank.
 *  2. Query-scoped: there is no "rank everyone" function. Nothing is scored without a query.
 *  3. No vanity metrics: validateGraph() rejects LOC, commit counts, ratings, review outcomes.
 *  4. ACL at query time: artifacts from repos the viewer cannot read never enter scoring.
 *  5. Opt-out is honored before scoring, so opted-out people cannot surface at all.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.InSite = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var STOP = new Set(('a an and are as at be but by can for from has have how i in is it of on or our that the ' +
    'their there this to was we were what when where which who with would you anyone someone person people ' +
    'engineer engineers team need needs find dealt deal done doing before experience experienced worked work').split(' '));

  // Small, readable synonym groups. Expansion terms count for less than what the user typed.
  var SYNONYMS = [
    ['auth', 'authentication', 'authorization', 'oauth', 'oidc', 'sso', 'login', 'session', 'token'],
    ['migration', 'migrate', 'cutover', 'backfill', 'rollout'],
    ['downtime', 'zero-downtime', 'online', 'dual-write', 'dualwrite', 'shadow'],
    ['telemetry', 'metrics', 'observability', 'tracing', 'otel', 'opentelemetry'],
    ['hardware', 'firmware', 'device', 'iot', 'mqtt', 'embedded', 'edge'],
    ['cloud', 'aws', 'gcp', 'azure', 'kinesis', 'kubernetes', 'k8s'],
    ['incident', 'outage', 'hotfix', 'sev1', 'postmortem', 'rollback'],
    ['database', 'postgres', 'postgresql', 'sql', 'shard', 'sharding', 'replica'],
    ['performance', 'latency', 'throughput', 'slow', 'speed'],
    ['search', 'ranking', 'relevance', 'vector', 'embedding', 'index'],
    ['mobile', 'ios', 'android', 'offline', 'sync'],
    ['security', 'secrets', 'vault', 'rotation', 'encryption', 'kms'],
    ['pipeline', 'etl', 'airflow', 'batch', 'ingestion'],
    ['ci', 'build', 'cache', 'monorepo', 'bazel']
  ];

  var FORBIDDEN_KEYS = ['loc', 'lines', 'additions', 'deletions', 'commits', 'commit_count', 'commitcount',
    'rating', 'score', 'performance_review', 'review_outcome', 'approved', 'velocity', 'salary', 'level'];

  var TYPE_WEIGHT = { doc: 1.4, review: 1.25, pr: 1.0 };
  var POSITION_WEIGHTS = [1, 0.7, 0.5, 0.35, 0.25];
  var DAY = 86400000;

  function stem(t) {
    if (t.length > 5 && /ing$/.test(t)) return t.slice(0, -3);
    if (t.length > 4 && /ed$/.test(t)) return t.slice(0, -2);
    if (t.length > 4 && /es$/.test(t)) return t.slice(0, -2);
    if (t.length > 3 && /s$/.test(t) && !/ss$/.test(t)) return t.slice(0, -1);
    return t;
  }

  function tokenize(text) {
    return String(text == null ? '' : text).toLowerCase()
      .replace(/[^a-z0-9+#]+/g, ' ').split(' ')
      .filter(function (t) { return t && !STOP.has(t); }).map(stem);
  }

  var SYN_INDEX = (function () {
    var m = {};
    SYNONYMS.forEach(function (group) {
      var stems = group.map(function (g) { return tokenize(g).join(' '); });
      stems.forEach(function (s) {
        s.split(' ').forEach(function (tok) { (m[tok] = m[tok] || new Set()); stems.forEach(function (o) { o.split(' ').forEach(function (ot) { if (ot !== tok) m[tok].add(ot); }); }); });
      });
    });
    return m;
  })();

  function expandQuery(query) {
    var base = tokenize(query), weights = {};
    base.forEach(function (t) { weights[t] = 1; });
    base.forEach(function (t) {
      (SYN_INDEX[t] ? Array.from(SYN_INDEX[t]) : []).forEach(function (s) { if (!(s in weights)) weights[s] = 0.3; });
    });
    return { terms: base, weights: weights };
  }

  function validateGraph(g) {
    if (!g || typeof g !== 'object') throw new Error('graph must be an object');
    if (!Array.isArray(g.artifacts)) throw new Error('graph.artifacts must be an array');
    if (!Array.isArray(g.people)) throw new Error('graph.people must be an array');
    var ids = new Set(g.people.map(function (p) { return p.id; }));
    g.artifacts.forEach(function (a, i) {
      Object.keys(a).forEach(function (k) {
        if (FORBIDDEN_KEYS.indexOf(k.toLowerCase()) !== -1) {
          throw new Error('artifact ' + (a.id || i) + ' has forbidden field "' + k + '". inSite does not accept volume, rating or performance data.');
        }
      });
      if (!a.id || !a.person || !a.repo || !a.type || !a.date) throw new Error('artifact ' + (a.id || i) + ' is missing id, person, repo, type or date');
      if (!TYPE_WEIGHT[a.type]) throw new Error('artifact ' + a.id + ' has unknown type "' + a.type + '"');
      if (!ids.has(a.person)) throw new Error('artifact ' + a.id + ' references unknown person "' + a.person + '"');
      if (isNaN(Date.parse(a.date))) throw new Error('artifact ' + a.id + ' has an invalid date');
    });
    return g;
  }

  function docText(a) {
    var caps = (a.capabilities || []).join(' ');
    var paths = (a.paths || []).join(' ');
    return [a.title, a.title, a.summary, caps, caps, caps, a.context || '', paths].join(' ');
  }

  // Build a BM25 index over the artifacts the viewer is allowed to see.
  function buildIndex(artifacts) {
    var docs = artifacts.map(function (a) {
      var toks = tokenize(docText(a)), tf = {};
      toks.forEach(function (t) { tf[t] = (tf[t] || 0) + 1; });
      return { a: a, tf: tf, len: toks.length };
    });
    var df = {}, total = 0;
    docs.forEach(function (d) { total += d.len; Object.keys(d.tf).forEach(function (t) { df[t] = (df[t] || 0) + 1; }); });
    return { docs: docs, df: df, n: docs.length, avgdl: docs.length ? total / docs.length : 1 };
  }

  function bm25(idx, d, weights) {
    var k1 = 1.2, b = 0.75, s = 0, matched = [];
    Object.keys(weights).forEach(function (t) {
      var f = d.tf[t]; if (!f) return;
      var n = idx.df[t] || 0;
      var idf = Math.log(1 + (idx.n - n + 0.5) / (n + 0.5));
      var norm = (f * (k1 + 1)) / (f + k1 * (1 - b + b * (d.len / idx.avgdl)));
      s += weights[t] * idf * norm;
      matched.push(t);
    });
    return { score: s, matched: matched };
  }

  function decay(dateStr, now, halfLifeDays) {
    var age = Math.max(0, (now - Date.parse(dateStr)) / DAY);
    return Math.max(0.1, Math.pow(0.5, age / halfLifeDays));
  }

  function canRead(viewer, repo) {
    return !viewer || viewer.repos == null || viewer.repos.indexOf(repo) !== -1;
  }

  /*
   * rank(graph, query, opts)
   *   opts.viewer       { repos: null | string[] }  repos the viewer can read; null = all
   *   opts.now          ms epoch (default Date.now())
   *   opts.halfLifeDays default 365
   *   opts.limit        default 8
   */
  function rank(graph, query, opts) {
    opts = opts || {};
    var q = expandQuery(query);
    if (!q.terms.length) return { query: query, terms: [], results: [] };
    var now = opts.now || Date.now();
    var half = opts.halfLifeDays || 365;
    var optOut = new Set((graph.optOut || []).map(String));
    var peopleById = {};
    graph.people.forEach(function (p) { peopleById[p.id] = p; });

    var visible = graph.artifacts.filter(function (a) {
      if (!canRead(opts.viewer, a.repo)) return false;
      var p = peopleById[a.person];
      return p && !optOut.has(p.id) && !optOut.has(p.handle);
    });

    var idx = buildIndex(visible);
    var byPerson = {};
    idx.docs.forEach(function (d) {
      var r = bm25(idx, d, q.weights);
      if (r.score <= 0) return;
      var hit = q.terms.filter(function (t, i) { return q.terms.indexOf(t) === i && d.tf[t]; }).length;
      var uniq = q.terms.filter(function (t, i) { return q.terms.indexOf(t) === i; }).length;
      var coverage = hit / uniq;
      var s = r.score * Math.pow(coverage, 2) * TYPE_WEIGHT[d.a.type] * decay(d.a.date, now, half);
      if (s <= 0) return;
      (byPerson[d.a.person] = byPerson[d.a.person] || []).push({ artifact: d.a, score: s, matched: r.matched });
    });

    var results = Object.keys(byPerson).map(function (pid) {
      var ev = byPerson[pid].sort(function (x, y) { return y.score - x.score; });
      var score = 0;
      ev.slice(0, POSITION_WEIGHTS.length).forEach(function (e, i) { score += e.score * POSITION_WEIGHTS[i]; });
      var caps = {};
      ev.slice(0, 5).forEach(function (e) { (e.artifact.capabilities || []).forEach(function (c) { caps[c] = (caps[c] || 0) + e.score; }); });
      var repos = new Set(ev.slice(0, 5).map(function (e) { return e.artifact.repo; }));
      var kinds = new Set(ev.slice(0, 5).map(function (e) { return e.artifact.type; }));
      return {
        person: peopleById[pid], score: score, evidence: ev.slice(0, 4),
        evidenceCount: ev.length,
        capabilities: Object.keys(caps).sort(function (a, b) { return caps[b] - caps[a]; }).slice(0, 5),
        repos: Array.from(repos), kinds: Array.from(kinds),
        confidence: ev.length >= 3 && kinds.size >= 2 ? 'strong' : ev.length >= 2 ? 'moderate' : 'thin'
      };
    }).sort(function (a, b) { return b.score - a.score; });

    var top = results.length ? results[0].score : 1;
    results.forEach(function (r) { r.relative = Math.round((r.score / top) * 100); });
    return { query: query, terms: q.terms, expanded: Object.keys(q.weights).filter(function (t) { return q.weights[t] < 1; }),
      results: results.slice(0, opts.limit || 8) };
  }

  return { tokenize: tokenize, expandQuery: expandQuery, validateGraph: validateGraph, rank: rank,
    FORBIDDEN_KEYS: FORBIDDEN_KEYS, TYPE_WEIGHT: TYPE_WEIGHT };
});
