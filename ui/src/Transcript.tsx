import { memo, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { act, openExternal, type AgentStep, type Item, type ModelRef, type View } from './api';
import { logo } from './Accounts';
import { markdownBlocks } from './markdownBlocks';
import { ModelPicker, useModelName } from './ModelMenu';
import { core, focusComposer, ui, useCore, useUi, useView } from './store';
import { CodeBlock, CopyIconButton, Icon, IconButton, MenuItem, Modal, Popover, ShowDisplay, Spinner } from './widgets';
import { ErrorText, isNetworkError } from './Offline';
import { ScoutLogo } from './logo';
import { addProject } from './Sidebar';
import { t, useTranslation, type TranslationKey } from './i18n';

type ToolItem = Extract<Item, { kind: 'tool' }>;

export function toolTitle(name: string): string {
  const titles: Record<string, string> = {
    view: t('Transcript.tool_read'), write_file: t('Transcript.tool_write'), edit_file: t('Transcript.tool_edit'), multi_edit: t('Transcript.tool_edit'), apply_patch: t('Transcript.tool_patch'), list_dir: t('Transcript.tool_list'), glob: t('Transcript.tool_find'), grep: t('Transcript.tool_search'), bash: t('Transcript.tool_run'),
    shell_output: t('Transcript.tool_output'), kill_shell: t('Transcript.tool_stop'), web_fetch: t('Transcript.tool_fetch'), web_search: t('Transcript.tool_web_search'), todo_write: t('Transcript.tool_todos'), task: t('Transcript.tool_task'), present_plan: t('Transcript.tool_plan'), ask_questions: t('Transcript.tool_ask'), update_memory: t('Transcript.tool_memory'),
    claude: 'Claude Code', codex: 'Codex', kiro: 'Kiro', antigravity: 'Antigravity', vibe: 'Mistral Vibe', codebuddy: 'CodeBuddy', minimax: 'MiniMax Code', muse: 'Muse Code', freebuff: 'Freebuff', commandcode: 'Command Code', opencode: 'OpenCode', grok: 'Grok Build',
  };
  return titles[name] ?? name.replace(/^mcp__/, '');
}

export function toolIcon(name: string): string {
  const icons: Record<string, string> = {
    view: 'file', write_file: 'pencil', edit_file: 'pencil', multi_edit: 'pencil', apply_patch: 'changes', list_dir: 'folderOpen', glob: 'files', grep: 'search', bash: 'terminal',
    shell_output: 'terminal', kill_shell: 'stop', web_fetch: 'browser', web_search: 'globe', todo_write: 'board', task: 'sparkle', present_plan: 'route', ask_questions: 'chat', update_memory: 'memory',
    claude: 'code', codex: 'code', kiro: 'code', antigravity: 'code', vibe: 'code', codebuddy: 'code', minimax: 'code', muse: 'code', freebuff: 'code', commandcode: 'code', opencode: 'code', grok: 'code',
  };
  return icons[name] ?? (name.startsWith('mcp__') ? 'bolt' : 'hammer');
}

/** Whether a tool's output starts open: the ones that change files, whose diffs are the point. */
const OPEN_BY_DEFAULT = new Set(['write_file', 'edit_file', 'multi_edit', 'apply_patch', 'todo_write']);

/** A web address, which opens in the browser; anything else in a link is a file. */
const WEB = /^(https?:|mailto:)/i;
const EXTENSIONS = 'rs|ts|tsx|js|jsx|mjs|cjs|py|go|java|kt|cs|cpp|c|h|hpp|rb|php|swift|json|jsonc|toml|yaml|yml|md|mdx|txt|css|scss|html|astro|vue|svelte|sql|sh|ps1|bat|cfg|ini|lock|xml|gradle';
/** A path as models write them in backticks: with a folder (src/a.rs) or a known extension (main.rs), and :line or :line:col. */
const PATH_LIKE = new RegExp(String.raw`^(?:[A-Za-z]:[\\/]|\.{0,2}[\\/])?(?:(?:[\w@.+-]+[\\/])+[\w@.+-]+\.\w+|[\w@+-]+\.(?:${EXTENSIONS}))(?::\d+(?::\d+)?)?$`);

/** The file and line a link or path points to, resolved against the chat's folder; null for anything else. */
export function fileTarget(raw: string, cwd: string): { path: string; line: number | null } | null {
  let t = raw.trim().replace(/^file:\/\/\/?/i, '');
  try {
    t = decodeURIComponent(t);
  } catch {
    // Kept as written.
  }
  if (!t || t.startsWith('#') || WEB.test(t) || /^[a-z][a-z0-9+.-]*:\/\//i.test(t)) return null;
  let line: number | null = null;
  const hash = /#L(\d+)(?:-L?\d+)?$/.exec(t);
  const colon = /:(\d+)(?::\d+)?(?:-\d+)?$/.exec(t);
  if (hash) {
    line = Number(hash[1]);
    t = t.slice(0, hash.index);
  } else if (colon) {
    line = Number(colon[1]);
    t = t.slice(0, colon.index);
  }
  t = t.replace(/^\.[\\/]/, '');
  if (!t || /^[A-Za-z]:$/.test(t)) return null;
  const absolute = /^[A-Za-z]:[\\/]/.test(t) || t.startsWith('\\\\') || (t.startsWith('/') && !cwd);
  const path = absolute ? t : `${cwd.replace(/[\\/]+$/, '')}\\${t.replace(/^[\\/]+/, '')}`;
  return { path: path.replaceAll('/', '\\'), line };
}

/** Opens a file in the Files tab, at a line when there is one. */
export function openFileAt(target: { path: string; line: number | null }) {
  ui.set({ dockOpen: true, dockTab: 'files', openFile: target.path, openLine: target.line });
}

function FileLink({ target, title, children }: { target: { path: string; line: number | null }; title: string; children: ReactNode }) {
  const { t } = useTranslation();
  return (
    <a className="link file-link" href="#" title={t('Transcript.open_tip', { title })} onClick={(e) => { e.preventDefault(); openFileAt(target); }}>
      {children}
    </a>
  );
}

/** Keeps file paths in links (react-markdown would drop "main.rs:42" as an unknown protocol), but never script URLs. */
const keepUrl = (url: string) => (/^\s*(javascript|vbscript|data):/i.test(url) ? '' : url);

const PLUGINS = [remarkGfm];

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  const cwd = useView('chat').cwd;
  // Drawing a long reply can wait behind typing and scrolling.
  const shown = useDeferredValue(text);
  const blocks = useMemo(() => markdownBlocks(shown), [shown]);
  return <div className="markdown">{blocks.map((b, i) => <MarkdownBlock key={i} text={b} cwd={cwd} />)}</div>;
});

const MarkdownBlock = memo(function MarkdownBlock({ text, cwd }: { text: string; cwd: string }) {
  // The same components every time: new ones each render would remount every link and code block in the reply.
  const components = useMemo(() => markdownComponents(cwd), [cwd]);
  return <ReactMarkdown remarkPlugins={PLUGINS} urlTransform={keepUrl} components={components}>{text}</ReactMarkdown>;
});

function markdownComponents(cwd: string): Components {
  return {
    a: ({ href, children }) => {
      const target = href ? fileTarget(href, cwd) : null;
      if (target) return <FileLink target={target} title={href!}>{children}</FileLink>;
      return <a className="link" href={href} onClick={(e) => { e.preventDefault(); if (href && WEB.test(href)) openExternal(href); }}>{children}</a>;
    },
    // A path in backticks opens too. Code blocks have a language class, or go through `pre` below.
    code: ({ className, children }) => {
      const t = typeof children === 'string' ? children.trim() : null;
      const target = !className && t && PATH_LIKE.test(t) ? fileTarget(t, cwd) : null;
      if (target) return <FileLink target={target} title={t!}><code>{children}</code></FileLink>;
      return <code className={className}>{children}</code>;
    },
    // Replies don't get to fetch things: an image shows as the link it is.
    img: ({ src, alt }) => (typeof src === 'string' ? <a className="link" href={src} onClick={(e) => { e.preventDefault(); openExternal(src); }}>{alt || src}</a> : <>{alt}</>),
    pre: ({ children }) => {
      const code = children as { props?: { children?: unknown } };
      return <CodeBlock code={String(code?.props?.children ?? '').replace(/\n$/, '')} />;
    },
  };
}

function FileChip({ path }: { path: string }) {
  return <span className="file-chip" title={path}><Icon name="file" size={13} /><span className="ellipsis">{path.split(/[\\/]/).pop()}</span></span>;
}

function UserMessage({ item, at, editable, onRetry }: { item: Extract<Item, { kind: 'user' }>; at: number; editable: boolean; onRetry: () => void }) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<string | null>(null);
  if (draft !== null) {
    const send = () => {
      if (draft.trim()) act('resend', { at, text: draft.trim() });
      setDraft(null);
    };
    return (
      <div className="edit-box">
        <textarea autoFocus value={draft} rows={Math.min(12, draft.split('\n').length + 1)} onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            setDraft(null);
          } else if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            send();
          }
        }} />
        <div className="row end">
          <span className="small dim grow">{t('Transcript.edit_note')}</span>
          <button type="button" className="button ghost" onClick={() => setDraft(null)}>{t('Transcript.cancel')}</button>
          <button type="button" className="button primary" onClick={send}>{t('Transcript.send')}</button>
        </div>
      </div>
    );
  }
  return (
    <div className="user-row">
      <div className="user-actions">
        {item.text && <CopyIconButton text={item.text} size={26} />}
        {editable && (
          <>
            <IconButton icon="refresh" tip={t('Transcript.retry')} size={26} onClick={onRetry} />
            <IconButton icon="pencil" tip={t('Transcript.edit_resend')} size={26} onClick={() => setDraft(item.text)} />
          </>
        )}
      </div>
      <div className="user-bubble">
        {item.text && <div className="pre-wrap">{item.text}</div>}
        {item.files.length > 0 && <div className="chips">{item.files.map((f) => <FileChip key={f} path={f} />)}</div>}
      </div>
    </div>
  );
}

const REASONING_KEY = 'scout:reasoningOpen';
/** Whether reasoning starts expanded: the last choice made on any reply. */
let reasoningOpen = (() => { try { return localStorage.getItem(REASONING_KEY) === '1'; } catch { return false; } })();

/** What the model thought. While it's still thinking (and hasn't started its answer) the thoughts stream in open, the
 *  newest lines in view; afterwards they fold to a few lines, or stay open if that's how you last left them. */
function Reasoning({ text, live }: { text: string; live: boolean }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(reasoningOpen);
  const box = useRef<HTMLDivElement>(null);
  const toggle = () => {
    const next = !open;
    setOpen(next);
    reasoningOpen = next;
    try { localStorage.setItem(REASONING_KEY, next ? '1' : '0'); } catch {}
  };
  // Passive, not layout: keeping the newest thought lines in view must not block paint while streaming.
  useEffect(() => {
    if (live && !open && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [text, live, open]);
  const lines = useMemo(() => text.trim().split('\n').filter((l) => l.trim()).length, [text]);
  return (
    <div className={`reasoning-block ${live ? 'live' : ''} ${open ? 'open' : ''}`}>
      <button type="button" className="reasoning-head" onClick={toggle} aria-expanded={open}>
        <Icon name={open ? 'chevronDown' : 'chevronRight'} />
        <b className={live ? 'shimmer' : ''}>{t(live ? 'Transcript.thinking' : 'Transcript.reasoning')}</b>
        {!open && !live && lines > 3 && <span className="tiny dim">{t('Transcript.lines', { n: lines })}</span>}
      </button>
      <div ref={box} className={`reasoning pre-wrap ${open ? '' : live ? 'peek-live' : 'peek'}`} onClick={!open && !live ? toggle : undefined}>
        {text.trim()}
      </div>
    </div>
  );
}

function Assistant({ item, at, editable, showModel, onRetry }: { item: Extract<Item, { kind: 'assistant' }>; at: number; editable: boolean; showModel: boolean; onRetry: () => void }) {
  const { t } = useTranslation();
  const { running } = useView('run');
  const isLast = useCore((s) => s.items[s.items.length - 1]?.id === item.id);
  const thinking = running && isLast && !item.text;
  const canRetry = useMemo(() => {
    const all = core.get()?.items ?? [];
    for (let i = at - 1; i >= 0; i--) {
      if (all[i]?.kind === 'user') return true;
    }
    return false;
  }, [at]);

  const modelRef = useMemo(() => (item.model ? { key: item.model, provider: item.provider ?? 'scoutcode' } : null), [item.model, item.provider]);
  const modelName = useModelName(modelRef);
  const provLogo = modelRef?.provider ? logo(modelRef.provider) : '';

  return (
    <div className="assistant">
      {item.reasoning.trim() && <Reasoning text={item.reasoning} live={thinking} />}
      <Markdown text={item.text} />
      {(item.text || item.reasoning) && (
        <div className="assistant-foot">
          {showModel && modelName ? (
            <div className="assistant-model tiny dim" title={modelName}>
              {provLogo && <img className="logo" src={provLogo} width={12} height={12} alt="" />}
              <span>{modelName}</span>
            </div>
          ) : <div />}
          {item.text && (
            <div className="assistant-actions">
              {item.tps != null && item.tps > 0 && (
                <span className="assistant-tps tiny dim" title={t('Transcript.speed_tip')}>
                  {t('Transcript.tok_per_s', { n: item.tps >= 100 ? Math.round(item.tps) : item.tps.toFixed(1) })}
                </span>
              )}
              <CopyIconButton text={item.text} size={24} />
              {editable && canRetry && (
                <IconButton icon="refresh" tip={t('Transcript.retry')} size={24} onClick={onRetry} />
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function ToolRow({ item }: { item: ToolItem }) {
  const { t } = useTranslation();
  const [opened, setOpened] = useState<boolean | null>(null);
  const r = item.result;
  const steps = item.steps ?? [];
  // A sub-agent can be opened while it works, to watch its steps come in.
  const live = !r && item.name === 'task' && steps.length > 0;
  const canOpen = !!r || live;
  const open = canOpen ? opened ?? (r ? OPEN_BY_DEFAULT.has(item.name) : false) : false;
  const label = item.label || (item.name === 'bash' ? (r ? t('Transcript.command') : t('Transcript.terminal')) : '');
  const latest = [...steps].reverse().find((s) => s.tool);
  const progress = live ? (latest ? `${toolTitle(latest.tool)} ${latest.label}`.trim() : '') : item.progress;
  return (
    <div className="tool">
      <button type="button" className={`tool-row ${canOpen ? 'can-open' : ''}`} onClick={() => canOpen && setOpened(!open)}>
        {!r ? <span className="tool-status"><Spinner /></span> : <span className={`tool-status ${r.isError ? 'bad' : 'good'}`}><Icon name={r.isError ? 'close' : toolIcon(item.name)} size={13} /></span>}
        <b>{toolTitle(item.name)}</b>
        {label && <span className="mono muted ellipsis tool-label">{label.split('\n')[0].slice(0, 160)}</span>}
        {r?.summary && <span className={`tool-summary ellipsis ${r.isError ? 'red' : 'dim'}`}>· {r.summary}</span>}
        {live && <span className="tool-summary ellipsis dim">· {t('Transcript.n_steps', { n: steps.filter((s) => s.tool).length })}</span>}
        <span className="grow" />
        {canOpen && <span className="tool-chevron"><Icon name={open ? 'chevronDown' : 'chevronRight'} /></span>}
      </button>
      {!r && !open && progress && <div className="tool-progress mono dim ellipsis">{progress}</div>}
      {open && (
        <div className="tool-output">
          {r?.display.type === 'agent' ? <AgentView steps={r.display.steps} answer={r.display.answer} />
            : r ? <ShowDisplay d={r.display} />
            : <AgentView steps={steps} answer="" />}
        </div>
      )}
    </div>
  );
}

/** What a sub-agent did: each tool call and note in order, then its answer. */
function AgentView({ steps, answer }: { steps: AgentStep[]; answer: string }) {
  const { t } = useTranslation();
  const [showAnswer, setShowAnswer] = useState(true);
  return (
    <div className="agent-view">
      {steps.length > 0 && (
        <ol className="agent-steps">
          {steps.map((s, i) => s.tool ? (
            <li key={i} className="agent-step">
              {!s.done ? <span className="tool-status"><Spinner size={10} /></span> : <span className={`tool-status ${s.isError ? 'bad' : 'good'}`}><Icon name={s.isError ? 'close' : toolIcon(s.tool)} size={12} /></span>}
              <b>{toolTitle(s.tool)}</b>
              {s.label && <span className="mono muted ellipsis tool-label" title={s.label}>{s.label.split('\n')[0].slice(0, 200)}</span>}
              {s.summary && <span className={`tool-summary ellipsis ${s.isError ? 'red' : 'dim'}`}>· {s.summary}</span>}
            </li>
          ) : (
            <li key={i} className="agent-note pre-wrap">{s.text}</li>
          ))}
        </ol>
      )}
      {steps.length === 0 && !answer && <span className="small dim">{t('Transcript.no_steps')}</span>}
      {answer && (
        <div className="agent-answer">
          <button type="button" className="reasoning-head" onClick={() => setShowAnswer(!showAnswer)}>
            <Icon name={showAnswer ? 'chevronDown' : 'chevronRight'} />
            <b>{t('Transcript.answer')}</b>
          </button>
          {showAnswer && <div className="agent-answer-body"><Markdown text={answer} /></div>}
        </div>
      )}
    </div>
  );
}

/** A memory Scout saved: one quiet line with what it now knows, rather than a file change. */
function MemoryNote({ item }: { item: ToolItem }) {
  const { t } = useTranslation();
  const r = item.result!;
  const full = r.display?.type === 'text' ? r.display.text : '';
  return (
    <div className="memory-note" title={full || undefined}>
      <Icon name="memory" size={13} />
      <span className="memory-verb">{r.summary ?? t('Transcript.remembered')}</span>
      {full && <span className="ellipsis">{full.split('\n')[0]}</span>}
    </div>
  );
}

/** The turn stopped because the account can't pay for its model. The choices last until something comes after it. */
function OutOfCredit({ item }: { item: { id: number; text: string } }) {
  const { t } = useTranslation();
  const { running } = useView('run');
  const last = useCore((s) => s.items[s.items.length - 1]?.id === item.id);
  const models = useCore((s) => s.models);
  const free = models.filter((m) => m.hosted && m.free && m.tools !== false && m.available !== false).slice(0, 3);
  const retry = (key?: string, provider?: string) => act('retryTurn', { key, provider });
  return (
    <div className="error-box credit-box">
      <Icon name="close" />
      <div className="stack grow">
        <span className="pre-wrap">{item.text}</span>
        {last && !running && (
          <>
            <div className="credit-actions">
              <button type="button" className="button primary" onClick={() => retry()}>{t('Transcript.try_again')}</button>
              <ModelPicker label={t('Transcript.choose_model')} onPick={retry} />
              <button type="button" className="button" onClick={() => ui.set({ usageOpen: true })}>{t('Transcript.see_usage')}</button>
            </div>
            {free.length > 0 && (
              <div className="credit-actions">
                <span className="small">{t('Transcript.continue_free')}</span>
                {free.map((m) => <button key={m.id} type="button" className="button" onClick={() => retry(m.id, 'scoutcode')}>{m.label}</button>)}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

/** A model failed and there are no custom agents yet: the error, with an offer to make one that carries a turn on to
 *  the next model when one fails, or to try again on another model now. */
function AgentSuggest({ item }: { item: Extract<Item, { kind: 'agentSuggest' }> }) {
  const { t } = useTranslation();
  const { running } = useView('run');
  const routers = useView('cfg').agentRouters;
  const last = useCore((s) => s.items[s.items.length - 1]?.id === item.id);
  const name = useModelName({ key: item.key, provider: item.provider });
  const retry = (key?: string, provider?: string) => act('retryTurn', { key, provider });
  return (
    <div className="error-box credit-box">
      <Icon name="close" />
      <div className="stack grow">
        <span className="pre-wrap">{item.text}</span>
        {last && !running && (
          <>
            {!routers?.length && (
              <span className="small dim">
                {t('Transcript.make_agent_hint', { name })}
              </span>
            )}
            <div className="credit-actions">
              {!routers?.length && <button type="button" className="button primary" onClick={() => ui.set({ settings: 'router' })}>{t('Transcript.make_agent')}</button>}
              <button type="button" className={`button ${routers?.length ? 'primary' : ''}`} onClick={() => retry()}>{t('Transcript.try_again')}</button>
              <ModelPicker label={t('Transcript.choose_model')} onPick={retry} />
            </div>
          </>
        )}
      </div>
    </div>
  );
}

const Row = memo(function Row({ item, at, editable, hit, showModel = false, onRetry }: { item: Item; at: number; editable: boolean; hit: boolean; showModel?: boolean; onRetry: (at: number) => void }) {
  let body: ReactNode;
  switch (item.kind) {
    case 'user':
      body = <UserMessage item={item} at={at} editable={editable} onRetry={() => onRetry(at)} />;
      break;
    case 'assistant':
      body = <Assistant item={item} at={at} editable={editable} showModel={showModel} onRetry={() => onRetry(at)} />;
      break;
    case 'tool':
      body = item.name === 'update_memory' && item.result && !item.result.isError ? <MemoryNote item={item} /> : <ToolRow item={item} />;
      break;
    case 'notice':
      body = <div className="notice"><span>{item.text}</span></div>;
      break;
    case 'error':
      body = isNetworkError(item.text) ? <ErrorText text={item.text} /> : <div className="error-box"><Icon name="close" /><span className="pre-wrap">{item.text}</span></div>;
      break;
    case 'outOfCredit':
      body = <OutOfCredit item={item} />;
      break;
    case 'agentSuggest':
      body = <AgentSuggest item={item} />;
      break;
  }
  return <div className={`item item-${item.kind} ${hit ? 'hit' : ''}`} data-at={at}>{body}</div>;
});

/** A run of two or more tool calls the model has moved on from, under one header. */
const ToolGroup = memo(function ToolGroup({ items, first, hit, onRetry }: { items: ToolItem[]; first: number; hit: number | null; onRetry: (at: number) => void }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const counts = new Map<string, number>();
  for (const i of items) counts.set(toolTitle(i.name), (counts.get(toolTitle(i.name)) ?? 0) + 1);
  const summary = [...counts].map(([name, n]) => `${name} ${n}`).join(', ');
  const failed = items.filter((i) => i.result?.isError).length;
  const inside = hit !== null && hit >= first && hit < first + items.length;
  const shown = open || inside;
  return (
    <>
      <div className="item" data-at={shown ? undefined : first}>
        <button type="button" className="tool-row can-open" onClick={() => setOpen(!open)}>
          <span className="tool-status good"><Icon name="layers" size={13} /></span>
          <b>{t('Transcript.tool_calls', { n: items.length })}</b>
          <span className="tool-summary dim ellipsis">· {summary}</span>
          <span className="grow" />
          {failed > 0 && <span className="tool-summary red">· {t('Transcript.failed', { n: failed })}</span>}
          <span className="tool-chevron"><Icon name={shown ? 'chevronDown' : 'chevronRight'} /></span>
        </button>
      </div>
      {shown && items.map((item, n) => <Row key={item.id} item={item} at={first + n} editable={false} hit={hit === first + n} onRetry={onRetry} />)}
    </>
  );
}, (a, b) => {
  // The run is a new array on every draw of the chat, and a find hit only matters to the group it's in.
  const inside = (p: typeof a) => (p.hit !== null && p.hit >= p.first && p.hit < p.first + p.items.length ? p.hit : null);
  return a.first === b.first && a.onRetry === b.onRetry && inside(a) === inside(b) && a.items.length === b.items.length && a.items.every((it, n) => it === b.items[n]);
});

function itemText(i: Item): string {
  switch (i.kind) {
    case 'user': return `${i.text}\n${i.files.join('\n')}`;
    case 'assistant': return i.text;
    case 'tool': return `${i.name} ${i.label}`;
    default: return i.text;
  }
}

/** Ctrl+F: a search box over the conversation that steps through the messages containing the text. */
function FindBar({ items, onHit }: { items: Item[]; onHit: (at: number | null) => void }) {
  const { t } = useTranslation();
  const epoch = useUi((u) => u.findEpoch);
  const [query, setQuery] = useState('');
  const [pos, setPos] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const q = query.trim().toLowerCase();
  const hits = useMemo(() => {
    if (!q) return [];
    const out: number[] = [];
    items.forEach((it, n) => { if (itemText(it).toLowerCase().includes(q)) out.push(n); });
    return out;
  }, [q, items.length]); // eslint-disable-line
  // Start from the newest match, where the reader most likely is.
  useEffect(() => setPos(Math.max(0, hits.length - 1)), [hits]);
  useEffect(() => onHit(hits[pos] ?? null), [hits, pos]); // eslint-disable-line
  useEffect(() => { input.current?.focus(); input.current?.select(); }, [epoch]);
  const close = () => {
    ui.set({ findOpen: false });
    onHit(null);
    focusComposer();
  };
  const step = (by: number) => hits.length && setPos((pos + by + hits.length) % hits.length);
  return (
    <div className="find-bar">
      <Icon name="search" />
      <input ref={input} placeholder={t('Transcript.find_placeholder')} value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => {
        if (e.key === 'Enter') { e.preventDefault(); step(e.shiftKey ? -1 : 1); }
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
      }} />
      <span className="small dim find-count">{!q ? '' : hits.length ? t('Transcript.find_count', { pos: pos + 1, total: hits.length }) : t('Transcript.no_matches')}</span>
      <IconButton icon="chevronUp" tip={t('Transcript.previous_tip')} size={24} onClick={() => step(-1)} />
      <IconButton icon="chevronDown" tip={t('Transcript.next_tip')} size={24} onClick={() => step(1)} />
      <IconButton icon="close" tip={t('Transcript.close_tip')} size={24} onClick={close} />
    </div>
  );
}

const SPLASH: TranslationKey[] = ['Transcript.splash_building_in', 'Transcript.splash_shipping_from', 'Transcript.splash_cooking_in', 'Transcript.splash_hacking_on', 'Transcript.splash_debugging', 'Transcript.splash_vibing_in', 'Transcript.splash_whats_next_in', 'Transcript.splash_tinkering_with', 'Transcript.splash_refactoring', 'Transcript.splash_fixing_bugs_in', 'Transcript.splash_polishing', 'Transcript.splash_dreaming_up'];

/** "< Building in project? >" types itself out; clicking the project's name switches project. */
function EmptyState() {
  const { t } = useTranslation();
  const chat = useView('chat');
  const projects = useView('projects');
  const { running } = useView('run');
  const phrase = useMemo(() => SPLASH[Math.floor(Math.random() * SPLASH.length)], [chat.epoch]); // eslint-disable-line
  const parts: [string, string][] = [['<', 'accent'], [` ${t(phrase)} `, 'strong'], [chat.project, 'name'], ['?', 'strong'], ['>', 'accent']];
  const total = parts.reduce((n, [s]) => n + s.length, 0);
  const [shown, setShown] = useState(0);
  useEffect(() => {
    setShown(0);
    let n = 0;
    let timer = 0;
    const start = window.setTimeout(() => {
      timer = window.setInterval(() => {
        n += 1;
        setShown(n);
        if (n >= total) clearInterval(timer);
      }, 55);
    }, 300);
    return () => { clearTimeout(start); clearInterval(timer); };
  }, [phrase, total]);
  let left = shown;
  return (
    <div className="empty">
      <ScoutLogo size={48} />
      <div className={`splash ${shown >= total ? 'typed' : ''}`}>
        {/* The full line holds the space, so that nothing moves while it types. */}
        <span className="splash-size" aria-hidden>{parts.map(([s]) => s).join('')}</span>
        <span className="splash-text">
          {parts.map(([s, kind], i) => {
            const part = s.slice(0, Math.max(0, left));
            left -= s.length;
            if (kind !== 'name') return <span key={i} className={kind}>{part}</span>;
            return (
              <Popover key={i} width={240} trigger={(_, toggle) => <button type="button" className="splash-name" disabled={running} title={t('Transcript.switch_project')} onClick={toggle}>{part}</button>}>
                {(close) => (
                  <>
                    {projects.map((p) => (
                      <MenuItem key={p.path} selected={p.path === chat.cwd} onClick={() => { close(); if (p.path !== chat.cwd) act('changeProject', { dir: p.path }); }}>{p.name}</MenuItem>
                    ))}
                    {projects.length > 0 && <hr />}
                    <MenuItem icon="plus" onClick={() => { close(); addProject(); }}>{t('Transcript.new_project')}</MenuItem>
                    <MenuItem icon="clock" selected={!!chat.temp} onClick={() => { close(); ui.set({ pickingFolder: 'temp' }); }}>{t('WorkingOn.temp_project')}</MenuItem>
                  </>
                )}
              </Popover>
            );
          })}
          <span className="splash-caret" />
        </span>
      </div>
    </div>
  );
}

type Mark = { at: number; id: number; user: boolean };

/** Height a tick needs, in px; the rail is the transcript's height less 32px. */
const TICK_ROOM = 4;

/** More marks than fit become one tick per run of them, your message first, so the rail never runs past the window.
 *  `tickOf[i]` is the tick standing for `marks[i]`. */
function foldMarks(marks: Mark[], room: number): { ticks: Mark[]; tickOf: number[] } {
  if (marks.length <= room) return { ticks: marks, tickOf: marks.map((_, i) => i) };
  const ticks: Mark[] = [];
  const tickOf: number[] = new Array(marks.length);
  for (let i = 0; i < room; i++) {
    const from = Math.floor((i * marks.length) / room);
    const to = Math.floor(((i + 1) * marks.length) / room);
    let pick = marks[from];
    for (let j = from; j < to; j++) {
      tickOf[j] = i;
      if (!pick.user && marks[j].user) pick = marks[j];
    }
    ticks.push(pick);
  }
  return { ticks, tickOf };
}

const markText = (it: Item | undefined) => (it?.kind === 'user' ? it.text || it.files.map((f) => f.split(/[\\/]/).pop()).join(', ') : it?.kind === 'assistant' ? it.text : '');

/** Stands in for the scrollbar: a tick for each message down the right edge, the one being read lit. Pointing at a tick
 *  shows the start of its message, and clicking goes to it. */
const MessageRail = memo(function MessageRail({ items, scroller, reveal }: { items: Item[]; scroller: RefObject<HTMLDivElement | null>; reveal: (at: number, block: ScrollLogicalPosition) => void }) {
  const all: Mark[] = [];
  items.forEach((it, at) => {
    if (it.kind === 'user' || (it.kind === 'assistant' && it.text.trim())) all.push({ at, id: it.id, user: it.kind === 'user' });
  });
  // The same marks while a reply streams in, so finding the one being read (which measures every message) runs when a
  // message is added, not for every word.
  const key = all.map((m) => `${m.at}:${m.id}`).join();
  const marks = useMemo(() => all, [key]); // eslint-disable-line
  const rail = useRef<HTMLDivElement>(null);
  const lit = useRef<HTMLElement>(null);
  // Row tops in scroll-content coordinates, measured when messages change (see below).
  const tops = useRef<{ at: number; top: number }[]>([]);
  const [room, setRoom] = useState(0);
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const observer = new ResizeObserver(() => setRoom(Math.max(2, Math.floor((el.clientHeight - 32) / TICK_ROOM))));
    observer.observe(el);
    return () => observer.disconnect();
  }, [scroller]);
  const fold = useMemo(() => foldMarks(marks, room), [marks, room]);

  // The message being read: the last one that starts above the middle of what's showing, or the last of all at the bottom.
  // One bright line is moved over its tick: restyling or drawing the ticks again as the reader scrolls made scrolling stutter.
  // Row offsets are measured when messages change, so scrolling itself reads no message layout.
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    let frame = 0;
    const find = () => {
      frame = 0;
      let now = marks.length - 1;
      if (el.scrollHeight - el.scrollTop - el.clientHeight > 4) {
        // The middle in scroll-content coordinates, matched against the cached tops: no layout reads here.
        const middle = el.scrollTop + el.clientHeight / 2;
        // The cached rows are in order, so halving finds the last one that starts above the middle, then its mark.
        const rows = tops.current;
        let lo = 0;
        let hi = rows.length;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (rows[mid].top > middle) hi = mid;
          else lo = mid + 1;
        }
        const at = lo > 0 ? rows[lo - 1].at : -1;
        lo = 0;
        hi = marks.length;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (marks[mid].at > at) hi = mid;
          else lo = mid + 1;
        }
        now = Math.max(lo - 1, 0);
      }
      const tick = rail.current?.children[fold.tickOf[now]] as HTMLElement | undefined;
      if (!tick || !lit.current) return;
      lit.current.classList.toggle('user', marks[now].user);
      lit.current.style.transform = `translateY(${tick.offsetTop + tick.offsetHeight / 2}px)`;
      lit.current.style.visibility = 'visible';
    };
    const queue = () => { frame ||= requestAnimationFrame(find); };
    // Measured once here (this effect re-runs when a message is added) and on resize: rows above the fold
    // barely move while a reply streams in, so scrolling never pays for layout.
    const measure = () => {
      const origin = el.getBoundingClientRect().top - el.scrollTop;
      const out: { at: number; top: number }[] = [];
      el.querySelectorAll<HTMLElement>('[data-at]').forEach((r) => {
        out.push({ at: Number(r.dataset.at), top: r.getBoundingClientRect().top - origin });
      });
      tops.current = out;
    };
    const remeasure = () => { measure(); queue(); };
    measure();
    find();
    el.addEventListener('scroll', queue, { passive: true });
    const observer = new ResizeObserver(remeasure);
    observer.observe(el);
    return () => {
      el.removeEventListener('scroll', queue);
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [marks, fold, scroller]);

  if (marks.length < 2 || !room) return null;
  return <RailTicks marks={fold.ticks} rail={rail} lit={lit} reveal={reveal} />;
});

/** The rail's ticks. Drawn again only when a message is added, not for every word of a reply: a long chat has a tick
 *  for each of its messages. */
const RailTicks = memo(function RailTicks({ marks, rail, lit, reveal }: { marks: Mark[]; rail: RefObject<HTMLDivElement | null>; lit: RefObject<HTMLElement | null>; reveal: (at: number, block: ScrollLogicalPosition) => void }) {
  const { t, lang } = useTranslation();
  const [peek, setPeek] = useState<{ mark: Mark; top: number } | null>(null);
  const items = core.get().items;
  const show = useCallback((mark: Mark, el: HTMLElement) => setPeek({ mark, top: el.offsetTop + el.offsetHeight / 2 }), []);
  const hide = useCallback(() => setPeek(null), []);
  const ticks = useMemo(() => marks.map((m) => (
    <RailTick key={m.id} mark={m} label={t(m.user ? 'Transcript.go_to_your_message' : 'Transcript.go_to_reply', { text: markText(core.get().items[m.at]).slice(0, 80) })} show={show} hide={hide} reveal={reveal} />
  )), [marks, lang, show, hide, reveal]); // eslint-disable-line
  return (
    <div className="msg-rail" ref={rail} onMouseLeave={hide}>
      {ticks}
      <i className="msg-lit" ref={lit} />
      {peek && (
        <div className="msg-peek" style={{ top: Math.max(0, Math.min(peek.top, (rail.current?.clientHeight ?? 0))) }}>
          <div className="msg-peek-who small"><b className="strong">{peek.mark.user ? t('Transcript.you') : 'Scout'}</b></div>
          <div className="msg-peek-text">{markText(items[peek.mark.at]).trim().slice(0, 400)}</div>
        </div>
      )}
    </div>
  );
});

const RailTick = memo(function RailTick({ mark, label, show, hide, reveal }: { mark: Mark; label: string; show: (mark: Mark, el: HTMLElement) => void; hide: () => void; reveal: (at: number, block: ScrollLogicalPosition) => void }) {
  return (
    <button
      type="button"
      className={`msg-tick ${mark.user ? 'user' : ''}`}
      aria-label={label}
      onMouseEnter={(e) => show(mark, e.currentTarget)}
      onFocus={(e) => show(mark, e.currentTarget)}
      onBlur={hide}
      onClick={() => reveal(mark.at, 'start')}
    ><i /></button>
  );
});

type AssistantItem = Extract<Item, { kind: 'assistant' }>;
const modelOf = (it: AssistantItem): ModelRef | null => (it.model ? { key: it.model, provider: it.provider ?? 'scoutcode' } : null);

/** Which replies name their model (the last one of each finished turn), and where the model changed from the reply
 *  before (the new model, keyed by the index it changed at). */
function modelMarks(items: Item[], running: boolean) {
  const modelAt = new Set<number>();
  const switchAt = new Map<number, ModelRef>();
  let last: ModelRef | null = null;
  let lastInTurn = -1;
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (it.kind === 'user') {
      if (lastInTurn >= 0) modelAt.add(lastInTurn);
      lastInTurn = -1;
      continue;
    }
    if (it.kind !== 'assistant') continue;
    const m = modelOf(it);
    if (!m) continue;
    if (last && (last.key !== m.key || last.provider !== m.provider)) switchAt.set(i, m);
    last = m;
    lastInTurn = i;
  }
  // The turn still being written names its model in the working line instead, until it ends.
  if (lastInTurn >= 0 && !running) modelAt.add(lastInTurn);
  return { modelAt, switchAt };
}

/** A line across the chat where a reply came from a different model than the one before it. */
function ModelSwitch({ to }: { to: ModelRef }) {
  const { t } = useTranslation();
  const name = useModelName(to);
  const provLogo = to.provider ? logo(to.provider) : '';
  return (
    <div className="model-switch tiny dim" role="separator">
      <span className="model-switch-line" />
      <span className="model-switch-label">
        {provLogo && <img className="logo" src={provLogo} width={12} height={12} alt="" />}
        {t('Transcript.switched_to', { name })}
      </span>
      <span className="model-switch-line" />
    </div>
  );
}

const WORKING_VERBS: TranslationKey[] = [
  'Transcript.verb_analyzing', 'Transcript.verb_reasoning', 'Transcript.verb_evaluating', 'Transcript.verb_synthesizing', 'Transcript.verb_processing', 'Transcript.verb_inspecting', 'Transcript.verb_computing', 'Transcript.verb_resolving',
  'Transcript.verb_assessing', 'Transcript.verb_correlating', 'Transcript.verb_deliberating', 'Transcript.verb_formulating', 'Transcript.verb_interpreting', 'Transcript.verb_mapping', 'Transcript.verb_parsing', 'Transcript.verb_structuring',
  'Transcript.verb_validating', 'Transcript.verb_calibrating', 'Transcript.verb_compiling', 'Transcript.verb_indexing', 'Transcript.verb_examining', 'Transcript.verb_deducing', 'Transcript.verb_tracing', 'Transcript.verb_weighing',
];
const VERB_MS = 3200;
/** How many items a chat draws when opened, and how many more each time the reader scrolls near the top. */
const WINDOW = 150;
const STEP = 100;

/** A word that softly crossfades into the next whenever `text` changes. */
function SoftWord({ text }: { text: string }) {
  return <span key={text} className="working-word shimmer">{text}</span>;
}

function elapsed(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
}

/** Under the last message while Scout works, so a slow model still shows it's busy. Laid out like a tool row (the dot
 *  in the tools' icon slot), so it sits in the same place whether or not any tool has run yet: a word that fades into
 *  the next, how long the turn has run, and the model it runs on. */
function WorkingIndicator() {
  const { retry } = useView('run');
  return retry ? <RetryCard retry={retry} /> : <WorkingLine />;
}

type Retry = NonNullable<View['run']['retry']>;

/** A request waiting before it's sent again: what went wrong, a countdown that drains, and which try it is. */
function RetryCard({ retry }: { retry: Retry }) {
  const { t } = useTranslation();
  const model = useView('model');
  const modelName = useModelName(model.key ? { key: model.key, provider: model.provider } : null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const clock = window.setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(clock);
  }, []);
  const left = Math.max(0, retry.until - now);
  const secs = Math.ceil(left / 1000);
  const limited = /429|rate.?limit|too many|quota/i.test(retry.message);
  return (
    <div className={`retry-card ${limited ? '' : 'failed'}`} role="status" aria-live="polite">
      <div className="retry-head">
        <span className="retry-icon"><Icon name={limited ? 'clock' : 'refresh'} size={16} /></span>
        <span className="retry-title">
          <b>{t(limited ? 'Transcript.retry_rate_limited' : 'Transcript.retry_failed')}</b>
          <span className="tiny dim ellipsis">{[secs > 0 ? t('Transcript.retry_in', { s: secs }) : t('Transcript.retry_now'), modelName].filter(Boolean).join(' · ')}</span>
        </span>
        <span className="retry-count" aria-hidden="true">{secs > 0 ? `${secs}s` : <Spinner size={14} />}</span>
      </div>
      {retry.message && <div className="retry-message">{retry.message}</div>}
      <div className="retry-bar"><span style={{ width: `${retry.wait > 0 ? (left / (retry.wait * 1000)) * 100 : 0}%` }} /></div>
      <div className="retry-foot">
        <span className="retry-dots">{Array.from({ length: retry.max }, (_, i) => <span key={i} className={i < retry.attempt ? 'used' : ''} />)}</span>
        <span>{t('Transcript.retry_attempt', { n: retry.attempt, max: retry.max })}</span>
      </div>
    </div>
  );
}

function WorkingLine() {
  const { t } = useTranslation();
  const { status } = useView('run');
  const permission = useView('permission');
  const plan = useView('plan');
  const questions = useView('questions');
  const model = useView('model');
  const modelName = useModelName(model.key ? { key: model.key, provider: model.provider } : null);
  const waiting = !!permission || plan !== null || !!questions;
  const [since] = useState(() => Date.now());
  const [now, setNow] = useState(() => Date.now());
  const [verb, setVerb] = useState(() => Math.floor(Math.random() * WORKING_VERBS.length));
  useEffect(() => {
    const clock = window.setInterval(() => setNow(Date.now()), 1000);
    const words = window.setInterval(() => setVerb((v) => (v + 1 + Math.floor(Math.random() * (WORKING_VERBS.length - 1))) % WORKING_VERBS.length), VERB_MS);
    return () => { clearInterval(clock); clearInterval(words); };
  }, []);
  const word = waiting ? t('Transcript.awaiting_input') : t(WORKING_VERBS[verb]);
  return (
    <div className="working-indicator" aria-live="polite">
      <SoftWord text={word} />
      <span className="working-meta tiny dim ellipsis">
        {elapsed(now - since)}
        {modelName && <> · {modelName}</>}
        {status && !waiting && <> · {status}</>}
      </span>
    </div>
  );
}

export function Transcript() {
  const { t, lang } = useTranslation();
  const items = useCore((s) => s.items);
  const { running } = useView('run');
  const findOpen = useUi((u) => u.findOpen);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const lastTop = useRef(0);
  const [hit, setHit] = useState<number | null>(null);
  const chatEpoch = useView('chat').epoch;
  const [retryTarget, setRetryTarget] = useState<{ at: number; text: string } | null>(null);

  const handleRetry = useCallback((at: number) => {
    const all = core.get()?.items ?? [];
    const target = all[at];
    if (!target) return;
    if (target.kind === 'user') {
      setRetryTarget({ at, text: target.text });
    } else if (target.kind === 'assistant') {
      for (let i = at - 1; i >= 0; i--) {
        if (all[i]?.kind === 'user') {
          const u = all[i] as Extract<Item, { kind: 'user' }>;
          setRetryTarget({ at: i, text: u.text });
          return;
        }
      }
    }
  }, []);

  // Only the latest items are drawn: a chat with thousands of messages and tool calls made the window run out of
  // memory when opened. Older ones are drawn as the reader scrolls up, or when find or the rail goes to one.
  // Keyed to the first item, so another chat (or a rewound or compacted one) starts again from its latest items, even
  // on the very first draw.
  const latest = Math.max(0, items.length - WINDOW);
  const [win, setWin] = useState<{ first: number | undefined; from: number }>(() => ({ first: items[0]?.id, from: latest }));
  const shownFrom = win.first === items[0]?.id ? Math.min(win.from, latest) : latest;
  const shownRef = useRef(shownFrom);
  shownRef.current = shownFrom;
  const setFrom = useCallback((from: number) => setWin({ first: core.get()?.items[0]?.id, from }), []);
  const anchor = useRef<{ height: number; top: number } | null>(null);
  const jump = useRef<{ at: number; block: ScrollLogicalPosition } | null>(null);
  const reveal = useCallback((at: number, block: ScrollLogicalPosition) => {
    const el = scroller.current?.querySelector(`[data-at="${at}"]`);
    if (el) return el.scrollIntoView({ block, behavior: block === 'start' ? 'smooth' : 'auto' });
    if (at >= shownRef.current) return;
    jump.current = { at, block };
    setFrom(Math.max(0, at - 20));
  }, [setFrom]);
  // Drawing older items above keeps what was on screen where it was.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && anchor.current) {
      el.scrollTop = anchor.current.top + (el.scrollHeight - anchor.current.height);
      anchor.current = null;
    }
    if (jump.current) {
      const { at, block } = jump.current;
      const row = el?.querySelector(`[data-at="${at}"]`);
      if (row) {
        jump.current = null;
        row.scrollIntoView({ block });
      }
    }
  }, [shownFrom]);
  const loadOlder = () => {
    const el = scroller.current;
    if (!el || shownFrom === 0 || anchor.current) return;
    anchor.current = { height: el.scrollHeight, top: el.scrollTop };
    setFrom(Math.max(0, shownFrom - STEP));
  };

  useEffect(() => { stick.current = true; }, [chatEpoch]);
  // Stays at the bottom while the reply grows, unless the reader has scrolled up. Scoped to data changes
  // so unrelated renders (a language switch, a popover) don't touch scroll.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && stick.current && hit === null) el.scrollTop = el.scrollHeight;
  }, [items, running, hit, shownFrom]); // eslint-disable-line
  useEffect(() => {
    if (hit !== null) reveal(hit, 'center');
  }, [hit, reveal]);
  // Items off screen only guess their height until they've been drawn, so the bottom moves after a render too.
  const hasItems = items.length > 0;
  const hitting = useRef(false);
  hitting.current = hit !== null;
  useEffect(() => {
    const el = scroller.current;
    const content = el?.firstElementChild;
    if (!el || !content) return;
    const observer = new ResizeObserver(() => {
      if (stick.current && !hitting.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, [hasItems]);

  // The model is named once a turn, under its last reply, and a divider marks where the model changed.
  const { modelAt, switchAt } = useMemo(() => modelMarks(items, running), [items, running]);
  const rows = useMemo(() => {
    const out: ReactNode[] = [];
    if (shownFrom > 0) out.push(<button key="older" type="button" className="button ghost small transcript-older" onClick={loadOlder}>{t('Transcript.show_earlier', { n: shownFrom })}</button>);
    for (let i = shownFrom; i < items.length; ) {
      if (items[i].kind !== 'tool') {
        const sw = switchAt.get(i);
        if (sw) out.push(<ModelSwitch key={`switch-${items[i].id}`} to={sw} />);
        out.push(<Row key={items[i].id} item={items[i]} at={i} editable={!running} hit={hit === i} showModel={modelAt.has(i)} onRetry={handleRetry} />);
        i += 1;
        continue;
      }
      const start = i;
      while (i < items.length && items[i].kind === 'tool') i += 1;
      const run = items.slice(start, i) as ToolItem[];
      // The last run stays unfolded while Scout may still add to it.
      if (run.length < 2 || (i === items.length && running)) run.forEach((it, n) => out.push(<Row key={it.id} item={it} at={start + n} editable={false} hit={hit === start + n} onRetry={handleRetry} />));
      else out.push(<ToolGroup key={run[0].id} items={run} first={start} hit={hit} onRetry={handleRetry} />);
    }
    return out;
  }, [items, running, hit, handleRetry, modelAt, switchAt, shownFrom, lang]); // eslint-disable-line

  if (items.length === 0) return <div className="transcript"><EmptyState /></div>;
  return (
    <div className="transcript-wrap">
      {findOpen && <FindBar items={core.get().items} onHit={setHit} />}
      <div className="transcript" ref={scroller} onScroll={(e) => {
        const el = e.currentTarget;
        const prev = lastTop.current;
        lastTop.current = el.scrollTop;
        // Following stops when the reader scrolls up away from the bottom, and resumes near it; jumps the app makes
        // itself (following, loading older, a search hit) don't count as the reader scrolling.
        if (el.scrollHeight - el.scrollTop - el.clientHeight < 60) stick.current = true;
        else if (el.scrollTop < prev) stick.current = false;
        if (el.scrollTop < 400) loadOlder();
      }}>
        <div className="column">{rows}{running && <WorkingIndicator />}</div>
      </div>
      <MessageRail items={items} scroller={scroller} reveal={reveal} />
      {retryTarget && (
        <Modal onClose={() => setRetryTarget(null)}>
          <b className="strong big">{t('Transcript.retry_title')}</b>
          {retryTarget.text && (
            <div className="ellipsis muted small" style={{ maxWidth: '100%' }}>
              {retryTarget.text.split('\n')[0]}
            </div>
          )}
          <p className="small dim">{t('Transcript.retry_body')}</p>
          <div className="row end">
            <button type="button" className="button ghost" onClick={() => setRetryTarget(null)}>{t('Transcript.cancel')}</button>
            <button type="button" className="button primary" onClick={() => {
              act('resend', { at: retryTarget.at, text: retryTarget.text });
              setRetryTarget(null);
            }}>{t('Transcript.retry')}</button>
          </div>
        </Modal>
      )}
    </div>
  );
}
