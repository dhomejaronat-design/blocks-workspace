import { randomUUID } from 'node:crypto';
import { SyncEngine, type PresenceUser, type ServerMessage, type Transaction } from '@blocks/shared';
import { WebSocket } from 'ws';

/**
 * A headless client that talks to the real server over a WebSocket, using the same
 * SyncEngine as the browser. Used by the tests and the benchmark.
 */
export class TestClient {
  engine!: SyncEngine;
  socket: WebSocket | null = null;
  role = '';
  presence: PresenceUser[] = [];
  rejects: { txId: string; status: number }[] = [];
  /** When each of our transactions was sent / acked, and when each remote one arrived. */
  sentAt = new Map<string, number>();
  ackLatency: number[] = [];
  remoteSeenAt = new Map<string, number>();
  private queueSaved: Transaction[] = [];
  private waiters: (() => void)[] = [];

  constructor(
    private readonly url: string,
    private readonly token: string,
    readonly pageId: string,
    batchMs = 0,
  ) {
    this.engine = new SyncEngine({
      pageId,
      batchMs,
      session: randomUUID().slice(0, 12),
      send: (tx) => {
        if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return false;
        if (!this.sentAt.has(tx.id)) this.sentAt.set(tx.id, performance.now());
        this.socket.send(JSON.stringify({ type: 'transaction', tx }));
        return true;
      },
      onQueueChange: (q) => {
        this.queueSaved = q;
      },
    });
  }

  async connect(): Promise<void> {
    const socket = new WebSocket(this.url);
    this.socket = socket;
    await new Promise<void>((ok, fail) => {
      socket.once('open', () => ok());
      socket.once('error', fail);
    });
    socket.on('message', (raw) => this.onMessage(JSON.parse(String(raw)) as ServerMessage));
    socket.on('close', () => this.engine.disconnected());
    socket.send(JSON.stringify({ type: 'auth', token: this.token }));
    const loaded = this.until(() => this.role !== '');
    socket.send(JSON.stringify({ type: 'subscribe', pageId: this.pageId }));
    await loaded;
  }

  disconnect(): void {
    this.socket?.close();
    this.socket = null;
    this.role = '';
  }

  /** Reconnect like a browser would: the saved queue is restored and replayed. */
  async reconnect(): Promise<void> {
    this.engine.restoreQueue(this.queueSaved);
    await this.connect();
  }

  setText(blockId: string, text: string): void {
    this.engine.setText(blockId, text);
  }

  text(blockId: string): string {
    return this.engine.view.blocks.get(blockId)?.text.toString() ?? '';
  }

  /** Resolve once nothing is waiting for the server. */
  settled(timeoutMs = 10_000): Promise<void> {
    return this.until(() => this.engine.pendingCount === 0, timeoutMs);
  }

  until(check: () => boolean, timeoutMs = 10_000): Promise<void> {
    if (check()) return Promise.resolve();
    return new Promise((ok, fail) => {
      const timer = setTimeout(() => fail(new Error('Timed out waiting for the server')), timeoutMs);
      const waiter = () => {
        if (check()) {
          clearTimeout(timer);
          this.waiters = this.waiters.filter((w) => w !== waiter);
          ok();
        }
      };
      this.waiters.push(waiter);
    });
  }

  private onMessage(msg: ServerMessage): void {
    switch (msg.type) {
      case 'snapshot':
        this.role = msg.role;
        this.engine.load(msg.snapshot);
        break;
      case 'ack': {
        const sent = this.sentAt.get(msg.txId);
        if (sent !== undefined) this.ackLatency.push(performance.now() - sent);
        this.engine.ack(msg.txId, msg.version);
        break;
      }
      case 'reject':
        if (msg.status === 429 || msg.status >= 500) {
          this.engine.retryLater(msg.txId, 200);
          break;
        }
        this.rejects.push({ txId: msg.txId, status: msg.status });
        this.engine.reject(msg.txId);
        break;
      case 'remote':
        this.remoteSeenAt.set(msg.tx.id, performance.now());
        this.engine.remote(msg.tx, msg.version);
        break;
      case 'presence':
        this.presence = msg.users;
        break;
      default:
        break;
    }
    for (const w of [...this.waiters]) w();
  }
}
