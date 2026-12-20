import { createHash } from 'node:crypto';
import type { PageDoc } from '@blocks/shared';
import { config } from '../config.js';
import type { Db } from '../db.js';
import { loadPage } from '../store.js';
import { toVector, type Embedder } from './embed.js';

export interface Chunk {
  content: string;
  blockIds: string[];
}

const CHUNK_CHARS = 700;

/**
 * Split a page into passages for search. A heading starts a new passage, and every
 * passage begins with the page title (and its heading) so it makes sense on its own.
 */
export function chunkPage(doc: PageDoc): Chunk[] {
  const title = String(doc.page?.properties.title ?? 'Untitled');
  const chunks: Chunk[] = [];
  let heading = '';
  let lines: string[] = [];
  let ids: string[] = [];
  let size = 0;

  const flush = (): void => {
    if (lines.length === 0) return;
    const prefix = heading ? `${title} > ${heading}` : title;
    chunks.push({ content: `${prefix}\n${lines.join('\n')}`, blockIds: ids });
    lines = [];
    ids = [];
    size = 0;
  };

  const walk = (parentId: string): void => {
    for (const block of doc.children(parentId)) {
      if (block.type === 'page') continue;
      const text = block.text.toString().trim();
      if (block.type.startsWith('heading')) {
        flush();
        heading = text;
      } else if (text) {
        if (size + text.length > CHUNK_CHARS) flush();
        lines.push(block.type === 'todo' ? `[${block.properties.checked ? 'x' : ' '}] ${text}` : text);
        ids.push(block.id);
        size += text.length;
      }
      walk(block.id);
    }
  };
  walk(doc.pageId);
  flush();
  if (chunks.length === 0) chunks.push({ content: title, blockIds: [] });
  return chunks;
}

export interface IndexStats {
  embedded: number;
  reused: number;
  removed: number;
}

/**
 * Re-index one page. Each passage is identified by a hash of its text, and only new
 * passages are sent to the embedding model; unchanged ones keep their vectors.
 * (Notion's vector search post describes the same idea: don't re-embed unchanged text.)
 */
export async function indexPage(db: Db, embedder: Embedder, pageId: string): Promise<IndexStats> {
  let loaded;
  try {
    loaded = await loadPage(db, pageId);
  } catch {
    await db.query('DELETE FROM page_chunks WHERE page_id = $1', [pageId]);
    return { embedded: 0, reused: 0, removed: 0 };
  }
  const chunks = chunkPage(loaded.doc).map((c, i) => ({
    ...c,
    index: i,
    hash: createHash('sha256').update(`${embedder.name}\n${c.content}`).digest('hex'),
  }));

  const existing = await db.query<{ id: string; content_hash: string }>(
    'SELECT id, content_hash FROM page_chunks WHERE page_id = $1',
    [pageId],
  );
  const byHash = new Map(existing.rows.map((r) => [r.content_hash, r.id]));
  const fresh = chunks.filter((c) => !byHash.has(c.hash));
  const vectors = fresh.length ? await embedder.embed(fresh.map((c) => c.content)) : [];

  const keep = new Set(chunks.map((c) => c.hash));
  const stale = existing.rows.filter((r) => !keep.has(r.content_hash)).map((r) => r.id);

  const client = await db.connect();
  try {
    await client.query('BEGIN');
    if (stale.length) await client.query('DELETE FROM page_chunks WHERE id = ANY($1::bigint[])', [stale]);
    for (const c of chunks) {
      const id = byHash.get(c.hash);
      if (id) {
        await client.query('UPDATE page_chunks SET chunk_index = $2, block_ids = $3 WHERE id = $1', [id, c.index, c.blockIds]);
      } else {
        const vector = vectors[fresh.indexOf(c)] as number[];
        await client.query(
          `INSERT INTO page_chunks (page_id, workspace_id, chunk_index, content, content_hash, block_ids, embedding)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [pageId, loaded.workspaceId, c.index, c.content, c.hash, c.blockIds, toVector(vector)],
        );
      }
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
  return { embedded: fresh.length, reused: chunks.length - fresh.length, removed: stale.length };
}

/** Index every page that was edited and then left alone for a moment. */
export async function drainIndexQueue(db: Db, embedder: Embedder, debounceMs = config.indexDebounceMs): Promise<IndexStats> {
  const total: IndexStats = { embedded: 0, reused: 0, removed: 0 };
  const due = await db.query<{ page_id: string }>(
    `DELETE FROM index_queue WHERE page_id IN (
       SELECT page_id FROM index_queue WHERE queued_at <= now() - ($1 || ' milliseconds')::interval
       ORDER BY queued_at LIMIT 50 FOR UPDATE SKIP LOCKED)
     RETURNING page_id`,
    [String(debounceMs)],
  );
  for (const { page_id } of due.rows) {
    try {
      const s = await indexPage(db, embedder, page_id);
      total.embedded += s.embedded;
      total.reused += s.reused;
      total.removed += s.removed;
    } catch (err) {
      console.error(`Indexing page ${page_id} failed; will retry`, err);
      await db.query('INSERT INTO index_queue (page_id) VALUES ($1) ON CONFLICT DO NOTHING', [page_id]);
    }
  }
  return total;
}

export function startIndexWorker(db: Db, embedder: Embedder, everyMs = 1000): () => void {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    drainIndexQueue(db, embedder)
      .catch((err) => console.error('Index worker error', err))
      .finally(() => {
        running = false;
      });
  }, everyMs);
  return () => clearInterval(timer);
}
