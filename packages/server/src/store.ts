import { randomUUID } from 'node:crypto';
import {
  PageDoc,
  TextCRDT,
  type BlockType,
  type EncodedText,
  type PageSnapshot,
  type SerializedBlock,
} from '@blocks/shared';
import { HttpError, type Client, type Db } from './db.js';

type Queryable = Db | Client;

interface BlockRow {
  id: string;
  workspace_id: string;
  page_id: string;
  parent_id: string | null;
  type: BlockType;
  content: string[];
  properties: Record<string, unknown>;
  text_state: EncodedText;
  alive: boolean;
  version: string;
}

const SERVER_SESSION = 'server';

function rowToBlock(r: BlockRow): SerializedBlock {
  return {
    id: r.id,
    type: r.type,
    parentId: r.parent_id,
    pageId: r.page_id,
    content: r.content,
    properties: r.properties,
    text: r.text_state,
    alive: r.alive,
  };
}

export interface LoadedPage {
  doc: PageDoc;
  workspaceId: string;
}

/**
 * Load a page and everything in it. With `forUpdate`, the rows stay locked until the
 * surrounding transaction ends, so two edits to one page are applied one after the other.
 * Sub-pages are included read-only so the parent can show links to them.
 */
export async function loadPage(db: Queryable, pageId: string, forUpdate = false): Promise<LoadedPage> {
  const own = await db.query<BlockRow>(
    `SELECT * FROM blocks WHERE page_id = $1 ${forUpdate ? 'FOR UPDATE' : ''}`,
    [pageId],
  );
  const page = own.rows.find((r) => r.id === pageId);
  if (!page || page.type !== 'page' || !page.alive) throw new HttpError(404, 'Page not found');
  const subpages = await db.query<BlockRow>(
    `SELECT * FROM blocks WHERE parent_id = $1 AND type = 'page' AND alive`,
    [pageId],
  );
  const snapshot: PageSnapshot = {
    pageId,
    version: Number(page.version),
    blocks: [...own.rows, ...subpages.rows].map(rowToBlock),
  };
  return { doc: PageDoc.fromSnapshot(snapshot, SERVER_SESSION), workspaceId: page.workspace_id };
}

/** Write back the blocks an apply changed (one statement for all of them). */
export async function saveBlocks(
  db: Queryable,
  doc: PageDoc,
  workspaceId: string,
  ids: Iterable<string>,
  userId: string,
): Promise<void> {
  const rows = [...ids]
    .map((id) => doc.blocks.get(id))
    .filter((b) => b && b.pageId === doc.pageId)
    .map((b) => ({
      id: b!.id,
      workspace_id: workspaceId,
      page_id: b!.pageId,
      parent_id: b!.parentId,
      type: b!.type,
      content: b!.content,
      properties: b!.properties,
      text_state: b!.text.encode(),
      plain_text: b!.text.toString(),
      alive: b!.alive,
    }));
  if (rows.length === 0) return;
  await db.query(
    /* sql */ `
    INSERT INTO blocks (id, workspace_id, page_id, parent_id, type, content, properties, text_state, plain_text, alive, created_by)
    SELECT x.id, x.workspace_id, x.page_id, x.parent_id, x.type, x.content, x.properties, x.text_state, x.plain_text, x.alive, $2
      FROM jsonb_to_recordset($1::jsonb) AS x(
        id uuid, workspace_id uuid, page_id uuid, parent_id uuid, type text, content uuid[],
        properties jsonb, text_state jsonb, plain_text text, alive boolean)
    ON CONFLICT (id) DO UPDATE SET
      parent_id = EXCLUDED.parent_id, type = EXCLUDED.type, content = EXCLUDED.content,
      properties = EXCLUDED.properties, text_state = EXCLUDED.text_state,
      plain_text = EXCLUDED.plain_text, alive = EXCLUDED.alive, updated_at = now()`,
    [JSON.stringify(rows), userId],
  );
}

export interface NewPage {
  workspaceId: string;
  parentId: string | null;
  title: string;
  icon?: string | null;
  createdBy: string;
  /** Optional starting content: [type, text] pairs. */
  body?: [BlockType, string][];
}

/** Create a page (and link it from its parent page). Returns the new page id. */
export async function createPage(db: Client, input: NewPage): Promise<string> {
  const pageId = randomUUID();
  const children = (input.body ?? []).map(([type, text]) => ({ id: randomUUID(), type, text }));
  await db.query(
    `INSERT INTO blocks (id, workspace_id, page_id, parent_id, type, content, properties, created_by)
     VALUES ($1, $2, $1, $3, 'page', $4, $5, $6)`,
    [
      pageId,
      input.workspaceId,
      input.parentId,
      children.map((c) => c.id),
      { title: input.title, ...(input.icon ? { icon: input.icon } : {}) },
      input.createdBy,
    ],
  );
  for (const child of children) {
    const text = TextCRDT.fromText(SERVER_SESSION, child.text);
    await db.query(
      `INSERT INTO blocks (id, workspace_id, page_id, parent_id, type, text_state, plain_text, properties, created_by)
       VALUES ($1, $2, $3, $3, $4, $5, $6, $7, $8)`,
      [child.id, input.workspaceId, pageId, child.type, JSON.stringify(text.encode()), child.text, child.type === 'todo' ? { checked: false } : {}, input.createdBy],
    );
  }
  if (input.parentId) {
    // Show the new page as a link at the bottom of its parent and bump the parent's version.
    await db.query(
      `UPDATE blocks SET content = array_append(content, $1::uuid), version = version + 1, updated_at = now() WHERE id = $2`,
      [pageId, input.parentId],
    );
  }
  await db.query(`INSERT INTO index_queue (page_id) VALUES ($1) ON CONFLICT (page_id) DO UPDATE SET queued_at = now()`, [pageId]);
  return pageId;
}
