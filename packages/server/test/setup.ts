import request from 'supertest';
import { LocalEmbedder } from '../src/ai/embed.js';
import { createPool } from '../src/db.js';
import { start, type Running } from '../src/index.js';

export async function startTestServer(): Promise<Running> {
  const db = createPool();
  const running = await start({ port: 0, db, indexWorker: false, embedder: new LocalEmbedder() });
  await db.query(
    'TRUNCATE users, workspaces, workspace_members, blocks, page_permissions, transactions, page_chunks, index_queue CASCADE',
  );
  return running;
}

export interface TestUser {
  token: string;
  id: string;
  homePageId: string;
}

let counter = 0;

export async function signUp(running: Running, name = `User ${++counter}`): Promise<TestUser> {
  const email = `${name.toLowerCase().replace(/\W+/g, '.')}.${Date.now()}.${counter}@example.com`;
  const res = await request(running.server).post('/api/auth/register').send({ email, name, password: 'correct horse battery' });
  if (res.status !== 201) throw new Error(`signup failed: ${res.status} ${JSON.stringify(res.body)}`);
  const pages = await request(running.server).get('/api/pages').set('Authorization', `Bearer ${res.body.token}`);
  return { token: res.body.token, id: res.body.user.id, homePageId: pages.body.pages[0].id };
}

export const api = (running: Running, token: string) => ({
  get: (url: string) => request(running.server).get(url).set('Authorization', `Bearer ${token}`),
  post: (url: string, body?: object) => request(running.server).post(url).set('Authorization', `Bearer ${token}`).send(body ?? {}),
  delete: (url: string) => request(running.server).delete(url).set('Authorization', `Bearer ${token}`),
});
