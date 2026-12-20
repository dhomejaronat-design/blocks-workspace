/**
 * A replicated growable array (RGA) text CRDT.
 *
 * Every character gets a unique id made of the session that typed it and a
 * Lamport clock. A character also remembers its "origin": the character that
 * was directly to its left when it was typed. Two replicas that receive the
 * same set of operations, in any order, end up with exactly the same text.
 *
 * Deleted characters stay in the list as tombstones, because an operation that
 * is still in flight (or queued offline) may point at them.
 *
 * This follows the approach Notion described in "How Notion handles concurrent
 * editing with CRDTs": origin-based insertion, Lamport clocks with the session
 * id as a tie-breaker, and tombstones for deletes.
 */

export interface ItemId {
  /** Session that created the character. */
  s: string;
  /** Lamport clock value. */
  c: number;
}

/** Insert a run of characters. Character i gets id (s, c + i); its origin is the character before it. */
export interface InsertOp {
  t: 'ins';
  id: ItemId;
  origin: ItemId | null;
  text: string;
}

/** Delete characters by id. */
export interface DeleteOp {
  t: 'del';
  ids: ItemId[];
}

export type TextOp = InsertOp | DeleteOp;

/**
 * Compact stored form: runs of consecutive characters from one session.
 * [session, clock, originSession | null, originClock, text, deleted (0/1)]
 */
export type EncodedRun = [string, number, string | null, number, string, 0 | 1];
export type EncodedText = EncodedRun[];

interface Item {
  s: string;
  c: number;
  os: string | null;
  oc: number;
  ch: string;
  del: boolean;
}

const key = (s: string, c: number): string => `${c}@${s}`;

/** Positive when a should come before b among siblings (newer insert wins the spot next to the origin). */
function compare(a: { s: string; c: number }, b: { s: string; c: number }): number {
  if (a.c !== b.c) return a.c - b.c;
  return a.s < b.s ? -1 : a.s > b.s ? 1 : 0;
}

export class TextCRDT {
  private items: Item[] = [];
  private byKey = new Map<string, Item>();
  private clock = 0;
  /** Operations whose dependencies have not arrived yet. */
  private pending: TextOp[] = [];

  constructor(public readonly session: string) {}

  // ---------- local edits (return the op to send) ----------

  /** Insert text before visible position `index`. */
  insert(index: number, text: string): InsertOp | null {
    if (text.length === 0) return null;
    const left = index > 0 ? this.visibleItemAt(index - 1) : null;
    const op: InsertOp = {
      t: 'ins',
      id: { s: this.session, c: this.clock + 1 },
      origin: left ? { s: left.s, c: left.c } : null,
      text,
    };
    this.applyInsert(op);
    return op;
  }

  /** Delete `length` visible characters starting at `index`. */
  delete(index: number, length: number): DeleteOp | null {
    const ids: ItemId[] = [];
    let seen = 0;
    for (const item of this.items) {
      if (item.del) continue;
      if (seen >= index && seen < index + length) {
        item.del = true;
        ids.push({ s: item.s, c: item.c });
      }
      seen++;
      if (seen >= index + length) break;
    }
    return ids.length ? { t: 'del', ids } : null;
  }

  /** Turn the current text into `next` with the fewest ops (one delete and/or one insert). */
  diffTo(next: string): TextOp[] {
    const prev = this.toString();
    if (prev === next) return [];
    let start = 0;
    while (start < prev.length && start < next.length && prev[start] === next[start]) start++;
    let endPrev = prev.length;
    let endNext = next.length;
    while (endPrev > start && endNext > start && prev[endPrev - 1] === next[endNext - 1]) {
      endPrev--;
      endNext--;
    }
    const ops: TextOp[] = [];
    const del = this.delete(start, endPrev - start);
    if (del) ops.push(del);
    const ins = this.insert(start, next.slice(start, endNext));
    if (ins) ops.push(ins);
    return ops;
  }

  // ---------- remote ops ----------

  /** Apply an op from any replica. Safe to call more than once and in any order. */
  apply(op: TextOp): void {
    if (!this.ready(op)) {
      this.pending.push(op);
      return;
    }
    this.applyReady(op);
    this.flushPending();
  }

  applyAll(ops: TextOp[]): void {
    for (const op of ops) this.apply(op);
  }

  get pendingCount(): number {
    return this.pending.length;
  }

  // ---------- reading ----------

  toString(): string {
    let out = '';
    for (const item of this.items) if (!item.del) out += item.ch;
    return out;
  }

  get length(): number {
    let n = 0;
    for (const item of this.items) if (!item.del) n++;
    return n;
  }

  /**
   * A stable caret anchor: the id of the character left of `index`, or null for the start.
   * Remote edits move indexes around, but this id stays put.
   */
  anchorAt(index: number): ItemId | null {
    if (index <= 0) return null;
    const item = this.visibleItemAt(index - 1);
    return item ? { s: item.s, c: item.c } : null;
  }

  /** Turn an anchor back into a visible index. */
  indexOfAnchor(anchor: ItemId | null): number {
    if (!anchor) return 0;
    let visible = 0;
    for (const item of this.items) {
      if (item.s === anchor.s && item.c === anchor.c) return item.del ? visible : visible + 1;
      if (!item.del) visible++;
    }
    return visible;
  }

  // ---------- storage ----------

  encode(): EncodedText {
    const runs: EncodedText = [];
    let run: EncodedRun | null = null;
    let prev: Item | null = null;
    for (const item of this.items) {
      const continues =
        run !== null &&
        prev !== null &&
        item.s === prev.s &&
        item.c === prev.c + 1 &&
        item.os === prev.s &&
        item.oc === prev.c &&
        (item.del ? 1 : 0) === run[5];
      if (continues && run) {
        run[4] += item.ch;
      } else {
        run = [item.s, item.c, item.os, item.oc, item.ch, item.del ? 1 : 0];
        runs.push(run);
      }
      prev = item;
    }
    return runs;
  }

  static decode(session: string, runs: EncodedText): TextCRDT {
    const doc = new TextCRDT(session);
    for (const [s, c, os, oc, text, del] of runs) {
      for (let i = 0; i < text.length; i++) {
        const item: Item = {
          s,
          c: c + i,
          os: i === 0 ? os : s,
          oc: i === 0 ? oc : c + i - 1,
          ch: text[i] as string,
          del: del === 1,
        };
        doc.items.push(item);
        doc.byKey.set(key(item.s, item.c), item);
        if (item.c > doc.clock) doc.clock = item.c;
      }
    }
    return doc;
  }

  static fromText(session: string, text: string): TextCRDT {
    const doc = new TextCRDT(session);
    doc.insert(0, text);
    return doc;
  }

  // ---------- internals ----------

  private visibleItemAt(index: number): Item | null {
    let seen = 0;
    for (const item of this.items) {
      if (item.del) continue;
      if (seen === index) return item;
      seen++;
    }
    return null;
  }

  private ready(op: TextOp): boolean {
    if (op.t === 'ins') return op.origin === null || this.byKey.has(key(op.origin.s, op.origin.c));
    return op.ids.every((id) => this.byKey.has(key(id.s, id.c)));
  }

  private applyReady(op: TextOp): void {
    if (op.t === 'ins') this.applyInsert(op);
    else
      for (const id of op.ids) {
        const item = this.byKey.get(key(id.s, id.c));
        if (item) item.del = true;
      }
  }

  private flushPending(): void {
    let progress = true;
    while (progress && this.pending.length) {
      progress = false;
      const waiting = this.pending;
      this.pending = [];
      for (const op of waiting) {
        if (this.ready(op)) {
          this.applyReady(op);
          progress = true;
        } else this.pending.push(op);
      }
    }
  }

  private applyInsert(op: InsertOp): void {
    // Idempotent: a run is always applied as a whole, so checking the first character is enough.
    if (this.byKey.has(key(op.id.s, op.id.c))) return;
    let pos: number;
    if (op.origin === null) pos = 0;
    else {
      const origin = this.byKey.get(key(op.origin.s, op.origin.c));
      if (!origin) throw new Error('insert applied before its origin');
      pos = this.items.indexOf(origin) + 1;
    }
    for (let i = 0; i < op.text.length; i++) {
      const item: Item = {
        s: op.id.s,
        c: op.id.c + i,
        os: i === 0 ? (op.origin?.s ?? null) : op.id.s,
        oc: i === 0 ? (op.origin?.c ?? 0) : op.id.c + i - 1,
        ch: op.text[i] as string,
        del: false,
      };
      // Skip past siblings (and their subtrees) that were inserted later at the same spot.
      while (pos < this.items.length && compare(this.items[pos] as Item, item) > 0) pos++;
      this.items.splice(pos, 0, item);
      // The next character's origin is this one, so it starts scanning right after it.
      const inserted = pos;
      pos = inserted + 1;
      this.byKey.set(key(item.s, item.c), item);
      if (item.c > this.clock) this.clock = item.c;
    }
  }
}
