<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/insite-lockup-dark.svg">
  <img alt="inSite" src="assets/insite-lockup-light.svg" height="64">
</picture>

# inSite

**Find who has done it before, with receipts.**

Internal talent tools fail because they depend on profiles people fill in once and never update. inSite builds an *execution graph* instead: it reads what engineers actually shipped, reviewed and documented, and answers questions like "who here has done a zero-downtime auth migration?" with ranked people and links to the work.

**Try it:** open `index.html` (double-click, no build, no server). The demo uses a fully synthetic org.

## What is built, and what is not

| Piece | Status |
| --- | --- |
| Ranking core (`src/core.js`): BM25 text match, synonym expansion, time decay, type weights, evidence labels | Built, tested |
| ACL filtering and opt-out applied before scoring | Built, tested |
| Guardrails: loader rejects LOC, commit counts, ratings, review outcomes; no "rank everyone" function exists | Built, tested |
| GitHub ingest CLI (`ingest/github.js`): merged PRs, file paths, substantive review threads, docs/RFC authorship | Built, tested against mocked GitHub responses. **Not yet run against a live org.** |
| Capability synthesis: offline heuristic labels, plus optional LLM labels via the Anthropic API | Heuristic tested. LLM path tested with mocked responses only. |
| Demo UI with "viewing as" ACL switch | Built |
| Embeddings and a vector store | **Not built.** The demo uses BM25 plus a small synonym table as a stand-in. |
| GitLab, Jira, Linear connectors | **Not built.** |
| Server that checks the viewer's real GitHub permissions per query | **Not built.** See "Honest limits". |

## How a rank is built

1. Tokenize the question and expand it with a few synonyms (synonyms count for 30% of a typed term).
2. Score each visible artifact with BM25 over title, description, capability labels and path topology.
3. Multiply by the share of your typed terms the artifact actually matches (squared), so one lucky word does not win.
4. Weight by type: docs 1.4, substantive reviews 1.25, merged PRs 1.0.
5. Apply recency decay with a half-life you choose (default 12 months, floor of 10%).
6. Combine each person's top five artifacts with diminishing weights (1, .7, .5, .35, .25).
7. Label the result: **strong** (3+ artifacts across 2+ kinds), **moderate** (2), **thin** (1).

Every result shows the artifacts behind it. If you cannot click through to the work, do not trust the rank.

## Run it on your own org

```bash
export GITHUB_TOKEN=...      # fine-grained, read-only: Contents, Pull requests, Metadata
node ingest/github.js --org your-org --since 2025-06-01 --out graph.json
npm start                    # then use "Load your own graph.json" in the page
```

Options: `--max-prs 100` per repo, `--synth llm` (needs `ANTHROPIC_API_KEY`; artifact text is sent to the API), `--optout optout.json` (a JSON array of handles). Cost: about three API calls per merged PR, so a large org needs a rate-limit-aware schedule.

`graph.json` is in `.gitignore`. It contains people and work summaries. Do not commit it, and do not host it publicly.

## Design rules that are enforced in code

- **Query-scoped only.** There is no leaderboard, no per-person profile page, no export of "top engineers".
- **No volume or outcome data.** `validateGraph` throws on LOC, commits, additions, deletions, ratings, approvals, velocity, performance or salary fields.
- **Opt-out first.** Opted-out people are removed before scoring, so they cannot appear for any query.
- **ACL before scoring.** Artifacts from repos the viewer cannot read never enter the index for that query.
- **Untrusted text stays text.** The UI renders with `textContent` only and links only `https://` URLs. PR descriptions sent to an LLM are quoted as data and the reply is clamped to a fixed label vocabulary.

## Honest limits

- **The static demo cannot enforce access.** The whole graph sits in the browser, so anyone with the file sees everything. Real ACL inheritance needs a server that checks the caller's GitHub permissions per repo on every query. That is the main thing to build next.
- **Review depth is a proxy, not proof.** Long review comments correlate with mentorship and architectural authority, and also with verbosity and with who gets assigned reviews. Treat reviews as a lead to verify.
- **Bias risks.** People who write long PR descriptions, work in public repos, or sit in review-heavy teams will rank higher. Quiet builders and people on private or non-GitHub work are under-counted. Run it on a sample, read the top results for known people, and check who never shows up.
- **A tool like this can become surveillance.** The guardrails above reduce that, but policy matters more than code: publish what is read, let people opt out, and never feed results into performance or compensation decisions.
- **Recency can hide old depth.** The 10% floor keeps long-ago architects visible, but tune the half-life for your org.

## Development

```bash
npm test          # 18 tests, no dependencies, Node 18+
npm run demo      # regenerate the synthetic demo graph
```

Layout: `src/core.js` (shared by browser and Node), `src/synth.js`, `ingest/github.js`, `scripts/make-demo.js`, `index.html`, `data/`, `tests/`.

## Hosting the demo

The workflow runs tests and publishes `index.html`, `src/` and `data/demo-graph.js` to GitHub Pages on every push to `main`. In **Settings, Pages**, set **Source** to **GitHub Actions**.

## License

MIT. See [LICENSE](LICENSE).
