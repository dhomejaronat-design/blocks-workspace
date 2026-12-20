import type { PageSnapshot, Transaction } from './blocks.js';

/** Roles from weakest to strongest. A role also allows everything below it. */
export const ROLES = ['viewer', 'editor', 'owner'] as const;
export type Role = (typeof ROLES)[number];

export function roleAtLeast(role: Role | null | undefined, needed: Role): boolean {
  if (!role) return false;
  return ROLES.indexOf(role) >= ROLES.indexOf(needed);
}

export interface PresenceUser {
  userId: string;
  name: string;
  color: string;
  /** Block the user is typing in, if any. */
  blockId: string | null;
}

/** Messages the browser sends over the WebSocket. */
export type ClientMessage =
  | { type: 'subscribe'; pageId: string }
  | { type: 'unsubscribe'; pageId: string }
  | { type: 'transaction'; tx: Transaction }
  | { type: 'presence'; pageId: string; blockId: string | null }
  | { type: 'ping' };

/** Messages the server sends over the WebSocket. */
export type ServerMessage =
  | { type: 'snapshot'; snapshot: PageSnapshot; role: string }
  | { type: 'ack'; txId: string; version: number; duplicate: boolean }
  | { type: 'reject'; txId: string; error: string; status: number }
  | { type: 'remote'; pageId: string; version: number; tx: Transaction; userId: string }
  | { type: 'presence'; pageId: string; users: PresenceUser[] }
  | { type: 'error'; error: string; pageId?: string }
  | { type: 'pong' };
