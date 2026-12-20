import { pathToFileURL } from 'node:url';
import { createPool, type Db } from './db.js';

/** Embedding size. Local embeddings and OpenAI's text-embedding-3 (with `dimensions`) both use it. */
export const EMBED_DIMS = 384;

const SCHEMA = /* sql */ `
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         text NOT NULL UNIQUE,
  name          text NOT NULL,
  password_hash text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS workspaces (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name       text NOT NULL,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS workspace_members (
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role         text NOT NULL CHECK (role IN ('viewer', 'editor', 'owner')),
  PRIMARY KEY (workspace_id, user_id)
);

-- Every page and every piece of content is a row here.
-- A page's page_id is its own id; other blocks point at the page they live in.
CREATE TABLE IF NOT EXISTS blocks (
  id           uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  page_id      uuid NOT NULL,
  parent_id    uuid REFERENCES blocks(id),
  type         text NOT NULL,
  content      uuid[] NOT NULL DEFAULT '{}',
  properties   jsonb NOT NULL DEFAULT '{}',
  text_state   jsonb NOT NULL DEFAULT '[]',
  plain_text   text NOT NULL DEFAULT '',
  alive        boolean NOT NULL DEFAULT true,
  version      bigint NOT NULL DEFAULT 0,
  created_by   uuid REFERENCES users(id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS blocks_page_idx ON blocks (page_id);
CREATE INDEX IF NOT EXISTS blocks_child_pages_idx ON blocks (parent_id) WHERE type = 'page';
CREATE INDEX IF NOT EXISTS blocks_root_pages_idx ON blocks (workspace_id) WHERE type = 'page' AND parent_id IS NULL;

-- Sharing a page also shares everything under it, unless a closer grant says otherwise.
CREATE TABLE IF NOT EXISTS page_permissions (
  page_id uuid NOT NULL REFERENCES blocks(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role    text NOT NULL CHECK (role IN ('viewer', 'editor', 'owner')),
  PRIMARY KEY (page_id, user_id)
);

-- Every applied transaction. The id doubles as an idempotency key for retries.
CREATE TABLE IF NOT EXISTS transactions (
  id         uuid PRIMARY KEY,
  page_id    uuid NOT NULL,
  user_id    uuid NOT NULL,
  version    bigint NOT NULL,
  ops        jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS transactions_page_idx ON transactions (page_id, version);

-- Search index: page text split into chunks, each with an embedding and a full-text vector.
CREATE TABLE IF NOT EXISTS page_chunks (
  id           bigserial PRIMARY KEY,
  page_id      uuid NOT NULL REFERENCES blocks(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL,
  chunk_index  int NOT NULL,
  content      text NOT NULL,
  content_hash text NOT NULL,
  block_ids    uuid[] NOT NULL DEFAULT '{}',
  embedding    vector(${EMBED_DIMS}) NOT NULL,
  tsv          tsvector GENERATED ALWAYS AS (to_tsvector('english', content)) STORED,
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS page_chunks_page_idx ON page_chunks (page_id);
CREATE INDEX IF NOT EXISTS page_chunks_tsv_idx ON page_chunks USING gin (tsv);
CREATE INDEX IF NOT EXISTS page_chunks_embedding_idx ON page_chunks USING hnsw (embedding vector_cosine_ops);

-- Pages waiting to be (re)indexed.
CREATE TABLE IF NOT EXISTS index_queue (
  page_id   uuid PRIMARY KEY,
  queued_at timestamptz NOT NULL DEFAULT now()
);
`;

export async function migrate(db: Db): Promise<void> {
  // An advisory lock keeps two server processes from migrating at once.
  const client = await db.connect();
  try {
    await client.query('SELECT pg_advisory_lock(424242)');
    await client.query(SCHEMA);
  } finally {
    await client.query('SELECT pg_advisory_unlock(424242)').catch(() => undefined);
    client.release();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const db = createPool();
  migrate(db)
    .then(() => console.log('Database is up to date.'))
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    })
    .finally(() => db.end());
}
