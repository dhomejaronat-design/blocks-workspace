import type { Db } from '../db.js';
import { accessiblePages } from '../permissions.js';
import { toVector, type Embedder } from './embed.js';

export interface SearchHit {
  pageId: string;
  title: string;
  icon: string | null;
  content: string;
  blockIds: string[];
  score: number;
}

export type SearchMode = 'hybrid' | 'vector' | 'keyword';

interface Row {
  id: string;
  page_id: string;
  content: string;
  block_ids: string[];
}

const CANDIDATES = 40;
/** Reciprocal rank fusion constant; 60 is the usual choice. */
const RRF_K = 60;

/**
 * Search only the pages this user may read. Meaning-based (vector) and word-based
 * (Postgres full-text) results are merged with reciprocal rank fusion, so a passage
 * found by both ranks highest.
 */
export async function search(
  db: Db,
  embedder: Embedder,
  userId: string,
  query: string,
  { limit = 8, mode = 'hybrid' as SearchMode } = {},
): Promise<SearchHit[]> {
  const q = query.trim();
  if (!q) return [];
  const pages = await accessiblePages(db, userId);
  if (pages.length === 0) return [];
  const pageIds = pages.map((p) => p.id);
  const pageById = new Map(pages.map((p) => [p.id, p]));

  const lists: Row[][] = [];
  if (mode !== 'keyword') {
    const [vec] = await embedder.embed([q]);
    const { rows } = await db.query<Row>(
      `SELECT id, page_id, content, block_ids FROM page_chunks
        WHERE page_id = ANY($1::uuid[])
        ORDER BY embedding <=> $2::vector LIMIT ${CANDIDATES}`,
      [pageIds, toVector(vec as number[])],
    );
    lists.push(rows);
  }
  if (mode !== 'vector') {
    const { rows } = await db.query<Row>(
      `SELECT id, page_id, content, block_ids FROM page_chunks
        WHERE page_id = ANY($1::uuid[]) AND tsv @@ websearch_to_tsquery('english', $2)
        ORDER BY ts_rank_cd(tsv, websearch_to_tsquery('english', $2)) DESC LIMIT ${CANDIDATES}`,
      [pageIds, q],
    );
    // Questions often fail a strict AND match; fall back to matching any word.
    if (rows.length === 0) {
      const words = q.toLowerCase().match(/[a-z0-9]+/g) ?? [];
      if (words.length) {
        const anyWord = words.map((w) => `'${w}'`).join(' | ');
        const loose = await db.query<Row>(
          `SELECT id, page_id, content, block_ids FROM page_chunks
            WHERE page_id = ANY($1::uuid[]) AND tsv @@ to_tsquery('english', $2)
            ORDER BY ts_rank_cd(tsv, to_tsquery('english', $2)) DESC LIMIT ${CANDIDATES}`,
          [pageIds, anyWord],
        );
        rows.push(...loose.rows);
      }
    }
    lists.push(rows);
  }

  const scores = new Map<string, { row: Row; score: number }>();
  for (const list of lists) {
    list.forEach((row, rank) => {
      const entry = scores.get(row.id) ?? { row, score: 0 };
      entry.score += 1 / (RRF_K + rank + 1);
      scores.set(row.id, entry);
    });
  }

  return [...scores.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ row, score }) => ({
      pageId: row.page_id,
      title: pageById.get(row.page_id)?.title || 'Untitled',
      icon: pageById.get(row.page_id)?.icon ?? null,
      content: row.content,
      blockIds: row.block_ids,
      score,
    }));
}
