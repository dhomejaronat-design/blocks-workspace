/**
 * Load test: many clients typing on one page at the same time, over real WebSockets.
 * Measures how fast edits are confirmed and reach the other people on the page, and
 * checks that every client and the database end up with exactly the same text.
 *
 *   npm run bench -- --clients 10 --chars 120
 */
import { randomUUID } from 'node:crypto';
import { cpus } from 'node:os';
import { TextCRDT } from '@blocks/shared';
import request from 'supertest';
import { LocalEmbedder } from '../src/ai/embed.js';
import { createPool } from '../src/db.js';
import { start } from '../src/index.js';
import { TestClient } from '../test/client.js';

const arg = (name: string, fallback: number) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? Number(process.argv[i + 1]) : fallback;
};
const CLIENTS = arg('clients', 10);
const CHARS = arg('chars', 120);
const TYPE_DELAY_MS = arg('delay', 25);
/** Group keystrokes typed within this window into one transaction (the browser uses 120 ms). */
const BATCH_MS = arg('batch', 50);

const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] ?? 0;
};
const fmt = (xs: number[]) => `p50 ${pct(xs, 50).toFixed(1)} ms · p95 ${pct(xs, 95).toFixed(1)} ms · p99 ${pct(xs, 99).toFixed(1)} ms`;

async function main() {
  const running = await start({ port: 0, db: createPool(), indexWorker: false, embedder: new LocalEmbedder() });
  const url = `ws://localhost:${running.port}/ws`;
  const email = `bench.${Date.now()}@example.com`;
  const reg = await request(running.server).post('/api/auth/register').send({ email, name: 'Bench', password: 'benchmark password' });
  const token = reg.body.token as string;
  const page = await request(running.server).post('/api/pages').set('Authorization', `Bearer ${token}`).send({ title: 'Benchmark' });
  const pageId = page.body.id as string;

  const clients = Array.from({ length: CLIENTS }, () => new TestClient(url, token, pageId, BATCH_MS));
  await Promise.all(clients.map((c) => c.connect()));

  // Scenario 1: everyone types in their own paragraph.
  const own = clients.map(() => randomUUID());
  clients[0]!.engine.commit(own.map((id) => ({ kind: 'create' as const, id, type: 'paragraph' as const, parentId: pageId })));
  await Promise.all(clients.map((c) => c.until(() => own.every((id) => c.engine.view.blocks.has(id)))));

  // Scenario 2: everyone types into the same paragraph at random spots.
  const shared = randomUUID();
  clients[0]!.engine.commit([{ kind: 'create', id: shared, type: 'paragraph', parentId: pageId }]);
  await Promise.all(clients.map((c) => c.until(() => c.engine.view.blocks.has(shared))));
  await Promise.all(clients.map((c) => c.settled()));
  for (const c of clients) {
    c.ackLatency.length = 0;
    c.sentAt.clear();
    c.remoteSeenAt.clear();
  }

  const alphabet = 'abcdefghijklmnopqrstuvwxyz ';
  const started = performance.now();
  await Promise.all(
    clients.map(async (c, i) => {
      for (let k = 0; k < CHARS; k++) {
        const ch = alphabet[(i * 7 + k) % alphabet.length] as string;
        c.setText(own[i] as string, c.text(own[i] as string) + ch);
        const cur = c.text(shared);
        const at = Math.floor(Math.random() * (cur.length + 1));
        c.setText(shared, cur.slice(0, at) + ch + cur.slice(at));
        await sleep(TYPE_DELAY_MS);
      }
    }),
  );
  await Promise.all(clients.map((c) => c.settled(60_000)));
  const elapsed = (performance.now() - started) / 1000;

  // Wait until every client has every transaction, then compare.
  for (const c of clients) c.engine.seal();
  await Promise.all(clients.map((c) => c.settled(60_000)));
  const totalTx = clients.reduce((n, c) => n + c.sentAt.size, 0);
  await Promise.all(clients.map((c) => c.until(() => c.remoteSeenAt.size + c.sentAt.size >= totalTx, 60_000)));

  const db = running.db;
  const { rows } = await db.query<{ id: string; text_state: never }>('SELECT id, text_state FROM blocks WHERE page_id = $1', [pageId]);
  const serverText = new Map(rows.map((r) => [r.id, TextCRDT.decode('check', r.text_state).toString()]));
  const allIds = [...own, shared];
  const converged = clients.every((c) => allIds.every((id) => c.text(id) === serverText.get(id)));
  const noLostChars = (serverText.get(shared) ?? '').length === CLIENTS * CHARS;

  // How long a transaction took to reach each other client.
  const fanout: number[] = [];
  for (const sender of clients)
    for (const [txId, sentAt] of sender.sentAt)
      for (const other of clients) {
        if (other === sender) continue;
        const seen = other.remoteSeenAt.get(txId);
        if (seen !== undefined) fanout.push(seen - sentAt);
      }
  const acks = clients.flatMap((c) => c.ackLatency);

  const lines = [
    `## Load test: ${CLIENTS} clients typing on one page`,
    '',
    `- Machine: ${cpus().length} CPU cores (${cpus()[0]?.model.trim()}), Node ${process.version}, Postgres on the same machine`,
    `- Each client typed ${CHARS} characters into its own paragraph and ${CHARS} into one shared paragraph, one keystroke every ${TYPE_DELAY_MS} ms`,
    `- Keystrokes within ${BATCH_MS} ms are grouped into one transaction (the browser uses 120 ms); ${(CLIENTS * CHARS * 2).toLocaleString()} keystrokes in total`,
    '',
    '| Metric | Result |',
    '| --- | --- |',
    `| Transactions applied | ${totalTx.toLocaleString()} in ${elapsed.toFixed(1)} s (${Math.round(totalTx / elapsed)} per second) |`,
    `| Time to confirm an edit (ack) | ${fmt(acks)} |`,
    `| Time for an edit to reach other clients | ${fmt(fanout)} |`,
    `| All ${CLIENTS} clients and the database identical | ${converged ? 'yes' : 'NO'} |`,
    `| Characters kept in the shared paragraph | ${(serverText.get(shared) ?? '').length.toLocaleString()} of ${(CLIENTS * CHARS).toLocaleString()} ${noLostChars ? '(none lost)' : '(LOST SOME)'} |`,
  ];
  console.log(lines.join('\n'));

  for (const c of clients) c.disconnect();
  await running.stop();
  if (!converged || !noLostChars) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
