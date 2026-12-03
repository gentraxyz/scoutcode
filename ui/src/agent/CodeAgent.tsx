// The Code agent: the built-in agent at the top of the Agents list. It looks like any other Agent's chat, but it runs in
// this app (gui/src/code_agent.rs) and its job is starting Code Agents (the coding chats) for the user. Its message box
// keeps Code's controls: the folder, the model and the permission mode are for the Code Agents it starts, not for it.
// The Code Agents are on the right: pressing one opens its full chat, with a way back here.
import { memo, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as KE } from 'react';
import { act, invoke, type CodeAgentMsg } from '../api';
import { ComposerSettings } from '../Composer';
import { ModelChip } from '../ModelMenu';
import { Markdown } from '../Transcript';
import { WorkingOn } from '../WorkingOn';
import { useTranslation } from '../i18n';
import { ui, useView } from '../store';
import { Icon, IconButton } from '../widgets';
import { Avatar } from './Avatar';
import { CodeAgentCard } from './CodeAgentCard';
import { CodeAgentsPanel } from './CodeAgentsPanel';
import { CodeConfirmForm } from './CodeConfirm';
import './agent.css';

export const CODE_AGENT_COLOR = '#141414';

/** Opens a Code Agent's full chat (the Code view), which has a button back here. */
export function openCodeAgent(id: string) {
  act('openChat', { id });
  ui.set({ page: 'chat' });
}

/** The Code agent's row at the top of the Agents list. */
export function CodeAgentItem({ on, compact }: { on: boolean; compact?: boolean }) {
  const { t } = useTranslation();
  const { busy, status, messages } = useView('codeAgent');
  const sessions = useView('sessions');
  const working = sessions.filter((s) => s.running).length;
  const last = messages.filter((m) => m.role === 'agent' || m.role === 'started' || m.role === 'confirm').at(-1);
  const waiting = last?.role === 'confirm' && last.launch?.state === 'pending';
  const sub = busy ? status || t('CodeAgent.thinking') : waiting ? t('CodeAgent.waiting_confirm') : working ? t(working === 1 ? 'CodeAgent.working_one' : 'CodeAgent.working_many', { n: working }) : last ? (last.role === 'started' || last.launch?.state === 'approved' ? t('CodeAgent.started', { text: last.text }) : last.text) : t('CodeAgent.starts_after_confirm');
  return (
    <button type="button" className={`agent-item code-agent-item ${on ? 'on' : ''}`} title={compact ? t('CodeAgent.name') : undefined} aria-label={compact ? t('CodeAgent.name') : undefined} onClick={() => ui.set({ page: 'code' })}>
      <span className="agent-flip" data-flip="side:code"><Avatar shape="code" color={CODE_AGENT_COLOR} status={busy ? 'thinking' : working ? 'working' : 'idle'} kind="code" size={32} /></span>
      {!compact && <span className="agent-item-text">
        <span className="agent-item-name">{t('CodeAgent.name')}</span>
        <span className={`agent-item-sub ${busy || working ? 'st-working' : ''}`}>{sub}</span>
      </span>}
    </button>
  );
}

export function CodeAgentPage() {
  const { hasKey } = useView('cfg');
  // The first time it's opened, it says what it does and that the chats already here are its Code Agents.
  useEffect(() => act('codeWelcome'), []);
  // Its folder, model and effort set up the next Code Agent: one that's working moves behind, so a pick here can't switch it.
  useEffect(() => act('codeDraft'), []);
  return (
    <div className="main-body agent-page code-agent-page">
      <section className="agent-main">
        <CodeAgentChat signedIn={hasKey} />
      </section>
      <aside className="code-agents-panel">
        <CodeAgentsPanel />
      </aside>
    </div>
  );
}

function CodeAgentChat({ signedIn }: { signedIn: boolean }) {
  const { t } = useTranslation();
  const { messages, busy, status } = useView('codeAgent');
  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const lastId = messages.at(-1)?.id ?? 0;
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [lastId, busy]);
  return (
    <>
      <header className="agent-head">
        <Avatar shape="code" color={CODE_AGENT_COLOR} status={busy ? 'thinking' : 'idle'} kind="code" size={30} />
        <div className="agent-head-text">
          <b>{t('CodeAgent.name')}</b>
          <span className="tiny dim ellipsis">
            {t('CodeAgent.starts_after_confirm')}
            {busy && status && <> · <span className="st-working">{status}</span></>}
          </span>
        </div>
        <span className="grow" />
        {busy && <IconButton icon="stop" tip={t('CodeAgent.stop_tip')} size={28} onClick={() => act('codeStop')} />}
      </header>
      <div
        className="agent-scroll"
        ref={scroller}
        onScroll={() => {
          const el = scroller.current;
          if (el) pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
      >
        <div className="agent-msgs">
          {!messages.length && !busy && (
            <div className="agent-hero">
              <Avatar shape="code" color={CODE_AGENT_COLOR} status="idle" kind="code" size={96} />
              <b>{t('CodeAgent.name')}</b>
              <span className="dim">{t('CodeAgent.hero')}</span>
            </div>
          )}
          {messages.map((m, i) => (
            <CodeMsg key={m.id} m={m} first={i === 0 || messages[i - 1].role !== m.role} />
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
      <CodeComposer signedIn={signedIn} busy={busy} />
    </>
  );
}

const CodeMsg = memo(function CodeMsg({ m, first }: { m: CodeAgentMsg; first: boolean }) {
  if (m.role === 'user') {
    return (
      <div className="agent-msg user">
        <div className="agent-bubble-user">{m.text}</div>
      </div>
    );
  }
  if (m.role === 'confirm' && m.launch) return <ConfirmWidget m={m} />;
  if (m.role === 'started' && m.chat) return <StartedWidget m={m} />;
  if (m.role === 'error' || m.role === 'notice') {
    return (
      <div className={`agent-activity ${m.role === 'error' ? 'code-agent-error' : ''}`}>
        <Icon name={m.role === 'error' ? 'close' : 'sparkle'} size={12} />
        <span>{m.text}</span>
      </div>
    );
  }
  return (
    <div className={`agent-msg agent ${first ? 'first' : ''}`}>
      <div className="agent-bubble"><Markdown text={m.text} /></div>
    </div>
  );
});

const errText = (e: unknown) => (typeof e === 'string' ? e : e instanceof Error ? e.message : String(e));

/** The widget before a Code Agent starts. Approve is the only thing that starts it. */
function ConfirmWidget({ m }: { m: CodeAgentMsg }) {
  const launch = m.launch!;
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const lock = useRef(false);
  const { t } = useTranslation();
  const decide = async (approve: boolean, v?: { folder: string; key: string; provider: string; prompt: string }) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setErr(null);
    try {
      await invoke('act', { action: { type: 'codeDecide', id: m.id, approve, folder: v?.folder ?? '', key: v?.key ?? '', provider: v?.provider ?? '', prompt: v?.prompt ?? '' } });
    } catch (e) {
      lock.current = false;
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  };
  if (launch.state === 'cancelled') {
    return (
      <div className="code-confirm cancelled">
        <Icon name="close" size={14} />
        <span>{t('CodeAgent.cancelled')}</span>
      </div>
    );
  }
  if (launch.state === 'approved' && m.chat) return <StartedWidget m={m} />;
  return (
    <div className="code-confirm pending">
      <div className="agent-card-head">
        <Icon name="code" size={14} />
        <span>{t('CodeAgent.confirm_before')}</span>
      </div>
      <CodeConfirmForm
        initial={{ folder: launch.folder, key: launch.key, provider: launch.provider, label: launch.label, prompt: launch.prompt }}
        busy={busy}
        error={err}
        onApprove={(v) => void decide(true, v)}
        onCancel={() => void decide(false)}
      />
    </div>
  );
}

/** A Code Agent it started, in its chat: how it's doing, and a press opens it. */
function StartedWidget({ m }: { m: CodeAgentMsg }) {
  return <CodeAgentCard chat={m.chat!} title={m.text} folder={m.launch?.folder} onOpen={() => openCodeAgent(m.chat!)} />;
}

function CodeComposer({ signedIn, busy }: { signedIn: boolean; busy: boolean }) {
  const [text, setText] = useState('');
  const area = useRef<HTMLTextAreaElement>(null);
  const { t } = useTranslation();
  useEffect(() => area.current?.focus(), []);
  const send = () => {
    const t = text.trim();
    if (!t || !signedIn) return;
    act('codeSend', { text: t });
    setText('');
    area.current?.focus();
  };
  const key = (e: KE<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      send();
    }
  };
  return (
    <div className="agent-composer code-agent-composer">
      {!signedIn && (
        <div className="code-agent-signin tiny">
          <span className="grow">{t('CodeAgent.signin_note')}</span>
          <button type="button" className="button compact" onClick={() => ui.set({ onboarding: true, onboardingMode: 'agent' })}>{t('CodeAgent.sign_in')}</button>
        </div>
      )}
      <div className="agent-composer-box">
        <textarea
          ref={area}
          rows={1}
          value={text}
          disabled={!signedIn}
          placeholder={busy ? t('CodeAgent.placeholder_busy') : t('CodeAgent.placeholder')}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={key}
        />
        <button type="button" className="agent-send" aria-label={t('CodeAgent.send')} disabled={!text.trim() || !signedIn} onClick={send}>
          <Icon name="arrowUp" size={16} />
        </button>
      </div>
      {/* For the Code Agents it starts, not for the Code agent itself. */}
      <div className="code-agent-controls" title={t('CodeAgent.controls_tip')}>
        <WorkingOn />
        <ModelChip code />
        <ComposerSettings />
      </div>
    </div>
  );
}
