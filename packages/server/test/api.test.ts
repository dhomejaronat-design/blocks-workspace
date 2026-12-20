import { randomUUID } from 'node:crypto';
import { TextCRDT, type Op } from '@blocks/shared';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drainIndexQueue, indexPage } from '../src/ai/indexer.js';
import type { Running } from '../src/index.js';
import { api, signUp, startTestServer, type TestUser } from './setup.js';

let running: Running;

beforeAll(async () => {
  running = await startTestServer();
});
afterAll(async () => {
  await running.stop();
});

/** Ops that add a paragraph with some text. */
function paragraph(parentId: string, text: string, type: 'paragraph' | 'heading2' = 'paragraph'): { id: string; ops: Op[] } {
  const id = randomUUID();
  const crdt = new TextCRDT(randomUUID().slice(0, 8));
  const ins = crdt.insert(0, text);
  return { id, ops: [{ kind: 'create', id, type, parentId }, ...(ins ? [{ kind: 'text' as const, id, ops: [ins] }] : [])] };
}

const tx = (pageId: string, ops: Op[]) => ({ id: randomUUID(), pageId, ops });

describe('accounts', () => {
  it('signs up with a starter page and signs in', async () => {
    const res = await request(running.server)
      .post('/api/auth/register')
      .send({ email: 'Ada@Example.com', name: 'Ada', password: 'analytical engine' });
    expect(res.status).toBe(201);
    const pages = await api(running, res.body.token).get('/api/pages');
    expect(pages.body.pages).toHaveLength(1);
    expect(pages.body.pages[0].title).toBe('Getting started');

    const login = await request(running.server).post('/api/auth/login').send({ email: 'ada@example.com', password: 'analytical engine' });
    expect(login.status).toBe(200);
    const wrong = await request(running.server).post('/api/auth/login').send({ email: 'ada@example.com', password: 'nope nope nope' });
    expect(wrong.status).toBe(401);
  });

  it('rejects duplicate emails, short passwords and missing tokens', async () => {
    const body = { email: 'dup@example.com', name: 'Dup', password: 'long enough pw' };
    expect((await request(running.server).post('/api/auth/register').send(body)).status).toBe(201);
    expect((await request(running.server).post('/api/auth/register').send(body)).status).toBe(409);
    expect((await request(running.server).post('/api/auth/register').send({ ...body, email: 'x@example.com', password: 'short' })).status).toBe(400);
    expect((await request(running.server).get('/api/pages')).status).toBe(401);
    expect((await request(running.server).get('/api/pages').set('Authorization', 'Bearer forged.token.here')).status).toBe(401);
  });
});

describe('transactions', () => {
  let ada: TestUser;
  beforeAll(async () => {
    ada = await signUp(running, 'Ada Writer');
  });

  it('applies a transaction and saves it', async () => {
    const p = paragraph(ada.homePageId, 'Hello from a transaction');
    const res = await api(running, ada.token).post(`/api/pages/${ada.homePageId}/transactions`, tx(ada.homePageId, p.ops));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ duplicate: false, applied: 2, skipped: 0 });

    const page = await api(running, ada.token).get(`/api/pages/${ada.homePageId}`);
    const block = page.body.snapshot.blocks.find((b: { id: string }) => b.id === p.id);
    expect(TextCRDT.decode('x', block.text).toString()).toBe('Hello from a transaction');
    expect(page.body.snapshot.version).toBe(res.body.version);
  });

  it('applies a retried transaction only once', async () => {
    const p = paragraph(ada.homePageId, 'Only once');
    const t = tx(ada.homePageId, p.ops);
    const first = await api(running, ada.token).post(`/api/pages/${ada.homePageId}/transactions`, t);
    const again = await api(running, ada.token).post(`/api/pages/${ada.homePageId}/transactions`, t);
    expect(again.body).toMatchObject({ duplicate: true, version: first.body.version });
    const page = await api(running, ada.token).get(`/api/pages/${ada.homePageId}`);
    const root = page.body.snapshot.blocks.find((b: { id: string }) => b.id === ada.homePageId);
    expect(root.content.filter((id: string) => id === p.id)).toHaveLength(1);
  });

  it('serializes many concurrent transactions on one page without losing any', async () => {
    const parts = Array.from({ length: 25 }, (_, i) => paragraph(ada.homePageId, `line ${i}`));
    const results = await Promise.all(
      parts.map((p) => api(running, ada.token).post(`/api/pages/${ada.homePageId}/transactions`, tx(ada.homePageId, p.ops))),
    );
    expect(results.every((r) => r.status === 200)).toBe(true);
    const versions = results.map((r) => r.body.version).sort((a, b) => a - b);
    expect(new Set(versions).size).toBe(25); // every transaction got its own version
    const page = await api(running, ada.token).get(`/api/pages/${ada.homePageId}`);
    const root = page.body.snapshot.blocks.find((b: { id: string }) => b.id === ada.homePageId);
    for (const p of parts) expect(root.content).toContain(p.id);
  });

  it('rejects malformed transactions', async () => {
    const bad = await api(running, ada.token).post(`/api/pages/${ada.homePageId}/transactions`, {
      id: randomUUID(),
      pageId: ada.homePageId,
      ops: [{ kind: 'explode', id: randomUUID() }],
    });
    expect(bad.status).toBe(400);
  });
});

describe('permissions', () => {
  let owner: TestUser;
  let guest: TestUser;
  let guestEmail: string;
  beforeAll(async () => {
    owner = await signUp(running, 'Owner Olivia');
    guest = await signUp(running, 'Guest Gus');
    const me = await api(running, guest.token).get('/api/me');
    guestEmail = me.body.user.email;
  });

  it('hides private pages from other users', async () => {
    expect((await api(running, guest.token).get(`/api/pages/${owner.homePageId}`)).status).toBe(404);
    const t = tx(owner.homePageId, paragraph(owner.homePageId, 'sneaky').ops);
    expect((await api(running, guest.token).post(`/api/pages/${owner.homePageId}/transactions`, t)).status).toBe(404);
  });

  it('lets a viewer read but not edit, and an editor edit', async () => {
    await api(running, owner.token).post(`/api/pages/${owner.homePageId}/share`, { email: guestEmail, role: 'viewer' });
    expect((await api(running, guest.token).get(`/api/pages/${owner.homePageId}`)).body.role).toBe('viewer');
    const t1 = tx(owner.homePageId, paragraph(owner.homePageId, 'viewer edit').ops);
    expect((await api(running, guest.token).post(`/api/pages/${owner.homePageId}/transactions`, t1)).status).toBe(403);

    await api(running, owner.token).post(`/api/pages/${owner.homePageId}/share`, { email: guestEmail, role: 'editor' });
    const t2 = tx(owner.homePageId, paragraph(owner.homePageId, 'editor edit').ops);
    expect((await api(running, guest.token).post(`/api/pages/${owner.homePageId}/transactions`, t2)).status).toBe(200);
  });

  it('passes access down to sub-pages, unless a closer share overrides it', async () => {
    const child = await api(running, owner.token).post('/api/pages', { parentId: owner.homePageId, title: 'Child' });
    expect(child.status).toBe(201);
    expect((await api(running, guest.token).get(`/api/pages/${child.body.id}`)).body.role).toBe('editor');

    await api(running, owner.token).post(`/api/pages/${child.body.id}/share`, { email: guestEmail, role: 'viewer' });
    expect((await api(running, guest.token).get(`/api/pages/${child.body.id}`)).body.role).toBe('viewer');

    const grandchild = await api(running, owner.token).post('/api/pages', { parentId: child.body.id, title: 'Grandchild' });
    expect((await api(running, guest.token).get(`/api/pages/${grandchild.body.id}`)).body.role).toBe('viewer');

    // Revoking the top share removes access to everything that relied on it.
    await api(running, owner.token).post(`/api/pages/${owner.homePageId}/share`, { email: guestEmail, role: null });
    expect((await api(running, guest.token).get(`/api/pages/${owner.homePageId}`)).status).toBe(404);
    expect((await api(running, guest.token).get(`/api/pages/${child.body.id}`)).status).toBe(200); // its own share remains
  });

  it('only owners can share', async () => {
    const other = await signUp(running, 'Other Otto');
    const res = await api(running, guest.token).post(`/api/pages/${other.homePageId}/share`, { email: guestEmail, role: 'owner' });
    expect(res.status).toBe(404);
  });

  it('archives a page and its sub-pages', async () => {
    const parent = await api(running, owner.token).post('/api/pages', { title: 'To archive' });
    const kid = await api(running, owner.token).post('/api/pages', { parentId: parent.body.id, title: 'Kid' });
    expect((await api(running, owner.token).delete(`/api/pages/${parent.body.id}`)).status).toBe(204);
    expect((await api(running, owner.token).get(`/api/pages/${kid.body.id}`)).status).toBe(404);
  });
});

describe('search and AI', () => {
  let ada: TestUser;
  let bob: TestUser;
  let bobEmail: string;
  let roadmapId: string;

  beforeAll(async () => {
    ada = await signUp(running, 'Ada Search');
    bob = await signUp(running, 'Bob Search');
    bobEmail = (await api(running, bob.token).get('/api/me')).body.user.email;
    const page = await api(running, ada.token).post('/api/pages', { title: 'Q3 Roadmap' });
    roadmapId = page.body.id;
    const blocks = [
      paragraph(roadmapId, 'Launch', 'heading2'),
      paragraph(roadmapId, 'The mobile app launches on September 14 after the beta closes.'),
      paragraph(roadmapId, 'Budget', 'heading2'),
      paragraph(roadmapId, 'Marketing has a budget of 40,000 dollars for the launch campaign.'),
    ];
    await api(running, ada.token).post(`/api/pages/${roadmapId}/transactions`, tx(roadmapId, blocks.flatMap((b) => b.ops)));
    await drainIndexQueue(running.db, running.embedder, 0);
  });

  it('finds passages by keyword and by similarity', async () => {
    const res = await api(running, ada.token).get('/api/search?q=' + encodeURIComponent('when does the mobile app launch'));
    expect(res.body.results[0].title).toBe('Q3 Roadmap');
    expect(res.body.results[0].content).toContain('September 14');
  });

  it("never returns pages the user can't read", async () => {
    const res = await api(running, bob.token).get('/api/search?q=budget');
    expect(res.body.results.find((r: { pageId: string }) => r.pageId === roadmapId)).toBeUndefined();

    await api(running, ada.token).post(`/api/pages/${roadmapId}/share`, { email: bobEmail, role: 'viewer' });
    const after = await api(running, bob.token).get('/api/search?q=budget');
    expect(after.body.results[0].pageId).toBe(roadmapId);
  });

  it('answers questions with citations to the source page', async () => {
    const res = await api(running, ada.token).post('/api/ai/ask', { question: 'What is the marketing budget?' });
    expect(res.status).toBe(200);
    expect(res.body.mode).toBe('extractive');
    expect(res.body.answer).toContain('40,000');
    expect(res.body.citations[0]).toMatchObject({ pageId: roadmapId, title: 'Q3 Roadmap' });
  });

  it('only re-embeds the passages that changed', async () => {
    // A page with several sections, each its own passage.
    const page = await api(running, ada.token).post('/api/pages', { title: 'Handbook' });
    const id = page.body.id as string;
    const sections = ['Onboarding', 'Expenses', 'Travel', 'Security'].flatMap((h) => [
      paragraph(id, h, 'heading2'),
      paragraph(id, `${h} policy details go here, written out in full sentences for the handbook.`),
    ]);
    await api(running, ada.token).post(`/api/pages/${id}/transactions`, tx(id, sections.flatMap((s) => s.ops)));
    const first = await indexPage(running.db, running.embedder, id);
    expect(first.embedded).toBe(4);

    // Edit one paragraph: only its passage is embedded again.
    const edited = sections[3]!; // Expenses paragraph
    const pageRes = await api(running, ada.token).get(`/api/pages/${id}`);
    const block = pageRes.body.snapshot.blocks.find((b: { id: string }) => b.id === edited.id);
    const crdt = TextCRDT.decode('editor', block.text);
    const ins = crdt.insert(crdt.length, ' Receipts are due within 30 days.')!;
    await api(running, ada.token).post(`/api/pages/${id}/transactions`, tx(id, [{ kind: 'text', id: edited.id, ops: [ins] }]));
    const second = await indexPage(running.db, running.embedder, id);
    expect(second).toEqual({ embedded: 1, reused: 3, removed: 1 });
  });
});
