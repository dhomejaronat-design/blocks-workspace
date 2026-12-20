import { z } from 'zod';
import { TextCRDT, type EncodedText, type TextOp } from './crdt.js';

/**
 * Everything is a block: pages, headings, to-dos and paragraphs. A block points
 * down to its children through `content` (an ordered list of ids) and up to its
 * parent through `parentId`. This is the same shape Notion describes in
 * "The data model behind Notion's flexibility".
 */
export const BLOCK_TYPES = [
  'page',
  'paragraph',
  'heading1',
  'heading2',
  'heading3',
  'todo',
  'bullet',
  'numbered',
  'quote',
  'callout',
  'code',
  'divider',
] as const;
export type BlockType = (typeof BLOCK_TYPES)[number];

/** Types that hold editable text. */
export const TEXT_TYPES: ReadonlySet<BlockType> = new Set(BLOCK_TYPES.filter((t) => t !== 'divider'));

export interface SerializedBlock {
  id: string;
  type: BlockType;
  parentId: string | null;
  pageId: string;
  content: string[];
  properties: Record<string, unknown>;
  text: EncodedText;
  alive: boolean;
}

export interface PageSnapshot {
  pageId: string;
  version: number;
  blocks: SerializedBlock[];
}

export interface DocBlock {
  id: string;
  type: BlockType;
  parentId: string | null;
  pageId: string;
  content: string[];
  properties: Record<string, unknown>;
  text: TextCRDT;
  alive: boolean;
}

// ---------- operations ----------

const uuid = z.string().uuid();
const itemId = z.object({ s: z.string().min(1).max(64), c: z.number().int().nonnegative() });

export const textOpSchema: z.ZodType<TextOp> = z.discriminatedUnion('t', [
  z.object({ t: z.literal('ins'), id: itemId, origin: itemId.nullable(), text: z.string().min(1).max(10_000) }),
  z.object({ t: z.literal('del'), ids: z.array(itemId).min(1).max(10_000) }),
]);

const properties = z.record(z.string().max(64), z.unknown());

export const opSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('create'),
    id: uuid,
    type: z.enum(BLOCK_TYPES),
    parentId: uuid,
    /** Insert after this sibling; null puts it first; omitted appends it at the end. */
    afterId: uuid.nullable().optional(),
    properties: properties.optional(),
    text: z.array(textOpSchema).max(50).optional(),
  }),
  z.object({ kind: z.literal('update'), id: uuid, properties }),
  z.object({ kind: z.literal('setType'), id: uuid, type: z.enum(BLOCK_TYPES) }),
  z.object({ kind: z.literal('move'), id: uuid, parentId: uuid, afterId: uuid.nullable().optional() }),
  z.object({ kind: z.literal('delete'), id: uuid }),
  z.object({ kind: z.literal('text'), id: uuid, ops: z.array(textOpSchema).min(1).max(200) }),
]);
export type Op = z.infer<typeof opSchema>;

/** A batch of ops that is applied all at once. The id makes retries safe (idempotency key). */
export const transactionSchema = z.object({
  id: uuid,
  pageId: uuid,
  ops: z.array(opSchema).min(1).max(500),
});
export type Transaction = z.infer<typeof transactionSchema>;

export interface ApplyResult {
  applied: number;
  skipped: number;
  /** Ids of blocks whose stored row changed. */
  changed: Set<string>;
}

/**
 * An in-memory page: the page block plus every block inside it.
 * The same code applies ops on the server (the source of truth) and in the
 * browser (for instant, optimistic edits), so both sides always agree.
 */
export class PageDoc {
  readonly blocks = new Map<string, DocBlock>();
  version = 0;

  constructor(
    public readonly pageId: string,
    public readonly session: string,
  ) {}

  static fromSnapshot(snapshot: PageSnapshot, session: string): PageDoc {
    const doc = new PageDoc(snapshot.pageId, session);
    doc.version = snapshot.version;
    for (const b of snapshot.blocks) {
      doc.blocks.set(b.id, {
        id: b.id,
        type: b.type,
        parentId: b.parentId,
        pageId: b.pageId,
        content: [...b.content],
        properties: { ...b.properties },
        text: TextCRDT.decode(session, b.text),
        alive: b.alive,
      });
    }
    return doc;
  }

  toSnapshot(): PageSnapshot {
    return {
      pageId: this.pageId,
      version: this.version,
      blocks: [...this.blocks.values()].map((b) => serializeBlock(b)),
    };
  }

  clone(session = this.session): PageDoc {
    return PageDoc.fromSnapshot(this.toSnapshot(), session);
  }

  get page(): DocBlock | undefined {
    return this.blocks.get(this.pageId);
  }

  /** Live children of a block, in order. */
  children(id: string): DocBlock[] {
    const parent = this.blocks.get(id);
    if (!parent) return [];
    return parent.content.map((cid) => this.blocks.get(cid)).filter((b): b is DocBlock => !!b && b.alive);
  }

  /** Page text in reading order (used for search and AI). */
  plainText(): string {
    const lines: string[] = [];
    const walk = (id: string): void => {
      for (const child of this.children(id)) {
        if (child.type === 'page') continue;
        const text = child.text.toString();
        if (text) lines.push(text);
        walk(child.id);
      }
    };
    walk(this.pageId);
    return lines.join('\n');
  }

  /**
   * Apply ops in order. Ops that no longer make sense (their block was deleted by
   * someone else, say) are skipped instead of failing the whole batch, so an
   * offline user's queued work is never thrown away for a small conflict.
   */
  apply(ops: Op[]): ApplyResult {
    const result: ApplyResult = { applied: 0, skipped: 0, changed: new Set() };
    for (const op of ops) {
      if (this.applyOne(op, result.changed)) result.applied++;
      else result.skipped++;
    }
    return result;
  }

  private applyOne(op: Op, changed: Set<string>): boolean {
    switch (op.kind) {
      case 'create': {
        if (this.blocks.has(op.id)) return false; // replayed create
        if (op.type === 'page') return false; // sub-pages are created through the pages API
        const parent = this.blocks.get(op.parentId);
        if (!parent || !parent.alive) return false;
        const block: DocBlock = {
          id: op.id,
          type: op.type,
          parentId: parent.id,
          pageId: this.pageId,
          content: [],
          properties: { ...(op.properties ?? {}) },
          text: new TextCRDT(this.session),
          alive: true,
        };
        if (op.text) block.text.applyAll(op.text);
        this.blocks.set(block.id, block);
        insertChild(parent, block.id, op.afterId);
        changed.add(block.id).add(parent.id);
        return true;
      }
      case 'update': {
        const block = this.blocks.get(op.id);
        if (!block || !block.alive || !this.owns(block)) return false;
        // Last writer wins per property; the server's order decides who is last.
        for (const [k, v] of Object.entries(op.properties)) {
          if (v === null) delete block.properties[k];
          else block.properties[k] = v;
        }
        changed.add(block.id);
        return true;
      }
      case 'setType': {
        const block = this.blocks.get(op.id);
        if (!block || !block.alive || block.type === 'page' || op.type === 'page' || !this.owns(block)) return false;
        block.type = op.type;
        changed.add(block.id);
        return true;
      }
      case 'move': {
        const block = this.blocks.get(op.id);
        const parent = this.blocks.get(op.parentId);
        if (!block || !parent || !block.alive || !parent.alive || block.id === this.pageId) return false;
        if (this.isAncestorOrSelf(block.id, parent.id)) return false; // would create a cycle
        // A link to a sub-page can be reordered on this page, but not nested inside a block.
        if (!this.owns(block) && parent.id !== this.pageId) return false;
        const oldParent = block.parentId ? this.blocks.get(block.parentId) : undefined;
        if (oldParent) {
          oldParent.content = oldParent.content.filter((c) => c !== block.id);
          changed.add(oldParent.id);
        }
        block.parentId = parent.id;
        insertChild(parent, block.id, op.afterId);
        changed.add(block.id).add(parent.id);
        return true;
      }
      case 'delete': {
        const block = this.blocks.get(op.id);
        if (!block || !block.alive || block.id === this.pageId || !this.owns(block)) return false;
        // Soft delete keeps the row, so undo and late text ops still have a target.
        block.alive = false;
        const parent = block.parentId ? this.blocks.get(block.parentId) : undefined;
        if (parent) {
          parent.content = parent.content.filter((c) => c !== block.id);
          changed.add(parent.id);
        }
        changed.add(block.id);
        return true;
      }
      case 'text': {
        const block = this.blocks.get(op.id);
        if (!block || !TEXT_TYPES.has(block.type) || block.type === 'page') return false;
        block.text.applyAll(op.ops);
        changed.add(block.id);
        return true;
      }
      default:
        return false;
    }
  }

  /** False for sub-page links: those rows belong to their own page. */
  private owns(block: DocBlock): boolean {
    return block.pageId === this.pageId;
  }

  /** True when `ancestorId` is `id` itself or one of its ancestors. */
  private isAncestorOrSelf(ancestorId: string, id: string): boolean {
    let cur: string | null = id;
    const guard = new Set<string>();
    while (cur && !guard.has(cur)) {
      if (cur === ancestorId) return true;
      guard.add(cur);
      cur = this.blocks.get(cur)?.parentId ?? null;
    }
    return false;
  }
}

function insertChild(parent: DocBlock, childId: string, afterId: string | null | undefined): void {
  parent.content = parent.content.filter((c) => c !== childId);
  if (afterId === null) {
    parent.content.unshift(childId);
    return;
  }
  const at = afterId === undefined ? -1 : parent.content.indexOf(afterId);
  if (at === -1) parent.content.push(childId);
  else parent.content.splice(at + 1, 0, childId);
}

export function serializeBlock(b: DocBlock): SerializedBlock {
  return {
    id: b.id,
    type: b.type,
    parentId: b.parentId,
    pageId: b.pageId,
    content: [...b.content],
    properties: { ...b.properties },
    text: b.text.encode(),
    alive: b.alive,
  };
}
