// Agent, the home page: up to 10 persistent agents that each work on their own Epsilon computer (which the user never
// sees: agents send files into the chat) and talk to them in a chat. Unlike Code, nothing here shows tool calls: the agent keeps the user posted with its messages, and
// asks with cards (approve or deny an action, sign in to an app, turn on a setting). See store.ts and, on the site,
// src/lib/agent-bot.ts.
import { memo, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as KE } from 'react';
import { invoke, openExternal } from '../api';
import { ui, useUi, useView } from '../store';
import { t, tOr, useTranslation, type TranslationKey } from '../i18n';
import { PinyinChip, usePinyin } from '../Pinyin';
import { Markdown } from '../Transcript';
import { CodeAgentItem } from './CodeAgent';
import { byNeed, Row as ChatRow } from './CodeAgentsPanel';
import { useProjectName } from '../Sidebar';
import { CodeStartCard } from './CodeConfirm';
import { TaskCard } from './TaskCard';
import { SidebarFoot } from './ConnectApps';
import { Icon, IconButton, ImageTile, Modal, Spinner, Toggle, useImageUrl } from '../widgets';
import { AGENT_COLORS, AGENT_SHAPES, Avatar } from './Avatar';
import { ReviewSettings, TemplatePicker } from './AgentTemplates';
import { DEFAULT_TRIGGER, type Template, type Trigger } from './templates';
import {
  addSchedule,
  agentStore,
  answerCard,
  answerSecret,
  createAgent,
  loadGithub,
  unlinkGithub,
  deleteAgent,
  discardUnsent,
  fileUrl,
  isImage,
  loadOlder,
  loadMemory,
  loadSchedules,
  pauseSchedule,
  removeSchedule,
  retrySend,
  saveMemory,
  sendToAgent,
  setOpenRouterKey,
  setPrefs,
  setPrimaryAgent,
  STATUS_TEXT,
  stopAgent,
  updateAgent,
  useAgents,
  type Agent,
  type AgentFile,
  type Card,
  type CommandMode,
  type Look,
  type Memory,
  type Message,
  type NewSchedule,
  type Schedule,
} from './store';
import { PrimarySetting, usePrimaryAgent } from './primary';
import { AGENT_DROP, FOLDER_TYPE, type AgentDrop } from './drop';
import './agent.css';
import { AGENT_MAX_TEXT_CHARS, agentFilesProblem, lengthNote } from '../limits';

const when = (iso: string) => {
  const d = new Date(iso);
  const today = new Date().toDateString() === d.toDateString();
  return today ? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : d.toLocaleDateString([], { month: 'short', day: 'numeric' });
};

/** What it's up to, in a few words. Empty while it's only thinking: that shows as the typing dots, nothing more. */
export const statusLine = (a: Agent) => {
  if (a.status === 'sleeping' && a.wakeAt) return t('Agent.sleeping_until', { time: when(a.wakeAt) });
  if (a.status === 'thinking') return '';
  if ((a.status === 'working' || a.status === 'waiting') && a.activity) return a.activity;
  return STATUS_TEXT[a.status] && tOr(`Agent.status_${a.status}`, STATUS_TEXT[a.status]);
};

export function AgentPage() {
  const list = useAgents((s) => s.list);
  const error = useAgents((s) => s.error);
  const selected = useAgents((s) => s.selected);
  const schedulesFor = useAgents((s) => s.schedulesFor);
  const agent = list?.find((a) => a.id === selected) ?? null;
  const scheduled = list?.find((a) => a.id === schedulesFor) ?? null;
  const { hasKey } = useView('cfg');
  const { t } = useTranslation();
  // Agents live on the ScoutCode account: signed out (a guest), there's nothing to load, only a way in.
  if (!hasKey) {
    return (
      <div className="main-body agent-page">
        <section className="agent-main">
          <div className="agent-welcome">
            <Avatar shape="blob" color="#7c5cff" status="waiting" size={72} />
            <h1>{t('Agent.meet_title')}</h1>
            <p className="dim">{t('Agent.signed_out_body')}</p>
            <button type="button" className="agent-pill-btn" onClick={() => ui.set({ onboarding: true, onboardingMode: 'agent' })}>
              <Icon name="user" size={14} /> {t('Agent.sign_in_meet')}
            </button>
          </div>
        </section>
      </div>
    );
  }
  return (
    <div className="main-body agent-page">
      <section className="agent-main">
        {!list ? (
          <div className="agent-empty">{error ? <p className="dim">{error}</p> : <Spinner size={18} />}</div>
        ) : !agent ? (
          <Welcome />
        ) : (
          <AgentChat key={agent.id} agent={agent} />
        )}
      </section>
      {scheduled && <Schedules agent={scheduled} />}
    </div>
  );
}

type SideView = 'code' | 'agents';

const setSideView = (v: SideView) => {
  localStorage.setItem('scout.sideView', v);
  ui.set({ sideView: v });
};

/** The left column, in two views picked by the switch at its top (next to New agent): Code (New chat, the Code agent and
 *  the open code chats) or Agents (your agents and the Code agent, nothing else of Code's). Switching turns the column
 *  like a Windows Metro turnstile: to the right into Agents, back to the left into Code. Signed out or with no agents
 *  yet (new ones can't be made), only the Code view shows, without the switch and New agent. At its foot: Connect to Apps (Agents view only), the account menu and the usage
 *  button (SidebarFoot), which the top bar doesn't show where this column is. */
export function AgentSidebar() {
  const { t } = useTranslation();
  const { hasKey } = useView('cfg');
  const editing = useAgents((s) => s.editing);
  const loaded = useAgents((s) => s.list);
  const list = loaded ?? [];
  const max = useAgents((s) => s.max);
  const page = useUi((u) => u.page);
  const picked = useUi((u) => u.sideView);
  const hasAgents = hasKey && list.length > 0;
  const view: SideView = hasAgents ? picked : 'code';
  const noAgents = hasKey && !!loaded && loaded.length === 0;
  useEffect(() => {
    if (noAgents && page === 'agent') ui.set({ page: 'home' });
  }, [noAgents, page]);
  // Opening an agent's chat from elsewhere (a notification, Home's dashboard) shows the Agents view, and a code chat or
  // New chat shows Code. Only on a change of page, so the switch can still show the other list over the same page.
  const lastPage = useRef(page);
  useEffect(() => {
    if (page === lastPage.current) return;
    lastPage.current = page;
    if (page === 'agent') setSideView('agents');
    else if (page === 'home' || page === 'chat') setSideView('code');
  }, [page]);
  const [shown, setShown] = useState(view);
  const [turn, setTurn] = useState('');
  useEffect(() => {
    if (view === shown) {
      setTurn('');
      return;
    }
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setShown(view);
      return;
    }
    const dir = view === 'agents' ? 'right' : 'left';
    setTurn(`turn-out-${dir}`);
    const id = setTimeout(() => {
      setShown(view);
      setTurn(`turn-in-${dir}`);
    }, 170);
    return () => clearTimeout(id);
  }, [view]);
  return (
    <aside className="agent-list">
      {hasKey && (
        <div className="agent-list-head side-head">
          {hasAgents && <SideSwitch view={view} />}
          <IconButton icon="mission" tip={t('MissionControl.activity_aria')} size={26} onClick={() => ui.set({ page: 'mission' })} />
          <span className="grow" />
          {hasAgents && <IconButton icon="plus" tip={list.length >= max ? t('Agent.max_agents', { n: max }) : t('Agent.new_agent')} size={26} disabled={list.length >= max} onClick={() => { setSideView('agents'); agentStore.set({ editing: 'new' }); }} />}
        </div>
      )}
      <div className={`side-turn ${turn}`} onAnimationEnd={(e) => e.target === e.currentTarget && turn.startsWith('turn-in') && setTurn('')}>
        {shown === 'agents' ? <SideAgents /> : <SideCode />}
      </div>
      <SidebarFoot apps={shown === 'agents'} />
      {/* New agents can't be made any more (Scout Agents are being deprecated); settings of existing ones still open. */}
      {hasKey && editing && (editing === 'new' || editing.startsWith('new:') ? <AgentsRetired onClose={() => agentStore.set({ editing: null })} /> : <Editor id={editing} />)}
    </aside>
  );
}

/** Agents | Code: a pill whose thumb slides under the side that's on. */
function SideSwitch({ view }: { view: SideView }) {
  const { t } = useTranslation();
  const tab = (v: SideView, label: string) => (
    <button type="button" role="tab" aria-selected={view === v} onClick={() => setSideView(v)}>{label}</button>
  );
  return (
    <div className={`side-switch is-${view}`} role="tablist">
      <span className="side-switch-thumb" />
      {tab('code', t('Sidebar.code'))}
      {tab('agents', t('Home.stat_agents'))}
    </div>
  );
}

/** The Code view: New chat, the Code agent as a wide row, and the open code chats under it. */
function SideCode() {
  return (
    <>
      <div className="agent-block">
        <div className="home-nav-wrap"><HomeNav /></div>
        <div className="agent-list-items"><CodeAgentNav /></div>
      </div>
      <SideCodeChats />
    </>
  );
}

/** The Agents view: each agent as a row with its name and what it's up to, then the Code agent. */
function SideAgents() {
  const { t } = useTranslation();
  const list = useAgents((s) => s.list) ?? [];
  const selected = useAgents((s) => s.selected);
  const primary = usePrimaryAgent()?.id;
  // The last-picked agent stays selected in the store, but it only looks picked while the Agent page is showing.
  const onAgents = useUi((u) => u.page === 'agent');
  const highlighted = onAgents ? selected : null;
  return (
    <div className="agent-block side-agents">
      <div className="agent-list-items">
        {list.map((a) => {
          const line = statusLine(a);
          const sub = (a.status === 'idle' || !line) && a.last?.text ? a.last.text : line || a.title || t('Agent.default_title');
          return (
            <button key={a.id} type="button" className={`agent-item ${a.id === highlighted ? 'on' : ''}`} onClick={() => { agentStore.set({ selected: a.id }); ui.set({ page: 'agent' }); }}>
              <Avatar shape={a.shape} color={a.color} status={a.status} kind={a.activityKind} size={32} />
              <span className="agent-item-text">
                <span className="agent-item-name">{a.name}{a.id === primary && <span className="agent-primary" title={t('Agent.primary_agent')}><Icon name="star" size={10} /></span>}</span>
                <span className={`agent-item-sub st-${a.status}`}>{sub}</span>
              </span>
              {a.unread > 0 && a.id !== selected && <span className="agent-unread">{a.unread > 9 ? '9+' : a.unread}</span>}
            </button>
          );
        })}
        <CodeAgentNav />
      </div>
    </div>
  );
}

/** The open code chats under the Code agent, the ones that need the user first. */
function SideCodeChats() {
  const { t } = useTranslation();
  const sessions = useView('sessions');
  const projectName = useProjectName();
  const chat = useView('chat');
  const onChat = useUi((u) => u.page === 'chat');
  const open = [...sessions].sort(byNeed);
  return (
    <div className="agent-block side-chats">
      <div className="agent-list-head">
        <b>{t('Home.code_chats')}</b>
        {open.length > 0 && <span className="tiny">{open.length}</span>}
      </div>
      <div className="side-chats-list">
        {open.map((s) => <ChatRow key={s.id} s={s} current={onChat && s.id === chat.id} project={projectName(s.cwd)} />)}
        {open.length === 0 && <div className="cap-empty">{t('Home.code_chats_none')}</div>}
      </div>
    </div>
  );
}

function Welcome() {
  const { t } = useTranslation();
  return (
    <div className="agent-welcome">
      <Avatar shape="circle" color="#e8e8e8" status="idle" size={72} />
      <h1>{t('Agent.meet_title')}</h1>
      <p className="dim">{t('Agent.welcome_body')}</p>
      <button type="button" className="agent-pill-btn" onClick={() => agentStore.set({ editing: 'new' })}>
        <Icon name="plus" size={14} /> {t('Agent.create_agent')}
      </button>
    </div>
  );
}

function AgentChat({ agent }: { agent: Agent }) {
  const { t } = useTranslation();
  const chat = useAgents((s) => s.chats[agent.id]);
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  /** Whether the view follows new messages: yes unless the user scrolled up to read. */
  const pinned = useRef(true);
  /** Scrolled up: the message at the top of the view and how far it sits from the view's top, so anything that changes
   *  size above it (older messages, images loading, the spinner) leaves it where it was. The browser's own scroll
   *  anchoring is off (agent.css): it skips at the very top, which is exactly where older messages come in. */
  const anchor = useRef<{ el: Element; top: number } | null>(null);
  const messages = chat?.messages ?? [];
  const busy = agent.status === 'thinking' || agent.status === 'working';
  const lastId = messages.at(-1)?.id ?? 0;
  const lastMine = messages.at(-1)?.role === 'user';
  const remember = () => {
    const el = scroller.current;
    const box = content.current;
    if (!el || !box) return;
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
    // Following stops as soon as the user scrolls up (see onWheel) and only resumes back at the very bottom: with an
    // 80px band, every render or resize during the first frames of a smooth scroll up snapped the view back down.
    pinned.current = pinned.current ? gap < 80 : gap < 24;
    anchor.current = null;
    if (pinned.current) return;
    // Binary search for the first message still showing at the top. Measuring them one by one from the top on every
    // scroll event made long chats choppy.
    const top = el.getBoundingClientRect().top;
    const kids = box.children;
    let lo = 0;
    let hi = kids.length - 1;
    let hit = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (kids[mid].getBoundingClientRect().bottom > top) {
        hit = mid;
        hi = mid - 1;
      } else lo = mid + 1;
    }
    if (hit >= 0) anchor.current = { el: kids[hit], top: kids[hit].getBoundingClientRect().top - top };
  };
  /** Puts the view back where it belongs after anything changed size: the bottom when following, else the anchor. */
  const settle = () => {
    const el = scroller.current;
    if (!el) return;
    if (pinned.current) {
      el.scrollTop = el.scrollHeight;
      return;
    }
    const a = anchor.current;
    if (!a || !a.el.isConnected) return;
    const shift = a.el.getBoundingClientRect().top - el.getBoundingClientRect().top - a.top;
    if (Math.abs(shift) >= 1) el.scrollTop += shift;
  };
  // Sending always brings the chat to the bottom.
  useLayoutEffect(() => {
    if (lastMine) pinned.current = true;
  }, [lastId, lastMine]);
  // After every render, before it's painted.
  useLayoutEffect(settle);
  // Images and files arriving, Markdown, the composer or window resizing: none of them re-render this, so watch sizes.
  useEffect(() => {
    const el = scroller.current;
    const box = content.current;
    if (!el || !box) return;
    const ro = new ResizeObserver(() => settle());
    ro.observe(box);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const older = () => {
    const el = scroller.current;
    if (el && el.scrollTop < 300 && chat?.more && !chat.older) void loadOlder(agent.id);
  };
  // A short chat that doesn't fill the view can't be scrolled up: fetch more straight away.
  useEffect(() => {
    const el = scroller.current;
    if (el && el.scrollHeight <= el.clientHeight + 300) older();
  }, [chat?.more, chat?.older, messages.length]);
  const line = statusLine(agent);
  return (
    <>
      <header className="agent-head">
        <Avatar shape={agent.shape} color={agent.color} status={agent.status} kind={agent.activityKind} size={30} title={line || undefined} />
        <div className="agent-head-text">
          <b>{agent.name}</b>
          <span className="tiny dim ellipsis">
            {agent.title || t('Agent.default_title')}
            {line && <> · <span className={`st-${agent.status}`}>{line}</span></>}
          </span>
        </div>
        <span className="grow" />
        {(busy || agent.status === 'sleeping' || agent.status === 'waiting') && <IconButton icon="stop" tip={t('Agent.stop_tip')} size={28} onClick={() => void stopAgent(agent.id)} />}
        <span className="agent-sched-btn">
          <IconButton icon="clock" tip={t('Agent.timers_tip')} size={28} onClick={() => agentStore.set({ schedulesFor: agent.id })} />
          {(agent.schedules ?? 0) > 0 && <span className="agent-sched-count">{agent.schedules}</span>}
        </span>
        <IconButton icon="pencil" tip={t('Agent.edit_tip')} size={28} onClick={() => agentStore.set({ editing: agent.id })} />
      </header>
      <div
        className="agent-scroll"
        ref={scroller}
        onScroll={() => {
          remember();
          older();
        }}
        onWheel={(e) => {
          if (e.deltaY < 0 && pinned.current) {
            pinned.current = false;
            remember();
          }
        }}
      >
        <div className="agent-msgs" ref={content}>
          {!chat && <div className="agent-empty"><Spinner size={16} /></div>}
          {chat?.older && <div className="agent-older"><Spinner size={14} /></div>}
          {chat?.error && !messages.length && <p className="tiny dim center">{chat.error}</p>}
          {chat && !chat.error && !messages.length && !busy && (
            <div className="agent-hero">
              <Avatar shape={agent.shape} color={agent.color} status={agent.status} kind={agent.activityKind} size={96} />
              <b>{agent.name}</b>
              <span className="dim">{agent.title || t('Agent.your_agent')}</span>
            </div>
          )}
          {messages.map((m, i) => (
            <MessageView key={m.id} m={m} agentId={agent.id} first={i === 0 || messages[i - 1].role !== m.role} />
          ))}
          {busy && (
            <div className="agent-msg agent typing">
              <div className="agent-typing">
                <span className="dots"><i /><i /><i /></span>
              </div>
            </div>
          )}
        </div>
      </div>
      <AgentComposer agent={agent} />
    </>
  );
}

/** Memoized: the chat re-renders on every status change, and parsing every message's Markdown again each time made scrolling choppy. */
const MessageView = memo(function MessageView({ m, agentId, first }: { m: Message; agentId: string; first: boolean }) {
  const { t } = useTranslation();
  if (m.role === 'user') {
    const files = m.data && 'files' in m.data ? m.data.files ?? [] : [];
    const reactions = m.data && 'reactions' in m.data ? m.data.reactions ?? [] : [];
    const failed = m.local?.state === 'failed';
    return (
      <div className={`agent-msg user ${failed ? 'failed' : ''}`}>
        <div className={`agent-bubble-user ${reactions.length ? 'reacted' : ''}`}>
          {m.text}
          {files.length > 0 && <div className="agent-files">{files.map((f) => <span key={f.id} className="agent-file"><Icon name="paperclip" size={11} />{f.name}</span>)}</div>}
          {reactions.length > 0 && <div className="agent-reactions" title={t('Agent.reacted_by')}>{reactions.map((e) => <span key={e}>{e}</span>)}</div>}
        </div>
        {failed && (
          <div className="agent-unsent tiny">
            <span title={m.local?.error}>{m.local?.error ? t('Agent.didnt_send_error', { error: m.local.error }) : t('Agent.didnt_send')}</span>
            <button type="button" onClick={() => retrySend(agentId, m)}>{t('Agent.retry')}</button>
            <button type="button" onClick={() => discardUnsent(agentId, m)}>{t('Agent.remove')}</button>
          </div>
        )}
      </div>
    );
  }
  if (m.role === 'card' && m.data && 'kind' in m.data && m.data.kind === 'activity') {
    return (
      <div id={`agent-msg-${m.id}`} className="agent-activity">
        <Icon name={m.data.tool === 'message_agent' || m.data.tool === 'agent_message' ? 'chat' : 'code'} size={12} />
        <span>{m.text}</span>
      </div>
    );
  }
  if (m.role === 'card') return <div id={`agent-msg-${m.id}`} className="agent-card-wrap"><CardView m={m} agentId={agentId} /></div>;
  const files = m.data && 'files' in m.data ? m.data.files ?? [] : [];
  const images = files.filter(isImage);
  const others = files.filter((f) => !isImage(f));
  // Stacked like a text thread: what it sent first, then its words under it, never side by side.
  return (
    <div className={`agent-msg agent ${first ? 'first' : ''}`}>
      {images.length > 0 && (
        <div className={`agent-gallery n${Math.min(images.length, 4)}`}>
          {images.map((f) => <SentImage key={f.id} agentId={agentId} f={f} />)}
        </div>
      )}
      {others.map((f) => <SentFile key={f.id} agentId={agentId} f={f} />)}
      {m.text && (
        <div className="agent-bubble">
          <Markdown text={m.text} />
        </div>
      )}
    </div>
  );
});

function useFileUrl(agentId: string, f: AgentFile, on = true) {
  const [url, setUrl] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    if (!on) return;
    let live = true;
    fileUrl(agentId, f).then((u) => live && setUrl(u), (e) => live && setErr(e instanceof Error ? e.message : String(e)));
    return () => {
      live = false;
    };
  }, [agentId, f.id, on]);
  return { url, err };
}

/** Saves a file the agent sent (its data: URL) where the user picks. The webview can't download files by itself. */
const saveAs = (url: string, name: string) => invoke<boolean>('save_download', { name, data: url.slice(url.indexOf(',') + 1) });

type FileKind = 'image' | 'pdf' | 'video' | 'audio' | 'html' | 'markdown' | 'text' | 'other';
const TEXT_EXT = /\.(txt|log|csv|tsv|json|ya?ml|toml|xml|js|mjs|ts|tsx|jsx|py|rs|go|sh|css|sql|ini|cfg|conf|env)$/i;
const kindOf = (f: AgentFile): FileKind => {
  const t = f.type;
  if (isImage(f)) return 'image';
  if (t === 'application/pdf') return 'pdf';
  if (t.startsWith('video/')) return 'video';
  if (t.startsWith('audio/')) return 'audio';
  if (t === 'text/html') return 'html';
  if (t === 'text/markdown' || /\.(md|markdown)$/i.test(f.name)) return 'markdown';
  if (t.startsWith('text/') || /json|xml|javascript|yaml|toml|x-sh|x-python/.test(t) || TEXT_EXT.test(f.name)) return 'text';
  return 'other';
};
const KIND_LABEL: Record<FileKind, TranslationKey> = { image: 'Agent.kind_image', pdf: 'Agent.kind_pdf', video: 'Agent.kind_video', audio: 'Agent.kind_audio', html: 'Agent.kind_html', markdown: 'Agent.kind_markdown', text: 'Agent.kind_text', other: 'Agent.kind_other' };
const extOf = (f: AgentFile) => (f.name.includes('.') ? f.name.split('.').pop()!.slice(0, 4).toUpperCase() : 'FILE');

/** An image the agent sent: inline, opening in the viewer when clicked. */
function SentImage({ agentId, f }: { agentId: string; f: AgentFile }) {
  const { t } = useTranslation();
  const { url, err } = useFileUrl(agentId, f);
  const [open, setOpen] = useState(false);
  if (err) return <SentFile agentId={agentId} f={f} />;
  return (
    <>
      <button type="button" className={`agent-img ${url ? '' : 'loading'}`} onClick={() => url && setOpen(true)} aria-label={t('Agent.open_file', { name: f.name })}>
        {url ? <img src={url} alt={f.name} draggable={false} /> : <Spinner />}
      </button>
      {open && <FileViewer agentId={agentId} f={f} onClose={() => setOpen(false)} />}
    </>
  );
}

/** Any other file the agent sent: a card that opens it in the viewer, or saves it when it can't be shown. */
function SentFile({ agentId, f }: { agentId: string; f: AgentFile }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [want, setWant] = useState(false);
  const [saveErr, setSaveErr] = useState<string | null>(null);
  const { url, err: loadErr } = useFileUrl(agentId, f, want);
  const err = loadErr ?? saveErr;
  useEffect(() => {
    if (want && url) {
      setWant(false);
      setSaveErr(null);
      saveAs(url, f.name).catch((e) => setSaveErr(String(e)));
    }
  }, [want, url]);
  const kind = kindOf(f);
  return (
    <>
      <div className={`agent-filecard k-${kind}`} title={err ?? f.name}>
        <button type="button" className="agent-filecard-main" onClick={() => (kind === 'other' ? setWant(true) : setOpen(true))}>
          <span className="agent-filecard-icon">{extOf(f)}</span>
          <span className="agent-filecard-text">
            <span className="agent-filecard-name">{f.name}</span>
            <span className="agent-filecard-sub">{loadErr ? t('Agent.unavailable') : saveErr ? t('Agent.couldnt_save') : t('Agent.kind_size', { kind: t(KIND_LABEL[kind]), size: size(f.size) })}</span>
          </span>
        </button>
        <button type="button" className="agent-filecard-dl" aria-label={t('Agent.download_file', { name: f.name })} title={t('Agent.download')} onClick={() => setWant(true)}>
          {want && !url && !err ? <Spinner /> : <Icon name="download" size={15} />}
        </button>
      </div>
      {open && <FileViewer agentId={agentId} f={f} onClose={() => setOpen(false)} />}
    </>
  );
}

/** A file, big, over the app: images, PDFs, video, audio, web pages and text. Esc or a click outside closes it. */
function FileViewer({ agentId, f, onClose }: { agentId: string; f: AgentFile; onClose: () => void }) {
  const { t } = useTranslation();
  const { url, err } = useFileUrl(agentId, f);
  const [saveErr, setSaveErr] = useState<string | null>(null);
  const kind = kindOf(f);
  const [blob, setBlob] = useState<string | null>(null);
  const [text, setText] = useState<string | null>(null);
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [onClose]);
  useEffect(() => {
    if (!url || kind === 'image' || kind === 'other') return;
    let made: string | null = null;
    let live = true;
    void fetch(url)
      .then((r) => r.blob())
      .then(async (b) => {
        if (!live) return;
        if (kind === 'text' || kind === 'markdown') setText(await b.text());
        else setBlob((made = URL.createObjectURL(b)));
      });
    return () => {
      live = false;
      if (made) URL.revokeObjectURL(made);
    };
  }, [url, kind]);
  const wait = <Spinner size={18} />;
  const body = err ? (
    <p className="agent-viewer-msg">{err}</p>
  ) : !url ? (
    wait
  ) : kind === 'image' ? (
    <img className="agent-viewer-img" src={url} alt={f.name} />
  ) : kind === 'pdf' || kind === 'html' ? (
    blob ? <iframe className="agent-viewer-frame" src={blob} title={f.name} sandbox={kind === 'html' ? '' : undefined} /> : wait
  ) : kind === 'video' ? (
    blob ? <video className="agent-viewer-media" src={blob} controls autoPlay /> : wait
  ) : kind === 'audio' ? (
    blob ? <audio src={blob} controls autoPlay /> : wait
  ) : kind === 'markdown' ? (
    text === null ? wait : <div className="agent-viewer-doc"><Markdown text={text} /></div>
  ) : kind === 'text' ? (
    text === null ? wait : <pre className="agent-viewer-text">{text.length > 400_000 ? `${text.slice(0, 400_000)}\n…` : text}</pre>
  ) : (
    <div className="agent-viewer-msg">
      <span className="agent-filecard-icon big">{extOf(f)}</span>
      <p>{t('Agent.cant_show')}</p>
    </div>
  );
  return (
    <div className="agent-viewer" role="dialog" aria-label={f.name} onClick={onClose}>
      <div className="agent-viewer-bar" onClick={(e) => e.stopPropagation()}>
        <span className="agent-viewer-name ellipsis">{f.name}</span>
        <span className="agent-viewer-size">{size(f.size)}</span>
        <span className="grow" />
        {saveErr && <span className="agent-viewer-size red" title={saveErr}>{t('Agent.couldnt_save')}</span>}
        <button type="button" className="agent-viewer-btn" disabled={!url} onClick={() => { setSaveErr(null); if (url) saveAs(url, f.name).catch((e) => setSaveErr(String(e))); }}>
          <Icon name="download" size={13} /> {t('Agent.download')}
        </button>
        <button type="button" className="agent-viewer-x" aria-label={t('Agent.close')} onClick={onClose}>
          <Icon name="close" size={14} />
        </button>
      </div>
      <div className={`agent-viewer-body k-${kind}`}>
        <div className="agent-viewer-stage" onClick={(e) => e.stopPropagation()}>{body}</div>
      </div>
    </div>
  );
}

function CardView({ m, agentId }: { m: Message; agentId: string }) {
  const { t } = useTranslation();
  const card = (m.data ?? { kind: 'notice' }) as Card;
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const run = async (f: () => Promise<unknown>) => {
    setBusy(true);
    setErr(null);
    try {
      await f();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const answered = 'answer' in card ? card.answer : undefined;
  if (card.kind === 'code') return <CodeStartCard agentId={agentId} msgId={m.id} card={card} />;
  if (card.kind === 'task') return <TaskCard agentId={agentId} msgId={m.id} card={card} />;
  if (card.kind === 'permission') return card.setting === 'localAccess' ? <PermissionCard setting={card.setting} text={m.text} /> : null;
  if (card.kind === 'alarm') return <AlarmCard m={m} card={card} />;
  if (card.kind === 'secret') return <SecretCard m={m} card={card} agentId={agentId} />;
  if (card.kind === 'command' || (card.kind === 'approval' && card.risky)) {
    const isCmd = card.kind === 'command';
    const where = isCmd && card.where === 'pc' ? t('Agent.this_pc') : t('Agent.its_computer');
    return (
      <div className={`agent-card kind-${isCmd ? 'local' : 'approval'} ${card.risky ? 'risky' : ''} ${answered ? 'answered' : ''}`}>
        <div className="agent-card-head">
          <Icon name={card.risky ? 'shield' : 'terminal'} size={14} />
          <span>{card.risky ? t('Agent.needs_ok') : m.text}</span>
        </div>
        {card.risky && card.reason && <div className="agent-card-reason">{card.reason}</div>}
        {isCmd ? <pre className="agent-card-cmd">{card.command}</pre> : <div className="agent-card-detail">{card.action}{card.details ? `\n${card.details}` : ''}</div>}
        {isCmd && !answered && <div className="tiny dim">{t('Agent.runs_on', { where })}{card.setup ? ` ${t('Agent.always_allow_note')}` : ''}</div>}
        {answered ? (
          <div className={`agent-card-answer ${answered}`}>{answered === 'approve' ? (card.kind === 'command' && card.always ? t('Agent.allowed_always') : t('Agent.approved')) : t('Agent.denied')}</div>
        ) : (
          <div className="agent-card-actions">
            <button type="button" className="button primary" disabled={busy} onClick={() => run(() => answerCard(agentId, m.id, 'approve'))}>{busy ? <Spinner /> : isCmd && !card.risky ? (card.setup ? t('Agent.allow_once') : t('Agent.run_it')) : t('Agent.approve')}</button>
            {isCmd && !card.risky && <button type="button" className="button" disabled={busy} onClick={() => run(() => answerCard(agentId, m.id, 'always'))}>{t('Agent.always_allow')}</button>}
            <button type="button" className="button" disabled={busy} onClick={() => run(() => answerCard(agentId, m.id, 'deny'))}>{t('Agent.deny')}</button>
          </div>
        )}
        {err && <p className="tiny agent-err">{err}</p>}
      </div>
    );
  }
  return (
    <div className={`agent-card kind-${card.kind} ${answered ? 'answered' : ''}`}>
      <div className="agent-card-head">
        <Icon name={card.kind === 'approval' ? 'shield' : card.kind === 'local' ? 'terminal' : card.kind === 'auth' ? 'key' : card.kind === 'open' ? 'globe' : 'bell'} size={14} />
        <span>{m.text}</span>
      </div>
      {card.kind === 'approval' && card.details && <div className="agent-card-detail">{card.details}</div>}
      {card.kind === 'local' && <pre className="agent-card-cmd">{card.command}</pre>}
      {(card.kind === 'approval' || card.kind === 'local') &&
        (answered ? (
          <div className={`agent-card-answer ${answered}`}>{answered === 'approve' ? (card.kind === 'local' ? t('Agent.ran_on_pc') : t('Agent.approved')) : t('Agent.denied')}</div>
        ) : (
          <div className="agent-card-actions">
            <button type="button" className="button primary" disabled={busy} onClick={() => run(() => answerCard(agentId, m.id, 'approve'))}>{busy ? <Spinner /> : card.kind === 'local' ? t('Agent.run_it') : t('Agent.approve')}</button>
            <button type="button" className="button" disabled={busy} onClick={() => run(() => answerCard(agentId, m.id, 'deny'))}>{t('Agent.deny')}</button>
          </div>
        ))}
      {card.kind === 'auth' &&
        (answered ? (
          <div className="agent-card-answer approve">{t('Agent.signed_in_to', { name: card.name })}</div>
        ) : (
          <div className="agent-card-actions">
            <button type="button" className="button primary" onClick={() => openExternal(card.url)}>{t('Agent.sign_in_to', { name: card.name })}</button>
          </div>
        ))}
      {card.kind === 'open' && (
        <div className="agent-card-actions">
          <button type="button" className="button primary" onClick={() => openExternal(card.url)}>{t('Agent.open_in_browser')}</button>
          <span className="tiny dim ellipsis">{card.url}</span>
        </div>
      )}
      {err && <p className="tiny agent-err">{err}</p>}
    </div>
  );
}

/** What an app needs to connect, typed in here: the values go to the site's copy of the connection, never the chat. */
function SecretCard({ m, card, agentId }: { m: Message; card: Extract<Card, { kind: 'secret' }>; agentId: string }) {
  const { t } = useTranslation();
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const ready = card.fields.every((f) => f.optional || values[f.key]?.trim());
  const save = async () => {
    setBusy(true);
    setErr(null);
    try {
      await answerSecret(agentId, m.id, values);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={`agent-card kind-auth ${card.answer ? 'answered' : ''}`}>
      <div className="agent-card-head"><Icon name="key" size={14} /><span>{m.text}</span></div>
      {card.answer ? (
        <div className="agent-card-answer approve">{t('Agent.saved_connected', { name: card.name })}</div>
      ) : (
        <>
          {card.fields.map((f) => (
            <label key={f.key} className="agent-secret-field">
              <span>{f.key === 'token' ? t('Agent.access_token') : f.label}{f.optional ? <i className="dim"> {t('Agent.optional')}</i> : null}</span>
              {f.hint && <span className="tiny dim">{f.hint}</span>}
              <input type="password" autoComplete="off" spellCheck={false} value={values[f.key] ?? ''} onChange={(e) => setValues({ ...values, [f.key]: e.target.value })} onKeyDown={(e) => e.key === 'Enter' && ready && !busy && void save()} />
            </label>
          ))}
          <div className="agent-card-actions">
            <button type="button" className="button primary" disabled={busy || !ready} onClick={() => void save()}>{busy ? <Spinner /> : t('Agent.save')}</button>
            <span className="tiny dim">{t('Agent.secret_note')}</span>
          </div>
        </>
      )}
      {err && <p className="tiny agent-err">{err}</p>}
    </div>
  );
}

/** Alarm cards that already rang on this PC, so scrolling back or reloading doesn't ring them again. */
const rung = new Set<number>();
const RING_FOR_MS = 2 * 60_000;

/** A short three-beep chime, from the app itself (no sound file). */
function ring() {
  try {
    const Ctx = window.AudioContext ?? (window as any).webkitAudioContext;
    const ac: AudioContext = new Ctx();
    for (let i = 0; i < 3; i++) {
      const o = ac.createOscillator();
      const g = ac.createGain();
      const t = ac.currentTime + i * 0.32;
      o.type = 'sine';
      o.frequency.value = i === 2 ? 1046 : 880;
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.25, t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.26);
      o.connect(g).connect(ac.destination);
      o.start(t);
      o.stop(t + 0.28);
    }
    setTimeout(() => void ac.close(), 1500);
  } catch {
    /* no audio */
  }
}

/** A timer, alarm or recurring task going off. Rings when it arrives while the app is open. */
function AlarmCard({ m, card }: { m: Message; card: Extract<Card, { kind: 'alarm' }> }) {
  const { t } = useTranslation();
  useEffect(() => {
    if (rung.has(m.id) || Date.now() - Date.parse(m.created_at) > RING_FOR_MS) return;
    rung.add(m.id);
    ring();
  }, [m.id]);
  const what = card.type === 'timer' ? t('Agent.timer') : card.type === 'alarm' ? t('Agent.alarm') : t('Agent.scheduled');
  return (
    <div className="agent-card kind-alarm">
      <div className="agent-card-head">
        <Icon name={card.type === 'repeat' ? 'repeat' : 'bell'} size={14} />
        <span><b>{what}:</b> {m.text}</span>
        <span className="grow" />
        <span className="tiny dim">{when(m.created_at)}</span>
      </div>
    </div>
  );
}

/** The popup for a tool the user hasn't allowed yet: a card in the chat with the switch right in it. */
function PermissionCard({ setting, text }: { setting: 'localAccess'; text: string }) {
  const { t } = useTranslation();
  const on = useAgents((s) => s.prefs[setting]);
  const what = t('Agent.local_access');
  const why = t('Agent.local_access_why');
  return (
    <div className="agent-card kind-permission">
      <div className="agent-card-head"><Icon name="lock" size={14} /><span>{text}</span></div>
      <div className="agent-card-row">
        <div>
          <b>{what}</b>
          <div className="tiny dim">{why}</div>
        </div>
        <Toggle on={on} label={what} onChange={(v) => setPrefs({ [setting]: v })} />
      </div>
      {on && <div className="agent-card-answer approve">{t('Agent.turned_on')}</div>}
    </div>
  );
}

/** An attached file: a preview square for an image, a chip with its name for anything else. */
function AttachedFile({ file, onRemove }: { file: File; onRemove: () => void }) {
  const url = useImageUrl(file);
  const label = t('Agent.remove_file', { name: file.name });
  if (url) return <ImageTile src={url} name={file.name} removeLabel={label} onRemove={onRemove} />;
  const folder = file.type === FOLDER_TYPE;
  const name = folder ? file.name.replace(/\.zip$/, '') : file.name;
  return (
    <span className="agent-file" title={folder ? t('Agent.folder_zipped', { name }) : undefined}>
      <Icon name={folder ? 'folder' : 'paperclip'} size={11} />{name}
      <button type="button" aria-label={label} onClick={onRemove}><Icon name="close" size={10} /></button>
    </span>
  );
}

function AgentComposer({ agent }: { agent: Agent }) {
  const { t } = useTranslation();
  const [text, setText] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const input = useRef<HTMLInputElement>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const [dropErr, setDropErr] = useState<string | null>(null);
  useEffect(() => area.current?.focus(), [agent.id]);
  // Files and folders dropped on the window (see drop.ts).
  useEffect(() => {
    const drop = (e: Event) => {
      const { files: got, error } = (e as CustomEvent<AgentDrop>).detail;
      setDropErr(error ?? (files.length + got.length > 10 ? t('Agent.max_attachments') : null));
      if (got.length) setFiles((had) => [...had, ...got].slice(0, 10));
      area.current?.focus();
    };
    window.addEventListener(AGENT_DROP, drop);
    return () => window.removeEventListener(AGENT_DROP, drop);
  }, [files.length]);
  // Shows in the chat at once; a message that didn't make it is marked there, with Retry.
  const note = lengthNote(text.trim().length, AGENT_MAX_TEXT_CHARS);
  const fileErr = agentFilesProblem(files);
  const blocked = !!note?.over || !!fileErr;
  const send = () => {
    const t = text.trim();
    if ((!t && !files.length) || blocked) return;
    sendToAgent(agent.id, t, files);
    setText('');
    setFiles([]);
    setDropErr(null);
    area.current?.focus();
  };
  const pinyin = usePinyin(area, text, setText);
  const key = (e: KE<HTMLTextAreaElement>) => {
    if (pinyin.keyDown(e)) return;
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      send();
    }
  };
  return (
    <div className="agent-composer">
      {(files.length > 0 || dropErr) && (
        <div className="agent-files">
          {(dropErr ?? fileErr) && <span className="agent-file red">{dropErr ?? fileErr}</span>}
          {files.map((f, i) => (
            <AttachedFile key={`${f.name}${i}`} file={f} onRemove={() => setFiles(files.filter((_, j) => j !== i))} />
          ))}
        </div>
      )}
      <div className="agent-composer-box">
        <IconButton icon="plus" tip={t('Agent.attach_files')} size={30} onClick={() => input.current?.click()} />
        <input ref={input} type="file" multiple hidden onChange={(e) => { setFiles([...files, ...Array.from(e.target.files ?? [])].slice(0, 10)); e.target.value = ''; }} />
        <textarea
          ref={area}
          rows={1}
          value={text}
          placeholder={t('Agent.message_placeholder', { name: agent.name })}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={key}
          onKeyUp={pinyin.keyUp}
          onBlur={pinyin.blur}
          onPaste={(e) => {
            const pasted = Array.from(e.clipboardData.files);
            if (pasted.length) {
              e.preventDefault();
              setFiles([...files, ...pasted].slice(0, 10));
            }
          }}
        />
        {pinyin.bar}
        <PinyinChip />
        <button type="button" className="agent-send" aria-label={t('Agent.send')} disabled={(!text.trim() && !files.length) || blocked} onClick={send}>
          <Icon name="arrowUp" size={16} />
        </button>
      </div>
      {note && <div className={`tiny prompt-limit agent-prompt-limit ${note.over ? 'red' : 'dim'}`} role={note.over ? 'alert' : undefined}>{note.text}</div>}
    </div>
  );
}

const size = (n: number) => (n < 1024 ? t('Agent.size_b', { n }) : n < 1 << 20 ? t('Agent.size_kb', { n: Math.round(n / 1024) }) : t('Agent.size_mb', { n: (n / (1 << 20)).toFixed(1) }));

/** The shape names, as the picker's tooltips and labels read them. */
const SHAPE_LABEL: Record<string, TranslationKey> = {
  circle: 'Agent.shape_circle',
  blob: 'Agent.shape_blob',
  square: 'Agent.shape_square',
  triangle: 'Agent.shape_triangle',
  hexagon: 'Agent.shape_hexagon',
  star: 'Agent.shape_star',
  diamond: 'Agent.shape_diamond',
  ghost: 'Agent.shape_ghost',
};

/**
 * What every way to make a new agent opens now that Scout Agents are being deprecated: no new agents, move to Muse or
 * another agent app. The site refuses `create` too (410). Agents people already have keep working. Onboarding's Meet
 * step says the same (Onboarding.tsx).
 */
function AgentsRetired({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  return (
    <Modal onClose={onClose} className="agents-retired">
      <Avatar shape="circle" color="#e8e8e8" status="idle" size={56} />
      <h2>{t('Agent.retired_title')}</h2>
      <p className="dim">{t('Agent.retired_body')}</p>
      <button type="button" className="button primary" onClick={onClose}>{t('btn_close')}</button>
    </Modal>
  );
}

/**
 * The New agent window (`id` 'new', or 'new:<template>' to open on a template) or an agent's settings. A new agent
 * starts on the templates (AgentTemplates.tsx); an action agent made from one also has its trigger settings here.
 */
function Editor({ id }: { id: string }) {
  const { t } = useTranslation();
  const isNew = id === 'new' || id.startsWith('new:');
  const existing = useAgents((s) => (isNew ? null : s.list?.find((a) => a.id === id) ?? null));
  const templates = useAgents((s) => s.templates);
  const choices = useAgents((s) => s.review);
  const [look, setLook] = useState<Look>(existing ? { name: existing.name, title: existing.title, shape: existing.shape, color: existing.color, instructions: existing.instructions } : { name: '', title: '', shape: AGENT_SHAPES[Math.floor(Math.random() * AGENT_SHAPES.length)], color: AGENT_COLORS[Math.floor(Math.random() * 10)], instructions: '' });
  const [template, setTemplate] = useState<Template | null>(null);
  const [trigger, setTrigger] = useState<Trigger | null>(existing?.trigger ?? null);
  /** New agents start on the template picker (when the site sent templates). */
  const [picking, setPicking] = useState(isNew && !id.startsWith('new:'));
  const applyTemplate = (t: Template) => {
    setTemplate(t);
    setLook({ name: t.name, title: t.title, shape: t.shape as Look['shape'], color: t.color, instructions: t.instructions });
    setTrigger(t.action ? DEFAULT_TRIGGER : null);
    setPicking(false);
  };
  useEffect(() => {
    if (!id.startsWith('new:')) return;
    const t = templates.find((x) => x.id === id.slice(4));
    if (t) applyTemplate(t);
  }, [id, templates.length]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const primaryId = usePrimaryAgent()?.id ?? null;
  const hasPrimary = useAgents((s) => !!s.prefs.primaryAgent);
  const [picked, setPrimary] = useState<boolean | null>(null);
  // A new agent is the primary one when there's none yet; with one already, a new agent isn't offered the role.
  const primary = picked ?? (existing ? primaryId === existing.id : !hasPrimary);
  const close = () => agentStore.set({ editing: null });
  const save = async () => {
    setBusy(true);
    setErr(null);
    try {
      const id = existing ? (await updateAgent(existing.id, look, trigger ?? undefined), existing.id) : (await createAgent(look, template ? { template: template.id, trigger: trigger ?? undefined } : undefined)).id;
      if (primary !== (primaryId === id)) await setPrimaryAgent(primary ? id : null);
      close();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const set = (p: Partial<Look>) => setLook({ ...look, ...p });
  if (picking && templates.length)
    return (
      <Modal onClose={close} className="agent-templates-modal">
        <TemplatePicker templates={templates} onPick={applyTemplate} onBlank={() => setPicking(false)} onCancel={close} />
      </Modal>
    );
  const startsOn = template?.startsOn ?? existing?.startsOn ?? null;
  return (
    <Modal onClose={close} className="agent-editor">
      <div className="agent-editor-preview">
        <Avatar shape={look.shape} color={look.color} status="idle" size={96} />
        <b>{look.name || t('Agent.your_agent')}</b>
        <span className="tiny dim">{look.title || t('Agent.default_title')}</span>
        {trigger && startsOn && <span className="agent-starts" title={t('Agent.action_tip')}>⚡ {t('Agent.starts_when', { what: startsOn.charAt(0).toLowerCase() + startsOn.slice(1) })}</span>}
      </div>
      <div className="agent-editor-form">
        <label>
          <span>{t('Agent.name')}</span>
          <input autoFocus value={look.name} maxLength={40} placeholder={t('Agent.name_placeholder')} onChange={(e) => set({ name: e.target.value })} />
        </label>
        <label>
          <span>{t('Agent.title')}</span>
          <input value={look.title} maxLength={80} placeholder={t('Agent.title_placeholder')} onChange={(e) => set({ title: e.target.value })} />
        </label>
        <div className="agent-field">
          <span>{t('Agent.shape')}</span>
          <div className="agent-shapes">
            {AGENT_SHAPES.map((s) => (
              <button key={s} type="button" className={look.shape === s ? 'on' : ''} title={t(SHAPE_LABEL[s])} aria-label={t(SHAPE_LABEL[s])} onClick={() => set({ shape: s })}>
                <Avatar shape={s} color={look.color} status="idle" size={30} />
              </button>
            ))}
          </div>
        </div>
        <div className="agent-field">
          <span>{t('Agent.color')}</span>
          <div className="agent-colors">
            {AGENT_COLORS.map((c) => (
              <button key={c} type="button" className={look.color === c ? 'on' : ''} style={{ background: c }} aria-label={c} onClick={() => set({ color: c })} />
            ))}
            <label className="agent-color-custom" title={t('Agent.custom_color')}>
              <input type="color" value={look.color} onChange={(e) => set({ color: e.target.value })} />
              <Icon name="palette" size={14} />
            </label>
          </div>
        </div>
        <label>
          <span>{t('Agent.instructions')} <i className="dim">{t('Agent.optional')}</i></span>
          <textarea rows={4} value={look.instructions} maxLength={8000} placeholder={t('Agent.instructions_placeholder')} onChange={(e) => set({ instructions: e.target.value })} />
        </label>
        {trigger && (
          <ReviewSettings
            agentId={existing?.id ?? null}
            trigger={trigger}
            onChange={setTrigger}
            choices={choices}
            load={loadGithub}
            openLink={(install) => openExternal(`https://scoutcode.dev/cloud/code-review/connect${install ? '?install=1' : ''}`)}
            unlink={unlinkGithub}
          />
        )}
        {(existing || !hasPrimary) && <div className="agent-setting">
          <div>
            <b>{t('Agent.primary_agent')}</b>
            <div className="tiny dim">{t('Agent.primary_editor_tip')}</div>
          </div>
          <Toggle on={primary} label={t('Agent.primary_agent')} onChange={setPrimary} />
        </div>}
        {err && <p className="tiny agent-err">{err}</p>}
        <div className="agent-editor-actions">
          {existing &&
            (confirmDelete ? (
              <button type="button" className="button danger" disabled={busy} onClick={async () => { setBusy(true); try { await deleteAgent(existing.id); close(); } catch (e) { setErr(String(e)); setBusy(false); } }}>
                {t('Agent.delete_chat', { name: existing.name })}
              </button>
            ) : (
              <button type="button" className="button" onClick={() => setConfirmDelete(true)}><Icon name="trash" size={13} /> {t('Agent.delete')}</button>
            ))}
          <span className="grow" />
          <button type="button" className="button" onClick={close}>{t('Agent.cancel')}</button>
          <button type="button" className="button primary" disabled={busy || !look.name.trim()} onClick={() => void save()}>{busy ? <Spinner /> : existing ? t('Agent.save') : t('Agent.create')}</button>
        </div>
      </div>
    </Modal>
  );
}

/** Agent settings, on the Agents page of Settings. */
export function AgentSettings() {
  const { t } = useTranslation();
  const prefs = useAgents((s) => s.prefs);
  const openrouter = useAgents((s) => s.openrouter);
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const saveKey = async (k: string | null) => {
    setBusy(true);
    setErr(null);
    try {
      await setOpenRouterKey(k);
      setKey('');
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <div className="agent-setting">
        <div>
          <b>{t('Agent.local_access')}</b>
          <div className="tiny dim">{t('Agent.local_access_about')}</div>
        </div>
        <Toggle on={prefs.localAccess} label={t('Agent.local_access')} onChange={(v) => setPrefs({ localAccess: v })} />
      </div>
      <ModeSetting
        title={t('Agent.commands_its_computer')}
        about={t('Agent.commands_its_computer_about')}
        value={prefs.commandMode ?? null}
        onChange={(v) => setPrefs({ commandMode: v })}
        full
      />
      {prefs.localAccess && (
        <ModeSetting title={t('Agent.commands_this_pc')} about={t('Agent.commands_this_pc_about')} value={prefs.pcMode ?? null} onChange={(v) => setPrefs({ pcMode: v })} />
      )}
      <div className="agent-setting column">
        <div>
          <b>{t('Agent.openrouter_key')}</b>
          <div className="tiny dim">{openrouter ? t('Agent.openrouter_on') : t('Agent.openrouter_off')}</div>
        </div>
        <div className="agent-key">
          <input type="password" value={key} placeholder={openrouter ? '••••••••' : 'sk-or-…'} onChange={(e) => setKey(e.target.value)} />
          <button type="button" className="button" disabled={busy || !key.trim()} onClick={() => void saveKey(key.trim())}>{t('Agent.save')}</button>
          {openrouter && <button type="button" className="button" disabled={busy} onClick={() => void saveKey(null)}>{t('Agent.remove')}</button>}
        </div>
        {err && <p className="tiny agent-err">{err}</p>}
      </div>
      <PrimarySetting />
      <MemorySetting />
      <p className="tiny dim">{t('Agent.epsilon_note')}</p>
    </>
  );
}

const MODES: { v: CommandMode; label: TranslationKey; hint: TranslationKey }[] = [
  { v: 'ask', label: 'Agent.mode_ask', hint: 'Agent.mode_ask_hint' },
  { v: 'auto', label: 'Agent.mode_auto', hint: 'Agent.mode_auto_hint' },
  { v: 'full', label: 'Agent.mode_full', hint: 'Agent.mode_full_hint' },
];

/** How commands get approved: each one, only the ones the agent marks risky, or (`full`, its own computer only) none. Not chosen yet: the first one asks. */
function ModeSetting({ title, about, value, onChange, full }: { title: string; about: string; value: CommandMode; onChange: (v: CommandMode) => void; full?: boolean }) {
  const { t } = useTranslation();
  const modes = full ? MODES : MODES.filter((m) => m.v !== 'full');
  const cur = modes.find((m) => m.v === value);
  return (
    <div className="agent-setting column">
      <div>
        <b>{title}</b>
        <div className="tiny dim">{about} {cur ? t(cur.hint) : t('Agent.not_chosen')}</div>
      </div>
      <div className="agent-modes" role="radiogroup" aria-label={title}>
        {modes.map((m) => (
          <button key={m.v} type="button" role="radio" aria-checked={value === m.v} className={value === m.v ? 'on' : ''} onClick={() => void onChange(m.v)}>
            {t(m.label)}
          </button>
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- timers, alarms and recurring tasks

const DAY_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
/** The one-letter day buttons. */
const DAY_LETTER: Record<string, TranslationKey> = { mon: 'Agent.day_mon', tue: 'Agent.day_tue', wed: 'Agent.day_wed', thu: 'Agent.day_thu', fri: 'Agent.day_fri', sat: 'Agent.day_sat', sun: 'Agent.day_sun' };
const pad2 = (n: number) => String(n).padStart(2, '0');
/** A date input's value for a moment, in this PC's time. */
const localInput = (d: Date) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;

/** When it goes off next, as the user reads it: "in 5 min", "today 6:00 PM", "Fri 9:00 AM". */
function nextText(iso: string | null): string {
  if (!iso) return t('Agent.done');
  const ms = Date.parse(iso);
  const min = Math.round((ms - Date.now()) / 60_000);
  if (min < 1) return t('Agent.any_moment');
  if (min < 60) return t('Agent.in_min', { n: min });
  const d = new Date(ms);
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (d.toDateString() === new Date().toDateString()) return t('Agent.today_at', { time });
  if (ms - Date.now() < 6 * 86_400_000) return t('Agent.weekday_at', { day: d.toLocaleDateString([], { weekday: 'short' }), time });
  return t('Agent.date_at', { date: d.toLocaleDateString([], { month: 'short', day: 'numeric' }), time });
}

/** An agent's timers, alarms and recurring tasks: what's set, pause or cancel any, and set new ones by hand. */
function Schedules({ agent }: { agent: Agent }) {
  const { t } = useTranslation();
  const [list, setList] = useState<Schedule[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const close = () => agentStore.set({ schedulesFor: null });
  const load = async () => {
    try {
      setList(await loadSchedules(agent.id));
      setErr(null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };
  // Again whenever the agent changes (it may set or cancel one as you watch), and each minute for the countdowns.
  useEffect(() => void load(), [agent.id, agent.schedules]);
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 30_000);
    return () => clearInterval(t);
  }, []);
  const act = async (f: () => Promise<unknown>) => {
    setErr(null);
    try {
      await f();
      await load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };
  return (
    <Modal onClose={close} className="agent-schedules">
      <h2>{t('Agent.schedules_title', { name: agent.name })}</h2>
      <p className="tiny dim">{t('Agent.schedules_help', { name: agent.name })}</p>
      {!list ? (
        err ? <p className="tiny agent-err">{err}</p> : <Spinner size={16} />
      ) : list.length === 0 && !adding ? (
        <p className="dim agent-sched-empty">{t('Agent.nothing_scheduled')}</p>
      ) : (
        <ul className="agent-sched-list">
          {list.map((s) => (
            <li key={s.id} className={s.paused ? 'paused' : ''}>
              <Icon name={s.kind === 'repeat' ? 'repeat' : s.kind === 'timer' ? 'clock' : 'bell'} size={15} />
              <div className="agent-sched-text">
                <b>{s.label}</b>
                <span className="tiny dim">
                  {s.summary} · {s.paused ? t('Agent.paused') : nextText(s.nextAt)}
                  {s.ring ? ` · ${t('Agent.rings')}` : ''}
                </span>
                {s.task && <span className="tiny agent-sched-task">{s.task}</span>}
              </div>
              {s.kind === 'repeat' && <IconButton icon={s.paused ? 'play' : 'pause'} tip={s.paused ? t('Agent.resume') : t('Agent.pause')} size={26} onClick={() => void act(() => pauseSchedule(agent.id, s.id, !s.paused))} />}
              <IconButton icon="trash" tip={t('Agent.cancel')} size={26} onClick={() => void act(() => removeSchedule(agent.id, s.id))} />
            </li>
          ))}
        </ul>
      )}
      {list && err && <p className="tiny agent-err">{err}</p>}
      {adding ? (
        <NewScheduleForm
          onCancel={() => setAdding(false)}
          onSave={async (s) => {
            await addSchedule(agent.id, s);
            setAdding(false);
            await load();
          }}
        />
      ) : (
        <div className="agent-editor-actions">
          <span className="grow" />
          <button type="button" className="button" onClick={close}>{t('Agent.close')}</button>
          <button type="button" className="button primary" onClick={() => setAdding(true)}><Icon name="plus" size={13} /> {t('Agent.new')}</button>
        </div>
      )}
    </Modal>
  );
}

function NewScheduleForm({ onSave, onCancel }: { onSave: (s: NewSchedule) => Promise<void>; onCancel: () => void }) {
  const { t } = useTranslation();
  const [type, setType] = useState<NewSchedule['type']>('alarm');
  const [label, setLabel] = useState('');
  const [task, setTask] = useState('');
  const [minutes, setMinutes] = useState(10);
  const [at, setAt] = useState(() => localInput(new Date(Date.now() + 3_600_000)));
  const [every, setEvery] = useState<NonNullable<NewSchedule['every']>>('days');
  const [interval, setInterval_] = useState(1);
  const [time, setTime] = useState('09:00');
  const [days, setDays] = useState<string[]>(['mon', 'tue', 'wed', 'thu', 'fri']);
  const [dom, setDom] = useState(1);
  const [ring, setRing] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const save = async () => {
    setBusy(true);
    setErr(null);
    const s: NewSchedule = { type, label: label.trim(), task: task.trim() || undefined, ring: type === 'repeat' ? ring : true };
    if (type === 'timer') s.minutes = minutes;
    if (type === 'alarm') s.at = at.replace('T', ' ');
    if (type === 'repeat') Object.assign(s, { every, interval, time: every === 'minutes' || every === 'hours' ? undefined : time, days: every === 'weeks' ? days : undefined, day_of_month: every === 'months' ? dom : undefined });
    try {
      await onSave(s);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };
  const ok = label.trim() && (type !== 'repeat' || ring || task.trim()) && (type !== 'repeat' || every !== 'weeks' || days.length);
  return (
    <div className="agent-sched-form">
      <div className="agent-modes" role="radiogroup" aria-label={t('Agent.kind')}>
        {(['timer', 'alarm', 'repeat'] as const).map((k) => (
          <button key={k} type="button" role="radio" aria-checked={type === k} className={type === k ? 'on' : ''} onClick={() => setType(k)}>
            {k === 'timer' ? t('Agent.timer') : k === 'alarm' ? t('Agent.alarm') : t('Agent.recurring')}
          </button>
        ))}
      </div>
      <label>
        <span>{t('Agent.label')}</span>
        <input autoFocus value={label} maxLength={80} placeholder={type === 'repeat' ? t('Agent.label_repeat_placeholder') : t('Agent.label_placeholder')} onChange={(e) => setLabel(e.target.value)} />
      </label>
      {type === 'timer' && (
        <label>
          <span>{t('Agent.minutes')}</span>
          <input type="number" min={1} max={86400} value={minutes} onChange={(e) => setMinutes(Number(e.target.value))} />
        </label>
      )}
      {type === 'alarm' && (
        <label>
          <span>{t('Agent.when')}</span>
          <input type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} />
        </label>
      )}
      {type === 'repeat' && (
        <>
          <div className="agent-sched-row">
            <label>
              <span>{t('Agent.every')}</span>
              <input type="number" min={every === 'minutes' ? 5 : 1} max={1000} value={interval} onChange={(e) => setInterval_(Number(e.target.value))} />
            </label>
            <label>
              <span>&nbsp;</span>
              <select value={every} onChange={(e) => setEvery(e.target.value as typeof every)}>
                <option value="minutes">{t('Agent.unit_minutes')}</option>
                <option value="hours">{t('Agent.unit_hours')}</option>
                <option value="days">{t('Agent.unit_days')}</option>
                <option value="weeks">{t('Agent.unit_weeks')}</option>
                <option value="months">{t('Agent.unit_months')}</option>
              </select>
            </label>
            {every !== 'minutes' && every !== 'hours' && (
              <label>
                <span>{t('Agent.at')}</span>
                <input type="time" value={time} onChange={(e) => setTime(e.target.value)} />
              </label>
            )}
            {every === 'months' && (
              <label>
                <span>{t('Agent.day')}</span>
                <input type="number" min={1} max={31} value={dom} onChange={(e) => setDom(Number(e.target.value))} />
              </label>
            )}
          </div>
          {every === 'weeks' && (
            <div className="agent-days">
              {DAY_KEYS.map((d) => (
                <button key={d} type="button" className={days.includes(d) ? 'on' : ''} onClick={() => setDays(days.includes(d) ? days.filter((x) => x !== d) : [...days, d])}>
                  {t(DAY_LETTER[d])}
                </button>
              ))}
            </div>
          )}
          <div className="agent-setting">
            <div>
              <b>{t('Agent.ring')}</b>
              <div className="tiny dim">{t('Agent.ring_about')}</div>
            </div>
            <Toggle on={ring} label={t('Agent.ring')} onChange={setRing} />
          </div>
        </>
      )}
      <label>
        <span>{t('Agent.task_for_agent')} <i className="dim">{type === 'repeat' && !ring ? '' : t('Agent.optional')}</i></span>
        <textarea rows={2} value={task} maxLength={2000} placeholder={type === 'repeat' ? t('Agent.task_placeholder_repeat') : t('Agent.task_placeholder')} onChange={(e) => setTask(e.target.value)} />
      </label>
      {err && <p className="tiny agent-err">{err}</p>}
      <div className="agent-editor-actions">
        <span className="grow" />
        <button type="button" className="button" onClick={onCancel}>{t('Agent.cancel')}</button>
        <button type="button" className="button primary" disabled={busy || !ok} onClick={() => void save()}>{busy ? <Spinner /> : t('Agent.set')}</button>
      </div>
    </div>
  );
}

/** What the agents know about the user: one memory for all of them, kept on ScoutCode's servers. Editable here. */
function MemorySetting() {
  const { t } = useTranslation();
  const [mem, setMem] = useState<Memory | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const load = async () => {
    setErr(null);
    try {
      const m = await loadMemory();
      setMem(m);
      setDraft(null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };
  useEffect(() => void load(), []);
  const save = async (text: string) => {
    if (!mem) return;
    setBusy(true);
    setErr(null);
    try {
      setMem(await saveMemory(mem.text, text));
      setDraft(null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const editing = draft !== null;
  return (
    <div className="agent-setting column">
      <div className="agent-memory-head">
        <div>
          <b>{t('Agent.memory')}</b>
          <div className="tiny dim">{t('Agent.memory_about')}</div>
        </div>
        {mem && <span className="tiny dim agent-memory-used">{t('Agent.percent_full', { n: Math.min(100, Math.round((mem.used / mem.limit) * 100)) })}</span>}
      </div>
      {!mem ? (
        err ? <p className="tiny agent-err">{err}</p> : <Spinner size={14} />
      ) : (
        <>
          <textarea
            className="agent-memory-text"
            rows={8}
            spellCheck={false}
            value={draft ?? mem.text}
            placeholder={t('Agent.memory_placeholder')}
            onChange={(e) => setDraft(e.target.value)}
          />
          <div className="agent-key">
            <span className="grow tiny dim">{mem.updatedAt ? t('Agent.last_changed', { when: when(mem.updatedAt) }) : ''}</span>
            {editing && <button type="button" className="button" disabled={busy} onClick={() => setDraft(null)}>{t('Agent.cancel')}</button>}
            {editing ? (
              <button type="button" className="button primary" disabled={busy} onClick={() => void save(draft)}>{busy ? <Spinner /> : t('Agent.save')}</button>
            ) : (
              <>
                <button type="button" className="button" disabled={busy} onClick={() => void load()}>{t('Agent.reload')}</button>
                {mem.text && <button type="button" className="button" disabled={busy} onClick={() => void save('')}>{t('Agent.clear')}</button>}
              </>
            )}
          </div>
          {err && <p className="tiny agent-err">{err}</p>}
          {mem.log.length > 0 && (
            <details className="agent-memory-log">
              <summary className="tiny dim">{t('Agent.recent_changes')}</summary>
              <ul>
                {mem.log.slice(0, 12).map((l, i) => (
                  <li key={i} className="tiny">
                    <span className="dim">{when(l.at)} · {l.by}</span> {l.verb}: {l.text}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}
    </div>
  );
}

/** Home, above the agents: the dashboard and the plain coding agent (Home.tsx). */
function HomeNav() {
  const { t } = useTranslation();
  const on = useUi((u) => u.page === 'home');
  return (
    <button type="button" className={`agent-item home-nav ${on ? 'on' : ''}`} onClick={() => ui.set({ page: 'home' })}>
      <span className="home-nav-icon"><Icon name="plus" size={16} /></span>
      <span className="agent-item-text"><span className="agent-item-name">{t('Sidebar.new_chat')}</span></span>
    </button>
  );
}

/** The Code agent's row: picked on its page and in its Code Agents' chats. */
function CodeAgentNav() {
  const page = useUi((u) => u.page);
  const chatId = useView('chat').id;
  const started = useView('codeAgent').started;
  const on = page === 'code' || (page === 'chat' && !!chatId && started.includes(chatId));
  return <CodeAgentItem on={on} />;
}
