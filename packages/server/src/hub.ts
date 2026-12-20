import type { Server as HttpServer } from 'node:http';
import {
  transactionSchema,
  type ClientMessage,
  type PresenceUser,
  type ServerMessage,
} from '@blocks/shared';
import { WebSocket, WebSocketServer } from 'ws';
import { verifyToken, type AuthUser } from './auth.js';
import { HttpError, type Db } from './db.js';
import { roleForPage } from './permissions.js';
import { loadPage } from './store.js';
import { applyTransaction, pageQueue } from './transactions.js';

const COLORS = ['#e03e3e', '#d9730d', '#dfab01', '#0f7b6c', '#0b6e99', '#6940a5', '#ad1a72'];
const MAX_MESSAGES_PER_SECOND = 60;

interface Conn {
  socket: WebSocket;
  user: AuthUser | null;
  pages: Set<string>;
  presence: Map<string, string | null>;
  alive: boolean;
  tokens: number;
}

/**
 * Real-time sync over WebSockets. Clients sign in with their first message, subscribe to
 * pages, and send transactions. The server answers the sender with an ack and sends the
 * transaction to everyone else on the page, in the order it was committed.
 */
export class Hub {
  private wss: WebSocketServer;
  private rooms = new Map<string, Set<Conn>>();
  private heartbeat: NodeJS.Timeout;
  private refill: NodeJS.Timeout;

  constructor(
    private readonly db: Db,
    server: HttpServer,
  ) {
    this.wss = new WebSocketServer({ server, path: '/ws', maxPayload: 1_000_000 });
    this.wss.on('connection', (socket) => this.onConnection(socket));
    // Drop connections that stopped answering pings (closed laptops, dead networks).
    this.heartbeat = setInterval(() => {
      for (const ws of this.wss.clients) {
        const conn = (ws as WebSocket & { conn?: Conn }).conn;
        if (!conn) continue;
        if (!conn.alive) ws.terminate();
        else {
          conn.alive = false;
          ws.ping();
        }
      }
    }, 30_000);
    this.refill = setInterval(() => {
      for (const ws of this.wss.clients) {
        const conn = (ws as WebSocket & { conn?: Conn }).conn;
        if (conn) conn.tokens = MAX_MESSAGES_PER_SECOND;
      }
    }, 1000);
  }

  close(): void {
    clearInterval(this.heartbeat);
    clearInterval(this.refill);
    for (const ws of this.wss.clients) ws.terminate();
    this.wss.close();
  }

  /** Send a message to everyone on a page, optionally skipping one connection. */
  broadcast(pageId: string, msg: ServerMessage, except?: Conn): void {
    const data = JSON.stringify(msg);
    for (const conn of this.rooms.get(pageId) ?? []) {
      if (conn !== except && conn.socket.readyState === WebSocket.OPEN) conn.socket.send(data);
    }
  }

  /** Push the latest copy of a page to everyone on it (after sub-page changes made outside a transaction). */
  async refreshPage(pageId: string): Promise<void> {
    const room = this.rooms.get(pageId);
    if (!room?.size) return;
    const { doc } = await loadPage(this.db, pageId);
    for (const conn of room) {
      if (!conn.user) continue;
      const role = await roleForPage(this.db, conn.user.id, pageId);
      this.send(conn, { type: 'snapshot', snapshot: doc.toSnapshot(), role: role ?? 'viewer' });
    }
  }

  private send(conn: Conn, msg: ServerMessage): void {
    if (conn.socket.readyState === WebSocket.OPEN) conn.socket.send(JSON.stringify(msg));
  }

  private onConnection(socket: WebSocket): void {
    const conn: Conn = { socket, user: null, pages: new Set(), presence: new Map(), alive: true, tokens: MAX_MESSAGES_PER_SECOND };
    (socket as WebSocket & { conn?: Conn }).conn = conn;
    const authTimer = setTimeout(() => {
      if (!conn.user) socket.close(4001, 'Sign in required');
    }, 5000);

    socket.on('pong', () => {
      conn.alive = true;
    });
    socket.on('close', () => {
      clearTimeout(authTimer);
      for (const pageId of conn.pages) this.leave(conn, pageId);
    });
    socket.on('message', (raw) => {
      let msg: ClientMessage | { type: 'auth'; token: string };
      try {
        msg = JSON.parse(String(raw));
      } catch {
        this.send(conn, { type: 'error', error: 'Invalid JSON' });
        return;
      }
      if (--conn.tokens < 0) {
        // Never drop an edit silently: tell the client to send it again a little later.
        if (msg.type === 'transaction' && typeof msg.tx?.id === 'string') {
          this.send(conn, { type: 'reject', txId: msg.tx.id, error: 'Too many messages, slow down', status: 429 });
        } else this.send(conn, { type: 'error', error: 'Too many messages, slow down' });
        return;
      }
      void this.handle(conn, msg).catch((err: unknown) => {
        this.send(conn, { type: 'error', error: err instanceof Error ? err.message : 'Server error' });
      });
    });
  }

  private async handle(conn: Conn, msg: ClientMessage | { type: 'auth'; token: string }): Promise<void> {
    if (msg.type === 'auth') {
      try {
        conn.user = verifyToken(msg.token);
        this.send(conn, { type: 'pong' });
      } catch {
        conn.socket.close(4001, 'Invalid token');
      }
      return;
    }
    if (!conn.user) {
      conn.socket.close(4001, 'Sign in required');
      return;
    }
    const user = conn.user;

    switch (msg.type) {
      case 'ping':
        this.send(conn, { type: 'pong' });
        return;

      case 'subscribe': {
        const role = await roleForPage(this.db, user.id, msg.pageId);
        if (!role) {
          this.send(conn, { type: 'error', error: 'Page not found', pageId: msg.pageId });
          return;
        }
        // Load and join inside the page's turn so no transaction slips in between.
        await pageQueue.run(msg.pageId, async () => {
          const { doc } = await loadPage(this.db, msg.pageId);
          conn.pages.add(msg.pageId);
          let room = this.rooms.get(msg.pageId);
          if (!room) this.rooms.set(msg.pageId, (room = new Set()));
          room.add(conn);
          conn.presence.set(msg.pageId, null);
          this.send(conn, { type: 'snapshot', snapshot: doc.toSnapshot(), role });
        });
        this.sendPresence(msg.pageId);
        return;
      }

      case 'unsubscribe':
        this.leave(conn, msg.pageId);
        return;

      case 'presence':
        if (!conn.pages.has(msg.pageId)) return;
        conn.presence.set(msg.pageId, msg.blockId);
        this.sendPresence(msg.pageId);
        return;

      case 'transaction': {
        const parsed = transactionSchema.safeParse(msg.tx);
        if (!parsed.success) {
          const txId = typeof msg.tx?.id === 'string' ? msg.tx.id : '';
          this.send(conn, { type: 'reject', txId, error: 'Invalid transaction', status: 400 });
          return;
        }
        const tx = parsed.data;
        try {
          await applyTransaction(this.db, user.id, tx, (result) => {
            // Runs inside the page's turn, so every client sees transactions in commit order.
            this.send(conn, { type: 'ack', txId: tx.id, version: result.version, duplicate: result.duplicate });
            if (!result.duplicate) {
              this.broadcast(tx.pageId, { type: 'remote', pageId: tx.pageId, version: result.version, tx, userId: user.id }, conn);
            }
          });
        } catch (err) {
          const status = err instanceof HttpError ? err.status : 500;
          if (status === 500) console.error('Transaction failed', err);
          this.send(conn, { type: 'reject', txId: tx.id, error: err instanceof Error ? err.message : 'Server error', status });
        }
        return;
      }
    }
  }

  private leave(conn: Conn, pageId: string): void {
    conn.pages.delete(pageId);
    conn.presence.delete(pageId);
    const room = this.rooms.get(pageId);
    room?.delete(conn);
    if (room && room.size === 0) this.rooms.delete(pageId);
    else this.sendPresence(pageId);
  }

  private sendPresence(pageId: string): void {
    const users = new Map<string, PresenceUser>();
    for (const c of this.rooms.get(pageId) ?? []) {
      if (!c.user) continue;
      const color = COLORS[parseInt(c.user.id.slice(0, 6), 16) % COLORS.length] as string;
      users.set(c.user.id, { userId: c.user.id, name: c.user.name, color, blockId: c.presence.get(pageId) ?? null });
    }
    this.broadcast(pageId, { type: 'presence', pageId, users: [...users.values()] });
  }
}
