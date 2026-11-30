// The Code Agents panel, on the right of the Code agent. A plain list: the open ones sorted by what they need from you
// (asking or stuck first, then working, then idle), each a row with a status dot, its title and one line of what it's
// doing (or the last thing it said). Open / Done switch in the header. The Code agent manages this list too
// (code_tool in core.rs); a row's menu can hand one to it.
import { memo, useEffect, useRef, useState } from 'react';
import { act, type View } from '../api';
import { useProjectName } from '../Sidebar';
import { useTranslation, type TranslationKey } from '../i18n';
import { ui, useView } from '../store';
import { IconButton, MenuItem, Popover } from '../widgets';
import { openCodeAgent } from './CodeAgent';
import './agent.css';

type S = View['sessions'][number];
type State = 'asking' | 'working' | 'error' | 'ready' | 'idle' | 'done';

const stateOf = (s: S): State => (s.waiting ? 'asking' : s.running ? 'working' : s.errored ? 'error' : s.done ? 'done' : s.unread ? 'ready' : 'idle');
const rank: Record<State, number> = { asking: 0, error: 0, working: 1, ready: 2, idle: 2, done: 3 };

const PILL: Record<State, TranslationKey> = {
  asking: 'CodeAgents.pill_asking',
  working: 'CodeAgents.pill_working',
  error: 'CodeAgents.pill_error',
  ready: 'CodeAgents.pill_ready',
  idle: 'CodeAgents.pill_idle',
  done: 'CodeAgents.pill_done',
};

/** Kept while the panel is closed. */
let lastTab: 'open' | 'done' = 'open';

export function CodeAgentsPanel() {
  const { t } = useTranslation();
  const sessions = useView('sessions');
  const chat = useView('chat');
  const projectName = useProjectName();
  const [tab, setTabState] = useState(lastTab);
  const setTab = (v: 'open' | 'done') => { lastTab = v; setTabState(v); };
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);

  const q = query.trim().toLowerCase();
  const match = (s: S) => !q || s.title.toLowerCase().includes(q) || (s.preview ?? '').toLowerCase().includes(q) || projectName(s.cwd).toLowerCase().includes(q);
  const open = sessions.filter((s) => !s.done);
  const done = sessions.filter((s) => s.done);
  const shown = (tab === 'open' ? open : done).filter(match);
  // Stable sort: keeps the recency order within each state.
  const rows = tab === 'open' ? [...shown].sort((a, b) => rank[stateOf(a)] - rank[stateOf(b)]) : shown;

  return (
    <div className="cap">
      <div className="cap-head">
        <div className="cap-tabs" role="tablist">
          <button type="button" role="tab" aria-selected={tab === 'open'} className={tab === 'open' ? 'on' : ''} onClick={() => setTab('open')}>
            {t('CodeAgents.tab_open')}{open.length > 0 && <span>{open.length}</span>}
          </button>
          <button type="button" role="tab" aria-selected={tab === 'done'} className={tab === 'done' ? 'on' : ''} onClick={() => setTab('done')}>
            {t('CodeAgents.tab_done')}{done.length > 0 && <span>{done.length}</span>}
          </button>
        </div>
        <span className="grow" />
        <IconButton icon="search" tip={t('CodeAgents.search')} size={26} active={searching} onClick={() => { setSearching(!searching); setQuery(''); }} />
        <IconButton icon="plus" tip={t('CodeAgents.new')} size={26} onClick={() => { ui.set({ page: 'chat' }); act('newChat'); }} />
      </div>

      {searching && (
        <div className="cap-search">
          <input autoFocus value={query} placeholder={t('CodeAgents.search_placeholder')} onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); setSearching(false); setQuery(''); } }} />
        </div>
      )}

      <div className="cap-scroll">
        {rows.map((s) => <Row key={s.id} s={s} current={s.id === chat.id} project={projectName(s.cwd)} />)}
        {rows.length === 0 && (
          <div className="cap-empty">{q ? t('CodeAgents.no_match') : tab === 'open' ? t('CodeAgents.empty_open') : t('CodeAgents.empty_done')}</div>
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

const Row = memo(function Row({ s, current, project }: RowProps) {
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
  const busy = s.running || s.waiting;
  // While it works: what it's doing. Otherwise: the last thing it said.
  const line = s.running && s.status ? s.status : s.preview || (s.waiting ? t('CodeAgents.waiting_line') : '');
  const [doneN, total] = s.todos ?? [0, 0];
  const tip = [s.title, t(PILL[state]), project, s.model, s.cwd].filter(Boolean).join('\n');
  return (
    <div className={`cap-row ${state} ${current ? 'current' : ''}`} title={tip}>
      <span className={`cap-dot ${state}`} aria-label={t(PILL[state])} />
      {renaming ? (
        <input ref={input} className="cap-rename" value={title} maxLength={80} onChange={(e) => setTitle(e.target.value)} onBlur={commit}
          onKeyDown={(e) => { if (e.key === 'Enter') commit(); if (e.key === 'Escape') { e.stopPropagation(); setTitle(s.title); setRenaming(false); } }} />
      ) : (
        <button type="button" className="cap-open" onClick={() => openCodeAgent(s.id)} onDoubleClick={() => { setTitle(s.title); setRenaming(true); }}>
          <span className="cap-line">
            <span className="cap-name ellipsis">{s.title}</span>
            <span className="cap-ago">{s.running && total > 0 ? `${doneN}/${total}` : s.ago}</span>
          </span>
          {line && <span className="cap-sub ellipsis">{line}</span>}
        </button>
      )}
      <span className="cap-actions">
        {s.running && <IconButton icon="stop" tip={t('CodeAgents.stop')} size={22} onClick={() => act('stopChat', { id: s.id })} />}
        <Popover width={170} trigger={(_, toggle) => <IconButton icon="more" tip={t('CodeAgents.more')} size={22} onClick={toggle} />}>
          {(close) => (
            <>
              {s.done
                ? <MenuItem icon="back" onClick={() => { close(); act('setDone', { id: s.id, done: false }); }}>{t('CodeAgents.reopen')}</MenuItem>
                : <MenuItem icon="check" disabled={busy} onClick={() => { close(); act('setDone', { id: s.id, done: true }); }}>{t('CodeAgents.mark_done')}</MenuItem>}
              <MenuItem icon="pencil" onClick={() => { close(); setTitle(s.title); setRenaming(true); }}>{t('CodeAgents.rename')}</MenuItem>
              <MenuItem icon="sparkle" onClick={() => { close(); act('codeSend', { text: t('CodeAgents.prompt_check', { id: s.id, title: s.title }) }); }}>{t('CodeAgents.ask_code')}</MenuItem>
              <MenuItem icon="trash" disabled={s.running} onClick={() => { close(); ui.set({ deleting: { id: s.id, title: s.title } }); }}>{t('CodeAgents.delete')}</MenuItem>
            </>
          )}
        </Popover>
      </span>
    </div>
  );
}, sameRow);
