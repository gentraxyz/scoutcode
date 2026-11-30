import { lazy, Suspense, useEffect, useState, type ComponentProps, type ComponentType } from 'react';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { act, invoke, openExternal, restartBlocker } from './api';
import { AsciiBackdrop } from './AsciiBackdrop';
import { Composer, PermissionBody } from './Composer';
import { handleDockKeys, isTermTab, newDockTab, openDockTab, useAutoTaskTabs, useTasks } from './DockTabs';
// First-run setup is big (its own scene and every provider's steps) and most launches never show it.
const Onboarding = lazy(() => import('./Onboarding').then((m) => ({ default: m.Onboarding })));
// Pages and the panel load the first time they're opened, so a launch only parses and holds the chat.
// Once loaded (or preloaded), one draws straight away, without a frame of its fallback.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function named<K extends string, M extends Record<K, ComponentType<any>>>(load: () => Promise<M>, name: K) {
  let loaded: M[K] | null = null;
  const fetch = () => load().then((m) => { loaded = m[name]; return m; });
  const Lazy = lazy(() => fetch().then((m) => ({ default: m[name] })));
  const C = (props: ComponentProps<M[K]>) => {
    // Picked once per mount: switching from the lazy wrapper to the loaded component would remount it.
    const [Got] = useState(() => loaded ?? Lazy);
    return <Got {...props} />;
  };
  C.preload = () => { if (!loaded) fetch().catch(() => {}); };
  return C;
}
const Dock = named(() => import('./Dock'), 'Dock');
const Settings = named(() => import('./Settings'), 'Settings');
const UsagePopup = named(() => import('./Settings'), 'UsagePopup');
const SeasonPopup = named(() => import('./Season'), 'SeasonPopup');
const MissionControl = named(() => import('./MissionControl'), 'MissionControl');
const SocialPage = named(() => import('./Social'), 'SocialPage');
const FloatingGame = named(() => import('./Games'), 'FloatingGame');
const FloatingMusic = named(() => import('./Music'), 'FloatingMusic');
// Agent is the home page, so it's in the first bundle.
import { AgentPage, AgentSidebar } from './agent/Agent';
import { CodeAgentPage } from './agent/CodeAgent';
import { useAgentSync } from './agent/store';
import { CodeSetupPrompt } from './CodeSetupPrompt';
import { Hideable, HideMenu } from './Hideable';
import { openChatSearch } from './Sidebar';
import { core, focusComposer, ui, useCore, useUi, useView, type DockTab } from './store';
import { Markdown, Transcript } from './Transcript';
import { AccountMenu } from './AccountMenu';
import { ErrorBoundary } from './ErrorBoundary';
import { FolderPicker } from './FolderPicker';
import { UsageAlert } from './UsageAlert';
import { VerifyAlert } from './VerifyAlert';
import { TpmPrompt } from './TpmPrompt';
import { PrimaryPrompt, usePrimaryIcon } from './agent/primary';
import { dropToAgent } from './agent/drop';
import { Icon, IconButton, Modal, Spinner } from './widgets';
import { useTranslation, type TranslationKey } from './i18n';

const appWindow = getCurrentWindow();

function WindowButtons() {
  const { t } = useTranslation();
  const [maximized, setMaximized] = useState(true);
  useEffect(() => {
    const check = () => appWindow.isMaximized().then(setMaximized);
    check();
    const off = appWindow.onResized(check);
    return () => { off.then((f) => f()); };
  }, []);
  return (
    <div className="window-buttons">
      <button type="button" aria-label={t('App.minimize')} onClick={() => appWindow.minimize()}><Icon name="minimize" size={14} /></button>
      <button type="button" aria-label={maximized ? t('App.restore') : t('App.maximize')} onClick={() => appWindow.toggleMaximize()}><Icon name={maximized ? 'restore' : 'maximize'} size={14} /></button>
      <button type="button" className="close" aria-label={t('App.close')} onClick={() => appWindow.close()}><Icon name="close" size={14} /></button>
    </div>
  );
}

/** Closing the window (the X, Alt+F4, the taskbar) asks first, unless the user ticked "Don't ask again". */
function useCloseGuard() {
  useEffect(() => {
    const off = appWindow.onCloseRequested((e) => {
      if (core.get().view.cfg.confirmClose === false) return;
      e.preventDefault();
      ui.set({ confirmingClose: true });
    });
    return () => { off.then((f) => f()); };
  }, []);
}

function CloseDialog() {
  const { t } = useTranslation();
  const open = useUi((u) => u.confirmingClose);
  const { anyRunning } = useView('run');
  const dirty = useUi((u) => u.editorDirty);
  const [dontAsk, setDontAsk] = useState(false);
  const [closing, setClosing] = useState(false);
  useEffect(() => { if (open) { setDontAsk(false); setClosing(false); } }, [open]);
  const cancel = () => ui.set({ confirmingClose: false });
  const confirm = async () => {
    if (closing) return;
    setClosing(true);
    // Saved before the window goes, so the next close doesn't ask.
    if (dontAsk) await invoke('act', { action: { type: 'setConfirmClose', on: false } }).catch(() => {});
    await appWindow.destroy();
  };
  // Enter closes, wherever focus is, except on a button (Enter on Cancel still cancels).
  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Enter' || e.defaultPrevented || e.isComposing) return;
      if ((e.target as Element | null)?.closest?.('button')) return;
      e.preventDefault();
      confirm();
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  });
  if (!open) return null;
  const warn = anyRunning || dirty;
  return (
    <Modal onClose={cancel} className="close-dialog">
      <div className="stack close-copy">
        <b className="strong">{t('App.close_scout_q')}</b>
        {!warn && <span className="small dim">{t('App.close_saved')}</span>}
        {warn && <span className="small dim">{t('App.close_warn')}</span>}
      </div>
      {warn && (
        <ul className="close-warnings small">
          {anyRunning && <li>{t('App.close_running')}</li>}
          {dirty && <li>{t('App.close_dirty')}</li>}
        </ul>
      )}
      <div className="close-foot">
        <label className="close-check small" title={t('App.close_setting_title')}>
          <input type="checkbox" checked={dontAsk} onChange={(e) => setDontAsk(e.target.checked)} />
          <span className="close-box"><Icon name="check" size={11} /></span>
          <span>{t('App.dont_ask')}</span>
        </label>
        <button type="button" className="button ghost" onClick={cancel}>{t('App.cancel')}</button>
        <button type="button" className={`button ${warn ? 'danger' : 'primary'} close-go`} autoFocus disabled={closing} onClick={confirm}>
          {t('App.close_scout')}
          <kbd className="enter-kbd" aria-label="Enter"><Icon name="enter" size={12} /></kbd>
        </button>
      </div>
    </Modal>
  );
}

function toggleDock(tab: DockTab) {
  const { dockOpen, dockTab } = ui.get();
  if (tab === 'terminal') {
    // Ctrl+` shows a terminal already open (the one in front closes the panel), or opens one.
    if (dockOpen && isTermTab(dockTab)) return ui.set({ dockOpen: false });
    const term = ui.get().dockTabs.find(isTermTab);
    return term ? ui.set({ dockOpen: true, dockTab: term }) : openDockTab('terminal');
  }
  if (dockOpen && dockTab === tab) ui.set({ dockOpen: false });
  else openDockTab(tab);
}

/** Opens and closes the panel. Opened with no tabs, it starts on a New Tab page. */
function togglePanel() {
  const { dockOpen, dockTabs } = ui.get();
  if (dockOpen) ui.set({ dockOpen: false });
  else if (!dockTabs.length) newDockTab();
  else ui.set({ dockOpen: true });
}

/** The panel's button: what used to be a button per page is now the New Tab page inside it. */
function PanelButton() {
  const { t } = useTranslation();
  const dockOpen = useUi((u) => u.dockOpen);
  const running = useTasks().some((t) => !t.result);
  return (
    <span className="panel-button">
      <IconButton icon="panel" tip={dockOpen ? t('App.close_panel') : t('App.open_panel')} active={dockOpen} onClick={togglePanel} />
      {running && !dockOpen && <span className="panel-button-dot" title={t('App.sub_agent_working')} />}
    </span>
  );
}

/** Versions whose update card the user put off with Later, for this run: the top bar's pill stays. */
const laterVersions = new Set<string>();

function restartNow() {
  ui.set({ restarting: true });
  // A restart that didn't happen (the core said why in the status line) leaves the window as it was.
  invoke('restart_to_update').then(() => setTimeout(() => ui.set({ restarting: false }), 20_000), () => ui.set({ restarting: false }));
}

function UpdatePill() {
  const { t } = useTranslation();
  const { status } = useView('updater');
  const { anyRunning } = useView('run');
  const dirty = useUi((u) => u.editorDirty);
  if (status.state !== 'ready') return null;
  const blocker = restartBlocker(anyRunning, dirty);
  const summary = status.summary.trim() ? `\n${status.summary.trim()}` : '';
  return (
    <button type="button" className="button primary pill" disabled={!!blocker} title={blocker ?? t('App.update_ready_tip', { version: status.version, summary })} onClick={restartNow}>{t('App.restart_to_update')}</button>
  );
}

/** A card in the corner while an update downloads and once it's ready, with what's in it and a restart button. */
function UpdateCard() {
  const { t } = useTranslation();
  const { status } = useView('updater');
  const { anyRunning } = useView('run');
  const dirty = useUi((u) => u.editorDirty);
  const restarting = useUi((u) => u.restarting);
  const [, redraw] = useState(0);
  const version = 'version' in status ? status.version : '';
  if (restarting) {
    return (
      <div className="update-restarting" role="status">
        <div className="update-restarting-card">
          <Spinner size={18} />
          <b className="strong">{t('App.installing_version', { version })}</b>
          <span className="small dim">{t('App.reopens')}</span>
        </div>
      </div>
    );
  }
  if ((status.state !== 'ready' && status.state !== 'downloading') || laterVersions.has(version)) return null;
  const later = () => { laterVersions.add(version); redraw((n) => n + 1); };
  const blocker = restartBlocker(anyRunning, dirty);
  const pct = status.state === 'downloading' && status.total > 0 ? Math.min(100, Math.round((status.got / status.total) * 100)) : null;
  const summary = status.state === 'ready' ? status.summary.trim() : '';
  return (
    <div className="update-card" role="status">
      <div className="update-card-head">
        <span className="update-card-icon"><Icon name="download" size={15} /></span>
        <div className="stack grow" style={{ minWidth: 0, gap: 2 }}>
          <b className="strong">{status.state === 'ready' ? t('App.version_ready', { version }) : t('App.downloading_version', { version })}</b>
          <span className="tiny dim">{status.state === 'ready' ? t('App.restart_to_install') : pct != null ? `${pct}%` : t('App.starting')}</span>
        </div>
        <IconButton icon="close" tip={t('App.later')} size={24} onClick={later} />
      </div>
      {status.state === 'downloading' && <div className="update-card-bar"><span style={{ width: `${pct ?? 4}%` }} /></div>}
      {summary && <p className="small muted update-card-summary">{summary}</p>}
      {status.state === 'ready' && (
        <div className="row end" style={{ gap: 8 }}>
          <button type="button" className="button ghost compact" onClick={later}>{t('App.later')}</button>
          <button type="button" className="button primary compact" disabled={!!blocker} title={blocker ?? undefined} onClick={restartNow}>{t('App.restart_now')}</button>
        </div>
      )}
      {status.state === 'ready' && blocker && <span className="tiny dim">{blocker}</span>}
    </div>
  );
}

/** Shown once after Scout updates itself: what changed since the version that ran before. */
function WhatsNew() {
  const { t } = useTranslation();
  const releases = useView('whatsNew');
  if (!releases.length) return null;
  const close = () => act('dismissWhatsNew');
  return (
    <Modal onClose={close} className="whats-new">
      <div className="whats-new-head">
        <span className="whats-new-badge"><Icon name="check" size={16} /></span>
        <div className="stack" style={{ gap: 2 }}>
          <b className="strong big">{t('App.on_version', { version: releases[0].version })}</b>
          <span className="small dim">{releases.length > 1 ? t('App.updates_since', { n: releases.length }) : t('App.heres_new')}</span>
        </div>
      </div>
      <div className="whats-new-list stack-wide">
        {releases.map((r) => (
          <div key={r.version} className="whats-new-release stack">
            {releases.length > 1 && <span className="whats-new-version tiny">{r.version}</span>}
            {r.summary.trim() && <div className="strong">{r.summary}</div>}
            {r.changelog.trim() && <div className="whats-new-body small muted"><Markdown text={r.changelog} /></div>}
          </div>
        ))}
      </div>
      <div className="row end"><button type="button" className="button primary" onClick={close}>{t('App.got_it')}</button></div>
    </Modal>
  );
}

/** Marks the open chat Done, which files it under Done in the sidebar until it gets new activity. */
function DoneButton() {
  const { t } = useTranslation();
  const chat = useView('chat');
  const s = useView('sessions').find((x) => x.id === chat.id);
  // A new chat isn't saved until its first message, so there's nothing to mark yet.
  if (!s) return null;
  const busy = s.running || s.waiting;
  return s.done ? (
    <button type="button" className="chip top-done on" title={t('App.done_back')} onClick={() => act('setDone', { id: s.id, done: false })}>
      <Icon name="check" size={14} />{t('App.done')}
    </button>
  ) : (
    <button type="button" className="chip top-done" disabled={busy} title={busy ? t('App.still_working') : t('App.mark_done')} onClick={() => act('setDone', { id: s.id, done: true })}>
      <Icon name="check" size={14} />{t('App.done')}
    </button>
  );
}

function TopBar() {
  const { t } = useTranslation();
  const chat = useView('chat');
  const page = useUi((u) => u.page);
  if (page === 'agent' || page === 'code') {
    return (
      <header className="top-bar" data-tauri-drag-region>
        <span className="grow" data-tauri-drag-region />
        <UpdatePill />
        <WindowButtons />
      </header>
    );
  }
  // Social has no chats sidebar, so Back returns to the page it was opened from.
  if (page === 'social') {
    return (
      <header className="top-bar" data-tauri-drag-region>
        <button type="button" className="button compact back-to-code" title={t('App.back')} onClick={() => ui.set({ page: ui.get().socialFrom })}>
          <Icon name="back" size={13} />{t('App.back')}
        </button>
        <Icon name="social" size={15} />
        <b className="chat-title inbox-title" data-tauri-drag-region>{t('App.page_social')}</b>
        <span className="grow" data-tauri-drag-region />
        <AccountMenu />
        <UpdatePill />
        <WindowButtons />
      </header>
    );
  }
  if (page === 'mission') {
    return (
      <header className="top-bar" data-tauri-drag-region>
        <Icon name="mission" size={15} />
        <b className="chat-title inbox-title" data-tauri-drag-region>{t('App.page_ide')}</b>
        <span className="tiny dim ellipsis" data-tauri-drag-region>{chat.project}</span>
        <span className="grow" data-tauri-drag-region />
        <AccountMenu />
        <UpdatePill />
        <button type="button" className="button compact" onClick={() => ui.set({ page: 'agent' })}>{t('App.back_to_agents')}</button>
        <WindowButtons />
      </header>
    );
  }
  return (
    <header className="top-bar" data-tauri-drag-region>
      {/* A Code Agent's chat: back to the Code agent, whose page lists them all. */}
      <button type="button" className="button compact back-to-code" title={t('App.back_to_code_tip')} onClick={() => ui.set({ page: 'code' })}>
        <Icon name="back" size={13} />{t('App.code')}
      </button>
      <b className="chat-title ellipsis" data-tauri-drag-region>{chat.title}</b>
      <span className="grow" data-tauri-drag-region />
      <DoneButton />
      <UpdatePill />
      <Hideable id="top.panel"><PanelButton /></Hideable>
      <WindowButtons />
    </header>
  );
}

function DeleteDialog() {
  const { t } = useTranslation();
  const deleting = useUi((u) => u.deleting);
  useEffect(() => {
    if (!deleting) return;
    const key = (e: KeyboardEvent) => {
      // Enter deletes unless another button has focus: Enter on Cancel cancels.
      const focused = document.activeElement;
      if (e.key === 'Enter' && !(focused instanceof HTMLButtonElement && !focused.classList.contains('danger'))) {
        e.preventDefault();
        act('deleteChat', { id: deleting.id });
        ui.set({ deleting: null });
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [deleting]);
  if (!deleting) return null;
  const close = () => ui.set({ deleting: null });
  return (
    <Modal onClose={close}>
      <b className="strong big">{t('App.delete_q')}</b>
      <div className="ellipsis">{deleting.title}</div>
      <p className="small dim">{t('App.delete_body')}</p>
      <div className="row end">
        <button type="button" className="button" onClick={close}>{t('App.cancel')}</button>
        <button type="button" className="button danger" onClick={() => { act('deleteChat', { id: deleting.id }); close(); }}>{t('App.delete')}</button>
      </div>
    </Modal>
  );
}

/** A paragraph of the server's terms: text with <a href="https://…">links</a>, drawn without trusting it as HTML. */
function TermsText({ text }: { text: string }) {
  const parts: React.ReactNode[] = [];
  const re = /<a href="(https:\/\/[^"]+)">([^<]+)<\/a>/g;
  let at = 0;
  for (const m of text.matchAll(re)) {
    parts.push(text.slice(at, m.index).replace(/<[^>]*>/g, ''));
    const url = m[1];
    parts.push(<a key={m.index} href={url} onClick={(e) => { e.preventDefault(); openExternal(url); }}>{m[2]}</a>);
    at = m.index! + m[0].length;
  }
  parts.push(text.slice(at).replace(/<[^>]*>/g, ''));
  return <p>{parts}</p>;
}

/**
 * Picking a model an admin marked uncensored: it needs a ScoutCode account that agreed to the uncensored model terms.
 * Signed out, this says so and offers the sign-in; signed in, it shows the terms, and agreeing records it on the server
 * (for the whole account, API keys included) and then picks the model.
 */
function UncensoredDialog() {
  const { t } = useTranslation();
  const pending = useUi((u) => u.uncensored);
  const terms = useView('uncensored');
  const login = useView('login');
  const [agreed, setAgreed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { setAgreed(false); setError(null); }, [pending]);
  // Signing in from here carries on to the terms once the new list says so.
  useEffect(() => {
    if (pending && terms?.signedIn && terms.accepted) {
      pending.pick();
      ui.set({ uncensored: null });
    }
  }, [pending, terms?.signedIn, terms?.accepted]);
  if (!pending) return null;
  const close = () => ui.set({ uncensored: null });
  if (!terms?.signedIn) {
    return (
      <Modal onClose={close} className="uncensored-dialog">
        <b className="strong big">{t('App.sign_in_to_use', { name: pending.name })}</b>
        <p className="small dim">{t('App.uncensored_needs', { name: pending.name })}</p>
        <div className="row end">
          <button type="button" className="button" onClick={close}>{t('App.cancel')}</button>
          <button type="button" className="button primary" disabled={login.busy} onClick={() => act('browserLogin')}>{login.busy ? t('App.signing_in') : t('App.sign_in_browser')}</button>
        </div>
      </Modal>
    );
  }
  const agree = () => {
    setBusy(true);
    setError(null);
    invoke('uncensored_accept', { version: terms.version })
      .then(() => { pending.pick(); close(); }, (e) => setError(String(e)))
      .finally(() => setBusy(false));
  };
  return (
    <Modal onClose={close} className="uncensored-dialog">
      <b className="strong big">{t('App.is_uncensored', { name: pending.name })}</b>
      <div className="uncensored-terms small">
        {terms.text.map((tx, i) => <TermsText key={i} text={tx} />)}
      </div>
      <label className="row small uncensored-agree">
        <input type="checkbox" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} />
        <span>{t('App.uncensored_agree')}</span>
      </label>
      {error && <div className="small red">{error}</div>}
      <div className="row end">
        <button type="button" className="button" onClick={close}>{t('App.cancel')}</button>
        <button type="button" className="button primary" disabled={!agreed || busy} onClick={agree}>{busy ? t('App.saving') : t('App.agree_use')}</button>
      </div>
    </Modal>
  );
}

/** A linked chatbot's call that needs the user's OK. It can come while Scout is on something else. */
function LinkPermission() {
  const { t } = useTranslation();
  const { permission } = useView('link');
  if (!permission) return null;
  return (
    <Modal onClose={() => {}}>
      <b className="strong big">{t('App.chatbot_wants')}</b>
      <div className="muted">{permission.tool === 'bash' ? t('App.run_command_q') : t('App.make_change_q')}</div>
      <PermissionBody p={permission} link onAnswer={(answer, feedback) => act('answerLink', { answer, feedback })} />
    </Modal>
  );
}

/** An MCP server from mcp.json that hasn't been OK'd yet. Nothing starts until the user says yes. "Not now" hides it for this run. */
function McpApproval() {
  const { t } = useTranslation();
  const { servers } = useView('mcp');
  const [hidden, setHidden] = useState<string[]>([]);
  const s = servers.find((x) => x.state === 'approval' && !hidden.includes(x.name));
  if (!s) return null;
  const what = s.form.remote ? t('App.mcp_connects', { summary: s.summary }) : t('App.mcp_runs', { summary: s.summary });
  return (
    <Modal onClose={() => setHidden([...hidden, s.name])}>
      <b className="strong big">{t('App.connect_mcp', { name: s.name })}</b>
      <div className="muted">{t('App.mcp_found', { what })}</div>
      <div className="row end">
        <button type="button" className="button" onClick={() => setHidden([...hidden, s.name])}>{t('App.not_now')}</button>
        <button type="button" className="button primary" onClick={() => act('mcpAllow', { name: s.name })}>{t('App.allow')}</button>
      </div>
    </Modal>
  );
}

function Login({ onDone }: { onDone: () => void }) {
  // No header over the steps: the welcome says hello, and each step has its own title.
  return (
    <div className="login-screen">
      <header className="login-bar" data-tauri-drag-region><WindowButtons /></header>
      <div className="login-body">
        <Suspense fallback={<div className="login-loading"><Spinner size={18} /></div>}><Onboarding onDone={onDone} /></Suspense>
      </div>
      <FolderPicker />
    </div>
  );
}

function PageLoading() {
  return <div className="page-loading"><Spinner size={18} /></div>;
}

const PAGE_NAMES: Record<string, TranslationKey> = {
  agent: 'App.page_agent' as TranslationKey,
  code: 'App.page_code' as TranslationKey,
  chat: 'App.page_chat' as TranslationKey,
  mission: 'App.page_ide' as TranslationKey,
  social: 'App.page_social' as TranslationKey,
};

/** The window's own shortcuts. The terminal and the editor want most keys for themselves. */
function useShortcuts() {
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      // Mission Control has its own keys (see MissionControl.tsx).
      if (ui.get().page === 'mission') return;
      // Ctrl+K searches the chats, which are listed on the Code screen (its own search handles the key there). A terminal keeps it.
      if (e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === 'k' && ui.get().page !== 'code' && !document.activeElement?.closest('.dock')) {
        e.preventDefault();
        return openChatSearch();
      }
      // These pages have no chat on screen: only Ctrl+N, which makes one.
      if (ui.get().page === 'agent' || ui.get().page === 'code') {
        if (e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === 'n') {
          e.preventDefault();
          ui.set({ page: 'chat' });
          act('newChat');
        }
        return;
      }
      if (e.ctrlKey && e.key === '`') {
        e.preventDefault();
        return toggleDock('terminal');
      }
      // The panel's tabs: Ctrl+T, Ctrl+W, Ctrl+Shift+T, Ctrl+Tab, Ctrl+1–9 (see handleDockKeys).
      if (handleDockKeys(e)) return;
      if (document.activeElement?.closest('.dock')) return;
      if (e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        return ui.set({ findOpen: true, findEpoch: ui.get().findEpoch + 1 });
      }
      if (e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        ui.set({ page: 'chat' });
        return act('newChat');
      }
      // Only from the chat box: everywhere else Shift+Tab moves focus back, as usual.
      if (e.shiftKey && e.key === 'Tab' && document.activeElement?.matches('.composer textarea.prompt')) {
        e.preventDefault();
        return act('cycleMode');
      }
      // Esc closes whatever is open on top before it stops Scout.
      if (e.key === 'Escape' && !e.defaultPrevented && !ui.get().settings && !ui.get().usageOpen && !ui.get().seasonOpen && !ui.get().deleting && !ui.get().pickingFolder && !ui.get().pickingFiles) {
        return act('stop');
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);
}

export function App() {
  const { t } = useTranslation();
  const { loginNeeded, team } = useView('cfg');
  const page = useUi((u) => u.page);
  const dropping = useUi((u) => u.dropping);
  // With no chat open yet, the box sits in the middle under the greeting; it moves down once there's a transcript.
  const fresh = useCore((s) => s.items.length === 0);
  useShortcuts();
  const [missionUsed, setMissionUsed] = useState(false);
  useEffect(() => { if (page === 'mission') setMissionUsed(true); }, [page]);
  // The panel and Settings mount the first time they open, then stay (the panel keeps its terminals and edits).
  // Read during the render that opens them, so they're in the frame the opening transition animates to.
  const dockOpen = useUi((u) => u.dockOpen);
  const [dockUsed, setDockUsed] = useState(false);
  useEffect(() => { if (dockOpen) setDockUsed(true); }, [dockOpen]);
  const settingsOpen = useUi((u) => !!u.settings);
  const [settingsUsed, setSettingsUsed] = useState(false);
  useEffect(() => { if (settingsOpen) setSettingsUsed(true); }, [settingsOpen]);
  // The game and the music player (and their games and SoundCloud code) load the first time one is opened.
  const gameOpen = useUi((u) => u.gameOpen);
  const [gameUsed, setGameUsed] = useState(false);
  useEffect(() => { if (gameOpen) setGameUsed(true); }, [gameOpen]);
  const musicOpen = useUi((u) => u.musicOpen);
  const [musicUsed, setMusicUsed] = useState(false);
  useEffect(() => { if (musicOpen) setMusicUsed(true); }, [musicOpen]);
  const usageOpen = useUi((u) => u.usageOpen);
  const seasonOpen = useUi((u) => u.seasonOpen);
  // Their code is fetched once the window is idle, so the first open slides in at once. Nothing is mounted until then:
  // no terminal, editor or shell is started for a panel that's never opened.
  useEffect(() => {
    const ric = (window as unknown as { requestIdleCallback?: (f: () => void, o: { timeout: number }) => number }).requestIdleCallback;
    const go = () => { Dock.preload(); Settings.preload(); };
    const t = window.setTimeout(() => (ric ? ric(go, { timeout: 4000 }) : go()), 2500);
    return () => clearTimeout(t);
  }, []);
  useAgentSync();
  usePrimaryIcon();
  useAutoTaskTabs();
  useCloseGuard();
  useEffect(() => {
    const offs = [
      listen<string[]>('dropped', async (e) => {
        ui.set({ dropping: false });
        // On the Agent page they go to the agent, which gets the files themselves (a folder as a zip it unpacks).
        if (ui.get().page === 'agent') return dropToAgent(e.payload);
        const cwd = core.get().view.chat.cwd;
        const shown = await Promise.all(e.payload.map((path) => invoke<string>('display_path', { cwd, path })));
        const had = ui.get().attachments;
        ui.set({ attachments: [...had, ...shown.filter((f) => !had.includes(f))] });
        focusComposer();
      }),
      listen('drop-hover', () => ui.set({ dropping: true })),
      listen('drop-leave', () => ui.set({ dropping: false })),
    ];
    // Links never navigate the window; anything that gets past their own handlers stops here.
    const click = (e: MouseEvent) => {
      if ((e.target as Element).closest?.('a')) e.preventDefault();
    };
    document.addEventListener('click', click);
    return () => {
      offs.forEach((o) => o.then((f) => f()));
      document.removeEventListener('click', click);
    };
  }, []);

  // Once it's shown, the first-run screen stays up while the user links more providers, until they press Continue. A
  // Scout Enterprise team's member skips it as soon as they've signed in: the team has set their providers up.
  // It can also be reopened on purpose ("Run setup again"), which keeps the providers already linked.
  const onboarding = useUi((u) => u.onboarding);
  useEffect(() => {
    if (loginNeeded) ui.set({ onboarding: true });
  }, [loginNeeded]);
  useEffect(() => {
    if (team) ui.set({ onboarding: false });
  }, [!!team]);
  if (!team && (loginNeeded || onboarding)) return <><Login onDone={() => ui.set({ onboarding: false, onboardingMode: 'full' })} /><CloseDialog /></>;
  return (
    <div className="app">
      {(page === 'chat' || page === 'agent' || page === 'code') && <ErrorBoundary what={t('App.what_chats')}><AgentSidebar /></ErrorBoundary>}
      <div className="main">
        <TopBar />
        {/* Kept mounted once opened, so its tabs' shells and edits survive a trip back to the agents. */}
        {(missionUsed || page === 'mission') && <div className="main-body" style={{ display: page === 'mission' ? undefined : 'none' }}><ErrorBoundary what="Mission Control"><Suspense fallback={<PageLoading />}><MissionControl /></Suspense></ErrorBoundary></div>}
        {/* Each page has its own boundary (keyed by page), so one that breaks shows its error and the rest of the
            window keeps working: the rail still gets you to another page. */}
        <ErrorBoundary key={page} what={t(PAGE_NAMES[page] ?? ('App.what_page' as TranslationKey))}>
          <Suspense fallback={<PageLoading />}>
          {page === 'mission' ? null : page === 'social' ? <SocialPage /> : page === 'agent' ? <AgentPage /> : page === 'code' ? <CodeAgentPage /> : (
            <div className="main-body">
              <div className={`chat ${fresh ? 'fresh' : ''}`}>
                {fresh && <AsciiBackdrop />}
                <CodeSetupPrompt />
                <ErrorBoundary what={t('App.what_chat')}><Transcript /></ErrorBoundary>
                <ErrorBoundary what={t('App.what_message_box')}><Composer /></ErrorBoundary>
                <button type="button" className="switch-ide" onClick={() => ui.set({ page: 'mission' })}>{t('App.switch_ide')}</button>
              </div>
              {(dockUsed || dockOpen) && <ErrorBoundary what={t('App.what_panel')}><Suspense fallback={null}><Dock /></Suspense></ErrorBoundary>}
            </div>
          )}
          </Suspense>
        </ErrorBoundary>
      </div>
      {(gameUsed || gameOpen) && <ErrorBoundary what={t('App.what_game')}><Suspense fallback={null}><FloatingGame /></Suspense></ErrorBoundary>}
      {(musicUsed || musicOpen) && <ErrorBoundary what={t('App.what_music')}><Suspense fallback={null}><FloatingMusic /></Suspense></ErrorBoundary>}
      {(settingsUsed || settingsOpen) && <Suspense fallback={null}><Settings /></Suspense>}
      {usageOpen && <Suspense fallback={null}><UsagePopup /></Suspense>}
      {seasonOpen && <Suspense fallback={null}><SeasonPopup /></Suspense>}
      <DeleteDialog />
      <CloseDialog />
      <UncensoredDialog />
      <HideMenu />
      <FolderPicker />
      <LinkPermission />
      <McpApproval />
      <WhatsNew />
      <TpmPrompt />
      <PrimaryPrompt />
      <UpdateCard />
      <div className="corner-alerts"><UsageAlert /><VerifyAlert /></div>
      {dropping && <div className="drop-overlay"><div><Icon name="paperclip" /> {t('App.drop_files')}</div></div>}
    </div>
  );
}
