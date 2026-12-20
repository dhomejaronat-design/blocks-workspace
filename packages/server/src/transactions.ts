import { roleAtLeast, type PageDoc, type Role, type Transaction } from '@blocks/shared';
import { HttpError, withTx, type Db } from './db.js';
import { roleForPage } from './permissions.js';
import { loadPage, saveBlocks } from './store.js';

export interface TxResult {
  version: number;
  duplicate: boolean;
  applied: number;
  skipped: number;
}

/**
 * Runs work for one page at a time, in arrival order. Together with the row lock in
 * Postgres this gives every page a single, agreed order of transactions, and broadcasts
 * happen inside the same turn so clients receive them in that order.
 */
class PageQueue {
  private tails = new Map<string, Promise<unknown>>();

  run<T>(pageId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(pageId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => undefined);
    this.tails.set(pageId, tail);
    void tail.then(() => {
      if (this.tails.get(pageId) === tail) this.tails.delete(pageId);
    });
    return next;
  }
}

export const pageQueue = new PageQueue();

/**
 * Pages kept in memory between edits, so a busy page isn't reloaded and decoded from
 * Postgres on every keystroke. An entry is used only when its version still matches the
 * page row's version (read under the row lock), so any change made elsewhere forces a reload.
 */
class DocCache {
  private entries = new Map<string, { doc: PageDoc; workspaceId: string }>();
  constructor(private readonly max = 500) {}

  get(pageId: string, version: number): { doc: PageDoc; workspaceId: string } | undefined {
    const hit = this.entries.get(pageId);
    if (!hit || hit.doc.version !== version) return undefined;
    this.entries.delete(pageId); // move to the back (most recently used)
    this.entries.set(pageId, hit);
    return hit;
  }

  set(pageId: string, doc: PageDoc, workspaceId: string): void {
    this.entries.delete(pageId);
    this.entries.set(pageId, { doc, workspaceId });
    if (this.entries.size > this.max) this.entries.delete(this.entries.keys().next().value as string);
  }

  delete(pageId: string): void {
    this.entries.delete(pageId);
  }
}

export const docCache = new DocCache();

interface Pending {
  db: Db;
  userId: string;
  tx: Transaction;
  afterCommit?: (result: TxResult) => void;
  resolve: (result: TxResult) => void;
  reject: (err: unknown) => void;
}

/** Most transactions committed together in one database transaction. */
const MAX_BATCH = 200;

/**
 * Group commit: while one batch of a page's transactions is being written, new ones
 * wait in line, and the next batch commits all of them together. Each transaction
 * still gets its own version number and its own ack, in order; a busy page just
 * makes fewer round trips to Postgres.
 */
class PageBatcher {
  private waiting = new Map<string, Pending[]>();

  submit(p: Omit<Pending, 'resolve' | 'reject'>): Promise<TxResult> {
    return new Promise((resolve, reject) => {
      const pageId = p.tx.pageId;
      const line = this.waiting.get(pageId);
      if (line) {
        line.push({ ...p, resolve, reject });
        return;
      }
      this.waiting.set(pageId, [{ ...p, resolve, reject }]);
      void this.drain(pageId);
    });
  }

  private async drain(pageId: string): Promise<void> {
    for (;;) {
      const line = this.waiting.get(pageId);
      if (!line || line.length === 0) {
        this.waiting.delete(pageId);
        return;
      }
      const batch = line.splice(0, MAX_BATCH);
      await pageQueue.run(pageId, () => commitBatch(pageId, batch));
    }
  }
}

const batcher = new PageBatcher();

/**
 * Apply a transaction from a user: check permission, lock the page, apply the ops with
 * the same code the browser runs, save the changed blocks, log the transaction and
 * queue the page for re-indexing. A transaction id seen before is acknowledged, not re-applied.
 * `afterCommit` runs in commit order (used to ack and broadcast).
 */
export function applyTransaction(
  db: Db,
  userId: string,
  tx: Transaction,
  afterCommit?: (result: TxResult) => void,
): Promise<TxResult> {
  return batcher.submit({ db, userId, tx, ...(afterCommit ? { afterCommit } : {}) });
}

async function commitBatch(pageId: string, batch: Pending[]): Promise<void> {
  const db = batch[0]!.db;
  const outcome = new Map<Pending, TxResult | Error>();
  let committed: { doc: PageDoc; workspaceId: string } | null = null;

  try {
    await withTx(db, async (client) => {
      const seen = await client.query<{ id: string; version: string; page_id: string }>(
        'SELECT id, version, page_id FROM transactions WHERE id = ANY($1::uuid[])',
        [batch.map((p) => p.tx.id)],
      );
      const before = new Map(seen.rows.map((r) => [r.id, r]));

      // Lock the page row: every writer to this page takes this lock first.
      const locked = await client.query<{ version: string }>(
        "SELECT version FROM blocks WHERE id = $1 AND type = 'page' AND alive FOR UPDATE",
        [pageId],
      );
      if (!locked.rows[0]) {
        for (const p of batch) outcome.set(p, new HttpError(404, 'Page not found'));
        return;
      }
      const roles = new Map<string, Role | null>();
      const roleOf = async (userId: string): Promise<Role | null> => {
        if (!roles.has(userId)) roles.set(userId, await roleForPage(client, userId, pageId));
        return roles.get(userId) ?? null;
      };

      const cached = docCache.get(pageId, Number(locked.rows[0].version));
      const { doc, workspaceId } = cached ?? (await loadPage(client, pageId));
      docCache.delete(pageId); // put back only after a successful commit

      const changed = new Set<string>();
      const log: { id: string; page_id: string; user_id: string; version: number; ops: unknown }[] = [];
      const inBatch = new Map<string, TxResult>();
      let version = doc.version;

      for (const p of batch) {
        const old = before.get(p.tx.id);
        if (old) {
          outcome.set(
            p,
            old.page_id !== pageId
              ? new HttpError(409, 'Transaction id already used')
              : { version: Number(old.version), duplicate: true, applied: 0, skipped: 0 },
          );
          continue;
        }
        const again = inBatch.get(p.tx.id);
        if (again) {
          outcome.set(p, { ...again, duplicate: true, applied: 0, skipped: 0 });
          continue;
        }
        const role = await roleOf(p.userId);
        if (!role) {
          outcome.set(p, new HttpError(404, 'Page not found'));
          continue;
        }
        if (!roleAtLeast(role, 'editor')) {
          outcome.set(p, new HttpError(403, 'You can view this page but not edit it'));
          continue;
        }
        const r = doc.apply(p.tx.ops);
        for (const id of r.changed) changed.add(id);
        version++;
        log.push({ id: p.tx.id, page_id: pageId, user_id: p.userId, version, ops: p.tx.ops });
        const result: TxResult = { version, duplicate: false, applied: r.applied, skipped: r.skipped };
        inBatch.set(p.tx.id, result);
        outcome.set(p, result);
      }

      if (log.length) {
        await saveBlocks(client, doc, workspaceId, changed, batch[0]!.userId);
        await client.query('UPDATE blocks SET version = $2, updated_at = now() WHERE id = $1', [pageId, version]);
        await client.query(
          `INSERT INTO transactions (id, page_id, user_id, version, ops)
           SELECT x.id, x.page_id, x.user_id, x.version, x.ops
             FROM jsonb_to_recordset($1::jsonb) AS x(id uuid, page_id uuid, user_id uuid, version bigint, ops jsonb)`,
          [JSON.stringify(log)],
        );
        await client.query(
          'INSERT INTO index_queue (page_id) VALUES ($1) ON CONFLICT (page_id) DO UPDATE SET queued_at = now()',
          [pageId],
        );
      }
      doc.version = version;
      committed = { doc, workspaceId };
    });
  } catch (err) {
    // The whole batch rolled back: nothing in it was applied.
    docCache.delete(pageId);
    committed = null;
    for (const p of batch) outcome.set(p, err instanceof Error ? err : new Error(String(err)));
  }

  if (committed) {
    const c = committed as { doc: PageDoc; workspaceId: string };
    docCache.set(pageId, c.doc, c.workspaceId);
  }
  for (const p of batch) {
    const r = outcome.get(p);
    if (!r || r instanceof Error) p.reject(r ?? new Error('Transaction was not processed'));
    else {
      p.afterCommit?.(r);
      p.resolve(r);
    }
  }
}
