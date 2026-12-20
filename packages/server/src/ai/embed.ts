import { config } from '../config.js';
import { EMBED_DIMS } from '../migrate.js';

export interface Embedder {
  /** Stored with each chunk's hash, so switching models re-embeds everything. */
  readonly name: string;
  embed(texts: string[]): Promise<number[][]>;
}

const STOP = new Set(
  'a an and are as at be by for from has have how i in is it its of on or that the this to was we what when where which who why will with you your'.split(' '),
);

export function tokenize(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9]+/g) ?? [])
    .filter((w) => !STOP.has(w))
    .map((w) => w.replace(/(ing|ed|es|s)$/, '') || w);
}

function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * Offline embeddings with the "hashing trick": words and word pairs are hashed into a
 * fixed-size vector. It captures shared vocabulary, not meaning, so it is a fallback for
 * running and testing with no API key. Set OPENAI_API_KEY for real semantic embeddings.
 */
export class LocalEmbedder implements Embedder {
  readonly name = `local-hash-${EMBED_DIMS}`;

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((text) => {
      const v = new Array<number>(EMBED_DIMS).fill(0);
      const words = tokenize(text);
      const features = [...words, ...words.slice(1).map((w, i) => `${words[i]}_${w}`)];
      const counts = new Map<string, number>();
      for (const f of features) counts.set(f, (counts.get(f) ?? 0) + 1);
      for (const [f, n] of counts) {
        const h = fnv1a(f);
        const sign = h & 1 ? 1 : -1;
        v[h % EMBED_DIMS]! += sign * (1 + Math.log(n));
      }
      const norm = Math.hypot(...v) || 1;
      return v.map((x) => x / norm);
    });
  }
}

/** Any OpenAI-compatible embeddings endpoint. */
export class OpenAIEmbedder implements Embedder {
  readonly name = `${config.ai.embedModel}-${EMBED_DIMS}`;

  async embed(texts: string[]): Promise<number[][]> {
    const out: number[][] = [];
    for (let i = 0; i < texts.length; i += 96) {
      const batch = texts.slice(i, i + 96);
      const res = await fetch(`${config.ai.baseUrl}/embeddings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.ai.apiKey}` },
        body: JSON.stringify({ model: config.ai.embedModel, input: batch, dimensions: EMBED_DIMS }),
      });
      if (!res.ok) throw new Error(`Embeddings request failed: ${res.status} ${await res.text()}`);
      const json = (await res.json()) as { data: { embedding: number[]; index: number }[] };
      out.push(...json.data.sort((a, b) => a.index - b.index).map((d) => d.embedding));
    }
    return out;
  }
}

export function createEmbedder(): Embedder {
  return config.ai.apiKey ? new OpenAIEmbedder() : new LocalEmbedder();
}

export const toVector = (v: number[]): string => `[${v.map((x) => x.toFixed(6)).join(',')}]`;
