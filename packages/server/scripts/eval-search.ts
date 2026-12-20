/**
 * Search quality check: a small workspace of team pages and questions with known answers.
 * Reports how often the right page is the top result (Recall@1), in the top 3 (Recall@3),
 * and the mean reciprocal rank, for keyword, vector and hybrid search.
 *
 *   npm run eval                       # offline embeddings
 *   OPENAI_API_KEY=... npm run eval    # real semantic embeddings
 */
import { createEmbedder } from '../src/ai/embed.js';
import { indexPage } from '../src/ai/indexer.js';
import { search, type SearchMode } from '../src/ai/search.js';
import { createPool, withTx } from '../src/db.js';
import { migrate } from '../src/migrate.js';
import { createPage } from '../src/store.js';
import type { BlockType } from '@blocks/shared';

const PAGES: Record<string, [BlockType, string][]> = {
  'Engineering onboarding': [
    ['paragraph', 'Welcome to the team. Your first week is about getting your laptop set up and shipping a small change.'],
    ['heading2', 'Setup'],
    ['paragraph', 'Install Node 20, Docker and the Postgres client. Clone the monorepo and run the bootstrap script.'],
    ['paragraph', 'Ask your buddy for access to the staging environment and the error tracker.'],
  ],
  'On-call runbook': [
    ['paragraph', 'When the pager fires, acknowledge within five minutes and open an incident channel.'],
    ['heading2', 'Database is slow'],
    ['paragraph', 'Check for long-running queries and lock waits first. Kill runaway queries only after telling the owning team.'],
    ['heading2', 'Rollbacks'],
    ['paragraph', 'Roll back the last deploy from the release dashboard if errors rose right after it went out.'],
  ],
  'Q3 product roadmap': [
    ['paragraph', 'Our goals this quarter are offline mode, faster page loads and a public API.'],
    ['todo', 'Offline mode beta for desktop by August 15'],
    ['todo', 'Cut median page load time below 800 milliseconds'],
    ['todo', 'Public API with rate limits and API keys'],
  ],
  'Travel and expenses policy': [
    ['paragraph', 'Book flights at least two weeks ahead. Economy class for trips under six hours.'],
    ['paragraph', 'Submit receipts within 30 days. Meals are covered up to 60 dollars per day while travelling.'],
  ],
  'Design review notes': [
    ['paragraph', 'The new sidebar groups pages by team. Reviewers asked for keyboard shortcuts to collapse sections.'],
    ['paragraph', 'Dark mode colors fail contrast checks on secondary text; design will adjust the palette.'],
  ],
  'Hiring process': [
    ['paragraph', 'Interns go through a recruiter call, one technical interview and a project discussion.'],
    ['paragraph', 'Interviewers submit written feedback within 24 hours. Offers are approved by the hiring committee.'],
  ],
  'Security practices': [
    ['paragraph', 'Rotate API keys every 90 days. Never paste secrets into chat; use the secrets manager.'],
    ['paragraph', 'All laptops use full disk encryption and a password manager.'],
  ],
  'Weekly team sync': [
    ['paragraph', 'Monday 10am stand-up. Each person shares what shipped, what is next and what is blocking them.'],
    ['paragraph', 'Demo day is the last Friday of each month.'],
  ],
  'Customer feedback summary': [
    ['paragraph', 'Teams love templates but find sharing settings confusing. Several asked for guest access with view-only links.'],
    ['paragraph', 'Large pages feel slow on older phones.'],
  ],
  'Incident postmortem: search outage': [
    ['paragraph', 'Search was down for 42 minutes after an index migration filled the disk.'],
    ['paragraph', 'Action items: alert on disk usage at 80 percent and test migrations on a copy of production data.'],
  ],
};

/** Question, and the page that answers it. Some use the page's words, some say it differently. */
const QUESTIONS: [string, string][] = [
  ['how do I set up my laptop', 'Engineering onboarding'],
  ['what should I install on day one', 'Engineering onboarding'],
  ['who gives me staging access', 'Engineering onboarding'],
  ['pager went off what do I do', 'On-call runbook'],
  ['database queries are slow', 'On-call runbook'],
  ['how to undo a bad deploy', 'On-call runbook'],
  ['when is the offline mode beta', 'Q3 product roadmap'],
  ['page load time target', 'Q3 product roadmap'],
  ['public API plans', 'Q3 product roadmap'],
  ['how much can I spend on food when travelling', 'Travel and expenses policy'],
  ['deadline for expense receipts', 'Travel and expenses policy'],
  ['can I fly business class', 'Travel and expenses policy'],
  ['feedback on the new sidebar', 'Design review notes'],
  ['dark mode contrast problems', 'Design review notes'],
  ['what interviews do interns have', 'Hiring process'],
  ['when is interview feedback due', 'Hiring process'],
  ['how often to rotate keys', 'Security practices'],
  ['where should secrets be stored', 'Security practices'],
  ['when is the stand-up meeting', 'Weekly team sync'],
  ['monthly demo day', 'Weekly team sync'],
  ['what do customers complain about', 'Customer feedback summary'],
  ['guest view-only links request', 'Customer feedback summary'],
  ['why did search go down', 'Incident postmortem: search outage'],
  ['disk usage alert follow-up', 'Incident postmortem: search outage'],
];

async function main() {
  const db = createPool();
  await migrate(db);
  const embedder = createEmbedder();
  const { userId, ids } = await withTx(db, async (client) => {
    const u = await client.query<{ id: string }>(
      "INSERT INTO users (email, name, password_hash) VALUES ($1, 'Eval', 'x') RETURNING id",
      [`eval.${Date.now()}@example.com`],
    );
    const w = await client.query<{ id: string }>("INSERT INTO workspaces (name, created_by) VALUES ('Eval', $1) RETURNING id", [u.rows[0]!.id]);
    await client.query("INSERT INTO workspace_members VALUES ($1, $2, 'owner')", [w.rows[0]!.id, u.rows[0]!.id]);
    const map = new Map<string, string>();
    for (const [title, body] of Object.entries(PAGES)) {
      map.set(await createPage(client, { workspaceId: w.rows[0]!.id, parentId: null, title, createdBy: u.rows[0]!.id, body }), title);
    }
    return { userId: u.rows[0]!.id, ids: map };
  });
  for (const id of ids.keys()) await indexPage(db, embedder, id);

  const rows: string[] = [];
  for (const mode of ['keyword', 'vector', 'hybrid'] as SearchMode[]) {
    let r1 = 0;
    let r3 = 0;
    let mrr = 0;
    for (const [q, expected] of QUESTIONS) {
      const hits = await search(db, embedder, userId, q, { mode, limit: 10 });
      const titles = [...new Set(hits.map((h) => h.title))];
      const rank = titles.indexOf(expected) + 1;
      if (rank === 1) r1++;
      if (rank >= 1 && rank <= 3) r3++;
      if (rank >= 1) mrr += 1 / rank;
    }
    const n = QUESTIONS.length;
    rows.push(`| ${mode} | ${((r1 / n) * 100).toFixed(0)}% | ${((r3 / n) * 100).toFixed(0)}% | ${(mrr / n).toFixed(2)} |`);
  }
  console.log(`## Search quality (${QUESTIONS.length} questions, ${Object.keys(PAGES).length} pages, embeddings: ${embedder.name})\n`);
  console.log('| Search | Recall@1 | Recall@3 | MRR |\n| --- | --- | --- | --- |');
  console.log(rows.join('\n'));
  await db.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
