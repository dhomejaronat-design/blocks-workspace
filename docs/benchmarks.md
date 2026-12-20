# Benchmarks

All numbers come from `npm run bench` and `npm run eval` on a 2-core cloud VM, with Postgres and every simulated client on the same machine. A real deployment with clients on other machines would have more network delay but much less CPU contention.

## Many people typing on one page

`npm run bench -- --clients 25 --chars 120`

Each simulated client connects over a real WebSocket, uses the same sync engine as the browser, and types 120 characters into its own paragraph plus 120 characters at random spots in one shared paragraph, one keystroke every 25 ms. At the end the script checks that every client and the database hold exactly the same text.

| Metric | Result |
| --- | --- |
| Transactions applied | 1,397 in 3.1 s (448 per second) |
| Time to confirm an edit (ack) | p50 13.8 ms, p95 22.1 ms, p99 26.2 ms |
| Time for an edit to reach the other 24 clients | p50 14.0 ms, p95 23.7 ms, p99 27.8 ms |
| All 25 clients and the database identical | yes |
| Characters kept in the shared paragraph | 3,000 of 3,000 (none lost) |

### What changed to get here

The first version reloaded the whole page from Postgres and decoded every block for each edit, then committed each edit on its own. One busy page saturated the server:

| Version (25 clients) | Edits per second | Ack p50 | Ack p95 |
| --- | --- | --- | --- |
| 1. Reload page, one commit per edit | 155 | 2,293 ms | 5,747 ms |
| 2. + In-memory page cache checked against the row version | 226 | 1,221 ms | 3,209 ms |
| 3. + Group commit (queued edits share one Postgres transaction) | 448 | 14 ms | 22 ms |

At 50 clients, version 2 had a median ack of 8.2 s and version 3 had 95 ms. Every run, before and after, ended with all clients identical and no characters lost.

**Page cache.** The server keeps recently edited pages in memory. Before using a cached page it reads the page row's version number under a row lock; if anything else changed the page (a sub-page was added, the page was archived), the versions differ and the page is reloaded.

**Group commit.** While one batch of a page's edits is being written, new edits wait. The next batch writes all of them in one database transaction: one lock, one write of the changed blocks, one insert into the transaction log. Each edit still gets its own version number and its own ack, in order.

## Search quality

`npm run eval`: 10 team pages (onboarding, runbook, roadmap, policies...) and 24 questions with a known answer page. About half the questions use different words than the page.

| Search | Recall@1 | Recall@3 | MRR |
| --- | --- | --- | --- |
| Keyword (Postgres full-text) | 96% | 100% | 0.98 |
| Vector (offline hashed embeddings) | 58% | 96% | 0.76 |
| Hybrid (reciprocal rank fusion) | 96% | 96% | 0.97 |

The offline embeddings hash words, so they can't match meaning the way a trained model does; they exist so the project runs and tests with no API key. Set `OPENAI_API_KEY` and run `npm run eval` again to measure real embeddings.

## Search index: only re-embed what changed

Each passage is stored with a hash of its text. When a page is edited, only passages whose hash is new are sent to the embedding model. In the test suite, editing one paragraph of a four-section page re-embeds 1 passage and reuses 3.
