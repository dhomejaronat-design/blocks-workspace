import { randomUUID } from 'node:crypto';
import { TextCRDT } from '@blocks/shared';
import { WebSocket } from 'ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Running } from '../src/index.js';
import { TestClient } from './client.js';
import { api, signUp, startTestServer, type TestUser } from './setup.js';

let running: Running;
let url: string;

beforeAll(async () => {
  running = await startTestServer();
  url = `ws://localhost:${running.port}/ws`;
});
afterAll(async () => {
  await running.stop();
});

async function serverText(user: TestUser, pageId: string, blockId: string): Promise<string> {
  const res = await api(running, user.token).get(`/api/pages/${pageId}`);
  const block = res.body.snapshot.blocks.find((b: { id: string }) => b.id === blockId);
  return TextCRDT.decode('check', block.text).toString();
}

describe('real-time sync over WebSockets', () => {
  let ada: TestUser;
  beforeAll(async () => {
    ada = await signUp(running, 'Ada Sync');
  });

  it('two clients typing in the same paragraph at once converge', async () => {
    const a = new TestClient(url, ada.token, ada.homePageId);
    const b = new TestClient(url, ada.token, ada.homePageId);
    await Promise.all([a.connect(), b.connect()]);

    const blockId = randomUUID();
    a.engine.commit([{ kind: 'create', id: blockId, type: 'paragraph', parentId: ada.homePageId }]);
    a.setText(blockId, 'meeting notes');
    await a.settled();
    await b.until(() => b.text(blockId) === 'meeting notes');

    // Both keep typing, character by character, without waiting for each other.
    const aWords = ' from monday';
    const bWords = 'Team ';
    for (let i = 0; i < Math.max(aWords.length, bWords.length); i++) {
      if (i < aWords.length) a.setText(blockId, a.text(blockId) + aWords[i]);
      if (i < bWords.length) b.setText(blockId, bWords.slice(0, i + 1) + b.text(blockId).slice(i));
    }
    await Promise.all([a.settled(), b.settled()]);
    await a.until(() => a.text(blockId) === b.text(blockId));

    expect(a.text(blockId)).toBe('Team meeting notes from monday');
    expect(await serverText(ada, ada.homePageId, blockId)).toBe(a.text(blockId));
    a.disconnect();
    b.disconnect();
  });

  it('shows who else is on the page', async () => {
    const bob = await signUp(running, 'Bob Presence');
    const bobEmail = (await api(running, bob.token).get('/api/me')).body.user.email;
    await api(running, ada.token).post(`/api/pages/${ada.homePageId}/share`, { email: bobEmail, role: 'editor' });
    const a = new TestClient(url, ada.token, ada.homePageId);
    const b = new TestClient(url, bob.token, ada.homePageId);
    await a.connect();
    await b.connect();
    await a.until(() => a.presence.length === 2);
    expect(a.presence.map((p) => p.name).sort()).toEqual(['Ada Sync', 'Bob Presence']);
    b.disconnect();
    await a.until(() => a.presence.length === 1);
    a.disconnect();
  });

  it('keeps edits made offline and merges them on reconnect', async () => {
    const a = new TestClient(url, ada.token, ada.homePageId);
    const b = new TestClient(url, ada.token, ada.homePageId);
    await Promise.all([a.connect(), b.connect()]);
    const blockId = randomUUID();
    a.engine.commit([{ kind: 'create', id: blockId, type: 'paragraph', parentId: ada.homePageId }]);
    a.setText(blockId, 'plan');
    await a.settled();
    await b.until(() => b.text(blockId) === 'plan');

    b.disconnect(); // b goes offline and keeps working
    b.setText(blockId, 'plan for the offsite');
    const offlineBlock = randomUUID();
    b.engine.commit([{ kind: 'create', id: offlineBlock, type: 'todo', parentId: ada.homePageId, afterId: blockId }]);
    a.setText(blockId, 'Draft plan');
    await a.settled();
    expect(b.engine.pendingCount).toBe(2);

    await b.reconnect();
    await b.settled();
    await a.until(() => a.text(blockId) === 'Draft plan for the offsite' && a.engine.view.blocks.has(offlineBlock));
    expect(b.text(blockId)).toBe('Draft plan for the offsite');
    expect(a.engine.view.blocks.get(offlineBlock)?.type).toBe('todo');
    a.disconnect();
    b.disconnect();
  });

  it('rejects edits from viewers over the socket', async () => {
    const viewer = await signUp(running, 'Vera Viewer');
    const email = (await api(running, viewer.token).get('/api/me')).body.user.email;
    await api(running, ada.token).post(`/api/pages/${ada.homePageId}/share`, { email, role: 'viewer' });
    const v = new TestClient(url, viewer.token, ada.homePageId);
    await v.connect();
    expect(v.role).toBe('viewer');
    v.engine.commit([{ kind: 'create', id: randomUUID(), type: 'paragraph', parentId: ada.homePageId }]);
    await v.until(() => v.rejects.length === 1);
    expect(v.rejects[0]?.status).toBe(403);
    expect(v.engine.pendingCount).toBe(0); // the optimistic edit was rolled back
    v.disconnect();
  });

  it('closes sockets that never sign in or send a bad token', async () => {
    const ws = new WebSocket(url);
    await new Promise((ok) => ws.once('open', ok));
    ws.send(JSON.stringify({ type: 'subscribe', pageId: ada.homePageId }));
    const code = await new Promise<number>((ok) => ws.once('close', (c) => ok(c)));
    expect(code).toBe(4001);

    const bad = new WebSocket(url);
    await new Promise((ok) => bad.once('open', ok));
    bad.send(JSON.stringify({ type: 'auth', token: 'not-a-real-token' }));
    expect(await new Promise<number>((ok) => bad.once('close', (c) => ok(c)))).toBe(4001);
  });

  it('new sub-pages show up live in the parent page', async () => {
    const a = new TestClient(url, ada.token, ada.homePageId);
    await a.connect();
    const child = await api(running, ada.token).post('/api/pages', { parentId: ada.homePageId, title: 'Live child' });
    await a.until(() => a.engine.view.blocks.has(child.body.id));
    expect(a.engine.view.page?.content).toContain(child.body.id);
    a.disconnect();
  });
});
