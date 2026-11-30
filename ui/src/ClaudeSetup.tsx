import { invoke } from '@tauri-apps/api/core';
import { useEffect, useState } from 'react';
import { act } from './api';
import { useTranslation } from './i18n';
import { useView } from './store';
import { CopyButton, Select, Spinner } from './widgets';

/** Where the chatbot connector setup is. See claude_setup.rs. */
export type SetupStatus = {
  state: 'idle' | 'waiting' | 'running' | 'done' | 'failed' | 'stopped';
  /** Which chatbot it's adding Scout to. */
  bot?: SetupBot;
  /** native: Scout works the browser itself (Windows). extension: the Scout browser extension does. */
  mode?: 'native' | 'extension';
  paused?: boolean;
  /** Why it's paused. */
  note?: string | null;
  step?: number;
  label?: string;
  error?: string | null;
  extensionSeen?: boolean;
  waitedSecs?: number;
  extensionPath?: string;
};

/** The chatbots Scout can add itself to (claude_setup.rs `Site`). */
export type SetupBot = 'claude' | 'gemini';

/** Each one's name and connector settings (claude_setup.rs opens the same). */
const SITES: Record<SetupBot, { name: string; connectors: string }> = {
  claude: { name: 'Claude', connectors: 'https://claude.ai/new#customize/connectors' },
  gemini: { name: 'Gemini', connectors: 'https://gemini.google.com/customize/connectors' },
};

/** A browser the setup can open (claude_setup.rs `browsers`). */
type Browser = { name: string; path: string; default: boolean };

/** The browser picked here last time: a program path, or '' for the default browser. Only this window's convenience. */
const BROWSER_KEY = 'scout.claudeSetupBrowser';
const savedBrowser = () => { try { return localStorage.getItem(BROWSER_KEY) ?? ''; } catch { return ''; } };
const saveBrowser = (path: string) => { try { localStorage.setItem(BROWSER_KEY, path); } catch { /* not kept */ } };

/** How long Scout waits to hear from the extension before suggesting it isn't installed. */
const NO_EXTENSION_SECS = 20;

/**
 * Adds Scout to claude.ai (or Gemini, with `bot`) as a connector. On Windows Scout opens Claude in the browser and works it with the mouse and
 * keyboard, with its own bar and Pause over the browser. Elsewhere, or when that can't find the browser, the Scout
 * browser extension does it. Signing in to ScoutCode, and the final Link, stay with the user.
 */
export function ClaudeSetup({ address, disabled, bare, bot = 'claude' }: { address: string; disabled?: boolean; bare?: boolean; bot?: SetupBot }) {
  const { t } = useTranslation();
  const [job, setS] = useState<SetupStatus>({ state: 'idle' });
  // Scout runs one setup at a time: one for another chatbot shows as nothing here.
  const s: SetupStatus = (job.bot ?? 'claude') === bot ? job : { state: 'idle' };
  const { name: site, connectors: CONNECTORS } = SITES[bot];
  const [error, setError] = useState<string | null>(null);
  const [folder, setFolder] = useState<string | null>(null);
  const link = useView('link');
  const [browsers, setBrowsers] = useState<Browser[]>([]);
  const [browser, setBrowser] = useState(savedBrowser);
  const active = s.state === 'waiting' || s.state === 'running';
  const native = s.mode === 'native';

  useEffect(() => {
    invoke<Browser[]>('claude_setup_browsers').then(setBrowsers, () => {});
  }, []);
  const fallback = browsers.find((b) => b.default);
  const others = browsers.filter((b) => !b.default);
  // A browser picked before that's gone now: back to the default.
  const chosen = browser && browsers.some((b) => b.path === browser) ? browser : '';
  const pick = (path: string) => { setBrowser(path); saveBrowser(path); };

  useEffect(() => {
    let on = true;
    const tick = () => invoke<SetupStatus>('claude_setup_status').then((x) => on && setS(x), () => {});
    tick();
    const timer = setInterval(tick, active ? 1000 : 4000);
    return () => { on = false; clearInterval(timer); };
  }, [active]);

  const start = () => {
    setError(null);
    // The connector is no use with the link off: turn it on too, in the mode saved for it.
    if (!link.on) act('toggleLink', { mode: '' });
    invoke<SetupStatus>('claude_setup_start', { bot, name: 'Scout', url: address, browser: chosen || null }).then(setS, (e) => setError(String(e)));
  };
  const stop = () => invoke<SetupStatus>('claude_setup_stop').then(setS, () => {});
  const pause = (paused: boolean) => invoke<SetupStatus>('claude_setup_pause', { paused }).then(setS, () => {});
  const setUpExtension = () => invoke<string>('claude_setup_extension').then(setFolder, (e) => setError(String(e)));
  const noExtension = s.mode === 'extension' && s.state === 'waiting' && !s.extensionSeen && (s.waitedSecs ?? 0) >= NO_EXTENSION_SECS;
  const finish = s.label === `Added to ${site}`
    ? t('ClaudeSetup.finish_added', { site })
    : /^already/i.test(s.label ?? '')
      ? t('ClaudeSetup.finish_already', { site })
      : t('ClaudeSetup.finish_default');

  return (
    <div className="stack">
      <div className="row">
        {/* `bare`: the place showing it already says what it does. */}
        <div className="stack tight grow min0">
          {!bare && <b className="strong small">{t('ClaudeSetup.add_to_site', { site })}</b>}
          <span className="tiny dim">{bare
            ? t(bot === 'gemini' ? 'ClaudeSetup.bare_hint_gemini' : 'ClaudeSetup.bare_hint', { site })
            : t(bot === 'gemini' ? 'ClaudeSetup.full_hint_gemini' : 'ClaudeSetup.full_hint', { site })}</span>
        </div>
        {active && native && s.state === 'running' && (
          <button type="button" className="button compact" onClick={() => pause(!s.paused)}>{s.paused ? t('ClaudeSetup.resume') : t('ClaudeSetup.pause')}</button>
        )}
        {active
          ? <button type="button" className="button compact" onClick={stop}>{t('ClaudeSetup.stop')}</button>
          : <button type="button" className="button compact primary" disabled={disabled} onClick={start}>{s.state === 'done' ? t('ClaudeSetup.run_again') : t('ClaudeSetup.start')}</button>}
      </div>
      {browsers.length > 0 && (
        <label className="row tiny dim">
          <span>{t('ClaudeSetup.browser')}</span>
          <Select className="input select compact" value={chosen} disabled={active} onChange={(e) => pick(e.target.value)}>
            <option value="">{fallback ? t('ClaudeSetup.default_browser_named', { name: fallback.name }) : t('ClaudeSetup.default_browser')}</option>
            {others.map((b) => <option key={b.path} value={b.path}>{b.name}</option>)}
          </Select>
        </label>
      )}
      {s.state === 'waiting' && !noExtension && <div className="row tiny dim"><Spinner />{t('ClaudeSetup.waiting_extension', { site })}</div>}
      {s.state === 'running' && (s.paused
        ? <div className="tiny dim">{s.note || t('ClaudeSetup.paused')}</div>
        : <div className="row tiny dim"><Spinner /><span className="ellipsis">{s.label || t('ClaudeSetup.adding_on', { site })}</span></div>)}
      {s.state === 'done' && (/completely ready/i.test(s.label ?? '')
        ? <div className="tiny green">{t('ClaudeSetup.completely_ready', { site })}</div>
        : /linked to scout/i.test(s.label ?? '')
        ? <div className="tiny green">{t('ClaudeSetup.linked', { site })}</div>
        : <div className="tiny green">{t('ClaudeSetup.added_to', { site })} {s.label && /^waiting/i.test(s.label) ? t('ClaudeSetup.finish_in_window') : finish}</div>)}
      {s.state === 'failed' && <div className="tiny red">{s.error || t('ClaudeSetup.setup_stopped')}</div>}
      {s.state === 'stopped' && <div className="tiny dim">{t('ClaudeSetup.stopped')}</div>}
      {noExtension && (
        <div className="card-note">
          <div className="small"><b className="strong">{t('ClaudeSetup.no_ext_title')}</b> <span className="dim">{t('ClaudeSetup.no_ext_keep', { site })} <span className="mono">{CONNECTORS}</span> {t('ClaudeSetup.no_ext_browser')}</span></div>
        </div>
      )}
      <details className="stack tight" open={noExtension || undefined}>
        <summary className="small">{t('ClaudeSetup.extension_summary')}</summary>
        <ol className="small ds-steps">
          <li><button type="button" className="button compact" onClick={setUpExtension}>{t('ClaudeSetup.setup_extension')}</button> <span className="dim">{t('ClaudeSetup.writes_folder')}</span></li>
          <li>{t('ClaudeSetup.step_open')} <span className="mono">chrome://extensions</span> {t('ClaudeSetup.step_or')} <span className="mono">edge://extensions</span>{t('ClaudeSetup.step_dev_mode')}</li>
          <li>{t('ClaudeSetup.step_load')}</li>
          <li>{t('ClaudeSetup.step_press_start')} <span className="mono">{CONNECTORS}</span>.</li>
        </ol>
        {(folder || s.extensionPath) && <div className="row wrap tiny dim"><span className="mono ellipsis grow">{folder ?? s.extensionPath}</span><CopyButton text={(folder ?? s.extensionPath)!} label={t('ClaudeSetup.copy_path')} /></div>}
      </details>
      {error && <div className="tiny red">{error}</div>}
    </div>
  );
}
