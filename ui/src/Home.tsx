// Home, the page the app opens on: one prompt box.
// - The prompt box has a small Agents / Code switch in its controls row. Flicking it shifts the box between the two:
//   - Agents: message one of your agents (the primary one first). Sending opens that agent's chat (Agent.tsx).
//   - Code: the Code chat's own box (folder, model, …). Sending starts a new Code agent and opens its chat.
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as KE } from 'react';
import { act } from './api';
import { CodeSetupPrompt } from './CodeSetupPrompt';
import { Composer } from './Composer';
import { ErrorBoundary } from './ErrorBoundary';
import { useTranslation, type TranslationKey } from './i18n';
import { AGENT_MAX_TEXT_CHARS, agentFilesProblem, lengthNote } from './limits';
import { ui, useCore, useUi, useView, type HomeMode } from './store';
import { Icon, ImageTile, Select, Spinner, useImageUrl } from './widgets';
import { Avatar } from './agent/Avatar';
import { AGENT_DROP, FOLDER_TYPE, type AgentDrop } from './agent/drop';
import { usePrimaryAgent } from './agent/primary';
import { agentStore, sendToAgent, useAgents, type Agent } from './agent/store';
import { recordFlip } from './flip';
import './home.css';

/** Read back on launch by the ui store (firstHomeMode in store.ts). */
const HOME_MODE_KEY = 'scout.homeTab';
/** The agent the box last sent to, so it's picked again next time. */
const HOME_AGENT_KEY = 'scout.homeAgent';

export function setHomeMode(mode: HomeMode) {
  if (ui.get().homeMode === mode) return;
  // The sidebar's agents condense into a row of faces in Code mode (AgentList in agent/Agent.tsx): they fly there.
  recordFlip();
  ui.set({ homeMode: mode });
  try { localStorage.setItem(HOME_MODE_KEY, mode); } catch { /* not remembered */ }
}

/** Opens an agent's chat on the Agent page. */
function openAgent(id: string) {
  agentStore.set({ selected: id });
  ui.set({ page: 'agent' });
}

function newAgent() {
  agentStore.set({ editing: 'new' });
  ui.set({ page: 'agent' });
}

export function HomePage() {
  return (
    <div className="main-body home-page">
      <div className="home-scroll">
        <div className="home-inner">
          <HomePrompt />
        </div>
      </div>
    </div>
  );
}

/** The Agents / Code switch: a small pill in the box's controls row, with a thumb that slides to the side that's on. */
function ModeSwitch() {
  const { t } = useTranslation();
  const mode = useUi((u) => u.homeMode);
  const flip = (e: KE<HTMLDivElement>) => {
    if (e.key === 'ArrowLeft') setHomeMode('agents');
    else if (e.key === 'ArrowRight') setHomeMode('code');
  };
  return (
    <div className={`home-switch is-${mode}`} role="tablist" aria-label={t('Home.send_to')} onKeyDown={flip}>
      <span className="home-switch-thumb" aria-hidden />
      <button type="button" role="tab" aria-selected={mode === 'agents'} tabIndex={mode === 'agents' ? 0 : -1} onClick={() => setHomeMode('agents')}>
        <Icon name="user" size={12} />{t('Home.tab_agents')}
      </button>
      <button type="button" role="tab" aria-selected={mode === 'code'} tabIndex={mode === 'code' ? 0 : -1} onClick={() => setHomeMode('code')}>
        <Icon name="code" size={12} />{t('Home.tab_code')}
      </button>
    </div>
  );
}

const GREETINGS: TranslationKey[] = [
  'Home.howdy', 'Home.greet_hey', 'Home.greet_hello', 'Home.greet_hi', 'Home.greet_hiya', 'Home.greet_ahoy',
  'Home.greet_greetings', 'Home.greet_back', 'Home.greet_good_to_see',
];

/** A greeting picked when Home opens: one of the everyday ones, or one for the time of day. */
function pickGreeting(): TranslationKey {
  const h = new Date().getHours();
  const timely: TranslationKey = h < 5 ? 'Home.greet_late' : h < 12 ? 'Home.greet_morning' : h < 18 ? 'Home.greet_afternoon' : 'Home.greet_evening';
  const pool = [...GREETINGS, timely, timely];
  return pool[Math.floor(Math.random() * pool.length)];
}

/** The heading and the box (with the switch in it). The box slides in from the side its mode sits on. */
function HomePrompt() {
  const { t } = useTranslation();
  const mode = useUi((u) => u.homeMode);
  const { username } = useView('cfg');
  const [greeting] = useState(pickGreeting);
  return (
    <section className="home-prompt">
      <div className="home-prompt-head">
        <p className="home-greeting">{t(greeting)}{username && <>, <em>{username}</em></>}</p>
      </div>
      <div key={mode} className={`home-prompt-box from-${mode === 'code' ? 'right' : 'left'}`}>
        {mode === 'code' ? <CodePrompt /> : <AgentPrompt />}
      </div>
    </section>
  );
}

/** Which agent the box sends to: the one picked last, else the primary one, else the first. */
function useTarget(list: Agent[] | null): [Agent | null, (id: string) => void] {
  const primary = usePrimaryAgent();
  const [picked, setPicked] = useState<string | null>(() => {
    try { return localStorage.getItem(HOME_AGENT_KEY); } catch { return null; }
  });
  const target = list?.find((a) => a.id === picked) ?? primary ?? list?.[0] ?? null;
  const pick = (id: string) => {
    setPicked(id);
    try { localStorage.setItem(HOME_AGENT_KEY, id); } catch { /* not remembered */ }
  };
  return [target, pick];
}

/** An attached file: a preview square for an image, a chip with its name for anything else. */
function AttachedFile({ file, label, onRemove }: { file: File; label: string; onRemove: () => void }) {
  const url = useImageUrl(file);
  if (url) return <ImageTile src={url} name={file.name} removeLabel={label} onRemove={onRemove} />;
  const folder = file.type === FOLDER_TYPE;
  return (
    <span className="file-chip">
      <Icon name={folder ? 'folder' : 'file'} size={13} />
      <span className="ellipsis">{folder ? file.name.replace(/\.zip$/, '') : file.name}</span>
      <button type="button" aria-label={label} onClick={onRemove}><Icon name="close" size={11} /></button>
    </span>
  );
}

/** Agents mode: a message to one of the agents. Looks like the Code box, so the switch only shifts what's in it. */
function AgentPrompt() {
  const { t } = useTranslation();
  const { hasKey } = useView('cfg');
  const list = useAgents((s) => s.list);
  const [target, pick] = useTarget(list);
  const [text, setText] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [dropErr, setDropErr] = useState<string | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => area.current?.focus(), []);
  // Files and folders dropped on the window (App.tsx sends them here while this box is up; see drop.ts).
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
  // Grows with what's typed, like the Code box's prompt.
  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, window.innerHeight * 0.4)}px`;
  }, [text]);

  if (!hasKey || (list && list.length === 0)) {
    // Nobody to message yet: the box says so, with the one step that fixes it.
    const signedOut = !hasKey;
    return (
      <div className="input-box tall home-agent-box home-agent-empty">
        <ModeSwitch />
        <span className="small dim grow">{t(signedOut ? 'Home.agents_signed_out' : 'Home.agents_none')}</span>
        <button
          type="button"
          className="agent-pill-btn"
          onClick={() => (signedOut ? ui.set({ onboarding: true, onboardingMode: 'agent' }) : newAgent())}
        >
          <Icon name={signedOut ? 'user' : 'plus'} size={14} /> {t(signedOut ? 'Agent.sign_in_meet' : 'Agent.create_agent')}
        </button>
      </div>
    );
  }

  const note = lengthNote(text.trim().length, AGENT_MAX_TEXT_CHARS);
  const fileErr = agentFilesProblem(files);
  const ready = !!target && (!!text.trim() || files.length > 0) && !note?.over && !fileErr;
  const send = () => {
    if (!ready || !target) return;
    sendToAgent(target.id, text.trim(), files);
    pick(target.id);
    openAgent(target.id);
  };
  const key = (e: KE<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      send();
    }
  };
  return (
    <div className="input-box tall home-agent-box">
      {(files.length > 0 || dropErr || fileErr) && (
        <div className="chips">
          {(dropErr ?? fileErr) && <span className="agent-file red">{dropErr ?? fileErr}</span>}
          {files.map((f, i) => (
            <AttachedFile key={`${f.name}${i}`} file={f} label={t('Agent.remove_file', { name: f.name })} onRemove={() => setFiles(files.filter((_, j) => j !== i))} />
          ))}
        </div>
      )}
      <textarea
        ref={area}
        className="prompt"
        rows={1}
        value={text}
        placeholder={target ? t('Agent.message_placeholder', { name: target.name }) : ''}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={key}
        onPaste={(e) => {
          const pasted = Array.from(e.clipboardData.files);
          if (pasted.length) {
            e.preventDefault();
            setFiles([...files, ...pasted].slice(0, 10));
          }
        }}
      />
      {note && <div className={`tiny pad-x prompt-limit ${note.over ? 'red' : 'dim'}`} role={note.over ? 'alert' : undefined}>{note.text}</div>}
      <div className="row composer-controls">
        <button type="button" className="round attach" title={t('Agent.attach_files')} aria-label={t('Agent.attach_files')} onClick={() => input.current?.click()}><Icon name="plus" /></button>
        <input ref={input} type="file" multiple hidden onChange={(e) => { setFiles([...files, ...Array.from(e.target.files ?? [])].slice(0, 10)); e.target.value = ''; }} />
        <ModeSwitch />
        {!list ? (
          <Spinner size={14} />
        ) : (
          <span className="home-agent-pick">
            {target && <Avatar shape={target.shape} color={target.color} status={target.status} size={20} />}
            <Select className="chip" aria-label={t('Home.pick_agent')} value={target?.id} onChange={(e) => { pick(e.target.value); area.current?.focus(); }}>
              {list.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </Select>
          </span>
        )}
        <span className="composer-gap" />
        <button type="button" className={`round send ${ready ? 'ready' : ''}`} disabled={!ready} aria-label={t('Agent.send')} onClick={send}><Icon name="arrowUp" /></button>
      </div>
    </div>
  );
}

/** Code mode: the Code chat's own box, on a blank chat. Its first message starts a Code agent and opens its chat. */
function CodePrompt() {
  const { t } = useTranslation();
  const fresh = useCore((s) => s.items.length === 0);
  /** Set once this box shows a blank chat: a chat that then gets its first message is the one the user just started. */
  const blank = useRef(false);
  useEffect(() => {
    // Whatever chat was open stays in the Code agent's list; this box always starts a new one.
    if (!fresh) act('newChat');
  }, []);
  useEffect(() => {
    if (fresh) blank.current = true;
    else if (blank.current) ui.set({ page: 'chat' });
  }, [fresh]);
  return (
    <div className="home-code">
      <ErrorBoundary what={t('App.what_message_box')}><Composer controls={<ModeSwitch />} /></ErrorBoundary>
      <CodeSetupPrompt />
    </div>
  );
}
