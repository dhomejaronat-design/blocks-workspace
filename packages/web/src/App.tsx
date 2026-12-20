import { useCallback, useEffect, useState } from 'react';
import { AuthScreen } from './components/AuthScreen';
import { AskPanel, SearchDialog } from './components/Dialogs';
import { PageView } from './components/PageView';
import { Sidebar } from './components/Sidebar';
import { api, session, type PageInfo, type User } from './lib/api';
import { Connection } from './lib/connection';

const PAGES_KEY = 'blocks.pages';

/** Routes look like #/p/<pageId> or #/p/<pageId>/<blockId>. */
function readRoute(): { pageId: string | null; blockId: string | null } {
  const m = /^#\/p\/([0-9a-f-]{36})(?:\/([0-9a-f-]{36}))?/.exec(location.hash);
  return { pageId: m?.[1] ?? null, blockId: m?.[2] ?? null };
}

export function App() {
  const [auth, setAuth] = useState<{ token: string; user: User } | null>(() =>
    session.token && session.user ? { token: session.token, user: session.user } : null,
  );
  if (!auth) return <AuthScreen onSignedIn={(token, user) => setAuth({ token, user })} />;
  return <Workspace token={auth.token} user={auth.user} onSignOut={() => (session.clear(), setAuth(null))} />;
}

function Workspace({ token, user, onSignOut }: { token: string; user: User; onSignOut: () => void }) {
  // Created in an effect (not useMemo) so React's strict-mode double mount gets a fresh socket.
  const [conn, setConn] = useState<Connection | null>(null);
  useEffect(() => {
    const c = new Connection(token);
    setConn(c);
    return () => c.close();
  }, [token]);

  const [pages, setPages] = useState<PageInfo[]>(() => {
    try {
      return JSON.parse(localStorage.getItem(PAGES_KEY) ?? '[]') as PageInfo[];
    } catch {
      return [];
    }
  });
  const [route, setRoute] = useState(readRoute);
  const [searching, setSearching] = useState(false);
  const [asking, setAsking] = useState(false);
  /** A page that was just created: its title gets the focus once it loads. */
  const [freshPage, setFreshPage] = useState<string | null>(null);

  const refreshPages = useCallback(async () => {
    try {
      const { pages: list } = await api.pages();
      setPages(list);
      localStorage.setItem(PAGES_KEY, JSON.stringify(list));
      return list;
    } catch {
      return null; // offline: keep the cached list
    }
  }, []);

  useEffect(() => {
    void refreshPages().then((list) => {
      if (!readRoute().pageId && list?.[0]) location.hash = `#/p/${list[0].id}`;
    });
    const onHash = () => setRoute(readRoute());
    const onFocus = () => void refreshPages();
    window.addEventListener('hashchange', onHash);
    window.addEventListener('focus', onFocus);
    const timer = setInterval(() => void refreshPages(), 15_000);
    return () => {
      window.removeEventListener('hashchange', onHash);
      window.removeEventListener('focus', onFocus);
      clearInterval(timer);
    };
  }, [refreshPages]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSearching(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const open = (pageId: string, blockId?: string) => {
    location.hash = blockId ? `#/p/${pageId}/${blockId}` : `#/p/${pageId}`;
  };

  const newPage = async (parentId: string | null) => {
    try {
      const { id } = await api.createPage({ parentId, title: '' });
      await refreshPages();
      setFreshPage(id);
      open(id);
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Could not create the page');
    }
  };

  const deletePage = async (id: string) => {
    await api.deletePage(id);
    const list = await refreshPages();
    const next = list?.find((p) => p.id !== id);
    if (next) open(next.id);
    else location.hash = '';
  };

  // Keep sidebar titles in step with the open page as the user types.
  const onTitle = useCallback((id: string, title: string, icon: string | null) => {
    setPages((list) => list.map((p) => (p.id === id && (p.title !== title || p.icon !== icon) ? { ...p, title, icon } : p)));
  }, []);

  return (
    <div className={asking ? 'app with-ask' : 'app'}>
      <Sidebar
        user={user}
        pages={pages}
        currentId={route.pageId}
        onOpen={open}
        onNewPage={newPage}
        onSearch={() => setSearching(true)}
        onAsk={() => setAsking(true)}
        onSignOut={onSignOut}
      />
      <div className="main">
        {route.pageId && conn ? (
          <PageView
            key={route.pageId}
            conn={conn}
            pageId={route.pageId}
            selfId={user.id}
            highlight={route.blockId}
            focusTitle={freshPage === route.pageId}
            onOpenPage={open}
            onTitle={onTitle}
            onCreateSubpage={(parentId) => void newPage(parentId)}
            onDeleted={(id) => void deletePage(id)}
          />
        ) : route.pageId ? null : (
          <div className="page empty-state">
            <h2>No page open</h2>
            <button className="primary" onClick={() => void newPage(null)}>
              Create a page
            </button>
          </div>
        )}
      </div>
      {asking && <AskPanel onClose={() => setAsking(false)} onOpen={open} />}
      {searching && <SearchDialog onClose={() => setSearching(false)} onOpen={open} />}
    </div>
  );
}
