# Blocks

A collaborative workspace where everything is a block. Several people can type in the same paragraph at once, keep editing while offline, and ask questions that are answered from their own pages, with links back to the exact block each answer came from.

Built with TypeScript, React, Node.js and Postgres (with pgvector).

![Two people editing the same page](docs/screenshots/02-live-collaboration.png)

## What it does

- **Block editor.** Paragraphs, headings, to-dos, lists, quotes, callouts, code and dividers. Type `/` for the block menu or use Markdown shortcuts (`# `, `[] `, `- `, `> `). Drag blocks to reorder, Tab to nest, Enter to split a line.
- **Real-time collaboration.** Edits show up for everyone on the page in tens of milliseconds, along with who else is there and which block they are in. Two people typing in the same sentence never overwrite each other.
- **Offline editing.** Lose the connection and keep typing. Edits are saved in the browser and merged when you reconnect, even if someone else changed the same line meanwhile.
- **Sharing.** Share a page as view, edit or full access. Access passes down to every page inside it unless a closer share says otherwise. Viewers cannot edit, and the server enforces that on every change.
- **Search and Ask AI.** Search by words or by meaning across every page you can open (and none you can't). Ask a question and get an answer that cites the blocks it came from. Works with any OpenAI-compatible API, or fully offline with no key.

| Offline, with an unsynced edit | Answer with a citation |
| --- | --- |
| ![Offline](docs/screenshots/03-offline.png) | ![Ask AI](docs/screenshots/05-ask-ai.png) |

## How it works

```mermaid
flowchart LR
  subgraph Browser
    UI[React editor] --> SE[SyncEngine<br/>view = confirmed + queue]
    SE <--> LS[(localStorage<br/>offline queue + copy)]
  end
  SE <-- WebSocket --> HUB[Hub]
  subgraph Server [Node.js]
    HUB --> TX[Transactions<br/>group commit, page cache]
    TX --> PERM[Permissions]
    IDX[Index worker] --> EMB[Embeddings]
    API[REST API] --> SEARCH[Hybrid search + Ask]
  end
  TX --> PG[(Postgres<br/>blocks, transaction log)]
  IDX --> VEC[(pgvector + full-text)]
  SEARCH --> VEC
```

**Blocks.** Every page and every piece of content is a row in one `blocks` table. A block points down to its children through an ordered list of ids and up to its parent. This follows the model Notion describes in [The data model behind Notion's flexibility](https://www.notion.com/blog/data-model-behind-notion).

**Transactions.** Every change is a small batch of operations (`create`, `update`, `setType`, `move`, `delete`, `text`) with a unique id. The browser applies it instantly, queues it and sends it. The server checks permission, applies it with the **same TypeScript code** the browser ran (`packages/shared`), saves the changed blocks, logs the transaction and broadcasts it to everyone on the page in commit order. The id makes retries safe: a transaction sent twice is applied once.

**Text that merges.** Each block's text is a CRDT (a replicated growable array). Every character has an id made of the typing session and a Lamport clock, plus the id of the character it was typed after. Deletes leave tombstones. Any two copies that receive the same edits, in any order, end up with the same text. The design follows [How Notion handles concurrent editing with CRDTs](https://www.notion.com/blog/how-notion-handles-concurrent-editing-with-crdts). A property-based test throws 500 random mixes of concurrent edits at three replicas, delivered in shuffled order with duplicates, and checks that they always agree.

**Sync and offline.** The client keeps two copies of a page: what the server has confirmed, and its own queue of unconfirmed transactions. What you see is the confirmed copy with the queue replayed on top. When the server orders things differently, the view is rebuilt that way, so every screen converges. The queue and a recent copy of each page live in `localStorage`, so a refresh or a dropped connection loses nothing.

**Permissions.** A user's role on a page comes from walking up the page tree with a recursive SQL query; the closest share wins, with workspace membership as the fallback. Search applies the same rules, so results never include pages you can't open.

**Search and AI.** After a page has been quiet for a moment, the index worker splits it into passages (a heading starts a new one), and each passage gets an embedding in pgvector and a Postgres full-text vector. Each passage is stored with a hash of its text, and only new passages are embedded again. That is the same idea as the "page state" in [Two years of vector search at Notion](https://www.notion.com/blog/two-years-of-vector-search-at-notion). Search runs both kinds of lookup and merges them with reciprocal rank fusion. Ask AI sends the top passages to a language model with instructions to cite them; with no API key it quotes the best matching sentences instead.

## Performance

25 simulated users typing on one page at once, over real WebSockets: **448 edits per second, edits confirmed in 14 ms (p50) and 22 ms (p95), every client identical at the end and no characters lost.** The first version needed 2.3 s (p50) at that load; an in-memory page cache and group commit fixed it. Details and the search-quality evaluation are in [docs/benchmarks.md](docs/benchmarks.md).

## Tests

| Suite | What it covers | Count |
| --- | --- | --- |
| `packages/shared` | CRDT merging (including the 500-case random test), block operations, sync engine with offline queue, batching, rebasing | 18 |
| `packages/server` | Real Postgres: accounts, transactions, idempotent retries, 25 concurrent writers, permission inheritance, search access control, re-indexing only changed passages, WebSocket sync between clients, offline reconnect, viewers rejected | 21 |
| `packages/web/e2e` | Real Chrome with Playwright: two users co-editing, one going offline and merging, search, Ask AI, view-only access | 2 |

CI runs all of them, plus the load test, on every push.

## Run it

You need Node 20+ and Postgres 16 with pgvector (Docker gives you one).

```bash
git clone https://github.com/dhomejaronat-design/blocks-workspace.git
cd blocks-workspace
cp .env.example .env          # set JWT_SECRET; OPENAI_API_KEY is optional
docker compose up -d db       # Postgres + pgvector on port 5432
npm install
npm run dev                   # API on :4000, web app on http://localhost:5173
```

Open the app in two browser windows (one of them private) to see live collaboration. Turn off your network in dev tools to try offline mode.

Other commands:

```bash
npm test          # unit and integration tests (needs Postgres)
npm run build     # build the web app; `npm start` then serves everything on :4000
npm run e2e       # browser tests against a running server
npm run bench     # load test
npm run eval      # search quality
```

## Project layout

```
packages/
  shared/   CRDT, block operations, sync engine, protocol types (used by both sides)
  server/   Express + WebSocket server, Postgres schema, permissions, search and AI
  web/      React app (Vite) and Playwright tests
docs/       benchmarks and screenshots
```

## Limits and next steps

- **One server process per page.** Ordering is kept by a per-page queue inside one Node process plus a row lock in Postgres. Running several servers would need a shared channel for broadcasts (Postgres `LISTEN/NOTIFY` or Redis) and routing each page's traffic to one place.
- **Page titles are last-writer-wins**, not merged like block text.
- **Rich text formatting** (bold, links) is not stored yet. The CRDT has room for it: Notion stores formatting as annotations on character ranges.
- **Tombstones are never cleaned up.** A long-lived, heavily edited block keeps growing; compacting history that every client has seen would fix that.

## License

MIT
