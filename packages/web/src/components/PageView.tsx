import { roleAtLeast } from '@blocks/shared';
import { useEffect, useRef, useState } from 'react';
import type { Connection } from '../lib/connection';
import { usePage } from '../lib/usePage';
import { ShareDialog } from './Dialogs';
import { PageEditor } from './Editor';

const ICONS = ['📄', '📝', '📌', '🚀', '📚', '🎯', '💡', '🗂️', '📅', '✅', '🧪', '🌱'];

interface Props {
  conn: Connection;
  pageId: string;
  selfId: string;
  highlight: string | null;
  focusTitle?: boolean;
  onOpenPage: (id: string, blockId?: string) => void;
  onTitle: (id: string, title: string, icon: string | null) => void;
  onCreateSubpage: (parentId: string) => void;
  onDeleted: (id: string) => void;
}

export function PageView(props: Props) {
  const { conn, pageId } = props;
  const page = usePage(conn, pageId);
  const { engine } = page;
  const doc = engine.view;
  const root = doc.page;
  const readOnly = !roleAtLeast(page.role ?? (page.loaded ? 'editor' : null), 'editor');
  const [sharing, setSharing] = useState(false);
  const [iconPicker, setIconPicker] = useState(false);
  const titleRef = useRef<HTMLTextAreaElement>(null);
  const lastPresence = useRef<string | null>(null);
  const title = String(root?.properties.title ?? '');
  const icon = (root?.properties.icon as string | undefined) ?? null;

  useEffect(() => {
    if (root) props.onTitle(pageId, title, icon);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [title, icon, pageId, Boolean(root)]);

  useEffect(() => {
    const el = titleRef.current;
    if (el && document.activeElement !== el && el.value !== title) el.value = title;
    if (el) {
      el.style.height = '0px';
      el.style.height = `${el.scrollHeight}px`;
    }
  });

  // A brand-new page starts with the cursor in its title (unless the user already clicked elsewhere).
  const focusedOnce = useRef(false);
  useEffect(() => {
    if (!props.focusTitle || !page.loaded || focusedOnce.current) return;
    focusedOnce.current = true;
    const active = document.activeElement;
    if (!active || active === document.body) titleRef.current?.focus();
  }, [props.focusTitle, page.loaded]);

  // Scroll to a block opened from search or an AI citation.
  useEffect(() => {
    if (!props.highlight || !page.loaded) return;
    document.querySelector(`[data-block-id="${props.highlight}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [props.highlight, page.loaded, page.tick]);

  const sendPresence = (blockId: string | null) => {
    if (lastPresence.current === blockId) return;
    lastPresence.current = blockId;
    conn.send({ type: 'presence', pageId, blockId });
  };

  if (page.missing) {
    return (
      <div className="page empty-state">
        <h2>This page isn't available</h2>
        <p className="muted">It was moved to the trash, or you don't have access to it.</p>
      </div>
    );
  }
  if (!page.loaded || !root) {
    return (
      <div className="page">
        <div className="skeleton title" />
        <div className="skeleton" />
        <div className="skeleton short" />
        {page.status === 'offline' && <p className="muted">You're offline and this page isn't saved on this device yet.</p>}
      </div>
    );
  }

  const others = page.presence.filter((u) => u.userId !== props.selfId);

  return (
    <div className="page-wrap">
      <header className="topbar">
        <div className="crumb">
          {icon ?? '📄'} {title || 'Untitled'}
        </div>
        <div className="topbar-right">
          <SyncStatus status={page.status} pending={page.pending} />
          <div className="presence">
            {others.map((u) => (
              <span key={u.userId} className="avatar" style={{ background: u.color }} title={`${u.name} is here`}>
                {u.name[0]}
              </span>
            ))}
          </div>
          {readOnly && <span className="badge">View only</span>}
          <button className="ghost" onClick={() => setSharing(true)}>
            Share
          </button>
          {!readOnly && (
            <button
              className="ghost"
              title="Move to trash"
              onClick={() => {
                if (confirm('Move this page and the pages inside it to the trash?')) props.onDeleted(pageId);
              }}
            >
              🗑
            </button>
          )}
        </div>
      </header>

      <main className="page">
        <div className="page-icon-row">
          <button className="page-icon" disabled={readOnly} onClick={() => setIconPicker((v) => !v)} title="Change icon">
            {icon ?? '📄'}
          </button>
          {iconPicker && (
            <div className="menu icon-menu">
              {ICONS.map((i) => (
                <button
                  key={i}
                  className="icon-choice"
                  onClick={() => {
                    engine.commit([{ kind: 'update', id: pageId, properties: { icon: i } }]);
                    setIconPicker(false);
                  }}
                >
                  {i}
                </button>
              ))}
            </div>
          )}
        </div>
        <textarea
          ref={titleRef}
          className="page-title"
          rows={1}
          defaultValue={title}
          placeholder="Untitled"
          readOnly={readOnly}
          onInput={(e) => engine.commit([{ kind: 'update', id: pageId, properties: { title: e.currentTarget.value } }])}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              (document.querySelector('.block-input') as HTMLTextAreaElement | null)?.focus();
            }
          }}
        />
        <PageEditor
          engine={engine}
          readOnly={readOnly}
          presence={page.presence}
          selfId={props.selfId}
          highlight={props.highlight}
          onFocusBlock={sendPresence}
          onOpenPage={(id) => props.onOpenPage(id)}
          onCreateSubpage={() => props.onCreateSubpage(pageId)}
        />
      </main>
      {sharing && <ShareDialog pageId={pageId} canShare={page.role === 'owner'} onClose={() => setSharing(false)} />}
    </div>
  );
}

function SyncStatus({ status, pending }: { status: string; pending: number }) {
  if (status === 'offline')
    return (
      <span className="status offline" title="Your edits are saved on this device and will sync when you're back online">
        ● Offline{pending ? ` · ${pending} unsynced` : ''}
      </span>
    );
  if (status === 'connecting') return <span className="status connecting">● Connecting…</span>;
  return <span className={pending ? 'status syncing' : 'status online'}>{pending ? '● Saving…' : '● Saved'}</span>;
}
