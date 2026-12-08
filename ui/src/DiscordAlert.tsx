import { useState } from 'react';
import { DISCORD_INVITE_URL, openExternal } from './api';
import { Icon, IconButton } from './widgets';
import { useTranslation } from './i18n';

/** From this start of the app on, the corner suggests the Discord. */
const SHOW_FROM_LAUNCH = 2;
const LAUNCHES_KEY = 'scout.launches';
/** Set once it's closed or joined, so it never comes back on this PC. */
const DISCORD_DONE_KEY = 'scout.discordAlertDone';

// Counted once per start of the app: sessionStorage survives reloads of the window but not a restart.
const launches = ((): number => {
  try {
    const seen = Number(localStorage.getItem(LAUNCHES_KEY)) || 0;
    if (sessionStorage.getItem(LAUNCHES_KEY)) return seen;
    sessionStorage.setItem(LAUNCHES_KEY, '1');
    localStorage.setItem(LAUNCHES_KEY, String(seen + 1));
    return seen + 1;
  } catch {
    return 0;
  }
})();

const isDone = (): boolean => {
  try { return localStorage.getItem(DISCORD_DONE_KEY) === '1'; } catch { return false; }
};
export const rememberDiscordDone = () => {
  try { localStorage.setItem(DISCORD_DONE_KEY, '1'); } catch { /* still hidden for this run */ }
};

/** A corner card from the second start of the app, inviting the user to the Discord, until closed or joined. */
export function DiscordAlert() {
  const { t } = useTranslation();
  const [gone, setGone] = useState(isDone);
  if (gone || launches < SHOW_FROM_LAUNCH) return null;
  const dismiss = () => { rememberDiscordDone(); setGone(true); };
  return (
    <div className="usage-alert discord-alert" role="status">
      <Icon name="discord" size={16} />
      <div className="grow min0">
        <div className="strong small">{t('DiscordAlert.title')}</div>
        <div className="tiny dim">{t('DiscordAlert.body')}</div>
      </div>
      <button type="button" className="button primary compact" onClick={() => { dismiss(); openExternal(DISCORD_INVITE_URL); }}>{t('UsageAlert.join')}</button>
      <IconButton icon="close" tip={t('UsageAlert.dont_show')} size={22} onClick={dismiss} />
    </div>
  );
}
