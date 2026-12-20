import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

/** Load a .env file from the repo root or this package, without overriding real env vars. */
function loadDotEnv(): void {
  for (const file of [resolve(process.cwd(), '.env'), resolve(process.cwd(), '../../.env')]) {
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
      if (m && m[1] && process.env[m[1]] === undefined) process.env[m[1]] = (m[2] ?? '').replace(/^["']|["']$/g, '');
    }
    break;
  }
}
loadDotEnv();

const isTest = process.env.NODE_ENV === 'test' || process.env.VITEST === 'true';

export const config = {
  port: Number(process.env.PORT ?? 4000),
  databaseUrl:
    process.env.DATABASE_URL ??
    (isTest ? 'postgres://postgres@localhost:5432/blocks_test' : 'postgres://postgres@localhost:5432/blocks'),
  jwtSecret: process.env.JWT_SECRET ?? (isTest ? 'test-secret' : ''),
  corsOrigin: process.env.CORS_ORIGIN ?? 'http://localhost:5173',
  /** Optional: any OpenAI-compatible API. Without a key, search and Q&A run fully offline. */
  ai: {
    apiKey: process.env.OPENAI_API_KEY ?? '',
    baseUrl: (process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1').replace(/\/$/, ''),
    embedModel: process.env.EMBED_MODEL ?? 'text-embedding-3-small',
    chatModel: process.env.CHAT_MODEL ?? 'gpt-4o-mini',
  },
  /** Wait this long after the last edit before re-indexing a page for search. */
  indexDebounceMs: Number(process.env.INDEX_DEBOUNCE_MS ?? (isTest ? 0 : 1500)),
  isTest,
};

if (!config.jwtSecret) {
  throw new Error('JWT_SECRET is not set. Copy .env.example to .env and set it.');
}
