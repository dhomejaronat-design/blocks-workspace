import { SyncEngine, type PageSnapshot, type PresenceUser, type Role, type Transaction } from '@blocks/shared';
import { useEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { Connection, Status } from './connection';

const queueKey = (pageId: string) => `blocks.queue.${pageId}`;
const snapKey = (pageId: string) => `blocks.snapshot.${pageId}`;
const roleKey = (pageId: string) => `blocks.role.${pageId}`;

/** One random id per browser tab: every character typed in this tab is tagged with it. */
export const TAB_SESSION = crypto.randomUUID().replace(/-/g, '').slice(0, 12);

function readJson<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

export interface PageState {
  engine: SyncEngine;
  role: Role | null;
  presence: PresenceUser[];
  loaded: boolean;
  /** Server refused to open the page (deleted or no access). */
  missing: boolean;
  status: Status;
  pending: number;
  /** Bumps on every change, so components re-render. */
  tick: number;
}

/**
 * Open a page: show the cached copy instantly (works offline), then the live one.
 * Unsent edits are saved to localStorage, so they survive a refresh or a lost connection.
 */
export function usePage(conn: Connection, pageId: string): PageState {
  const [tick, bump] = useReducer((x: number) => x + 1, 0);
  const [role, setRole] = useState<Role | null>(null);
  const [presence, setPresence] = useState<PresenceUser[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [missing, setMissing] = useState(false);
  const [status, setStatus] = useState<Status>(conn.status);
  const frame = useRef<number | null>(null);

  const engine = useMemo(() => {
    const scheduleRender = () => {
      if (frame.current === null) frame.current = requestAnimationFrame(() => ((frame.current = null), bump()));
    };
    let saveTimer: number | null = null;
    const e: SyncEngine = new SyncEngine({
      pageId,
      session: TAB_SESSION,
      batchMs: 120,
      send: (tx) => conn.send({ type: 'transaction', tx }),
      onChange: () => {
        scheduleRender();
        // Keep a recent copy for offline reloads (not on every keystroke).
        if (saveTimer) clearTimeout(saveTimer);
        saveTimer = window.setTimeout(() => {
          try {
            localStorage.setItem(snapKey(pageId), JSON.stringify(e.confirmed.toSnapshot()));
          } catch {
            /* storage full: offline copy is a nice-to-have */
          }
        }, 1000);
      },
      onQueueChange: (queue: Transaction[]) => {
        if (queue.length) localStorage.setItem(queueKey(pageId), JSON.stringify(queue));
        else localStorage.removeItem(queueKey(pageId));
      },
    });
    return e;
  }, [conn, pageId]);

  useEffect(() => {
    setLoaded(false);
    setMissing(false);
    setRole(null);
    setPresence([]);
    const queued = readJson<Transaction[]>(queueKey(pageId));
    if (queued?.length) engine.restoreQueue(queued);
    const cached = readJson<PageSnapshot>(snapKey(pageId));
    if (cached) {
      engine.load(cached);
      setRole(readJson<Role>(roleKey(pageId)));
      setLoaded(true);
    }

    const offStatus = conn.onStatus(setStatus);
    setStatus(conn.status);
    const off = conn.subscribe(pageId, (msg) => {
      switch (msg.type) {
        case 'snapshot':
          engine.load(msg.snapshot);
          setRole(msg.role as Role);
          localStorage.setItem(roleKey(pageId), JSON.stringify(msg.role));
          setLoaded(true);
          break;
        case 'ack':
          engine.ack(msg.txId, msg.version);
          break;
        case 'reject':
          // Busy or a server hiccup: keep the edit and try again.
          if (msg.status === 429 || msg.status >= 500) {
            engine.retryLater(msg.txId);
            break;
          }
          engine.reject(msg.txId);
          if (msg.status === 404) setMissing(true);
          break;
        case 'remote':
          engine.remote(msg.tx, msg.version);
          break;
        case 'presence':
          setPresence(msg.users);
          break;
        case 'error':
          if (msg.error === 'disconnected') {
            engine.disconnected();
            setPresence([]); // we can't see who's here while offline
          }
          if (msg.error === 'Page not found') setMissing(true);
          break;
        default:
          break;
      }
      bump();
    });
    return () => {
      engine.seal();
      off();
      offStatus();
    };
  }, [conn, engine, pageId]);

  return { engine, role, presence, loaded, missing, status, pending: engine.pendingCount, tick };
}
