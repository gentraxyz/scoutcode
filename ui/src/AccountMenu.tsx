// The account: your avatar (in the top bar, or at the foot of the Agents sidebar) opens a menu with Usage, Settings, updates and the account page.
import { act, openExternal } from './api';
import { useTranslation } from './i18n';
import { ui, useCore, useView } from './store';
import { Icon, MenuItem, Popover } from './widgets';
import { linkedProviders, PartsBar, resetText, tierName, useUsageShare } from './Quota';

const SLASH_V1 = new RegExp('/v1$');

/** The usage button as a car's speedometer: a 240° dial, filled and pointed to how much is used, red near the end. */
const DIAL = 'M2.550 12.650A6.300 6.300 0 1 1 13.450 12.650';
export function UsageGauge({ frac, low }: { frac: number; low: boolean }) {
  const f = Math.max(0, Math.min(1, frac));
  return (
    <svg className="icon usage-gauge" width={18} height={18} viewBox="0 0 16 16" fill="none" strokeLinecap="round" aria-hidden>
      <path className="gauge-track" strokeWidth={1.600} d={DIAL} />
      {f > 0 && <path className={`gauge-fill ${low ? 'low' : ''}`} strokeWidth={1.600} d={DIAL} pathLength={1} strokeDasharray={`${f} 1`} />}
      <path className="gauge-needle" stroke="currentColor" strokeWidth={1.400} d="M8 9.500V4.700" style={{ transform: `rotate(${-120 + 240 * f}deg)` }} />
      <circle cx={8} cy={9.500} r={1.300} fill="currentColor" />
    </svg>
  );
}

/** Who's signed in, as the account menu names them. */
function useAccountName() {
  const { t } = useTranslation();
  const cfg = useView('cfg');
  const { additionalProviders } = useCore((s) => s.statics);
  const linked = additionalProviders.find((a) => a.id === cfg.additional[0]?.id)?.name;
  return cfg.username ?? (cfg.hasKey ? t('AccountMenu.signed_in') : cfg.openrouterKeys.length ? t('AccountMenu.openrouter_key') : cfg.nvidiaKey ? t('AccountMenu.nvidia_key') : cfg.claude ? 'Claude Code' : cfg.codex ? 'Codex' : cfg.opencode ? 'OpenCode' : cfg.grokSignedIn || cfg.grokKey ? 'Grok Build' : cfg.hermesSignedIn || cfg.hermesKey ? 'Hermes' : linked ?? (cfg.guest ? t('AccountMenu.no_account') : 'Kilo Code'));
}

/** `sidebar`: at the foot of the Agents sidebar, just the avatar, opening upwards. */
export function AccountMenu({ placement = 'top' }: { placement?: 'top' | 'in-side' }) {
  const { t } = useTranslation();
  const cfg = useView('cfg');
  const model = useView('model');
  const { additionalProviders } = useCore((s) => s.statics);
  const name = useAccountName();
  const { frac, low, tip, resetsAt, tier, parts } = useUsageShare();
  const reset = resetText(resetsAt ?? null, Date.now());
  const resetCap = reset ? reset.charAt(0).toUpperCase() + reset.slice(1) : null;
  // The left of the usage line names what the meter belongs to: the picked agent on a route (its
  // providers are the line's `tip`), otherwise the provider the running turn is on.
  const effective = model.via ?? model.provider;
  const providerName = parts
    ? (tip || model.short)
    : (linkedProviders(cfg, additionalProviders).find((p) => p.id === effective)?.name ?? (effective === 'home' || effective === 'router' ? model.short : effective));
  const detail = resetCap ?? (tip && tip !== providerName ? tip : null);
  const sub = detail ? `${providerName} · ${detail}` : providerName;
  const pct = Math.round(Math.max(0, Math.min(1, frac)) * 100);
  const season = useView('usage').info?.season;
  return (
    <Popover align={placement === 'in-side' ? 'start' : 'end'} side={placement === 'in-side' ? 'top' : 'auto'} width={264} className={`account-popover${placement === 'in-side' ? ' in-side' : ''}`} anchorClassName={placement === 'in-side' ? 'account-anchor' : ''} trigger={(open, toggle) => (
      <button type="button" className={`account-btn ${placement} ${open ? 'open' : ''}`} title={name} aria-label={t('AccountMenu.aria_label')} aria-expanded={open} onClick={toggle}>
        <span className="avatar">{name.charAt(0).toUpperCase()}</span>
      </button>
    )}>
      {(close) => (
        <div className="account-menu">
          <button type="button" className="account-head" onClick={() => { close(); ui.set({ usageOpen: true }); }} title={t('AccountMenu.used_tip', { tip: sub, pct })}>
            {placement !== 'in-side' && (
              <div className="account-title">
                <span className="grow ellipsis">{name}</span>
                {tier && <span className="account-badge">{tierName(tier, t)}</span>}
              </div>
            )}
            {parts ? <PartsBar parts={parts} /> : <div className="quota-bar"><span className={low ? 'low' : ''} style={{ width: `${pct}%` }} /></div>}
            <div className="account-sub">
              <span className="grow ellipsis">{sub}</span>
              <span className={low ? 'usage-low' : 'account-pct'}>{t('AccountMenu.used_pct', { pct })}</span>
            </div>
          </button>
          <hr />
          {cfg.hasKey && (
            <button type="button" className="menu-item" onClick={() => { close(); ui.set({ seasonOpen: true }); }}>
              <Icon name="star" />
              <span className="grow ellipsis">{t('AccountMenu.scout_season')}</span>
              {season && <span className={`tiny ${season.claimable ? 'green' : 'dim'}`}>{season.claimable ? t('AccountMenu.to_claim', { n: season.claimable }) : season.season ? t('AccountMenu.tier', { n: season.season.tier }) : t('AccountMenu.points', { n: season.total })}</span>}
            </button>
          )}
          <MenuItem icon="gear" onClick={() => { close(); ui.set({ settings: 'appearance' }); }}>{t('AccountMenu.settings')}</MenuItem>
          <MenuItem icon="download" onClick={() => { close(); ui.set({ settings: 'updates' }); act('checkUpdates'); }}>{t('AccountMenu.check_updates')}</MenuItem>
          <hr />
          <MenuItem icon="user" onClick={() => { close(); openExternal(`${cfg.baseUrl.replace(SLASH_V1, '')}/account`); }}>{t('AccountMenu.account')}</MenuItem>
        </div>
      )}
    </Popover>
  );
}
