// The Code Agents panel, on the right of the Code agent. A plain list: the open ones sorted by what they need from you
// (asking or stuck first, then working, then idle), each a one-line title with a status dot that only shows while it's
// working, asking, stuck or unread. The title and search sit in a pill at the top, with a New button under it. The Code agent manages this list too
// (code_tool in core.rs); a row's menu can hand one to it.
import { memo, useEffect, useRef, useState } from 'react';
import { act, type View } from '../api';
import { logo } from '../Accounts';
import { useProjectName } from '../Sidebar';
import { useTranslation, type TranslationKey } from '../i18n';
import { ui, useView } from '../store';
import { Icon, IconButton, MenuItem, Popover } from '../widgets';
import { openCodeAgent } from './CodeAgent';
import './agent.css';

export type S = View['sessions'][number];
type State = 'asking' | 'working' | 'error' | 'ready' | 'idle';

export const stateOf = (s: S): State => (s.waiting ? 'asking' : s.running ? 'working' : s.errored ? 'error' : s.unread ? 'ready' : 'idle');
export const rank: Record<State, number> = { asking: 0, working: 1, error: 2, ready: 2, idle: 2 };
/** Open chats by what they need from you. Asking and working ones go newest started first (ids start with the start
 *  time): every save mid-turn bumps `updated`, so by recency two running chats kept swapping places. The rest keep
 *  the recency order they came in (the sort is stable). */
export const byNeed = (a: S, b: S) => {
  const ra = rank[stateOf(a)];
  return ra - rank[stateOf(b)] || (ra < 2 ? (a.id < b.id ? 1 : a.id > b.id ? -1 : 0) : 0);
};

const PILL: Record<State, TranslationKey> = {
  asking: 'CodeAgents.pill_asking',
  working: 'CodeAgents.pill_working',
  error: 'CodeAgents.pill_error',
  ready: 'CodeAgents.pill_ready',
  idle: 'CodeAgents.pill_idle',
};

export function CodeAgentsPanel() {
  const { t } = useTranslation();
  const sessions = useView('sessions');
  const chat = useView('chat');
  const projectName = useProjectName();
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);

  const q = query.trim().toLowerCase();
  const match = (s: S) => !q || s.title.toLowerCase().includes(q) || (s.preview ?? '').toLowerCase().includes(q) || projectName(s.cwd).toLowerCase().includes(q);
  const rows = sessions.filter(match).sort(byNeed);

  return (
    <div className="cap">
      <div className="cap-head">
        <div className="cap-pill">
          <span className="cap-title">{t('CodeAgents.title')}{sessions.length > 0 && <span>{sessions.length}</span>}</span>
          <IconButton icon="search" tip={t('CodeAgents.search')} size={28} active={searching} onClick={() => { setSearching(!searching); setQuery(''); }} />
        </div>
      </div>
      <button type="button" className="cap-new" onClick={() => { ui.set({ page: 'chat' }); act('newChat'); }}>
        <Icon name="pencil" size={15} /><span>{t('CodeAgents.new')}</span>
      </button>

      {searching && (
        <div className="cap-search">
          <input autoFocus value={query} placeholder={t('CodeAgents.search_placeholder')} onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); setSearching(false); setQuery(''); } }} />
        </div>
      )}

      <div className="cap-scroll">
        {rows.map((s) => <Row key={s.id} s={s} current={s.id === chat.id} project={projectName(s.cwd)} />)}
        {rows.length === 0 && (
          <div className="cap-empty">{q ? t('CodeAgents.no_match') : t('CodeAgents.empty_open')}</div>
        )}
      </div>
    </div>
  );
}

type RowProps = { s: S; current: boolean; project?: string };
const sameRow = (a: RowProps, b: RowProps) => {
  if (a.current !== b.current || a.project !== b.project) return false;
  const keys = Object.keys(b.s) as (keyof S)[];
  return keys.length === Object.keys(a.s).length && keys.every((k) => k === 'todos' ? String(a.s.todos) === String(b.s.todos) : a.s[k] === b.s[k]);
};

export const Row = memo(function Row({ s, current }: RowProps) {
  const { t } = useTranslation();
  const state = stateOf(s);
  const [renaming, setRenaming] = useState(false);
  const [title, setTitle] = useState(s.title);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { if (renaming) input.current?.select(); }, [renaming]);
  const commit = () => {
    setRenaming(false);
    const next = title.trim();
    if (next && next !== s.title) act('renameChat', { id: s.id, title: next });
  };
  return (
    <div className={`cap-row ${state} ${current ? 'current' : ''}`}>
      {renaming ? (
        <input ref={input} className="cap-rename" value={title} maxLength={80} onChange={(e) => setTitle(e.target.value)} onBlur={commit}
          onKeyDown={(e) => { if (e.key === 'Enter') commit(); if (e.key === 'Escape') { e.stopPropagation(); setTitle(s.title); setRenaming(false); } }} />
      ) : (
        <button type="button" className="cap-open" onClick={() => openCodeAgent(s.id)} onDoubleClick={() => { setTitle(s.title); setRenaming(true); }}>
          <span className="cap-dot-slot">{state !== 'idle' ? <span className={`cap-dot ${state}`} aria-label={t(PILL[state])} /> : s.app && <img className="cap-app" src={logo(s.app)} alt="" />}</span>
          <span className="cap-name ellipsis">{s.title}</span>
        </button>
      )}
      <span className="cap-actions">
        {s.running && <IconButton icon="stop" tip={t('CodeAgents.stop')} size={22} onClick={() => act('stopChat', { id: s.id })} />}
        <Popover width={170} trigger={(open, toggle) => <IconButton icon="more" tip={t('CodeAgents.more')} size={22} active={open} onClick={toggle} />}>
          {(close) => (
            <>
              <MenuItem icon="pencil" onClick={() => { close(); setTitle(s.title); setRenaming(true); }}>{t('CodeAgents.rename')}</MenuItem>
              {!s.app && <MenuItem icon="sparkle" onClick={() => { close(); act('codeSend', { text: t('CodeAgents.prompt_check', { id: s.id, title: s.title }) }); }}>{t('CodeAgents.ask_code')}</MenuItem>}
              <MenuItem icon="trash" disabled={s.running} onClick={() => { close(); ui.set({ deleting: { id: s.id, title: s.title } }); }}>{t('CodeAgents.delete')}</MenuItem>
            </>
          )}
        </Popover>
      </span>
    </div>
  );
}, sameRow);
