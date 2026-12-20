import { PageDoc, type Op, type PageSnapshot, type Transaction } from './blocks.js';

export interface SyncEngineOptions {
  pageId: string;
  session: string;
  /** Send a transaction to the server. Return false when offline (it stays queued). */
  send: (tx: Transaction) => boolean;
  /** Called whenever what the user should see changes. */
  onChange?: () => void;
  /** Called whenever the offline queue changes, so it can be saved. */
  onQueueChange?: (queue: Transaction[]) => void;
  newId?: () => string;
  /**
   * Group edits made within this many ms into one transaction (fewer messages while
   * typing). The view still updates on every keystroke. 0 sends each edit at once.
   */
  batchMs?: number;
}

/** Most ops allowed in one batched transaction before it is sealed early. */
const MAX_BATCH_OPS = 400;

/**
 * Client side of sync, kept free of any browser or socket code so it can be tested.
 *
 * - `confirmed` is the page exactly as the server has it.
 * - `queue` holds the user's transactions the server has not confirmed yet.
 * - `view` is confirmed + queue: what the user sees, updated instantly on every keystroke.
 *
 * When the server's order differs from ours, the view is rebuilt by replaying the
 * queue on top of the confirmed page ("rebase"), so every client ends up identical.
 * Queued transactions survive going offline and are resent on reconnect; the
 * server ignores ones it has already applied (each one has an id).
 */
export class SyncEngine {
  confirmed: PageDoc;
  view: PageDoc;
  private queue: Transaction[] = [];
  private sent = new Set<string>();
  /** Id of the last queued transaction while it is still collecting edits. */
  private openTx: string | null = null;
  private sealTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly newId: () => string;

  constructor(private readonly opts: SyncEngineOptions) {
    this.confirmed = new PageDoc(opts.pageId, opts.session);
    this.view = new PageDoc(opts.pageId, opts.session);
    this.newId = opts.newId ?? (() => crypto.randomUUID());
  }

  get pageId(): string {
    return this.opts.pageId;
  }

  get pendingCount(): number {
    return this.queue.length;
  }

  get pending(): readonly Transaction[] {
    return this.queue;
  }

  /** Load the server's copy (first load or after a reconnect). Queued work is replayed on top. */
  load(snapshot: PageSnapshot): void {
    this.confirmed = PageDoc.fromSnapshot(snapshot, this.opts.session);
    this.sent.clear();
    this.rebuild();
    this.flush();
  }

  /** Restore transactions saved while offline. */
  restoreQueue(queue: Transaction[]): void {
    this.openTx = null;
    this.queue = queue.filter((tx) => tx.pageId === this.opts.pageId);
    this.rebuild();
  }

  // ---------- local edits ----------

  /** Apply ops locally right away and queue them for the server. */
  commit(ops: Op[]): Transaction | null {
    if (ops.length === 0) return null;
    this.view.apply(ops);
    const last = this.queue[this.queue.length - 1];
    let tx: Transaction;
    if (last && last.id === this.openTx && last.ops.length + ops.length <= MAX_BATCH_OPS) {
      last.ops.push(...ops);
      tx = last;
    } else {
      this.seal();
      tx = { id: this.newId(), pageId: this.opts.pageId, ops: [...ops] };
      this.queue.push(tx);
      if (this.opts.batchMs) {
        this.openTx = tx.id;
        this.sealTimer = setTimeout(() => this.seal(), this.opts.batchMs);
      }
    }
    this.queueChanged();
    this.flush();
    this.opts.onChange?.();
    return tx;
  }

  /** Stop adding edits to the open transaction and send it. */
  seal(): void {
    if (this.sealTimer) clearTimeout(this.sealTimer);
    this.sealTimer = null;
    if (this.openTx === null) return;
    this.openTx = null;
    this.flush();
  }

  /** Replace a block's text; only the changed characters are sent. */
  setText(blockId: string, next: string): Transaction | null {
    const block = this.view.blocks.get(blockId);
    if (!block) return null;
    const textOps = block.text.diffTo(next);
    if (textOps.length === 0) return null;
    return this.commit([{ kind: 'text', id: blockId, ops: textOps }]);
  }

  // ---------- server messages ----------

  /** The server applied one of our transactions. */
  ack(txId: string, version: number): void {
    const i = this.queue.findIndex((tx) => tx.id === txId);
    if (i === -1) return;
    const [tx] = this.queue.splice(i, 1);
    this.sent.delete(txId);
    if (tx) this.confirmed.apply(tx.ops);
    this.confirmed.version = version;
    this.view.version = version;
    this.queueChanged();
    this.opts.onChange?.();
  }

  /** The server refused one of our transactions (no permission, bad input). */
  reject(txId: string): void {
    const before = this.queue.length;
    this.queue = this.queue.filter((tx) => tx.id !== txId);
    this.sent.delete(txId);
    if (this.queue.length !== before) {
      this.queueChanged();
      this.rebuild();
      this.opts.onChange?.();
    }
  }

  /** The server was too busy (rate limit): keep the transaction and send it again shortly. */
  retryLater(txId: string, afterMs = 1000): void {
    this.sent.delete(txId);
    setTimeout(() => this.flush(), afterMs);
  }

  /** Someone else's transaction, in the server's order. */
  remote(tx: Transaction, version: number): void {
    this.confirmed.apply(tx.ops);
    this.confirmed.version = version;
    const textOnly = tx.ops.every((op) => op.kind === 'text');
    if (this.queue.length === 0 || textOnly) {
      // Text ops commute, and with nothing queued the view equals the confirmed page.
      this.view.apply(tx.ops);
      this.view.version = version;
    } else {
      this.rebuild();
    }
    this.opts.onChange?.();
  }

  /** Socket closed: everything not yet acked must be sent again later. */
  disconnected(): void {
    this.sent.clear();
  }

  /** Send every queued transaction that has not been sent on this connection. */
  flush(): void {
    for (const tx of this.queue) {
      if (this.sent.has(tx.id)) continue;
      if (tx.id === this.openTx) break; // still collecting edits
      if (!this.opts.send(tx)) break;
      this.sent.add(tx.id);
    }
  }

  private rebuild(): void {
    this.view = this.confirmed.clone(this.opts.session);
    for (const tx of this.queue) this.view.apply(tx.ops);
  }

  private queueChanged(): void {
    this.opts.onQueueChange?.([...this.queue]);
  }
}
