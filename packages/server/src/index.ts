import { createServer, type Server } from 'node:http';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import express from 'express';
import { createEmbedder, type Embedder } from './ai/embed.js';
import { startIndexWorker } from './ai/indexer.js';
import { createApp } from './app.js';
import { config } from './config.js';
import { createPool, type Db } from './db.js';
import { Hub } from './hub.js';
import { migrate } from './migrate.js';

export interface Running {
  server: Server;
  hub: Hub;
  db: Db;
  embedder: Embedder;
  port: number;
  stop: () => Promise<void>;
}

/** Start the HTTP + WebSocket server. Used by `npm start`, the tests and the benchmark. */
export async function start({ port = config.port, db = createPool(), indexWorker = true, embedder = createEmbedder() } = {}): Promise<Running> {
  await migrate(db);
  const deps: Parameters<typeof createApp>[0] = { db, embedder };
  const app = createApp(deps);

  // In production, serve the built web app from the same origin.
  const webDist = resolve(import.meta.dirname, '../../web/dist');
  if (existsSync(webDist)) {
    app.use(express.static(webDist));
    app.get(/^(?!\/api|\/ws).*/, (_req, res) => res.sendFile(resolve(webDist, 'index.html')));
  }

  const server = createServer(app);
  const hub = new Hub(db, server);
  deps.hub = hub;
  const stopWorker = indexWorker ? startIndexWorker(db, embedder) : () => undefined;

  await new Promise<void>((ok) => server.listen(port, ok));
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;

  return {
    server,
    hub,
    db,
    embedder,
    port: actualPort,
    stop: async () => {
      stopWorker();
      hub.close();
      await new Promise<void>((ok) => server.close(() => ok()));
      await db.end();
    },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  start()
    .then(({ port, embedder }) => {
      console.log(`Blocks server on http://localhost:${port} (embeddings: ${embedder.name})`);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
