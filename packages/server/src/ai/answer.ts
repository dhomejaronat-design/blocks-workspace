import { config } from '../config.js';
import type { Db } from '../db.js';
import type { Embedder } from './embed.js';
import { tokenize } from './embed.js';
import { search, type SearchHit } from './search.js';

export interface Citation {
  n: number;
  pageId: string;
  title: string;
  blockId: string | null;
  snippet: string;
}

export interface Answer {
  answer: string;
  citations: Citation[];
  /** "llm" when a language model wrote the answer, "extractive" when it quotes the best passages. */
  mode: 'llm' | 'extractive';
}

const NOT_FOUND = "I couldn't find that in the pages you can access.";

function toCitations(hits: SearchHit[]): Citation[] {
  return hits.map((h, i) => ({
    n: i + 1,
    pageId: h.pageId,
    title: h.title,
    blockId: h.blockIds[0] ?? null,
    snippet: h.content.split('\n').slice(1).join(' ').slice(0, 220),
  }));
}

/** Answer a question from the user's own pages, with numbered citations. */
export async function ask(db: Db, embedder: Embedder, userId: string, question: string): Promise<Answer> {
  const hits = await search(db, embedder, userId, question, { limit: 6 });
  if (hits.length === 0) return { answer: NOT_FOUND, citations: [], mode: config.ai.apiKey ? 'llm' : 'extractive' };
  const citations = toCitations(hits);
  if (config.ai.apiKey) return { answer: await llmAnswer(question, hits), citations, mode: 'llm' };
  return { ...extractiveAnswer(question, hits, citations), mode: 'extractive' };
}

async function llmAnswer(question: string, hits: SearchHit[]): Promise<string> {
  const sources = hits.map((h, i) => `[${i + 1}] ${h.content}`).join('\n\n');
  const res = await fetch(`${config.ai.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.ai.apiKey}` },
    body: JSON.stringify({
      model: config.ai.chatModel,
      temperature: 0.1,
      messages: [
        {
          role: 'system',
          content:
            'Answer using only the numbered sources from the user\'s workspace. Cite sources like [1] after each claim. ' +
            `If the sources do not contain the answer, reply exactly: "${NOT_FOUND}" Keep answers short.`,
        },
        { role: 'user', content: `Sources:\n${sources}\n\nQuestion: ${question}` },
      ],
    }),
  });
  if (!res.ok) throw new Error(`Chat request failed: ${res.status} ${await res.text()}`);
  const json = (await res.json()) as { choices: { message: { content: string } }[] };
  return json.choices[0]?.message.content.trim() || NOT_FOUND;
}

/** Without a model: quote the sentences that share the most words with the question. */
function extractiveAnswer(question: string, hits: SearchHit[], citations: Citation[]): Omit<Answer, 'mode'> {
  const qWords = new Set(tokenize(question));
  const scored: { sentence: string; n: number; score: number }[] = [];
  hits.forEach((h, i) => {
    const body = h.content.split('\n').slice(1).join('\n');
    for (const raw of body.split(/(?<=[.!?])\s+|\n/)) {
      const sentence = raw.replace(/^\[[ x]\] /, ''); // drop to-do markers added for search
      const words = tokenize(sentence);
      const overlap = words.filter((w) => qWords.has(w)).length;
      if (overlap > 0 && sentence.trim().length > 3) scored.push({ sentence: sentence.trim(), n: i + 1, score: overlap - i * 0.1 });
    }
  });
  const best = scored.sort((a, b) => b.score - a.score).slice(0, 3);
  if (best.length === 0) return { answer: NOT_FOUND, citations: [] };
  const used = new Set(best.map((b) => b.n));
  return {
    answer: best.map((b) => `${b.sentence} [${b.n}]`).join(' '),
    citations: citations.filter((c) => used.has(c.n)),
  };
}
