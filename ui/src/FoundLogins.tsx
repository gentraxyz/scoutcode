import { useState } from 'react';
import { act } from './api';
import { isSignInWhich, logo, signInName, type SignInWhich } from './Accounts';
import { useView } from './store';
import { Icon, IconButton, Spinner } from './widgets';
import { useTranslation } from './i18n';

/** Providers whose card was closed: each is offered once on this PC, and one found later still shows. */
const CLOSED_KEY = 'scout.foundLoginsClosed';

function closedList(): string[] {
  try {
    const list: unknown = JSON.parse(localStorage.getItem(CLOSED_KEY) ?? '[]');
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/** A corner card listing the logins found elsewhere on this PC for providers Scout isn't signed in to, each a click to use. */
export function FoundLogins() {
  const { t } = useTranslation();
  const login = useView('login');
  const [closed, setClosed] = useState(closedList);
  const shown = login.found.filter((w): w is SignInWhich => isSignInWhich(w) && !closed.includes(w));
  if (!shown.length) return null;
  const close = () => {
    const all = [...new Set([...closed, ...shown])];
    try { localStorage.setItem(CLOSED_KEY, JSON.stringify(all)); } catch { /* closed for this run only */ }
    setClosed(all);
  };
  return (
    <div className="usage-alert found-alert" role="status">
      <Icon name="desktop" size={16} />
      <div className="grow min0">
        <div className="strong small">{t('FoundLogins.title')}</div>
        <div className="tiny dim">{t('FoundLogins.body')}</div>
        <ul className="found-list">
          {shown.map((w) => {
            const error = login[`${w}Error`];
            return (
              <li key={w}>
                <div className="found-row">
                  <img src={logo(w)} alt="" width={16} height={16} />
                  <span className="grow min0 small">{signInName(w)}</span>
                  {login[w] ? <Spinner size={14} /> : (
                    <button type="button" className="button compact" onClick={() => act('useFoundLogin', { which: w })} aria-label={t('FoundLogins.use_name', { name: signInName(w) })}>{t('FoundLogins.use')}</button>
                  )}
                </div>
                {error && <div className="red tiny">{error}</div>}
              </li>
            );
          })}
        </ul>
      </div>
      <IconButton icon="close" tip={t('FoundLogins.not_now')} size={22} onClick={close} />
    </div>
  );
}
