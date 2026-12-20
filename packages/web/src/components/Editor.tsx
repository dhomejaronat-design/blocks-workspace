import {
  TEXT_TYPES,
  TextCRDT,
  type BlockType,
  type DocBlock,
  type ItemId,
  type Op,
  type PresenceUser,
  type SyncEngine,
} from '@blocks/shared';
import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent } from 'react';

// ---------- block types and shortcuts ----------

interface TypeOption {
  type: BlockType | 'subpage';
  label: string;
  hint: string;
  icon: string;
}

export const TYPE_OPTIONS: TypeOption[] = [
  { type: 'paragraph', label: 'Text', hint: 'Plain text', icon: 'Aa' },
  { type: 'heading1', label: 'Heading 1', hint: '#', icon: 'H1' },
  { type: 'heading2', label: 'Heading 2', hint: '##', icon: 'H2' },
  { type: 'heading3', label: 'Heading 3', hint: '###', icon: 'H3' },
  { type: 'todo', label: 'To-do list', hint: '[]', icon: '☐' },
  { type: 'bullet', label: 'Bulleted list', hint: '-', icon: '•' },
  { type: 'numbered', label: 'Numbered list', hint: '1.', icon: '1.' },
  { type: 'quote', label: 'Quote', hint: '>', icon: '❝' },
  { type: 'callout', label: 'Callout', hint: 'Highlighted note', icon: '💡' },
  { type: 'code', label: 'Code', hint: '```', icon: '</>' },
  { type: 'divider', label: 'Divider', hint: '---', icon: '—' },
  { type: 'subpage', label: 'Page', hint: 'A page inside this one', icon: '📄' },
];

/** Typing one of these at the start of a block turns it into that type. */
const MARKDOWN: [string, BlockType][] = [
  ['### ', 'heading3'],
  ['## ', 'heading2'],
  ['# ', 'heading1'],
  ['[] ', 'todo'],
  ['- ', 'bullet'],
  ['* ', 'bullet'],
  ['1. ', 'numbered'],
  ['> ', 'quote'],
  ['```', 'code'],
  ['---', 'divider'],
];

/** Pressing Enter in these keeps the same type on the new line. */
const CONTINUES: ReadonlySet<BlockType> = new Set(['todo', 'bullet', 'numbered']);

const PLACEHOLDER: Partial<Record<BlockType, string>> = {
  heading1: 'Heading 1',
  heading2: 'Heading 2',
  heading3: 'Heading 3',
  todo: 'To-do',
  bullet: 'List',
  numbered: 'List',
  quote: 'Quote',
  callout: 'Type something…',
  code: 'Code',
};

// ---------- editor context ----------

interface FocusRequest {
  id: string;
  caret: number | 'start' | 'end';
  nonce: number;
}

interface EditorCtx {
  engine: SyncEngine;
  readOnly: boolean;
  focus: FocusRequest | null;
  requestFocus: (id: string, caret: FocusRequest['caret']) => void;
  order: string[];
  others: Map<string, PresenceUser[]>;
  highlight: string | null;
  onFocusBlock: (id: string | null) => void;
  onOpenPage: (id: string) => void;
  onCreateSubpage: (afterBlockId: string) => void;
}

const Ctx = createContext<EditorCtx | null>(null);
const useEditor = (): EditorCtx => {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('Editor context missing');
  return ctx;
};

/** Ops that create a block, with optional starting text. */
function createOps(engine: SyncEngine, parentId: string, afterId: string | null, type: BlockType, text = ''): { id: string; ops: Op[] } {
  const id = crypto.randomUUID();
  const crdt = new TextCRDT(engine.view.session);
  const ins = crdt.insert(0, text);
  return {
    id,
    ops: [
      {
        kind: 'create',
        id,
        type,
        parentId,
        afterId,
        ...(type === 'todo' ? { properties: { checked: false } } : {}),
        ...(ins ? { text: [ins] } : {}),
      },
    ],
  };
}

// ---------- page editor ----------

export interface PageEditorProps {
  engine: SyncEngine;
  readOnly: boolean;
  presence: PresenceUser[];
  selfId: string;
  highlight: string | null;
  onFocusBlock: (id: string | null) => void;
  onOpenPage: (id: string) => void;
  onCreateSubpage: (afterBlockId: string | null) => void;
}

export function PageEditor(props: PageEditorProps) {
  const { engine } = props;
  const doc = engine.view;
  const [focus, setFocus] = useState<FocusRequest | null>(null);
  const nonce = useRef(0);

  // Reading order of every visible block, for arrow keys and merging lines.
  const order: string[] = [];
  const walk = (id: string): void => {
    for (const child of doc.children(id)) {
      order.push(child.id);
      if (child.type !== 'page') walk(child.id);
    }
  };
  walk(doc.pageId);

  const others = useMemo(() => {
    const map = new Map<string, PresenceUser[]>();
    for (const u of props.presence) {
      if (u.userId === props.selfId || !u.blockId) continue;
      map.set(u.blockId, [...(map.get(u.blockId) ?? []), u]);
    }
    return map;
  }, [props.presence, props.selfId]);

  const ctx: EditorCtx = {
    engine,
    readOnly: props.readOnly,
    focus,
    requestFocus: (id, caret) => setFocus({ id, caret, nonce: ++nonce.current }),
    order,
    others,
    highlight: props.highlight,
    onFocusBlock: props.onFocusBlock,
    onOpenPage: props.onOpenPage,
    onCreateSubpage: props.onCreateSubpage,
  };

  const children = doc.children(doc.pageId);

  const addFirstBlock = () => {
    if (props.readOnly) return;
    const last = children[children.length - 1];
    if (last && last.type === 'paragraph' && last.text.length === 0) return ctx.requestFocus(last.id, 'start');
    const { id, ops } = createOps(engine, doc.pageId, last?.id ?? null, 'paragraph');
    engine.commit(ops);
    ctx.requestFocus(id, 'start');
  };

  return (
    <Ctx.Provider value={ctx}>
      <div className="blocks">
        <BlockList blocks={children} />
        {!props.readOnly && <div className="click-to-add" onClick={addFirstBlock} aria-label="Add a block" />}
      </div>
    </Ctx.Provider>
  );
}

function BlockList({ blocks }: { blocks: DocBlock[] }) {
  let n = 0;
  return (
    <>
      {blocks.map((b) => {
        n = b.type === 'numbered' ? n + 1 : 0;
        return <BlockRow key={b.id} block={b} number={n} />;
      })}
    </>
  );
}

// ---------- one block ----------

function BlockRow({ block, number }: { block: DocBlock; number: number }) {
  const ed = useEditor();
  const { engine } = ed;
  const doc = engine.view;
  const ref = useRef<HTMLTextAreaElement>(null);
  const anchor = useRef<{ start: ItemId | null; end: ItemId | null }>({ start: null, end: null });
  const composing = useRef(false);
  const [slash, setSlash] = useState<{ query: string; index: number } | null>(null);
  const [menu, setMenu] = useState(false);
  const [drop, setDrop] = useState<'above' | 'below' | null>(null);
  const text = block.text.toString();
  const children = doc.children(block.id);
  const others = ed.others.get(block.id);

  // Keep the textarea in step with the document, and keep the caret where it was
  // even when someone else typed earlier in the same line.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || composing.current) return;
    if (el.value !== text) {
      const focused = document.activeElement === el;
      el.value = text;
      if (focused) {
        const crdt = doc.blocks.get(block.id)?.text;
        if (crdt) el.setSelectionRange(crdt.indexOfAnchor(anchor.current.start), crdt.indexOfAnchor(anchor.current.end));
      }
    }
    el.style.height = '0px';
    el.style.height = `${el.scrollHeight}px`;
  });

  useEffect(() => {
    const el = ref.current;
    if (!el || !ed.focus || ed.focus.id !== block.id) return;
    el.focus();
    const pos = ed.focus.caret === 'start' ? 0 : ed.focus.caret === 'end' ? el.value.length : ed.focus.caret;
    el.setSelectionRange(pos, pos);
    rememberCaret();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ed.focus?.nonce]);

  const rememberCaret = () => {
    const el = ref.current;
    const crdt = engine.view.blocks.get(block.id)?.text;
    if (!el || !crdt) return;
    anchor.current = { start: crdt.anchorAt(el.selectionStart), end: crdt.anchorAt(el.selectionEnd) };
  };

  const siblings = () => (block.parentId ? doc.children(block.parentId) : []);
  const prevSibling = () => {
    const s = siblings();
    return s[s.findIndex((b) => b.id === block.id) - 1];
  };
  const visibleNeighbor = (dir: -1 | 1) => {
    const i = ed.order.indexOf(block.id);
    for (let j = i + dir; j >= 0 && j < ed.order.length; j += dir) {
      const b = doc.blocks.get(ed.order[j] as string);
      if (b && TEXT_TYPES.has(b.type) && b.type !== 'page') return b;
    }
    return undefined;
  };

  const setType = (type: BlockType) => engine.commit([{ kind: 'setType', id: block.id, type }]);

  const onInput = () => {
    const el = ref.current;
    if (!el || composing.current) return;
    let value = el.value;
    // Markdown-style shortcuts at the start of a line.
    if (block.type === 'paragraph') {
      for (const [prefix, type] of MARKDOWN) {
        if (value.startsWith(prefix) && el.selectionStart === prefix.length) {
          value = value.slice(prefix.length);
          el.value = value;
          engine.setText(block.id, value);
          setType(type);
          if (type === 'divider') {
            const next = createOps(engine, block.parentId as string, block.id, 'paragraph');
            engine.commit(next.ops);
            ed.requestFocus(next.id, 'start');
          }
          return;
        }
      }
    }
    engine.setText(block.id, value);
    rememberCaret();
    if (value.startsWith('/') && !value.includes(' ') && !value.includes('\n')) setSlash({ query: value.slice(1), index: 0 });
    else if (slash) setSlash(null);
  };

  const options = slash
    ? TYPE_OPTIONS.filter((o) => (o.label + ' ' + o.type).toLowerCase().includes(slash.query.toLowerCase()))
    : [];

  const choose = (opt: TypeOption) => {
    setSlash(null);
    if (ref.current) ref.current.value = '';
    engine.setText(block.id, '');
    if (opt.type === 'subpage') {
      ed.onCreateSubpage(block.id);
      return;
    }
    setType(opt.type);
    if (opt.type === 'divider') {
      const next = createOps(engine, block.parentId as string, block.id, 'paragraph');
      engine.commit(next.ops);
      ed.requestFocus(next.id, 'start');
    } else ed.requestFocus(block.id, 'start');
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const el = e.currentTarget;
    if (slash && options.length) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const step = e.key === 'ArrowDown' ? 1 : -1;
        setSlash({ ...slash, index: (slash.index + step + options.length) % options.length });
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        choose(options[slash.index] as TypeOption);
        return;
      }
      if (e.key === 'Escape') {
        setSlash(null);
        return;
      }
    }
    const atStart = el.selectionStart === 0 && el.selectionEnd === 0;

    if (e.key === 'Enter' && !e.shiftKey && block.type !== 'code') {
      e.preventDefault();
      // Enter on an empty list item leaves the list.
      if (el.value === '' && block.type !== 'paragraph') {
        setType('paragraph');
        return;
      }
      const before = el.value.slice(0, el.selectionStart);
      const after = el.value.slice(el.selectionEnd);
      engine.setText(block.id, before);
      const type: BlockType = CONTINUES.has(block.type) ? block.type : 'paragraph';
      const next = createOps(engine, block.parentId as string, block.id, type, after);
      engine.commit(next.ops);
      ed.requestFocus(next.id, 'start');
      return;
    }
    if (e.key === 'Enter' && block.type === 'code' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      const next = createOps(engine, block.parentId as string, block.id, 'paragraph');
      engine.commit(next.ops);
      ed.requestFocus(next.id, 'start');
      return;
    }
    if (e.key === 'Backspace' && atStart) {
      if (block.type !== 'paragraph') {
        e.preventDefault();
        setType('paragraph');
        return;
      }
      const prev = visibleNeighbor(-1);
      if (!prev) return;
      e.preventDefault();
      // Join this line onto the end of the one above.
      const prevText = prev.text.toString();
      engine.setText(prev.id, prevText + el.value);
      const moves: Op[] = children.map((c) => ({ kind: 'move', id: c.id, parentId: prev.id }));
      engine.commit([...moves, { kind: 'delete', id: block.id }]);
      ed.requestFocus(prev.id, prevText.length);
      return;
    }
    if (e.key === 'Tab') {
      e.preventDefault();
      if (e.shiftKey) {
        const parent = block.parentId ? doc.blocks.get(block.parentId) : undefined;
        if (parent && parent.id !== doc.pageId && parent.parentId) {
          engine.commit([{ kind: 'move', id: block.id, parentId: parent.parentId, afterId: parent.id }]);
        }
      } else {
        const prev = prevSibling();
        if (prev && prev.type !== 'page') engine.commit([{ kind: 'move', id: block.id, parentId: prev.id }]);
      }
      ed.requestFocus(block.id, el.selectionStart);
      return;
    }
    if (e.key === 'ArrowUp' && el.selectionStart === 0) {
      const prev = visibleNeighbor(-1);
      if (prev) {
        e.preventDefault();
        ed.requestFocus(prev.id, 'end');
      }
      return;
    }
    if (e.key === 'ArrowDown' && el.selectionEnd === el.value.length) {
      const next = visibleNeighbor(1);
      if (next) {
        e.preventDefault();
        ed.requestFocus(next.id, 'start');
      }
    }
  };

  // ---------- drag and drop ----------

  const onDragStart = (e: DragEvent) => {
    e.dataTransfer.setData('application/x-block', block.id);
    e.dataTransfer.effectAllowed = 'move';
  };
  const onDragOver = (e: DragEvent) => {
    if (ed.readOnly || !e.dataTransfer.types.includes('application/x-block')) return;
    e.preventDefault();
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    setDrop(e.clientY < rect.top + rect.height / 2 ? 'above' : 'below');
  };
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    const dragged = e.dataTransfer.getData('application/x-block');
    const where = drop;
    setDrop(null);
    if (!dragged || dragged === block.id || !block.parentId) return;
    const prev = prevSibling();
    const afterId = where === 'below' ? block.id : (prev?.id ?? null);
    if (afterId === dragged) return;
    engine.commit([{ kind: 'move', id: dragged, parentId: block.parentId, afterId }]);
  };

  // ---------- render ----------

  const classes = ['block', `block-${block.type}`];
  if (ed.highlight === block.id) classes.push('block-highlight');
  if (drop) classes.push(`drop-${drop}`);
  if (block.type === 'todo' && block.properties.checked) classes.push('checked');

  let body;
  if (block.type === 'page') {
    const title = String(block.properties.title || 'Untitled');
    body = (
      <button className="subpage-link" onClick={() => ed.onOpenPage(block.id)}>
        <span className="subpage-icon">{String(block.properties.icon ?? '📄')}</span>
        <span className="subpage-title">{title}</span>
      </button>
    );
  } else if (block.type === 'divider') {
    body = <hr className="divider" />;
  } else {
    body = (
      <div className="block-content">
        {block.type === 'todo' && (
          <input
            type="checkbox"
            className="todo-box"
            checked={Boolean(block.properties.checked)}
            disabled={ed.readOnly}
            onChange={(e) => engine.commit([{ kind: 'update', id: block.id, properties: { checked: e.target.checked } }])}
            aria-label="Done"
          />
        )}
        {block.type === 'bullet' && <span className="marker">•</span>}
        {block.type === 'numbered' && <span className="marker number">{number}.</span>}
        {block.type === 'callout' && <span className="marker callout-icon">💡</span>}
        <textarea
          ref={ref}
          className="block-input"
          defaultValue={text}
          rows={1}
          readOnly={ed.readOnly}
          spellCheck={block.type !== 'code'}
          placeholder={PLACEHOLDER[block.type] ?? (ed.readOnly ? '' : "Type '/' for commands")}
          onInput={onInput}
          onKeyDown={onKeyDown}
          onSelect={rememberCaret}
          onFocus={() => {
            rememberCaret();
            ed.onFocusBlock(block.id);
          }}
          onBlur={() => {
            ed.onFocusBlock(null);
            setTimeout(() => setSlash(null), 150);
          }}
          onCompositionStart={() => (composing.current = true)}
          onCompositionEnd={() => {
            composing.current = false;
            onInput();
          }}
        />
      </div>
    );
  }

  return (
    <div className="block-wrap">
      <div className={classes.join(' ')} onDragOver={onDragOver} onDragLeave={() => setDrop(null)} onDrop={onDrop} data-block-id={block.id}>
        {!ed.readOnly && (
          <div className="handles">
            <button
              className="handle"
              title="Add a block below"
              onClick={() => {
                const next = createOps(engine, block.parentId as string, block.id, 'paragraph');
                engine.commit(next.ops);
                ed.requestFocus(next.id, 'start');
              }}
            >
              +
            </button>
            <button className="handle drag" draggable onDragStart={onDragStart} title="Drag to move, click for options" onClick={() => setMenu((m) => !m)}>
              ⋮⋮
            </button>
          </div>
        )}
        {body}
        {others && (
          <div className="typing-here" title={`${others.map((o) => o.name).join(', ')} editing`}>
            {others.map((o) => (
              <span key={o.userId} className="avatar small" style={{ background: o.color }}>
                {o.name[0]}
              </span>
            ))}
          </div>
        )}
        {slash && options.length > 0 && (
          <div className="menu slash-menu" role="listbox">
            <div className="menu-label">Basic blocks</div>
            {options.map((o, i) => (
              <button key={o.type} className={i === slash.index ? 'menu-item active' : 'menu-item'} onMouseDown={(e) => (e.preventDefault(), choose(o))}>
                <span className="menu-icon">{o.icon}</span>
                <span>
                  <span className="menu-title">{o.label}</span>
                  <span className="menu-hint">{o.hint}</span>
                </span>
              </button>
            ))}
          </div>
        )}
        {menu && (
          <div className="menu block-menu" onMouseLeave={() => setMenu(false)}>
            <div className="menu-label">Turn into</div>
            {TYPE_OPTIONS.filter((o) => o.type !== 'subpage' && block.type !== 'page').map((o) => (
              <button key={o.type} className="menu-item" onClick={() => (setType(o.type as BlockType), setMenu(false))}>
                <span className="menu-icon">{o.icon}</span>
                <span className="menu-title">{o.label}</span>
              </button>
            ))}
            {block.type !== 'page' && (
              <button className="menu-item danger" onClick={() => (engine.commit([{ kind: 'delete', id: block.id }]), setMenu(false))}>
                <span className="menu-icon">🗑</span>
                <span className="menu-title">Delete</span>
              </button>
            )}
          </div>
        )}
      </div>
      {children.length > 0 && (
        <div className="block-children">
          <BlockList blocks={children} />
        </div>
      )}
    </div>
  );
}
