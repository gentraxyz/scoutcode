// The Code Agents panel, on the right of the Code agent. At the top, the fleet at a glance: a bar split by what the
// open Code Agents are doing, and the Open / Done tabs. Below, the open ones are sorted by what they need from you:
// the ones asking or stuck first, then the ones working (with their to-do progress as a ring), then the idle ones.
// Each row shows its project, model and what it's doing right now (or the last thing it said). The Code agent manages
// this list too: it can stop, rename and mark them done (code_tool in core.rs), and the buttons at the foot ask it to.
import { memo, useEffect, useRef, useState } from 'react';
import { act, type View } from '../api';
import { useProjectName } from '../Sidebar';
import { useTranslation, type TranslationKey } from '../i18n';
import { ui, useView } from '../store';
import { Icon, IconButton, MenuItem, Popover } from '../widgets';
import { openCodeAgent } from './CodeAgent';
import './agent.css';

type S = View['sessions'][number];
type State = 'asking' | 'working' | 'error' | 'ready' | 'idle' | 'done';

const stateOf = (s: S): State => (s.waiting ? 'asking' : s.running ? 'working' : s.errored ? 'error' : s.done ? 'done' : s.unread ? 'ready' : 'idle');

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
const collapsed = new Set<string>();

type Section = { id: string; label: string; tone: 'ask' | 'work' | 'rest'; rows: S[] };

export function CodeAgentsPanel() {
  const { t } = useTranslation();
  const sessions = useView('sessions');
  const chat = useView('chat');
  const { hasKey } = useView('cfg');
  const busy = useView('codeAgent').busy;
  const projectName = useProjectName();
  const [tab, setTabState] = useState(lastTab);
  const setTab = (v: 'open' | 'done') => { lastTab = v; setTabState(v); };
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [, redraw] = useState(0);

  const q = query.trim().toLowerCase();
  const match = (s: S) => !q || s.title.toLowerCase().includes(q) || (s.preview ?? '').toLowerCase().includes(q) || projectName(s.cwd).toLowerCase().includes(q);
  const open = sessions.filter((s) => !s.done);
  const done = sessions.filter((s) => s.done);
  const shown = (tab === 'open' ? open : done).filter(match);

  const needsYou = (s: S) => s.waiting || s.errored;
  const asking = open.filter(needsYou).length;
  const working = open.filter((s) => s.running && !needsYou(s)).length;
  const idle = open.length - working - asking;

  const sections: Section[] = tab === 'open'
    ? [
        { id: 'ask', label: t('CodeAgents.needs_you'), tone: 'ask', rows: shown.filter(needsYou) },
        { id: 'work', label: t('CodeAgents.pill_working'), tone: 'work', rows: shown.filter((s) => s.running && !needsYou(s)) },
        { id: 'rest', label: t('CodeAgents.pill_idle'), tone: 'rest', rows: shown.filter((s) => !s.running && !needsYou(s)) },
      ]
    : [{ id: 'done', label: t('CodeAgents.pill_done'), tone: 'rest', rows: shown }];
  const ask = (text: string) => act('codeSend', { text });
  const toggle = (id: string) => { collapsed.has(id) ? collapsed.delete(id) : collapsed.add(id); redraw((n) => n + 1); };
  const pct = (n: number) => `${open.length ? (n / open.length) * 100 : 0}%`;

  return (
    <div className="cap">
      <div className="cap-head">
        <span className="cap-title">{t('CodeAgents.title')}</span>
        {open.length > 0 && <span className="cap-badge">{open.length}</span>}
        <span className="grow" />
        <IconButton icon="search" tip={t('CodeAgents.search')} size={26} active={searching} onClick={() => { setSearching(!searching); setQuery(''); }} />
        <IconButton icon="plus" tip={t('CodeAgents.new')} size={26} onClick={() => { ui.set({ page: 'chat' }); act('newChat'); }} />
      </div>

      {/* The fleet at a glance: one bar split by state, and its legend. */}
      {open.length > 0 && (
        <div className="cap-fleet">
          <div className="cap-fleet-bar" aria-hidden="true">
            {asking > 0 && <i className="ask" style={{ width: pct(asking) }} />}
            {working > 0 && <i className="work" style={{ width: pct(working) }} />}
            {idle > 0 && <i className="rest" style={{ width: pct(idle) }} />}
          </div>
          <div className="cap-fleet-legend">
            <span className={`ask ${asking ? 'on' : ''}`}><i />{t('CodeAgents.stat_asking', { n: asking })}</span>
            <span className={`work ${working ? 'on' : ''}`}><i />{t('CodeAgents.stat_working', { n: working })}</span>
            <span className="rest"><i />{t('CodeAgents.stat_ready', { n: idle })}</span>
          </div>
        </div>
      )}

      {searching && (
        <div className="cap-search">
          <Icon name="search" size={13} />
          <input autoFocus value={query} placeholder={t('CodeAgents.search_placeholder')} onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); setSearching(false); setQuery(''); } }} />
        </div>
      )}

      <div className="cap-tabs" role="tablist">
        <button type="button" role="tab" aria-selected={tab === 'open'} className={tab === 'open' ? 'on' : ''} onClick={() => setTab('open')}>
          {t('CodeAgents.tab_open')}<span>{open.length}</span>
        </button>
        <button type="button" role="tab" aria-selected={tab === 'done'} className={tab === 'done' ? 'on' : ''} onClick={() => setTab('done')}>
          {t('CodeAgents.tab_done')}<span>{done.length}</span>
        </button>
      </div>

      <div className="cap-scroll">
        {sections.map((sec) => {
          if (!sec.rows.length) return null;
          const flat = tab === 'done';
          const shut = !flat && collapsed.has(sec.id) && !q;
          return (
            <section key={sec.id} className={`cap-sec ${sec.tone}`}>
              {!flat && (
                <button type="button" className="cap-sec-head" aria-expanded={!shut} onClick={() => toggle(sec.id)}>
                  <span className="cap-sec-dot" />
                  <span className="cap-sec-label">{sec.label}</span>
                  <span className="cap-sec-count">{sec.rows.length}</span>
                  <span className="grow" />
                  <span className={`cap-chev ${shut ? '' : 'open'}`}><Icon name="chevronRight" size={11} /></span>
                </button>
              )}
              {!shut && sec.rows.map((s) => <Row key={s.id} s={s} current={s.id === chat.id} project={projectName(s.cwd)} />)}
            </section>
          );
        })}
        {shown.length === 0 && (
          <div className="cap-empty">
            <span className="cap-empty-icon"><Icon name={q ? 'search' : tab === 'open' ? 'sparkle' : 'check'} size={18} /></span>
            <span>{q ? t('CodeAgents.no_match') : tab === 'open' ? t('CodeAgents.empty_open') : t('CodeAgents.empty_done')}</span>
          </div>
        )}
      </div>

      {/* Ask the Code agent to manage them. */}
      {hasKey && (
        <div className="cap-foot">
          <button type="button" className="cap-ai" disabled={busy || !open.length} onClick={() => ask(t('CodeAgents.prompt_tidy'))} title={t('CodeAgents.tidy_tip')}>
            <Icon name="sparkle" size={12} />{t('CodeAgents.tidy')}
          </button>
          <button type="button" className="cap-ai" disabled={busy || !open.length} onClick={() => ask(t('CodeAgents.prompt_report'))} title={t('CodeAgents.report_tip')}>
            <Icon name="chart" size={12} />{t('CodeAgents.report')}
          </button>
        </div>
      )}
    </div>
  );
}

const RING = 2 * Math.PI * 10;

/** The state tile on the left of a row. While it works, its to-do progress runs around it as a ring. */
function Tile({ state, done, total }: { state: State; done: number; total: number }) {
  return (
    <span className={`cap-tile ${state}`} aria-hidden="true">
      {state === 'working' && (
        <svg viewBox="0 0 26 26" className={total ? '' : 'spin'}>
          <circle cx="13" cy="13" r="10" className="track" />
          <circle cx="13" cy="13" r="10" className="arc" strokeDasharray={RING} strokeDashoffset={total ? RING * (1 - done / total) : RING * 0.72} />
        </svg>
      )}
      {state === 'done' || state === 'ready' ? <Icon name="check" size={11} /> : state === 'error' ? '!' : state === 'asking' ? '?' : state === 'idle' ? <i /> : null}
    </span>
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
  return (
    <div className={`cap-row ${state} ${current ? 'current' : ''}`} title={`${s.title} · ${t(PILL[state])}\n${s.cwd}`}>
      <Tile state={state} done={doneN} total={total} />
      {renaming ? (
        <input ref={input} className="cap-rename" value={title} maxLength={80} onChange={(e) => setTitle(e.target.value)} onBlur={commit}
          onKeyDown={(e) => { if (e.key === 'Enter') commit(); if (e.key === 'Escape') { e.stopPropagation(); setTitle(s.title); setRenaming(false); } }} />
      ) : (
        <button type="button" className="cap-open" onClick={() => openCodeAgent(s.id)} onDoubleClick={() => { setTitle(s.title); setRenaming(true); }}>
          <span className="cap-line">
            <span className="cap-name ellipsis">{s.title}</span>
            <span className="cap-ago">{s.ago}</span>
          </span>
          {line && <span className={`cap-sub ${s.running ? 'live' : ''}`}>{line}</span>}
          <span className="cap-meta">
            {project && <span className="cap-chip"><Icon name="folder" size={10} /><span className="ellipsis">{project}</span></span>}
            {s.model && <span className="cap-model ellipsis">{s.model}</span>}
            {s.byCode && <span className="cap-by" title={t('CodeAgents.by_code')}><Icon name="sparkle" size={10} /></span>}
            <span className="grow" />
            {total > 0 && <span className="cap-todo">{doneN}/{total}</span>}
          </span>
        </button>
      )}
      <span className="cap-actions">
        {s.running && <IconButton icon="stop" tip={t('CodeAgents.stop')} size={22} onClick={() => act('stopChat', { id: s.id })} />}
        {s.done
          ? <IconButton icon="back" tip={t('CodeAgents.reopen')} size={22} onClick={() => act('setDone', { id: s.id, done: false })} />
          : <IconButton icon="check" tip={busy ? t('CodeAgents.still_working') : t('CodeAgents.mark_done')} size={22} disabled={busy} onClick={() => act('setDone', { id: s.id, done: true })} />}
        <Popover width={170} trigger={(_, toggle) => <IconButton icon="more" tip={t('CodeAgents.more')} size={22} onClick={toggle} />}>
          {(close) => (
            <>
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
