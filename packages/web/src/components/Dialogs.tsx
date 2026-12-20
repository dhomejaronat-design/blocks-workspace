import type { Role } from '@blocks/shared';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { api, type Answer, type SearchHit } from '../lib/api';

function Modal({ onClose, children, className = '' }: { onClose: () => void; children: ReactNode; className?: string }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="overlay" onMouseDown={onClose}>
      <div className={`dialog ${className}`} onMouseDown={(e) => e.stopPropagation()} role="dialog">
        {children}
      </div>
    </div>
  );
}

/** Highlight query words in a passage. */
function Highlight({ text, query }: { text: string; query: string }) {
  const words = query.toLowerCase().match(/[a-z0-9]{3,}/g) ?? [];
  if (!words.length) return <>{text}</>;
  const re = new RegExp(`(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi');
  return (
    <>
      {text.split(re).map((part, i) => (i % 2 === 1 ? <mark key={i}>{part}</mark> : <span key={i}>{part}</span>))}
    </>
  );
}

export function SearchDialog({ onClose, onOpen }: { onClose: () => void; onOpen: (pageId: string, blockId?: string) => void }) {
  const [q, setQ] = useState('');
  const [results, setResults] = useState<SearchHit[]>([]);
  const [active, setActive] = useState(0);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!q.trim()) {
      setResults([]);
      return;
    }
    setLoading(true);
    const t = setTimeout(() => {
      api
        .search(q)
        .then((r) => {
          setResults(r.results);
          setActive(0);
        })
        .catch(() => setResults([]))
        .finally(() => setLoading(false));
    }, 180);
    return () => clearTimeout(t);
  }, [q]);

  const open = (hit: SearchHit) => {
    onOpen(hit.pageId, hit.blockIds[0]);
    onClose();
  };

  return (
    <Modal onClose={onClose} className="search-dialog">
      <input
        autoFocus
        className="search-input"
        placeholder="Search your pages by words or meaning…"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') setActive((a) => Math.min(a + 1, results.length - 1));
          if (e.key === 'ArrowUp') setActive((a) => Math.max(a - 1, 0));
          if (e.key === 'Enter' && results[active]) open(results[active]);
        }}
      />
      <div className="results">
        {loading && !results.length && <div className="muted pad">Searching…</div>}
        {!loading && q && !results.length && <div className="muted pad">No matches in pages you can access.</div>}
        {results.map((r, i) => (
          <button key={i} className={i === active ? 'result active' : 'result'} onMouseEnter={() => setActive(i)} onClick={() => open(r)}>
            <div className="result-title">
              {r.icon ?? '📄'} {r.title}
            </div>
            <div className="result-snippet">
              <Highlight text={r.content.split('\n').slice(1).join(' ').slice(0, 200)} query={q} />
            </div>
          </button>
        ))}
      </div>
    </Modal>
  );
}

export function AskPanel({ onClose, onOpen }: { onClose: () => void; onOpen: (pageId: string, blockId?: string) => void }) {
  const [question, setQuestion] = useState('');
  const [history, setHistory] = useState<{ q: string; a: Answer | null; error?: string }[]>([]);
  const [busy, setBusy] = useState(false);
  const end = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // Braces matter: newer browsers return a Promise from scrollIntoView, and an effect must not return one.
    void end.current?.scrollIntoView({ behavior: 'smooth' });
  }, [history]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const q = question.trim();
    if (!q || busy) return;
    setQuestion('');
    setBusy(true);
    setHistory((h) => [...h, { q, a: null }]);
    try {
      const a = await api.ask(q);
      setHistory((h) => h.map((x, i) => (i === h.length - 1 ? { q, a } : x)));
    } catch (err) {
      setHistory((h) => h.map((x, i) => (i === h.length - 1 ? { q, a: null, error: err instanceof Error ? err.message : 'Failed' } : x)));
    } finally {
      setBusy(false);
    }
  };

  /** Turn "[2]" markers into links to the cited block. */
  const renderAnswer = (a: Answer) =>
    a.answer.split(/(\[\d+\])/).map((part, i) => {
      const m = /^\[(\d+)\]$/.exec(part);
      const cite = m ? a.citations.find((c) => c.n === Number(m[1])) : undefined;
      return cite ? (
        <button key={i} className="cite" title={cite.title} onClick={() => onOpen(cite.pageId, cite.blockId ?? undefined)}>
          {cite.n}
        </button>
      ) : (
        <span key={i}>{part}</span>
      );
    });

  return (
    <aside className="ask-panel">
      <div className="ask-head">
        <strong>✨ Ask your workspace</strong>
        <button className="icon-btn" onClick={onClose} aria-label="Close">
          ✕
        </button>
      </div>
      <div className="ask-body">
        {history.length === 0 && (
          <div className="muted">
            Ask anything about pages you can access. Answers quote your pages and link to where each fact came from.
            <div className="examples">
              {['What is on my to-do list?', 'Summarize the getting started page'].map((ex) => (
                <button key={ex} className="chip" onClick={() => setQuestion(ex)}>
                  {ex}
                </button>
              ))}
            </div>
          </div>
        )}
        {history.map((h, i) => (
          <div key={i} className="qa">
            <div className="q">{h.q}</div>
            {h.error && <div className="error">{h.error}</div>}
            {!h.a && !h.error && <div className="muted">Reading your pages…</div>}
            {h.a && (
              <div className="a">
                <p>{renderAnswer(h.a)}</p>
                {h.a.citations.length > 0 && (
                  <div className="sources">
                    {h.a.citations.map((c) => (
                      <button key={c.n} className="source" onClick={() => onOpen(c.pageId, c.blockId ?? undefined)}>
                        <span className="cite">{c.n}</span> {c.title}
                      </button>
                    ))}
                  </div>
                )}
                {h.a.mode === 'extractive' && <div className="muted tiny">No AI key set on the server, so this quotes the best matching passages.</div>}
              </div>
            )}
          </div>
        ))}
        <div ref={end} />
      </div>
      <form className="ask-form" onSubmit={submit}>
        <input value={question} onChange={(e) => setQuestion(e.target.value)} placeholder="Ask a question…" maxLength={1000} />
        <button className="primary" disabled={busy || !question.trim()}>
          Ask
        </button>
      </form>
    </aside>
  );
}

export function ShareDialog({ pageId, canShare, onClose }: { pageId: string; canShare: boolean; onClose: () => void }) {
  const [people, setPeople] = useState<{ id: string; name: string; email: string; role: Role }[]>([]);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<Role>('editor');
  const [error, setError] = useState('');

  const load = () => api.sharing(pageId).then((r) => setPeople(r.people));
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageId]);

  const change = async (target: string, next: Role | null) => {
    setError('');
    try {
      await api.share(pageId, target, next);
      setEmail('');
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed');
    }
  };

  return (
    <Modal onClose={onClose} className="share-dialog">
      <h2>Share</h2>
      <p className="muted">People you add can open this page and every page inside it.</p>
      {canShare && (
        <form
          className="share-form"
          onSubmit={(e) => {
            e.preventDefault();
            void change(email, role);
          }}
        >
          <input type="email" placeholder="Email of someone with an account" value={email} onChange={(e) => setEmail(e.target.value)} required />
          <select value={role} onChange={(e) => setRole(e.target.value as Role)}>
            <option value="viewer">Can view</option>
            <option value="editor">Can edit</option>
            <option value="owner">Full access</option>
          </select>
          <button className="primary">Invite</button>
        </form>
      )}
      {error && <div className="error">{error}</div>}
      <div className="people">
        {people.length === 0 && <div className="muted">Only people in your workspace can see this page.</div>}
        {people.map((p) => (
          <div key={p.id} className="person">
            <span className="avatar">{p.name[0]}</span>
            <span className="person-name">
              {p.name}
              <span className="muted tiny"> {p.email}</span>
            </span>
            {canShare ? (
              <select value={p.role} onChange={(e) => void change(p.email, e.target.value === 'remove' ? null : (e.target.value as Role))}>
                <option value="viewer">Can view</option>
                <option value="editor">Can edit</option>
                <option value="owner">Full access</option>
                <option value="remove">Remove</option>
              </select>
            ) : (
              <span className="muted">{p.role}</span>
            )}
          </div>
        ))}
      </div>
    </Modal>
  );
}
