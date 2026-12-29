import { invoke } from '@tauri-apps/api/core';
import { useEffect, useState } from 'react';
import type { SetupStatus } from './ClaudeSetup';
import { useTranslation } from './i18n';

/**
 * Scout's bar over the browser while it adds the Claude or Gemini connector itself (claude_native.rs): what it's doing, and
 * Pause. Paused, it says why and offers Resume and Stop. It's its own always-on-top window, `setup-bar`.
 */
export function SetupBar() {
  const { t } = useTranslation();
  const [s, setS] = useState<SetupStatus>({ state: 'running' });

  useEffect(() => {
    document.documentElement.style.background = 'transparent';
    document.body.style.background = 'transparent';
    let on = true;
    const tick = () => invoke<SetupStatus>('claude_setup_status').then((x) => on && setS(x), () => {});
    tick();
    const t = setInterval(tick, 300);
    return () => { on = false; clearInterval(t); };
  }, []);

  const pause = (paused: boolean) => invoke<SetupStatus>('claude_setup_pause', { paused }).then(setS, () => {});
  const stop = () => invoke<SetupStatus>('claude_setup_stop').then(setS, () => {});

  const what =
    s.state === 'done' ? (/completely ready/i.test(s.label ?? '') ? t('SetupBar.all_set_gemini') : /^already/i.test(s.label ?? '') ? t('SetupBar.already_added') : /^Added to (Claude|Gemini)$/.test(s.label ?? '') ? t('SetupBar.added_finish') : t('SetupBar.added_connect'))
    : s.state === 'failed' ? s.error || t('SetupBar.setup_stopped')
    : s.state === 'stopped' ? t('SetupBar.stopped')
    : s.paused ? s.note || t('SetupBar.paused')
    : s.label || t('SetupBar.starting');
  const dot = s.state === 'failed' ? 'red' : s.state === 'done' ? 'green' : s.paused ? 'amber' : 'live';
  const site = s.bot === 'gemini' ? 'Gemini' : 'Claude';
  const adding = s.paused ? t('SetupBar.adding_to_paused', { site }) : s.state === 'running' ? t('SetupBar.adding_to_esc', { site }) : t('SetupBar.adding_to', { site });

  return (
    <div className="setup-bar">
      <span className={`setup-dot ${dot}`} />
      <div className="setup-what">
        <span>{adding}</span>
        <b title={what}>{what}</b>
      </div>
      {s.state === 'running' && (s.paused
        ? <><button type="button" className="button compact" onClick={stop}>{t('ClaudeSetup.stop')}</button><button type="button" className="button compact primary" onClick={() => pause(false)}>{t('ClaudeSetup.resume')}</button></>
        : <button type="button" className="button compact" onClick={() => pause(true)}>{t('ClaudeSetup.pause')}</button>)}
    </div>
  );
}
