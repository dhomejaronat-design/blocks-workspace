import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { PageDoc, type Op, type Transaction } from '../src/blocks.js';
import { SyncEngine } from '../src/sync.js';

const PAGE = randomUUID();

/** A tiny in-memory stand-in for the real server: same apply code, same ordering rules. */
class FakeServer {
  doc = PageDoc.fromSnapshot(
    {
      pageId: PAGE,
      version: 0,
      blocks: [{ id: PAGE, type: 'page', parentId: null, pageId: PAGE, content: [], properties: { title: 'Notes' }, text: [], alive: true }],
    },
    'server',
  );
  applied = new Set<string>();
  clients: { engine: SyncEngine; online: boolean }[] = [];
  inbox: { from: SyncEngine; tx: Transaction }[] = [];

  connect(): SyncEngine {
    const client = { engine: null as unknown as SyncEngine, online: true };
    client.engine = new SyncEngine({
      pageId: PAGE,
      session: randomUUID().slice(0, 8),
      send: (tx) => {
        if (!client.online) return false;
        this.inbox.push({ from: client.engine, tx });
        return true;
      },
    });
    this.clients.push(client);
    client.engine.load(this.doc.toSnapshot());
    return client.engine;
  }

  setOnline(engine: SyncEngine, online: boolean): void {
    const client = this.clients.find((c) => c.engine === engine);
    if (!client) return;
    client.online = online;
    if (!online) engine.disconnected();
    else engine.load(this.doc.toSnapshot());
  }

  /** Interleave clients' transactions (each client's own order is kept, like one socket). */
  process(seed = 0): void {
    const perClient = new Map<SyncEngine, Transaction[]>();
    for (const m of this.inbox.splice(0)) perClient.set(m.from, [...(perClient.get(m.from) ?? []), m.tx]);
    const queues = [...perClient.entries()];
    let i = seed;
    while (queues.some(([, q]) => q.length)) {
      const [from, q] = queues[i++ % queues.length] as [SyncEngine, Transaction[]];
      const tx = q.shift();
      if (!tx) continue;
      const duplicate = this.applied.has(tx.id);
      if (!duplicate) {
        this.doc.apply(tx.ops);
        this.doc.version++;
        this.applied.add(tx.id);
      }
      for (const c of this.clients) {
        if (!c.online) continue;
        if (c.engine === from) c.engine.ack(tx.id, this.doc.version);
        else if (!duplicate) c.engine.remote(tx, this.doc.version);
      }
    }
  }
}

const textOf = (engine: SyncEngine, id: string): string => engine.view.blocks.get(id)?.text.toString() ?? '';
const create = (parentId: string, afterId?: string | null): Op & { id: string } => ({
  kind: 'create',
  id: randomUUID(),
  type: 'paragraph',
  parentId,
  ...(afterId !== undefined ? { afterId } : {}),
});

describe('SyncEngine', () => {
  it('shows local edits instantly, before the server answers', () => {
    const server = new FakeServer();
    const a = server.connect();
    const op = create(PAGE);
    a.commit([op]);
    a.setText(op.id, 'draft');
    expect(textOf(a, op.id)).toBe('draft');
    expect(a.pendingCount).toBe(2);
    server.process();
    expect(a.pendingCount).toBe(0);
    expect(server.doc.blocks.get(op.id)?.text.toString()).toBe('draft');
  });

  it('two people editing the same paragraph end up with the same text', () => {
    const server = new FakeServer();
    const a = server.connect();
    const b = server.connect();
    const op = create(PAGE);
    a.commit([op]);
    a.setText(op.id, 'Build things');
    server.process();

    a.setText(op.id, 'Build cool things');
    b.setText(op.id, 'Build things quickly');
    server.process(3);

    expect(textOf(a, op.id)).toBe('Build cool things quickly');
    expect(textOf(b, op.id)).toBe(textOf(a, op.id));
  });

  it('rebases queued structure changes onto the server order', () => {
    const server = new FakeServer();
    const a = server.connect();
    const b = server.connect();
    const first = create(PAGE);
    a.commit([first]);
    server.process();

    // Both add a block right after `first` at the same time.
    const fromA = create(PAGE, first.id);
    const fromB = create(PAGE, first.id);
    a.commit([fromA]);
    b.commit([fromB]);
    server.process(1);

    const order = (e: SyncEngine) => e.view.children(PAGE).map((x) => x.id);
    expect(order(a)).toEqual(order(b));
    expect(order(a)).toEqual(server.doc.children(PAGE).map((x) => x.id));
    expect(order(a)).toHaveLength(3);
  });

  it('keeps offline work and merges it after reconnecting', () => {
    const server = new FakeServer();
    const a = server.connect();
    const b = server.connect();
    const para = create(PAGE);
    a.commit([para]);
    a.setText(para.id, 'shared notes');
    server.process();

    server.setOnline(b, false);
    b.setText(para.id, 'shared notes (edited offline)');
    const offlineBlock = create(PAGE, para.id);
    b.commit([offlineBlock]);
    a.setText(para.id, 'Team shared notes');
    server.process();
    expect(b.pendingCount).toBe(2);

    server.setOnline(b, true); // reloads the server copy and resends the queue
    server.process();

    expect(b.pendingCount).toBe(0);
    expect(textOf(a, para.id)).toBe('Team shared notes (edited offline)');
    expect(textOf(b, para.id)).toBe(textOf(a, para.id));
    expect(a.view.blocks.has(offlineBlock.id)).toBe(true);
  });

  it('a transaction sent twice is applied once', () => {
    const server = new FakeServer();
    const a = server.connect();
    const para = create(PAGE);
    const tx = a.commit([para]) as Transaction;
    server.inbox.push({ from: a, tx }); // the same transaction arrives again after a retry
    server.process();
    expect(server.applied.size).toBe(1);
    expect(server.doc.children(PAGE)).toHaveLength(1);
  });

  it('skips ops whose block was deleted by someone else instead of failing', () => {
    const server = new FakeServer();
    const a = server.connect();
    const b = server.connect();
    const para = create(PAGE);
    a.commit([para]);
    server.process();

    a.commit([{ kind: 'delete', id: para.id }]);
    b.commit([{ kind: 'update', id: para.id, properties: { checked: true } }]);
    server.process();
    expect(a.view.children(PAGE)).toHaveLength(0);
    expect(b.view.children(PAGE)).toHaveLength(0);
  });
});

describe('PageDoc', () => {
  it('refuses moves that would put a block inside itself', () => {
    const doc = PageDoc.fromSnapshot(
      { pageId: PAGE, version: 0, blocks: [{ id: PAGE, type: 'page', parentId: null, pageId: PAGE, content: [], properties: {}, text: [], alive: true }] },
      's',
    );
    const outer = create(PAGE);
    const inner = create(outer.id);
    doc.apply([outer, inner]);
    const res = doc.apply([{ kind: 'move', id: outer.id, parentId: inner.id }]);
    expect(res.skipped).toBe(1);
    expect(doc.blocks.get(outer.id)?.parentId).toBe(PAGE);
  });

  it('lists page text in reading order, nested blocks included', () => {
    const doc = PageDoc.fromSnapshot(
      { pageId: PAGE, version: 0, blocks: [{ id: PAGE, type: 'page', parentId: null, pageId: PAGE, content: [], properties: {}, text: [], alive: true }] },
      's',
    );
    const a = create(PAGE);
    const b = create(PAGE, a.id);
    const nested = create(a.id);
    doc.apply([a, b, nested]);
    doc.apply([
      { kind: 'text', id: a.id, ops: [{ t: 'ins', id: { s: 's', c: 1 }, origin: null, text: 'first' }] },
      { kind: 'text', id: nested.id, ops: [{ t: 'ins', id: { s: 's', c: 1 }, origin: null, text: 'nested' }] },
      { kind: 'text', id: b.id, ops: [{ t: 'ins', id: { s: 's', c: 1 }, origin: null, text: 'second' }] },
    ]);
    expect(doc.plainText()).toBe('first\nnested\nsecond');
  });
});

describe('SyncEngine batching', () => {
  it('groups fast typing into one transaction but shows every keystroke', async () => {
    const sent: Transaction[] = [];
    const engine = new SyncEngine({ pageId: PAGE, session: 'typist', batchMs: 30, send: (tx) => (sent.push(tx), true) });
    engine.load({
      pageId: PAGE,
      version: 0,
      blocks: [{ id: PAGE, type: 'page', parentId: null, pageId: PAGE, content: [], properties: {}, text: [], alive: true }],
    });
    const p = create(PAGE);
    engine.commit([p]);
    for (const word of ['h', 'he', 'hel', 'hell', 'hello']) {
      engine.setText(p.id, word);
      expect(textOf(engine, p.id)).toBe(word);
    }
    expect(sent).toHaveLength(0);
    await new Promise((ok) => setTimeout(ok, 50));
    expect(sent).toHaveLength(1);
    expect(sent[0]?.ops).toHaveLength(6);
  });
});
