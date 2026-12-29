// Freebuff UI: in a Freebuff chat, Scout shows the conversation itself, from the files Freebuff saves, over the upper
// part of Freebuff's screen. Freebuff's own prompt box stays (with the ad card on it and the lines under it), and the
// user still types there by hand. Scout only reads and draws: Freebuff gets no keys, clicks or text from it (its terms
// forbid driving it). Off until the user turns it on.
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { Terminal } from '@xterm/xterm';
import { invoke, openExternal } from './api';
import { cells, findAds, type Cell } from './FreebuffAds';
import { Markdown, toolIcon, toolTitle } from './Transcript';
import { Icon, IconButton, Spinner } from './widgets';
import { useTranslation } from './i18n';

const KEY = 'scout.freebuffUi';
const subs = new Set<() => void>();
let on = localStorage.getItem(KEY) === '1';

export function setFreebuffUi(next: boolean) {
  on = next;
  localStorage.setItem(KEY, next ? '1' : '0');
  subs.forEach((f) => f());
}
export const useFreebuffUi = () => useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, () => on);

/** The most rows under the prompt box: the pinned CLI (0.2.38) has two lines there. */
const ROWS_UNDER = 8;

/**
 * The first screen row of Freebuff's prompt area: its input box is the lowest rounded box that starts in the first
 * column (ads and answers are indented), and the ad card right on top of it stays with it. null when there's no such
 * box (its login and pickers), so nothing is covered then.
 */
export function promptTop(rows: Cell[][]): number | null {
  const at = (y: number, x: number) => rows[y]?.[x]?.ch ?? '';
  for (let b = rows.length - 1; b >= Math.max(0, rows.length - 1 - ROWS_UNDER); b--) {
    if (at(b, 0) !== '╰') continue;
    let top = b - 1;
    while (top >= 0 && '│┃'.includes(at(top, 0) || '?')) top--;
    if (top < 0 || at(top, 0) !== '╭') return null;
    return findAds(rows).find((a) => a.bottom === top - 1)?.top ?? top;
  }
  return null;
}

/** Tells `report` how far down the terminal's tab Freebuff's prompt area starts, in px; null while there's none. */
export function watchPromptBox(term: Terminal, report: (top: number | null) => void) {
  let frame = 0;
  let last: number | null | undefined;
  const look = () => {
    frame = 0;
    const screen = term.element?.querySelector('.xterm-screen') as HTMLElement | null;
    const tab = term.element?.closest('.terminal-tab');
    if (!screen?.clientHeight || !tab) return;
    const buf = term.buffer.active;
    const scratch = buf.getNullCell();
    const rows: Cell[][] = [];
    for (let y = buf.viewportY; y < buf.viewportY + term.rows; y++) rows.push(cells(term, y, scratch));
    const row = promptTop(rows);
    const top = row === null ? null : Math.round(screen.getBoundingClientRect().top - tab.getBoundingClientRect().top + row * (screen.clientHeight / term.rows));
    if (top !== last) report(last = top);
  };
  const schedule = () => { if (!frame) frame = requestAnimationFrame(look); };
  const disposers = [term.onRender(schedule), term.onScroll(schedule), term.onResize(schedule)];
  schedule();
  return () => {
    cancelAnimationFrame(frame);
    disposers.forEach((d) => d.dispose());
  };
}

type Part = { kind: 'text' | 'reasoning' | 'tool' | 'agent' | 'link'; depth: number; text?: string; name?: string; label?: string; output?: string; url?: string; done?: boolean };
type Message = { id: string; who: string; done: boolean; took: string | null; parts: Part[] };
export type History = { id: string; updated: number; messages: Message[] };

/** How often Freebuff's saved conversation is looked at. Unchanged files cost one stat. */
const READ_MS = 1500;

/** The conversation `id` of the Freebuff chat in `cwd`, read again as Freebuff saves it; null until it's read. */
export function useFreebuffHistory(cwd: string, id: string | null, live: boolean): History | null {
  const [history, setHistory] = useState<History | null>(null);
  useEffect(() => {
    if (!id || !live) return;
    let current = true;
    let known = 0;
    const read = async () => {
      const h = await invoke<{ updated: number; messages: Message[] } | null>('freebuff_history', { cwd, id, known }).catch(() => null);
      if (!h || !current) return;
      known = h.updated;
      setHistory({ id, ...h });
    };
    void read();
    const timer = window.setInterval(read, READ_MS);
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [cwd, id, live]);
  return history?.id === id ? history : null;
}

/** Freebuff's tool names as Scout's, for their titles and icons. */
const TOOLS: Record<string, string> = {
  read_files: 'view', run_terminal_command: 'bash', write_file: 'write_file', str_replace: 'edit_file', code_search: 'grep', glob: 'glob',
  list_directory: 'list_dir', web_search: 'web_search', read_docs: 'web_fetch', write_todos: 'todo_write', spawn_agents: 'task',
};
const titleOf = (name: string) => (TOOLS[name] ? toolTitle(TOOLS[name]) : name.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()));

function ToolPart({ part }: { part: Part }) {
  const [open, setOpen] = useState(false);
  const agent = part.kind === 'agent';
  const canOpen = !agent && !!part.output;
  return (
    <div className="tool">
      <button type="button" className={`tool-row ${canOpen ? 'can-open' : ''}`} onClick={() => canOpen && setOpen(!open)} aria-expanded={canOpen ? open : undefined}>
        {part.done ? <span className="tool-status good"><Icon name={agent ? 'sparkle' : toolIcon(TOOLS[part.name!] ?? part.name!)} size={13} /></span> : <span className="tool-status"><Spinner /></span>}
        <b>{agent ? part.name : titleOf(part.name!)}</b>
        {part.label && <span className="mono muted ellipsis tool-label">{part.label}</span>}
        <span className="grow" />
        {canOpen && <span className="tool-chevron"><Icon name={open ? 'chevronDown' : 'chevronRight'} /></span>}
      </button>
      {open && <div className="tool-output"><pre className="tool-text">{part.output}</pre></div>}
    </div>
  );
}

function ReasoningPart({ text }: { text: string }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  return (
    <div className={`reasoning-block ${open ? 'open' : ''}`}>
      <button type="button" className="reasoning-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        <Icon name={open ? 'chevronDown' : 'chevronRight'} />
        <b>{t('Transcript.reasoning')}</b>
      </button>
      <div className={`reasoning pre-wrap ${open ? '' : 'peek'}`} onClick={open ? undefined : () => setOpen(true)}>{text.trim()}</div>
    </div>
  );
}

function ShownPart({ part }: { part: Part }) {
  const inner = part.kind === 'text' ? <Markdown text={part.text!} />
    : part.kind === 'reasoning' ? <ReasoningPart text={part.text!} />
    : part.kind === 'link' ? <button type="button" className="button compact" onClick={() => openExternal(part.url!)} title={part.url}><Icon name="globe" size={13} />{part.text}</button>
    : <ToolPart part={part} />;
  return part.depth ? <div style={{ marginLeft: Math.min(part.depth, 4) * 18 }}>{inner}</div> : inner;
}

/**
 * The conversation, over the terminal down to `height` px, where Freebuff's prompt area starts. `working`: Freebuff is
 * in the middle of an answer. `onPeek` uncovers Freebuff's whole screen, for anything it shows above its box.
 */
export function FreebuffHistory({ history, height, working, onPeek }: { history: History; height: number; working: boolean; onPeek: () => void }) {
  const { t } = useTranslation();
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [history, height, working]);
  // A click that selected nothing gives the keyboard back to Freebuff's box.
  const refocus = (e: React.MouseEvent) => {
    if ((e.target as Element).closest('button') || !getSelection()?.isCollapsed) return;
    (e.currentTarget.parentElement?.querySelector('.xterm-helper-textarea') as HTMLElement | null)?.focus();
  };
  return (
    <div className="fb-history" style={{ height }} onMouseUp={refocus}>
      <IconButton className="fb-peek" icon="terminal" tip={t('Dock.show_freebuff')} size={26} onClick={onPeek} />
      <div className="transcript" ref={scroller} onScroll={(e) => {
        const el = e.currentTarget;
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
      }}>
        {history.messages.map((m) => m.who === 'user' ? (
          <div key={m.id} className="user-row">
            <div className="user-bubble">{m.parts.map((p, i) => <div key={i} className="pre-wrap">{p.text}</div>)}</div>
          </div>
        ) : (
          <div key={m.id} className={m.who === 'error' ? 'assistant red' : 'assistant'}>
            {m.parts.map((p, i) => <ShownPart key={i} part={p} />)}
            {m.done && m.took && <div className="tiny dim">{m.took}</div>}
          </div>
        ))}
        {working && (
          <div className="working-indicator" aria-live="polite">
            <b className="shimmer">{t('Transcript.thinking')}</b>
          </div>
        )}
      </div>
    </div>
  );
}
