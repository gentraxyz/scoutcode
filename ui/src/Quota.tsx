import { useEffect, useState } from 'react';
import { act, fixed, num, openExternal, shortDate, usd, type Model, type ModelRef, type QuotaMeter, type QuotaSnapshot, type View } from './api';
import { core, ui, useCore, useView } from './store';
import { Icon, Popover } from './widgets';
import { t, useTranslation, type TranslationKey } from './i18n';

/** How each provider tells Scout its limits: Scout can ask, it says so in its answers, or it doesn't say. */
const HOW: Record<string, 'asks' | 'answers' | 'never'> = {
  scoutcode: 'asks', openrouter: 'asks', claude: 'asks', codex: 'asks', grok: 'asks',
  devin: 'asks', muse: 'asks', copilot: 'answers', nvidia: 'answers', kilo: 'answers', hermes: 'answers',
  kiro: 'never', antigravity: 'never', vibe: 'never', codebuddy: 'never', minimax: 'never', opencode: 'never',
};

const TIERS: Record<string, TranslationKey> = {
  guest: 'Quota.tier_no_account',
  desktop: 'Quota.tier_no_account',
  starter: 'Quota.tier_free',
  paying: 'Quota.tier_paying',
};
/** A plan's tier name in the interface language; a tier Scout doesn't know is shown as it comes. */
export const tierName = (tier: string, tr: (key: TranslationKey) => string) => (TIERS[tier] ? tr(TIERS[tier]) : tier);

const amount = (n: number, unit: QuotaMeter['unit']) => (unit === 'USD' ? usd(n) : unit === '%' ? `${Math.round(n)}%` : Math.round(n).toLocaleString());

/** "312 of 400 left", "$7.50 of $10.00 left", "60% left", "Unlimited". */
export function meterText(m: QuotaMeter): string {
  if (m.left === null) return m.note ?? t('Quota.unknown');
  if (m.unit === '%') return t('Quota.left', { n: amount(m.left, '%') });
  return m.limit !== null
    ? t('Quota.of_left', { left: amount(m.left, m.unit), limit: amount(m.limit, m.unit) })
    : t('Quota.left', { n: amount(m.left, m.unit) });
}

/** "resets in 40s", "resets in 3h", "resets Nov 5". */
export function resetText(at: number | null, now: number): string | null {
  if (at === null || !Number.isFinite(at)) return null;
  const s = Math.round((at - now) / 1000);
  if (s <= 0) return t('Quota.reset_now');
  if (s < 90) return t('Quota.resets_in_s', { n: s });
  if (s < 5400) return t('Quota.resets_in_min', { n: Math.round(s / 60) });
  if (s < 86_400) return t('Quota.resets_in_h', { n: Math.round(s / 3600) });
  return t('Quota.resets_on', { date: shortDate(new Date(at).toISOString().slice(0, 10)) });
}

function ago(at: number, now: number): string {
  const s = Math.max(0, Math.round((now - at) / 1000));
  return s < 60 ? t('Quota.just_now') : s < 3600 ? t('Quota.ago_min', { n: Math.round(s / 60) }) : t('Quota.ago_h', { n: Math.round(s / 3600) });
}

/** Ticks every few seconds, so "resets in" and "ago" stay true. */
function useNow(): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(t);
  }, []);
  return now;
}

/** Share left, 0 to 1, or null when there's nothing to compare it with. */
const share = (m: QuotaMeter) => (m.left !== null && m.limit ? Math.max(0, Math.min(1, m.left / m.limit)) : null);

export function MeterRow({ m, now, bar = true }: { m: QuotaMeter; now: number; bar?: boolean }) {
  const f = share(m);
  const reset = resetText(m.resetsAt, now);
  return (
    <div className="quota-meter">
      <div className="row">
        <span className="small grow">{m.label}</span>
        <span className={`small ${f !== null && f < 0.1 ? 'red' : ''}`}>{meterText(m)}</span>
      </div>
      {bar && f !== null && <div className="quota-bar"><span className={f < 0.1 ? 'low' : ''} style={{ width: `${f * 100}%` }} /></div>}
      {(reset || (m.note && m.left !== null)) && <div className="tiny dim">{[reset, m.left !== null ? m.note : null].filter(Boolean).join(' · ')}</div>}
    </div>
  );
}

/** Whether a model costs nothing on the provider it runs on. */
function isFree(models: Model[], provider: string, key: string, id = ''): boolean {
  const m = models.find((x) => x.id === key);
  if (!m) return false;
  if (provider === 'scoutcode') return m.free;
  if (provider === 'openrouter') return id.endsWith(':free') || (m.hosted ? m.openrouterFree : m.free);
  if (provider === 'kilo') return m.kiloFree;
  return false;
}

/** Whether the picked model costs nothing on the provider it runs on. */
function useCurrentFree(): boolean {
  const current = useView('model');
  const models = useCore((s) => s.models);
  return isFree(models, current.provider, current.key, current.id);
}

/** The meter the composer shows for a provider: ScoutCode's daily free requests, otherwise the one closest to running out. */
function headline(s: QuotaSnapshot): QuotaMeter | null {
  const daily = s.meters.find((m) => m.label === 'Free requests today' && m.left !== null);
  if (daily) return daily;
  const counted = s.meters.filter((m) => share(m) !== null);
  return counted.sort((a, b) => share(a)! - share(b)!)[0] ?? null;
}

/** Of several snapshots' headline meters, the one closest to running out. */
const closest = (snapshots: QuotaSnapshot[]): QuotaMeter | undefined =>
  snapshots.map(headline).filter((m): m is QuotaMeter => !!m).sort((a, b) => share(a)! - share(b)!)[0];

/** While a free model is picked: its limits, with the one closest to running out, for the composer's usage ring. */
export function useFreeLimit(): { top: QuotaMeter; snapshots: QuotaSnapshot[] } | null {
  const current = useView('model');
  const quotas = useView('quotas');
  const free = useCurrentFree();
  if (!free) return null;
  const mine = quotas.filter((s) => s.provider === current.provider);
  const top = closest(mine);
  return top ? { top, snapshots: mine } : null;
}

/** The free model's limits, with every provider's limits a click away. Opened from the composer's usage ring. */
export function FreeLimits({ snapshots, close }: { snapshots: QuotaSnapshot[]; close: () => void }) {
  const { t } = useTranslation();
  const now = useNow();
  const tier = snapshots[0]?.tier;
  return (
    <div className="stack">
      <b className="strong">{t('Quota.limits')}{tier ? ` · ${tierName(tier, t)}` : ''}</b>
      {snapshots.map((s) => (
        <div key={s.account ?? ''} className="stack">
          {s.account && <div className="tiny muted">{s.account}</div>}
          {s.meters.map((m) => <MeterRow key={m.label} m={m} now={now} bar={false} />)}
        </div>
      ))}
      <button type="button" className="link small quota-all" onClick={() => { close(); ui.set({ usageOpen: true }); }}>{t('Quota.every_provider')}</button>
    </div>
  );
}

const isoMs = (iso: string | null | undefined) => (iso ? Date.parse(iso) : null);

/** The desktop credit a paid ScoutCode model is paid from (its 5-hour window and week), or null for unlimited accounts. */
function useDesktopCredit(tier: string | null): QuotaSnapshot | null {
  const { t } = useTranslation();
  const info = useView('usage').info;
  if (!info?.cli) return null;
  const meters: QuotaMeter[] = [{ label: t('Settings.desktop_credit_week_label'), left: info.cli.left, limit: info.cli.limit, unit: 'USD', resetsAt: isoMs(info.cliResetsAt), note: null }];
  if (info.cliWindow) meters.unshift({ label: t('Settings.five_hour_window'), left: info.cliWindow.left, limit: info.cliWindow.limit, unit: 'USD', resetsAt: isoMs(info.cliWindow.resetsAt), note: null });
  return { provider: 'scoutcode', account: null, tier, meters, at: Date.now() };
}

/** The picked provider's plan limit closest to running out, with every meter it has, or null when it hasn't said any.
 *  Scout asks a provider that can say as soon as it's picked, before any chat. */
export function usePlanLimit(): { top: QuotaMeter; snapshots: QuotaSnapshot[] } | null {
  const { provider } = useView('model');
  const quotas = useView('quotas');
  const free = useCurrentFree();
  const said = quotas.filter((s) => s.provider === provider);
  const credit = useDesktopCredit(said[0]?.tier ?? null);
  // Free requests don't pay for a paid ScoutCode model, so showing them would say "5,000 of 5,000 left" while it's refused.
  const mine = provider === 'scoutcode' && !free && credit ? [credit] : said;
  const known = said.length > 0;
  useEffect(() => {
    if (HOW[provider] === 'asks' && !known) act('quotaRefresh');
  }, [provider, known]);
  const top = closest(mine);
  return top ? { top, snapshots: mine } : null;
}

/** Share of a meter used, 0 to 1. */
export const usedShare = (m: QuotaMeter) => 1 - (share(m) ?? 1);

/** One colour per provider of a route, by its place in it. Red is left out: it means nearly out. */
const ROUTE_COLORS = ['var(--usage)', 'var(--accent)', 'var(--green)', '#b48cf2', '#3cc8c8', '#f078b4'];

/** One provider of a custom agent or Home model: the limit of its closest to running out (`top`, null when it has
 *  said none Scout can count), how much of that is used, and `other`, what it said instead. */
export type RoutePart = { provider: string; name: string; color: string; top: QuotaMeter | null; used: number; other: string | null; asked: boolean };

/** While a custom agent or a Home model is picked: the providers it runs on, in its order, each with its own limit. */
export function useRouteUsage(): RoutePart[] | null {
  const current = useView('model');
  const cfg = useView('cfg');
  const home = useView('home') ?? [];
  const quotas = useView('quotas');
  const models = useCore((s) => s.models);
  const { additionalProviders } = useCore((s) => s.statics);
  const credit = useDesktopCredit(null);
  const routers = cfg.agentRouters ?? [];
  const steps: ModelRef[] = current.provider === 'router'
    ? (routers.find((r) => r.id === current.key) ?? routers[0])?.steps ?? []
    : current.provider === 'home' ? home.find((h) => h.id === current.key)?.steps ?? [] : [];
  const providers = [...new Set(steps.map((s) => s.provider))];
  const asking = providers.filter((p) => HOW[p] === 'asks' && !quotas.some((s) => s.provider === p)).join(' ');
  useEffect(() => {
    if (asking) act('quotaRefresh');
  }, [asking]);
  if (!providers.length) return null;
  const names = linkedProviders(cfg, additionalProviders);
  return providers.map((provider, i) => {
    const said = quotas.filter((s) => s.provider === provider);
    // A paid ScoutCode model is paid from the desktop credit, not the free requests.
    const paid = provider === 'scoutcode' && credit && steps.some((s) => s.provider === provider && !isFree(models, provider, s.key));
    const top = closest(paid ? [credit] : said) ?? null;
    const first = said[0]?.meters[0];
    return {
      provider,
      name: names.find((p) => p.id === provider)?.name ?? provider,
      color: ROUTE_COLORS[i % ROUTE_COLORS.length],
      top,
      used: top ? usedShare(top) : 0,
      other: !top && first ? meterText(first) : null,
      asked: said.length > 0,
    };
  });
}

/** A route's providers on one bar: each fills its equal share of the bar as its own limit is used. */
const routeBar = (parts: RoutePart[]) => parts.map((p) => ({ id: p.provider, color: p.color, frac: p.used / parts.length }));

/** One bar with a colour per provider. */
export function PartsBar({ parts }: { parts: { id: string; color: string; frac: number }[] }) {
  return (
    <div className="quota-bar parts">
      {parts.filter((p) => p.frac > 0).map((p) => <span key={p.id} style={{ width: `${p.frac * 100}%`, background: p.color }} />)}
    </div>
  );
}

/** A custom agent's or Home model's providers: each provider's colour and what it has left. */
export function RouteLimits({ parts }: { parts: RoutePart[] }) {
  const { t } = useTranslation();
  const now = useNow();
  return (
    <div className="stack">
      {parts.map((p) => {
        const how = HOW[p.provider] ?? 'answers';
        const quiet = how === 'never' ? t('Quota.never_tells', { name: p.name }) : how === 'asks' && !p.asked ? t('Quota.asking') : t('Quota.shows_after', { name: p.name });
        return (
          <div key={p.provider} className="quota-meter">
            <div className="row">
              <span className="quota-dot" style={{ background: p.color }} />
              <span className="small grow ellipsis">{p.name}</span>
              {p.top && <span className={`small ${p.used >= 0.9 ? 'red' : ''}`}>{meterText(p.top)}</span>}
            </div>
            <div className="tiny dim">{p.top ? [p.top.label, resetText(p.top.resetsAt, now)].filter(Boolean).join(' · ') : p.other ?? quiet}</div>
          </div>
        );
      })}
    </div>
  );
}

/** How much is used, 0 to 1, as the composer's ring and the rail's gauge show it: on a plan with limits (Claude, Codex,
 *  Grok), the window closest to running out; otherwise the share of the funds this session has spent. `low` is a plan
 *  at 90% or more. `tip` says it in words. On a custom agent or Home model, `parts` is the bar with a colour per provider. */
export function useUsageShare(): { frac: number; low: boolean; tip: string; resetsAt?: number | null; tier?: string | null; parts?: { id: string; color: string; frac: number }[] } {
  const plan = usePlanLimit();
  const route = useRouteUsage();
  const { totals } = useView('totals');
  const b = typeof totals.balance === 'number' && Number.isFinite(totals.balance) ? totals.balance : undefined;
  if (route) {
    const parts = routeBar(route);
    return { frac: parts.reduce((n, p) => n + p.frac, 0), low: route.every((p) => p.used >= 0.9), tip: route.map((p) => p.name).join(', '), parts };
  }
  if (plan) {
    const frac = usedShare(plan.top);
    return { frac, low: frac >= 0.9, tip: `${plan.top.label}: ${meterText(plan.top)}`, resetsAt: plan.top.resetsAt, tier: plan.snapshots[0]?.tier };
  }
  const frac = b !== undefined && b >= 0 && totals.cost + b > 0 ? Math.min(1, totals.cost / (totals.cost + b)) : 0;
  return { frac, low: false, tip: b !== undefined && b >= 0 ? t('Quota.left', { n: usd(b) }) : '' };
}

/** Every meter of a provider's snapshots, for a popover. */
export function PlanLimits({ snapshots }: { snapshots: QuotaSnapshot[] }) {
  const { t } = useTranslation();
  const now = useNow();
  const tier = snapshots[0]?.tier;
  return (
    <div className="stack">
      <b className="strong">{t('Quota.plan_limits')}{tier ? ` · ${tierName(tier, t)}` : ''}</b>
      {snapshots.map((s) => (
        <div key={s.account ?? ''} className="stack">
          {s.account && <div className="tiny muted">{s.account}</div>}
          {s.meters.map((m) => <MeterRow key={m.label} m={m} now={now} bar={false} />)}
        </div>
      ))}
    </div>
  );
}

/** The usage ring at the foot of the sidebar, next to the account menu: plan or free-model limits, the balance and this chat's totals. */
export function UsageRing() {
  const { t } = useTranslation();
  const { totals, context } = useView('totals');
  const cfg = useView('cfg');
  const { autoCompactTokens } = cfg;
  const { provider, short } = useView('model');
  const account = useView('usage').info;
  // A custom agent or a Home model: one arc per provider it runs on.
  const route = useRouteUsage();
  const { additionalProviders } = useCore((s) => s.statics);
  const started = useCore((s) => s.items.length > 0);
  // A plan with limits (Claude, Codex, Grok): how much of the window closest to running out is used. Otherwise the
  // share of the funds this session has spent, grey until the server reports a balance.
  const plan = usePlanLimit();
  // A free model's limits (ScoutCode's daily requests, and so on) show here too: the ring turns yellow once less than a tenth is left.
  const free = useFreeLimit();
  // Before this chat's first answer says it, ScoutCode's balance is the account's.
  const said = typeof totals.balance === 'number' && Number.isFinite(totals.balance) ? totals.balance : undefined;
  const b = said ?? (provider === 'scoutcode' && account && Number.isFinite(account.balance) ? account.balance : undefined);
  const name = route ? short : linkedProviders(cfg, additionalProviders).find((p) => p.id === provider)?.name ?? provider;
  const how = HOW[provider] ?? 'answers';
  const cost = num(totals.cost);
  const ctx = num(context);
  const frac = plan ? usedShare(plan.top) : free ? usedShare(free.top) : b !== undefined && b >= 0 && cost + b > 0 ? Math.min(1, cost / (cost + b)) : 0;
  const low = plan !== null && frac >= 0.9;
  const warn = !plan && free !== null && frac >= 0.9;
  const c = 2 * Math.PI * 6;
  let turned = 0;
  const arcs = (route ?? []).map((p) => {
    const arc = { id: p.provider, color: p.color, len: (p.used / route!.length) * c, at: turned };
    turned += arc.len;
    return arc;
  });
  const routePct = Math.round((turned / c) * 100);
  const limit = Math.max(1, autoCompactTokens);
  const rows: [string, string][] = [
    [t('Composer.row_cost'), `$${fixed(cost, 4)}`], [t('Composer.row_requests'), String(num(totals.requests))], [t('Composer.row_prompt_tokens'), t('Composer.prompt_tokens_value', { n: num(totals.promptTokens), cached: num(totals.cachedTokens) })],
    [t('Composer.row_completion_tokens'), String(num(totals.completionTokens))], [t('Composer.row_context'), t('Composer.context_value', { k: fixed(ctx / 1000, 1), pct: fixed(Math.min(100, (ctx / limit) * 100), 0) })],
  ];
  return (
    <Popover align="start" side="top" width={300} trigger={(open, toggle) => (
      <button type="button" className={`usage-ring ${warn && !route ? 'warn' : ''} ${open ? 'open' : ''}`} title={route ? `${short}: ${t('AccountMenu.used_pct', { pct: routePct })}` : plan ? `${plan.top.label}: ${meterText(plan.top)}` : free ? `${free.top.label}: ${meterText(free.top)}` : t('Composer.usage_session')} aria-label={t('Composer.usage')} onClick={() => { if (route || plan || free || how === 'asks') act('quotaRefresh'); toggle(); }}>
        <svg width={18} height={18} viewBox="0 0 16 16">
          <circle cx={8} cy={8} r={6} fill="none" strokeWidth={2.5} className="ring-track" />
          {arcs.filter((a) => a.len > 0).map((a) => <circle key={a.id} cx={8} cy={8} r={6} fill="none" strokeWidth={2.5} className="ring-fill" style={{ stroke: a.color }} strokeDasharray={`${a.len} ${c}`} strokeDashoffset={-a.at} transform="rotate(-90 8 8)" />)}
          {!route && frac > 0 && <circle cx={8} cy={8} r={6} fill="none" strokeWidth={2.5} className={`ring-fill ${low ? 'low' : warn ? 'warn' : ''}`} strokeDasharray={`${frac * c} ${c}`} transform="rotate(-90 8 8)" />}
        </svg>
      </button>
    )}>
      {(close) => (
        <div className="stack pad">
          <div className="tiny muted">{name}</div>
          {route && <RouteLimits parts={route} />}
          {!route && plan && <PlanLimits snapshots={plan.snapshots} />}
          {!route && !plan && free && <FreeLimits snapshots={free.snapshots} close={close} />}
          {!route && !plan && !free && b === undefined && (
            <div className="small dim">{how === 'never' ? t('Quota.never_tells', { name }) : how === 'asks' ? t('Quota.asking') : t('Quota.shows_after', { name })}</div>
          )}
          {b !== undefined && <div className="stat-row wide-key"><span className="small dim">{t('Composer.balance')}</span><span className="small">{usd(b)}</span></div>}
          {started && <b className="strong">{t('Composer.usage_session')}</b>}
          {started && rows.map(([k, v]) => <div key={k} className="stat-row wide-key"><span className="small dim">{k}</span><span className="small">{v}</span></div>)}
        </div>
      )}
    </Popover>
  );
}

type Linked = { id: string; name: string };

/** The providers this app is set up with, in the order Settings > Providers lists them. */
export function linkedProviders(cfg: View['cfg'], additional: { id: string; name: string }[]): Linked[] {
  const all: [string, string, boolean][] = [
    ['scoutcode', 'ScoutCode', cfg.hasKey || cfg.guest],
    ['claude', 'Claude Code', cfg.claude],
    ['codex', 'Codex', cfg.codex],
    ['copilot', 'GitHub Copilot', cfg.copilot],
    ['openrouter', 'OpenRouter', cfg.openrouterKeys.length > 0],
    ['nvidia', 'NVIDIA NIM', !!cfg.nvidiaKey],
    ['opencode', 'OpenCode', cfg.opencode],
    ['kilo', 'Kilo Code', cfg.kilo],
    ['devin', 'Devin', cfg.devin],
    ['kiro', 'Kiro', cfg.kiro],
    ['antigravity', 'Antigravity', cfg.antigravity],
    ['vibe', 'Mistral Vibe', cfg.vibe],
    ['codebuddy', 'CodeBuddy', cfg.codebuddy],
    ['minimax', 'MiniMax Code', cfg.minimax],
    ['muse', 'Muse Code', cfg.muse],
    ['grok', 'Grok Build', cfg.grokSignedIn || !!cfg.grokKey],
    ['hermes', 'Hermes', cfg.hermesSignedIn || !!cfg.hermesKey],
  ];
  const own = all.filter(([, , on]) => on).map(([id, name]) => ({ id, name }));
  return [...own, ...cfg.additional.map((a) => ({ id: a.id, name: additional.find((x) => x.id === a.id)?.name ?? a.id }))];
}

/** A limit Scout can count, keyed the same way each time it's heard. */
type Tracked = { key: string; provider: string; m: QuotaMeter; at: number };

function trackedLimits(view: View, now: number): Tracked[] {
  const out: Tracked[] = [];
  for (const s of view.quotas) {
    for (const m of s.meters) if (share(m) !== null) out.push({ key: `${s.provider}|${s.account ?? ''}|${m.label}`, provider: s.provider, m, at: s.at });
  }
  const info = view.usage.info;
  if (info?.cliWindow) out.push({ key: 'scoutcode|credit|window', provider: 'scoutcode', at: now, m: { label: t('Settings.five_hour_window'), left: info.cliWindow.left, limit: info.cliWindow.limit, unit: 'USD', resetsAt: isoMs(info.cliWindow.resetsAt), note: null } });
  if (info?.cli) out.push({ key: 'scoutcode|credit|week', provider: 'scoutcode', at: now, m: { label: t('Settings.desktop_credit_week_label'), left: info.cli.left, limit: info.cli.limit, unit: 'USD', resetsAt: isoMs(info.cliResetsAt), note: null } });
  return out.filter((x) => share(x.m) !== null);
}

/** Each limit as first heard this session (since Scout started, or since its window reset): where the forecast's pace starts. */
const firstSeen = new Map<string, { used: number; at: number; resetsAt: number | null }>();
let heard: [View['quotas'] | null, View['usage'] | null] = [null, null];
core.subscribe(() => {
  const view = core.get()?.view;
  if (!view || (view.quotas === heard[0] && view.usage === heard[1])) return;
  heard = [view.quotas, view.usage];
  for (const x of trackedLimits(view, Date.now())) {
    const used = usedShare(x.m);
    const was = firstSeen.get(x.key);
    // A window that reset (a new reset time, or less used than before) starts the pace again.
    const reset = was && (used < was.used - 0.001 || (x.m.resetsAt !== null && was.resetsAt !== null && Math.abs(x.m.resetsAt - was.resetsAt) > 600_000));
    if (!was || reset) firstSeen.set(x.key, { used, at: x.at, resetsAt: x.m.resetsAt });
  }
});

/** "40 min", "6h", "3 days". */
function duration(ms: number): string {
  const min = Math.max(1, Math.round(ms / 60_000));
  if (min < 60) return t('Quota.dur_min', { n: min });
  if (min < 48 * 60) return t('Quota.dur_h', { n: Math.round(min / 60) });
  return t('Quota.dur_d', { n: Math.round(min / 1440) });
}

/** Settings > Usage: how long each limit used this session lasts at this session's pace. */
export function SessionForecast() {
  const { t } = useTranslation();
  const view = useCore((s) => s.view);
  const { additionalProviders } = useCore((s) => s.statics);
  const now = useNow();
  const names = linkedProviders(view.cfg, additionalProviders);
  const rows = trackedLimits(view, now).flatMap((x) => {
    const first = firstSeen.get(x.key);
    const used = usedShare(x.m);
    const spent = first ? used - first.used : 0;
    if (!first || spent <= 0) return [];
    const pace = spent / Math.max(60_000, now - first.at);
    const lasts = used >= 1 ? 0 : (1 - used) / pace;
    const out = used >= 1 || x.m.resetsAt === null || now + lasts < x.m.resetsAt;
    const text = used >= 1 ? t('Quota.forecast_used_up') : out ? t('Quota.forecast_out', { time: duration(lasts) }) : t('Quota.forecast_lasts');
    return [{ x, spent, out, text, name: names.find((p) => p.id === x.provider)?.name ?? x.provider }];
  });
  return (
    <div className="stack quota-providers">
      <b className="strong">{t('Quota.forecast')}</b>
      {rows.length === 0 && <div className="tiny dim">{t('Quota.forecast_none')}</div>}
      {rows.map(({ x, spent, out, text, name }) => (
        <div key={x.key} className="quota-meter">
          <div className="row">
            <span className="small grow ellipsis">{name} · {x.m.label}</span>
            <span className="small">{t('Quota.forecast_spent', { pct: Math.max(1, Math.round(spent * 100)) })}</span>
          </div>
          <div className={`tiny ${out ? 'red' : 'dim'}`}>{[text, resetText(x.m.resetsAt, now)].filter(Boolean).join(' · ')}</div>
        </div>
      ))}
    </div>
  );
}

/** Settings > Usage: what each provider has said about its limits. */
export function ProviderQuotas() {
  const { t } = useTranslation();
  const cfg = useView('cfg');
  const quotas = useView('quotas');
  const { plans, additionalProviders } = useCore((s) => s.statics);
  const now = useNow();
  useEffect(() => act('quotaRefresh'), []);
  const providers = linkedProviders(cfg, additionalProviders);
  if (!providers.length) return null;
  return (
    <div className="stack quota-providers">
      <div className="row">
        <b className="strong grow">{t('Quota.limits_by_provider')}</b>
        <button type="button" className="button" onClick={() => act('quotaRefresh')}><Icon name="refresh" size={13} />{t('Quota.refresh')}</button>
      </div>
      <div className="tiny dim">{t('Quota.what_each_told')}</div>
      {providers.map((p) => {
        const mine = quotas.filter((s) => s.provider === p.id);
        const how = HOW[p.id] ?? 'answers';
        const plan = (plans as Record<string, string | undefined>)[p.id];
        return (
          <div key={p.id} className="quota-provider stack">
            <div className="row">
              <span className="strong grow">{p.name}</span>
              {mine[0]?.tier && <span className="tiny muted">{tierName(mine[0].tier, t)}</span>}
              {mine.length > 0 && <span className="tiny dim">{ago(Math.max(...mine.map((s) => s.at)), now)}</span>}
            </div>
            {mine.map((s) => (
              <div key={s.account ?? ''} className="stack">
                {s.account && <div className="tiny muted">{s.account}</div>}
                {s.meters.map((m) => <MeterRow key={m.label} m={m} now={now} />)}
              </div>
            ))}
            {mine.length === 0 && (
              <div className="small dim">
                {how === 'never'
                  ? t('Quota.never_tells', { name: p.name })
                  : how === 'asks'
                    ? t('Quota.asking')
                    : t('Quota.shows_after', { name: p.name })}
                {plan && <> <button type="button" className="link small" onClick={() => openExternal(plan)}>{t('Quota.see_plan')}</button></>}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
