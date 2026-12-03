import { memo, useEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react';
import { act, invoke, projectDir, usd, type View } from './api';
import { ui, useView } from './store';
import { Icon, IconButton, MenuItem, Popover, SectionLabel, Spinner } from './widgets';
import { Hideable, useHidden } from './Hideable';
import { useListMotion } from './listMotion';
import { useTranslation } from './i18n';

const norm = (p: string) => p.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
const sameDir = (a: string, b: string) => norm(a) === norm(b);
/** A worktree's chats are listed under the repository it was made from. */
const sameProject = (path: string, cwd: string) => sameDir(path, projectDir(cwd));

/** "New project": a folder on this PC, picked with Scout's folder picker. */
export function addProject() {
  ui.set({ pickingFolder: true });
}

type SessionInfo = View['sessions'][number];

/** The project a chat's folder is listed as, or the folder's own name. */
export function useProjectName() {
  const projects = useView('projects');
  return (cwd: string) => projects.find((p) => sameProject(p.path, cwd))?.name ?? (cwd.replaceAll('\\', '/').replace(/\/+$/, '').split('/').pop() || cwd);
}

/** How a chat is doing, as a small mark before its title. Nothing done yet shows no mark; the first that applies wins. */
export function SessionDot({ s }: { s: SessionInfo }) {
  const { t } = useTranslation();
  const state = s.waiting ? 'asking' : s.running ? 'working' : s.errored ? 'error' : s.unread ? 'unread' : 'idle';
  if (state === 'idle') return null;
  const label = { asking: t('Sidebar.asking'), working: t('Sidebar.working'), error: t('Sidebar.error'), unread: t('Sidebar.unread') }[state];
  const mark = { asking: '?', error: '!', working: '', unread: '' }[state];
  return <span className={`session-dot ${state}`} title={label} aria-label={label}>{mark}</span>;
}

/** A row in a list that can be reordered by dragging: how it looks now, and where a press on it starts a drag. */
type RowDnd = {
  dragging: boolean;
  style: CSSProperties;
  onPointerDown: (e: ReactPointerEvent<HTMLDivElement>) => void;
};

type RowProps = { s: SessionInfo; current: boolean; project: string; dnd?: RowDnd };

/** Rows are drawn again only when what they show changed: the list is sent again every second (each "12s ago"), and
 *  hundreds of chats would all redraw. `dnd.onPointerDown` reads only refs, so an older one is as good as a new one. */
const sameRow = (a: RowProps, b: RowProps) => {
  const keys = Object.keys(b.s) as (keyof SessionInfo)[];
  return a.current === b.current && a.project === b.project && keys.length === Object.keys(a.s).length && keys.every((k) => a.s[k] === b.s[k])
    && a.dnd?.dragging === b.dnd?.dragging && a.dnd?.style.transform === b.dnd?.style.transform
    && a.dnd?.style.transition === b.dnd?.style.transition && a.dnd?.style.zIndex === b.dnd?.style.zIndex;
};

export const SessionRow = memo(function SessionRow({ s, current, project, dnd }: RowProps) {
  const { t } = useTranslation();
  const busy = s.running || s.waiting;
  return (
    <div
      className={`session-row two-line ${current ? 'selected' : ''} ${dnd?.dragging ? 'dragging' : ''}`}
      title={`${s.title}\n${s.cwd}`}
      data-chat-id={s.id}
      style={dnd?.style}
      onPointerDown={dnd?.onPointerDown}
    >
      <button type="button" className="session-open" onClick={() => { ui.set({ page: 'chat' }); act('openChat', { id: s.id }); }}>
        <span className="session-line">
          <SessionDot s={s} />
          <span className="session-title ellipsis grow">{s.title}</span>
        </span>
        <span className="session-line sub">
          <span className="ellipsis grow">{project}</span>
          <span className="tiny when">{s.ago}</span>
        </span>
      </button>
      <span className="row-actions">
        {s.done
          ? <IconButton icon="back" tip={t('Sidebar.move_back')} size={24} onClick={() => act('setDone', { id: s.id, done: false })} />
          : <IconButton icon="check" tip={busy ? t('Sidebar.still_working') : t('Sidebar.mark_done')} size={24} disabled={busy} onClick={() => act('setDone', { id: s.id, done: true })} />}
        <Popover width={160} trigger={(_, toggle) => <IconButton icon="more" tip={t('Sidebar.more')} size={24} onClick={toggle} />}>
          {(close) => (
            <>
              {s.done
                ? <MenuItem onClick={() => { close(); act('setDone', { id: s.id, done: false }); }}>{t('Sidebar.move_back')}</MenuItem>
                : <MenuItem disabled={busy} onClick={() => { close(); act('setDone', { id: s.id, done: true }); }}>{t('Sidebar.mark_done')}</MenuItem>}
              {/* The chat Scout is working in stays until it's done. */}
              <MenuItem disabled={s.running} onClick={() => { close(); ui.set({ deleting: { id: s.id, title: s.title } }); }}>{t('Sidebar.delete')}</MenuItem>
            </>
          )}
        </Popover>
      </span>
    </div>
  );
}, sameRow);

/** A chat being dragged: where every chat sat when the drag began, and how far the pointer has moved. */
type Drag = {
  id: string;
  dy: number;
  rows: { id: string; top: number; h: number }[];
  /** Dropped: the chats are sliding into their new places before the list is saved as that. */
  settling: boolean;
};

/** The order a drag would leave the chats in. The dragged chat passes another once its leading edge is past that
 *  one's middle, so half a row is enough, and the first and last places are as easy to reach as any other. */
function dragOrder(d: Drag): string[] {
  const from = d.rows.findIndex((r) => r.id === d.id);
  const me = d.rows[from];
  const top = me.top + d.dy;
  const bottom = top + me.h;
  const others = d.rows.filter((r) => r.id !== d.id);
  let at = 0;
  others.forEach((r, k) => {
    const mid = r.top + r.h / 2;
    // Chats above it stay above until its top edge rises past their middle; ones below come above once its bottom edge passes theirs.
    if (k < from ? mid < top : mid < bottom) at++;
  });
  const ids = others.map((r) => r.id);
  ids.splice(at, 0, d.id);
  return ids;
}

const SLIDE = 'transform 180ms cubic-bezier(.2, .8, .2, 1)';

/** Every chat across every project, newest first: Recent, or the ones marked Done. Press and drag a chat to move it within its list. */
function ChatList({ done }: { done: boolean }) {
  const sessions = useView('sessions');
  const chat = useView('chat');
  const projectName = useProjectName();
  const { t } = useTranslation();
  const rows = sessions.filter((s) => !!s.done === done);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const listRef = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  // Read by the window listeners, which outlive any one render.
  const dragRef = useRef<Drag | null>(null);
  const put = (d: Drag | null) => { dragRef.current = d; setDrag(d); };
  // The order the last drop left, shown until the saved list comes back from the app.
  const [order, setOrder] = useState<string[] | null>(null);
  // The one frame after a drop when the rows take their new places: no sliding, or they'd slide by twice the distance.
  const [instant, setInstant] = useState(false);
  const suppressClick = useRef(false);
  const stopListening = useRef<(() => void) | null>(null);
  // The dropped order is kept until the app's list agrees with it (or chats come or go), so a list sent before the
  // app saved the new order can't flick the old one back for a moment.
  const rowKey = rows.map((r) => r.id).join(' ');
  useEffect(() => {
    if (!order) return;
    const now = rowKey ? rowKey.split(' ') : [];
    const sameSet = now.length === order.length && order.every((id) => byId.has(id));
    if (!sameSet || now.every((id, i) => id === order[i])) setOrder(null);
  }, [rowKey]);
  useEffect(() => () => stopListening.current?.(), []);

  const motion = useListMotion(listRef, !!drag || instant);

  const shown = order && order.length === rows.length && order.every((id) => byId.has(id)) ? order : rows.map((r) => r.id);
  const ids = drag ? drag.rows.map((r) => r.id) : shown;
  const next = drag ? dragOrder(drag) : null;
  // How far a chat has to move to reach its slot in the new order (the dragged one follows the pointer until the drop).
  const shift = (id: string): number => {
    if (!drag || !next) return 0;
    if (id === drag.id && !drag.settling) return drag.dy;
    const own = drag.rows.find((r) => r.id === id)!;
    return drag.rows[next.indexOf(id)].top - own.top;
  };

  const onPointerDown = (id: string, e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest('.row-actions')) return;
    const startY = e.clientY;
    const clamp = (rowsNow: Drag['rows'], dy: number) => {
      const me = rowsNow.find((r) => r.id === id)!;
      const first = rowsNow[0];
      const last = rowsNow[rowsNow.length - 1];
      return Math.max(first.top - me.top, Math.min(last.top + last.h - (me.top + me.h), dy));
    };
    const move = (m: PointerEvent) => {
      const cur = dragRef.current;
      if (cur) { put({ ...cur, dy: clamp(cur.rows, m.clientY - startY) }); return; }
      // A small wobble is still a click on the chat; only a real move starts the drag.
      if (Math.abs(m.clientY - startY) < 5) return;
      const els = listRef.current?.querySelectorAll<HTMLElement>('[data-chat-id]');
      if (!els) return;
      const rowsNow = [...els].map((el) => {
        const r = el.getBoundingClientRect();
        return { id: el.dataset.chatId!, top: r.top, h: r.height };
      });
      put({ id, dy: clamp(rowsNow, m.clientY - startY), rows: rowsNow, settling: false });
    };
    const up = () => {
      stopListening.current?.();
      stopListening.current = null;
      const d = dragRef.current;
      if (!d || d.settling) return;
      // The click that ends a drag shouldn't open the chat.
      suppressClick.current = true;
      setTimeout(() => { suppressClick.current = false; }, 100);
      const ids = dragOrder(d);
      if (ids.every((x, i) => x === d.rows[i].id)) { put(null); return; }
      put({ ...d, settling: true });
      act('reorderChats', { ids });
      setTimeout(() => {
        setInstant(true);
        put(null);
        setOrder(ids);
        requestAnimationFrame(() => requestAnimationFrame(() => setInstant(false)));
      }, 180);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    stopListening.current = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
    };
  };

  return (
    <div
      ref={listRef}
      className={`side-scroll chat-list ${done ? 'list-done' : 'list-recent'} ${drag ? 'moving' : ''} ${drag && !drag.settling ? 'reordering' : ''}`}
      onClickCapture={(e) => { if (suppressClick.current) { e.preventDefault(); e.stopPropagation(); } }}
    >
      {/* First, so the rows paint over it. */}
      <div ref={motion.highlight} className="side-highlight" aria-hidden />
      {ids.map((id) => {
        const s = byId.get(id);
        if (!s) return null;
        const dragging = drag?.id === id;
        return (
          <SessionRow
            key={id}
            s={s}
            current={id === chat.id}
            project={projectName(s.cwd)}
            dnd={{
              dragging,
              style: {
                transform: shift(id) ? `translateY(${shift(id)}px)` : undefined,
                transition: instant || (dragging && !drag?.settling) ? 'none' : SLIDE,
                zIndex: dragging ? 2 : undefined,
              },
              onPointerDown: (e) => onPointerDown(id, e),
            }}
          />
        );
      })}
      {rows.length === 0 && <div className="small dim no-chats">{done ? t('Sidebar.nothing_done') : t('Sidebar.no_chats')}</div>}
      {/* Rows that just left, fading out where they were. React never renders anything in here. */}
      <div ref={motion.ghosts} className="side-ghosts" aria-hidden />
    </div>
  );
}

/** Chats matching the sidebar search, across every project: titles at once, then text once the search ends. */
function SearchResults({ query }: { query: string }) {
  const { t } = useTranslation();
  const sessions = useView('sessions');
  const chat = useView('chat');
  const projectName = useProjectName();
  const [hits, setHits] = useState<{ q: string; ids: Set<string> } | null>(null);
  const q = query.trim();
  useEffect(() => {
    let stale = false;
    const t = setTimeout(() => invoke<string[]>('search_chats', { q }).then((ids) => { if (!stale) setHits({ q, ids: new Set(ids) }); }), 120);
    return () => { stale = true; clearTimeout(t); };
  }, [q]);
  const found = hits?.q === q ? hits.ids : null;
  const rows = sessions.filter((s) => (found ? found.has(s.id) : s.title.toLowerCase().includes(q.toLowerCase())));
  return (
    <>
      <div className="row side-label"><SectionLabel>{t('Sidebar.results')}</SectionLabel>{!found && <Spinner size={11} />}</div>
      <div className="side-scroll">
        {rows.map((s) => <SessionRow key={s.id} s={s} current={s.id === chat.id} project={projectName(s.cwd)} />)}
        {rows.length === 0 && found && <div className="small dim no-chats">{t('Sidebar.no_match')}</div>}
      </div>
    </>
  );
}

/** Shown in the sidebar when today's daily login reward can be claimed. */
function DailyRewardBanner() {
  const { t } = useTranslation();
  const { hasKey } = useView('cfg');
  const { info, busy } = useView('usage');
  const dr = info?.dailyReward;
  if (!hasKey || !dr?.canClaim) return null;
  return (
    <div className="daily-reward-bar">
      <button type="button" className="daily-reward-info grow min0" onClick={() => ui.set({ usageOpen: true })} title={t('Sidebar.open_usage')}>
        <div className="strong small ellipsis">{t('Sidebar.daily_reward', { n: dr.nextDay })}</div>
        <div className="tiny dim ellipsis">{t('Sidebar.to_balance', { amount: usd(dr.amount) })}</div>
      </button>
      <button
        type="button"
        className="button primary compact"
        disabled={busy}
        onClick={() => act('usageChange', { body: { action: 'claim-daily-reward' }, said: `Claimed ${usd(dr.amount)} daily login reward (day ${dr.nextDay}).` })}
      >
        {t('Sidebar.claim', { amount: usd(dr.amount) })}
      </button>
    </div>
  );
}

/** Shown in the sidebar when a Scout Season reward is unlocked and not claimed yet. */
function SeasonRewardBanner() {
  const { t } = useTranslation();
  const { hasKey } = useView('cfg');
  const season = useView('usage').info?.season;
  if (!hasKey || !season?.season || !season.claimable) return null;
  return (
    <div className="daily-reward-bar">
      <button type="button" className="daily-reward-info grow min0" onClick={() => ui.set({ seasonOpen: true })} title={t('Sidebar.open_season')}>
        <div className="strong small ellipsis">{t('Sidebar.season_tier', { name: season.season.name, tier: season.season.tier })}</div>
        <div className="tiny dim ellipsis">{season.claimable === 1 ? t('Sidebar.reward_one') : t('Sidebar.reward_many', { n: season.claimable })}</div>
      </button>
      <button type="button" className="button primary compact" onClick={() => ui.set({ seasonOpen: true })}>{t('Sidebar.open')}</button>
    </div>
  );
}

/** The search, kept while the sidebar is unmounted (on another page). */
let lastSearch = '';
let lastSearchOpen = false;
/** Whether the Done list is showing, kept the same way. */
let lastShowDone = false;

/** Ctrl+K from another page: opens the Code screen, where the chats are listed, with the search already open. */
export function openChatSearch() {
  lastSearchOpen = true;
  ui.set({ page: 'code' });
}

/** The Code section of the sidebar: New chat, search and your chats. It sits under your agents on the home page and
 *  fills the same column on the Code screen (see AgentSidebar). */
export function CodeSection({ label, newLabel }: { label?: string; newLabel?: string } = {}) {
  const { t } = useTranslation();
  const shownLabel = label ?? t('Sidebar.code');
  const shownNewLabel = newLabel ?? t('Sidebar.new_chat');
  const [search, setSearchState] = useState(lastSearch);
  const setSearch = (s: string) => { lastSearch = s; setSearchState(s); };
  // The search box only shows once the search button is pressed (or Ctrl+K); Esc, the button or its X closes it.
  const [searchOpen, setSearchOpenState] = useState(lastSearchOpen);
  const setSearchOpen = (v: boolean) => { lastSearchOpen = v; setSearchOpenState(v); };
  const closeSearch = () => { setSearch(''); setSearchOpen(false); };
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === 'k' && ui.get().page === 'code') {
        e.preventDefault();
        setSearchOpen(true);
        requestAnimationFrame(() => document.querySelector<HTMLInputElement>('.side-search input')?.focus());
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);
  const hidden = useHidden();
  const searching = !!search.trim() && !hidden.includes('side.search');
  const [showDone, setShowDoneState] = useState(lastShowDone);
  const setShowDone = (v: boolean) => { lastShowDone = v; setShowDoneState(v); };
  const doneCount = useView('sessions').filter((s) => s.done).length;
  return (
    <div className="side-code">
      <div className="side-head" data-tauri-drag-region>
        <SectionLabel>{shownLabel}</SectionLabel>
        <span className="grow" data-tauri-drag-region />
        <Hideable id="side.search">
          <IconButton icon="search" tip={t('Sidebar.search_tip')} active={searchOpen} onClick={() => {
            if (searchOpen) return closeSearch();
            setSearchOpen(true);
          }} />
        </Hideable>
      </div>
      <Hideable id="side.newChat"><button type="button" className="new-chat" onClick={() => { ui.set({ page: 'chat' }); act('newChat'); }}>
        <Icon name="plus" /><span className="grow">{shownNewLabel}</span><span className="tiny dim">Ctrl+N</span>
      </button></Hideable>
      {searchOpen && !hidden.includes('side.search') && (
        <div className="side-search">
          <Icon name="search" />
          <input
            autoFocus
            placeholder={t('Sidebar.search_placeholder')}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeSearch(); } }}
          />
          <IconButton icon="close" tip={t('Sidebar.close_search')} size={24} onClick={closeSearch} />
        </div>
      )}
      {searching ? <SearchResults query={search} /> : (
        <>
          <div className="row side-label">
            {showDone
              ? <button type="button" className="side-back" onClick={() => setShowDone(false)}><Icon name="back" size={13} /><SectionLabel>{t('Sidebar.done')}</SectionLabel></button>
              : <SectionLabel>{t('Sidebar.recent')}</SectionLabel>}
          </div>
          <ChatList key={showDone ? 'done' : 'recent'} done={showDone} />
          {!showDone && (
            <button type="button" className="done-footer" onClick={() => setShowDone(true)} title={t('Sidebar.done_tip')}>
              <span className="grow">{t('Sidebar.done')}</span>
              <span className="dim">{doneCount}</span>
              <Icon name="chevronRight" size={13} />
            </button>
          )}
        </>
      )}
      <DailyRewardBanner />
      <SeasonRewardBanner />
    </div>
  );
}

/** Drags a panel's edge. */
export function Resizer({ side, width, min, max, onChange }: { side: 'left' | 'right'; width: number; min: number; max: number; onChange: (w: number) => void }) {
  return (
    <div className={`resizer ${side}`} onMouseDown={(e) => {
      e.preventDefault();
      const start = e.clientX;
      const move = (m: MouseEvent) => onChange(Math.max(min, Math.min(max, width + (side === 'right' ? m.clientX - start : start - m.clientX))));
      const up = () => { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); };
      window.addEventListener('mousemove', move);
      window.addEventListener('mouseup', up);
    }} />
  );
}
