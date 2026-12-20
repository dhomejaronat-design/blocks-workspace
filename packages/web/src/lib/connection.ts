import type { ClientMessage, ServerMessage } from '@blocks/shared';

export type Status = 'connecting' | 'online' | 'offline';

type PageHandler = (msg: ServerMessage) => void;

/**
 * One WebSocket for the whole app. It signs in, re-subscribes to open pages after every
 * reconnect, and reconnects with growing delays when the network drops.
 */
export class Connection {
  status: Status = 'connecting';
  private socket: WebSocket | null = null;
  private pages = new Map<string, Set<PageHandler>>();
  private statusListeners = new Set<(s: Status) => void>();
  private retry = 0;
  private retryTimer: number | null = null;
  private pingTimer: number | null = null;
  private closed = false;

  constructor(private readonly token: string) {
    window.addEventListener('online', this.connectNow);
    window.addEventListener('offline', this.dropNow);
    this.connect();
  }

  close(): void {
    this.closed = true;
    window.removeEventListener('online', this.connectNow);
    window.removeEventListener('offline', this.dropNow);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.socket?.close();
  }

  onStatus(fn: (s: Status) => void): () => void {
    this.statusListeners.add(fn);
    return () => this.statusListeners.delete(fn);
  }

  /** Listen to one page. Subscribes now (if online) and after every reconnect. */
  subscribe(pageId: string, handler: PageHandler): () => void {
    let handlers = this.pages.get(pageId);
    if (!handlers) {
      this.pages.set(pageId, (handlers = new Set()));
      this.send({ type: 'subscribe', pageId });
    }
    handlers.add(handler);
    return () => {
      handlers.delete(handler);
      if (handlers.size === 0) {
        this.pages.delete(pageId);
        this.send({ type: 'unsubscribe', pageId });
      }
    };
  }

  /** Returns false when offline, so the caller keeps the message queued. */
  send(msg: ClientMessage): boolean {
    if (this.status !== 'online' || !this.socket || this.socket.readyState !== WebSocket.OPEN) return false;
    this.socket.send(JSON.stringify(msg));
    return true;
  }

  private setStatus(status: Status): void {
    if (this.status === status) return;
    this.status = status;
    for (const fn of this.statusListeners) fn(status);
  }

  private connectNow = (): void => {
    this.retry = 0;
    if (this.status === 'offline') this.connect();
  };

  private dropNow = (): void => {
    this.socket?.close();
  };

  private connect(): void {
    if (this.closed) return;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.setStatus('connecting');
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const socket = new WebSocket(`${proto}://${location.host}/ws`);
    this.socket = socket;

    socket.onopen = () => {
      socket.send(JSON.stringify({ type: 'auth', token: this.token }));
    };
    socket.onmessage = (event) => {
      const msg = JSON.parse(String(event.data)) as ServerMessage;
      if (this.status !== 'online') {
        // First message after auth: we're in. Subscribe to every open page again.
        this.retry = 0;
        this.setStatus('online');
        for (const pageId of this.pages.keys()) this.send({ type: 'subscribe', pageId });
        if (this.pingTimer) clearInterval(this.pingTimer);
        this.pingTimer = window.setInterval(() => this.send({ type: 'ping' }), 25_000);
      }
      const pageId =
        msg.type === 'snapshot' ? msg.snapshot.pageId : msg.type === 'remote' || msg.type === 'presence' ? msg.pageId : msg.type === 'error' ? (msg.pageId ?? null) : null;
      if (pageId) for (const h of this.pages.get(pageId) ?? []) h(msg);
      else if (msg.type === 'ack' || msg.type === 'reject') for (const hs of this.pages.values()) for (const h of hs) h(msg);
    };
    socket.onclose = (event) => {
      if (this.socket !== socket) return;
      if (this.pingTimer) clearInterval(this.pingTimer);
      this.setStatus('offline');
      for (const hs of this.pages.values()) for (const h of hs) h({ type: 'error', error: 'disconnected' });
      if (event.code === 4001) {
        // Token rejected: send the user back to sign in.
        localStorage.removeItem('blocks.token');
        location.reload();
        return;
      }
      const delay = Math.min(10_000, 500 * 2 ** this.retry++);
      this.retryTimer = window.setTimeout(() => this.connect(), delay);
    };
  }
}
