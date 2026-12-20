import { roleAtLeast, ROLES, transactionSchema, type BlockType } from '@blocks/shared';
import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
import { z } from 'zod';
import { ask } from './ai/answer.js';
import type { Embedder } from './ai/embed.js';
import { search } from './ai/search.js';
import { checkPassword, hashPassword, requireAuth, signToken } from './auth.js';
import { config } from './config.js';
import { HttpError, withTx, type Db } from './db.js';
import type { Hub } from './hub.js';
import { accessiblePages, roleForPage } from './permissions.js';
import { createPage, loadPage } from './store.js';
import { applyTransaction, pageQueue } from './transactions.js';

export interface AppDeps {
  db: Db;
  embedder: Embedder;
  /** Set once the HTTP server exists; used to push changes to open pages. */
  hub?: Hub;
}

const WELCOME: [BlockType, string][] = [
  ['paragraph', 'Everything here is a block. Type / in an empty block to turn it into a heading, to-do or quote.'],
  ['heading2', 'Try it'],
  ['todo', 'Open this page in two windows and type in both at once'],
  ['todo', 'Turn off your Wi-Fi, keep editing, then turn it back on'],
  ['todo', 'Ask the AI a question about your pages'],
  ['quote', 'Edits merge without losing anyone\'s typing, even offline.'],
];

/** Wrap an async route so errors reach the error handler. */
const route =
  (fn: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction): void => {
    fn(req, res).catch(next);
  };

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new HttpError(400, result.error.issues[0]?.message ?? 'Invalid request');
  return result.data;
}

const param = (req: Request, name: string): string => parse(z.string().uuid(), req.params[name]);

async function requireRole(db: Db, userId: string, pageId: string, needed: (typeof ROLES)[number]) {
  const role = await roleForPage(db, userId, pageId);
  if (!role) throw new HttpError(404, 'Page not found');
  if (!roleAtLeast(role, needed)) throw new HttpError(403, `You need ${needed} access for this`);
  return role;
}

export function createApp(deps: AppDeps): express.Express {
  const { db, embedder } = deps;
  const app = express();
  app.disable('x-powered-by');
  app.use(helmet());
  app.use(cors({ origin: config.corsOrigin }));
  app.use(express.json({ limit: '1mb' }));

  const authLimiter = rateLimit({ windowMs: 15 * 60_000, limit: config.isTest ? 1000 : 30, standardHeaders: true, legacyHeaders: false });

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  // ---------- accounts ----------

  const registerSchema = z.object({
    email: z.string().email().max(200).transform((e) => e.toLowerCase()),
    name: z.string().trim().min(1).max(80),
    password: z.string().min(8).max(200),
  });

  app.post(
    '/api/auth/register',
    authLimiter,
    route(async (req, res) => {
      const body = parse(registerSchema, req.body);
      const passwordHash = await hashPassword(body.password);
      const user = await withTx(db, async (client) => {
        const existing = await client.query('SELECT 1 FROM users WHERE email = $1', [body.email]);
        if (existing.rowCount) throw new HttpError(409, 'An account with this email already exists');
        const { rows } = await client.query<{ id: string }>(
          'INSERT INTO users (email, name, password_hash) VALUES ($1, $2, $3) RETURNING id',
          [body.email, body.name, passwordHash],
        );
        const userId = rows[0]!.id;
        const ws = await client.query<{ id: string }>(
          'INSERT INTO workspaces (name, created_by) VALUES ($1, $2) RETURNING id',
          [`${body.name}'s Workspace`, userId],
        );
        await client.query("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'owner')", [ws.rows[0]!.id, userId]);
        await createPage(client, { workspaceId: ws.rows[0]!.id, parentId: null, title: 'Getting started', icon: '👋', createdBy: userId, body: WELCOME });
        return { id: userId, email: body.email, name: body.name };
      });
      res.status(201).json({ token: signToken(user), user });
    }),
  );

  app.post(
    '/api/auth/login',
    authLimiter,
    route(async (req, res) => {
      const body = parse(z.object({ email: z.string().email().transform((e) => e.toLowerCase()), password: z.string() }), req.body);
      const { rows } = await db.query<{ id: string; name: string; password_hash: string }>(
        'SELECT id, name, password_hash FROM users WHERE email = $1',
        [body.email],
      );
      const row = rows[0];
      // Same message either way, so the form doesn't reveal which emails have accounts.
      if (!row || !(await checkPassword(body.password, row.password_hash))) throw new HttpError(401, 'Wrong email or password');
      const user = { id: row.id, email: body.email, name: row.name };
      res.json({ token: signToken(user), user });
    }),
  );

  app.use('/api', requireAuth);

  app.get('/api/me', (req, res) => {
    res.json({ user: req.user });
  });

  // ---------- pages ----------

  app.get(
    '/api/workspaces',
    route(async (req, res) => {
      const { rows } = await db.query(
        `SELECT w.id, w.name, m.role FROM workspaces w JOIN workspace_members m ON m.workspace_id = w.id WHERE m.user_id = $1 ORDER BY w.created_at`,
        [req.user!.id],
      );
      res.json({ workspaces: rows });
    }),
  );

  app.get(
    '/api/pages',
    route(async (req, res) => {
      res.json({ pages: await accessiblePages(db, req.user!.id) });
    }),
  );

  const newPageSchema = z.object({
    workspaceId: z.string().uuid().optional(),
    parentId: z.string().uuid().nullable().optional(),
    title: z.string().max(200).default(''),
    icon: z.string().max(8).nullable().optional(),
  });

  app.post(
    '/api/pages',
    route(async (req, res) => {
      const body = parse(newPageSchema, req.body);
      const userId = req.user!.id;
      let workspaceId = body.workspaceId;
      if (body.parentId) {
        await requireRole(db, userId, body.parentId, 'editor');
        const parent = await db.query<{ workspace_id: string }>('SELECT workspace_id FROM blocks WHERE id = $1', [body.parentId]);
        workspaceId = parent.rows[0]?.workspace_id;
      } else {
        if (!workspaceId) {
          const first = await db.query<{ workspace_id: string }>(
            "SELECT workspace_id FROM workspace_members WHERE user_id = $1 AND role IN ('editor','owner') ORDER BY workspace_id LIMIT 1",
            [userId],
          );
          workspaceId = first.rows[0]?.workspace_id;
        }
        const member = await db.query<{ role: string }>('SELECT role FROM workspace_members WHERE workspace_id = $1 AND user_id = $2', [workspaceId, userId]);
        if (!roleAtLeast(member.rows[0]?.role as never, 'editor')) throw new HttpError(403, 'You cannot add pages to this workspace');
      }
      if (!workspaceId) throw new HttpError(404, 'Workspace not found');

      const create = () => withTx(db, (client) => createPage(client, { workspaceId: workspaceId!, parentId: body.parentId ?? null, title: body.title, icon: body.icon ?? null, createdBy: userId }));
      // A sub-page changes its parent (a new link), so it goes through the parent's queue.
      const id = body.parentId
        ? await pageQueue.run(body.parentId, async () => {
            const newId = await create();
            await deps.hub?.refreshPage(body.parentId!);
            return newId;
          })
        : await create();
      res.status(201).json({ id });
    }),
  );

  app.get(
    '/api/pages/:id',
    route(async (req, res) => {
      const pageId = param(req, 'id');
      const role = await requireRole(db, req.user!.id, pageId, 'viewer');
      const { doc } = await loadPage(db, pageId);
      res.json({ snapshot: doc.toSnapshot(), role });
    }),
  );

  app.delete(
    '/api/pages/:id',
    route(async (req, res) => {
      const pageId = param(req, 'id');
      await requireRole(db, req.user!.id, pageId, 'editor');
      const parent = await db.query<{ parent_id: string | null }>('SELECT parent_id FROM blocks WHERE id = $1', [pageId]);
      const parentId = parent.rows[0]?.parent_id ?? null;
      const archive = () =>
        withTx(db, async (client) => {
          // Archive the page; pages under it become unreachable with it.
          await client.query('UPDATE blocks SET alive = false, updated_at = now() WHERE id = $1', [pageId]);
          if (parentId) {
            await client.query('UPDATE blocks SET content = array_remove(content, $1::uuid), version = version + 1 WHERE id = $2', [pageId, parentId]);
          }
          await client.query('DELETE FROM page_chunks WHERE page_id = $1', [pageId]);
        });
      if (parentId) {
        await pageQueue.run(parentId, async () => {
          await archive();
          await deps.hub?.refreshPage(parentId);
        });
      } else await archive();
      res.status(204).end();
    }),
  );

  /** HTTP fallback for clients without a WebSocket (and for scripts and tests). */
  app.post(
    '/api/pages/:id/transactions',
    route(async (req, res) => {
      const pageId = param(req, 'id');
      const tx = parse(transactionSchema, req.body);
      if (tx.pageId !== pageId) throw new HttpError(400, 'Transaction is for a different page');
      const result = await applyTransaction(db, req.user!.id, tx, (r) => {
        if (!r.duplicate) deps.hub?.broadcast(pageId, { type: 'remote', pageId, version: r.version, tx, userId: req.user!.id });
      });
      res.json(result);
    }),
  );

  // ---------- sharing ----------

  app.get(
    '/api/pages/:id/share',
    route(async (req, res) => {
      const pageId = param(req, 'id');
      await requireRole(db, req.user!.id, pageId, 'viewer');
      const { rows } = await db.query(
        `SELECT u.id, u.name, u.email, p.role FROM page_permissions p JOIN users u ON u.id = p.user_id WHERE p.page_id = $1 ORDER BY u.name`,
        [pageId],
      );
      res.json({ people: rows });
    }),
  );

  app.post(
    '/api/pages/:id/share',
    route(async (req, res) => {
      const pageId = param(req, 'id');
      const body = parse(z.object({ email: z.string().email().transform((e) => e.toLowerCase()), role: z.enum(ROLES).nullable() }), req.body);
      await requireRole(db, req.user!.id, pageId, 'owner');
      const target = await db.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [body.email]);
      const targetId = target.rows[0]?.id;
      if (!targetId) throw new HttpError(404, 'No user with that email. They need to sign up first.');
      if (targetId === req.user!.id) throw new HttpError(400, 'You cannot change your own access');
      if (body.role === null) await db.query('DELETE FROM page_permissions WHERE page_id = $1 AND user_id = $2', [pageId, targetId]);
      else
        await db.query(
          'INSERT INTO page_permissions (page_id, user_id, role) VALUES ($1, $2, $3) ON CONFLICT (page_id, user_id) DO UPDATE SET role = EXCLUDED.role',
          [pageId, targetId, body.role],
        );
      res.json({ ok: true });
    }),
  );

  // ---------- search and AI ----------

  app.get(
    '/api/search',
    route(async (req, res) => {
      const q = parse(z.string().max(500), req.query.q ?? '');
      const mode = parse(z.enum(['hybrid', 'vector', 'keyword']).default('hybrid'), req.query.mode);
      res.json({ results: await search(db, embedder, req.user!.id, q, { mode }) });
    }),
  );

  app.post(
    '/api/ai/ask',
    route(async (req, res) => {
      const { question } = parse(z.object({ question: z.string().trim().min(1).max(1000) }), req.body);
      res.json(await ask(db, embedder, req.user!.id, question));
    }),
  );

  // ---------- errors ----------

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    if (err instanceof SyntaxError) {
      res.status(400).json({ error: 'Invalid JSON' });
      return;
    }
    console.error(err);
    res.status(500).json({ error: 'Something went wrong' });
  });

  return app;
}
