import { useState } from 'react';
import type { PageInfo, User } from '../lib/api';

interface Props {
  user: User;
  pages: PageInfo[];
  currentId: string | null;
  onOpen: (id: string) => void;
  onNewPage: (parentId: string | null) => void;
  onSearch: () => void;
  onAsk: () => void;
  onSignOut: () => void;
}

export function Sidebar(props: Props) {
  const [open, setOpen] = useState<Set<string>>(new Set());
  const ids = new Set(props.pages.map((p) => p.id));
  // Pages shared with you whose parent you can't see become top-level for you.
  const roots = props.pages.filter((p) => !p.parentId || !ids.has(p.parentId));
  const childrenOf = (id: string) => props.pages.filter((p) => p.parentId === id);
  const sortByTitle = (list: PageInfo[]) => [...list].sort((a, b) => (a.title || 'Untitled').localeCompare(b.title || 'Untitled'));

  const Item = ({ page, depth }: { page: PageInfo; depth: number }) => {
    const kids = childrenOf(page.id);
    const expanded = open.has(page.id);
    return (
      <>
        <div
          className={page.id === props.currentId ? 'nav-item active' : 'nav-item'}
          style={{ paddingLeft: 8 + depth * 14 }}
          onClick={() => props.onOpen(page.id)}
        >
          <button
            className="chevron"
            aria-label={expanded ? 'Collapse' : 'Expand'}
            style={{ visibility: kids.length ? 'visible' : 'hidden' }}
            onClick={(e) => {
              e.stopPropagation();
              const next = new Set(open);
              if (expanded) next.delete(page.id);
              else next.add(page.id);
              setOpen(next);
            }}
          >
            {expanded ? '▾' : '▸'}
          </button>
          <span className="nav-icon">{page.icon ?? '📄'}</span>
          <span className="nav-title">{page.title || 'Untitled'}</span>
          {page.role !== 'viewer' && (
            <button
              className="nav-add"
              title="Add a page inside"
              onClick={(e) => {
                e.stopPropagation();
                setOpen(new Set(open).add(page.id));
                props.onNewPage(page.id);
              }}
            >
              +
            </button>
          )}
        </div>
        {expanded && sortByTitle(kids).map((k) => <Item key={k.id} page={k} depth={depth + 1} />)}
      </>
    );
  };

  return (
    <aside className="sidebar">
      <div className="workspace-name">
        <span className="avatar">{props.user.name[0]}</span>
        <span className="nav-title">{props.user.name}'s Workspace</span>
      </div>
      <button className="nav-action" onClick={props.onSearch}>
        🔍 Search <kbd>Ctrl K</kbd>
      </button>
      <button className="nav-action" onClick={props.onAsk}>
        ✨ Ask AI
      </button>
      <div className="nav-section">Pages</div>
      <div className="nav-list">
        {sortByTitle(roots).map((p) => (
          <Item key={p.id} page={p} depth={0} />
        ))}
      </div>
      <button className="nav-action" onClick={() => props.onNewPage(null)}>
        + New page
      </button>
      <div className="sidebar-foot">
        <button className="link" onClick={props.onSignOut}>
          Sign out
        </button>
      </div>
    </aside>
  );
}
