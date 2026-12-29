import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent } from 'react';
import { accountLabel, act, invoke, tokens, type AgentRouteStep, type AgentRouter, type HomeModel, type Model, type ModelRef } from './api';
import { AdditionalEntry, KeyNote, statusLabel, AGENT_ONLY_NOTE, CUSTOM_NEW, CUSTOM_NOTE, CustomProviderForm, BrowserEntry, FREEBUFF_NOTE, GrokEntry, GUEST_NOTE, GuestEntry, HERMES_WARNING, HermesKeyEntry, KeyField, logo, NvidiaEntry, OPENCODE_WARNING, providerStatus, SetupSquares, SignInEntry } from './Accounts';
import { ChatbotPage, CHATBOT_ONLY_PAGES, isBotPage } from './Chatbots';
import { openCli } from './DockTabs';
import { setHideFreebuffAds, useHideFreebuffAds } from './FreebuffAds';
import { setFreebuffUi, useFreebuffUi } from './FreebuffUi';
import { LocalSetup } from './Local';
import { homeIcon, makerLogo, makerOf, MAKERS, NO_ICON, suggestIcons, type Maker } from './makers';
import { createPortal } from 'react-dom';
import { allTabs, isApiTab, isTab, setRail, TABS, tabName, useRail, type ApiTab, type Tab } from './rail';
import { SortableRail } from './SortableRail';
import { core, ui, useCore, useView } from './store';
import { Icon, IconButton, Link, Popover, Select, Switch } from './widgets';
import scoutLogo from '../../assets/icon.png';
import { t, useTranslation, type TranslationKey } from './i18n';
import { ErrorText } from './Offline';

/** One row per model and place it runs. A model both serve is listed under each, under the id that provider knows it by. */
type ModelRow = { key: string; provider: string; name: string; star: string; model: Model };

export function allRows(models: Model[]): ModelRow[] {
  const rows: ModelRow[] = [];
  const add = (provider: (m: Model) => string | null, star: (m: Model) => string | null) => {
    for (const m of models) {
      const p = provider(m);
      const s = star(m);
      if (p && s) rows.push({ key: m.id, provider: p, name: m.label, star: s, model: m });
    }
  };
  add((m) => (m.hosted ? 'scoutcode' : null), (m) => m.id);
  add((m) => (m.claudeId ? 'claude' : null), (m) => m.id);
  add((m) => (m.codexId ? 'codex' : null), (m) => m.id);
  add((m) => (m.openrouterId ? 'openrouter' : null), (m) => m.openrouterId);
  add((m) => (m.nvidiaId ? 'nvidia' : null), (m) => m.nvidiaId);
  add((m) => (m.opencodeId ? 'opencode' : null), (m) => m.id);
  add((m) => (m.kiloId ? 'kilo' : null), (m) => m.kiloId);
  add((m) => (m.copilotId ? 'copilot' : null), (m) => m.id);
  add((m) => (m.devinId ? 'devin' : null), (m) => m.id);
  add((m) => (m.kiroId ? 'kiro' : null), (m) => m.id);
  add((m) => (m.antigravityId ? 'antigravity' : null), (m) => m.id);
  add((m) => (m.vibeId ? 'vibe' : null), (m) => m.id);
  add((m) => (m.codebuddyId ? 'codebuddy' : null), (m) => m.id);
  add((m) => (m.minimaxId ? 'minimax' : null), (m) => m.id);
  add((m) => (m.museId ? 'muse' : null), (m) => m.id);
  add((m) => (m.grokId ? 'grok' : null), (m) => m.id);
  add((m) => (m.hermesId ? 'hermes' : null), (m) => m.id);
  add((m) => (m.id.startsWith('local/') ? 'local' : null), (m) => m.id);
  add((m) => m.additional?.[0] ?? null, (m) => m.id);
  return rows;
}

/**
 * Whether a row's own provider charges nothing. A model ScoutCode serves can be free there and paid on OpenRouter, or
 * the other way round, so OpenRouter's row only looks at OpenRouter. NIM's list has no prices.
 */
function rowFree(r: ModelRow): boolean {
  const m = r.model;
  if (r.provider === 'kilo') return m.kiloFree;
  if (r.provider === 'nvidia') return false;
  if (r.provider === 'openrouter') return r.star.endsWith(':free') || (m.hosted ? m.openrouterFree : m.free);
  return m.free;
}

/** Rough USD for a typical coding request (10k tokens in, 1k out), the scale the price tiers use, so lists can go cheapest first. */
const TIER_USD = [0, 0.005, 0.03, 0.1, 0.5];

export function price(r: ModelRow): number {
  const m = r.model;
  if (r.key === 'auto') return -1;
  // NIM's list has no prices, like the row shows.
  if (r.provider === 'nvidia') return Infinity;
  if (r.provider === 'kilo') return m.kiloFree ? 0 : m.kiloTier ? TIER_USD[m.kiloTier] : Infinity;
  // A ScoutCode model's own price says nothing about what OpenRouter charges for it: only its OpenRouter tier does.
  const viaOpenrouter = r.provider === 'openrouter' && m.hosted;
  if (!viaOpenrouter) {
    const cost = m.cost ?? '';
    if (m.free || /^free$/i.test(cost)) return 0;
    const perRequest = /\$([\d.]+) \/ request/.exec(cost);
    const tokens = /\$([\d.]+) in · \$([\d.]+) out/.exec(cost);
    if (perRequest || tokens) return (perRequest ? Number(perRequest[1]) : 0) + (tokens ? (Number(tokens[1]) * 10_000 + Number(tokens[2]) * 1_000) / 1e6 : 0);
  } else if (rowFree(r)) return 0;
  const tier = viaOpenrouter ? m.openrouterTier : m.tier;
  // Unknown prices go last.
  return tier ? TIER_USD[tier] : Infinity;
}

/**
 * The Intelligence Index: how capable a model is for coding, from 1 (light) to 3 (frontier). An admin can set it on the
 * server (Desktop models page); otherwise it is read from the name so it
 * works for every provider's list. Small and cheap variants ("mini", "flash-lite", 8B…) are light; the newest flagship
 * families are frontier; the rest sit in between. Auto picks a model per request, so it has none.
 */
export function intelligence(m: Model): 1 | 2 | 3 | null {
  if (m.id === 'auto') return null;
  // An admin's setting on the server wins over the guess.
  if (m.intelligence === 1 || m.intelligence === 2 || m.intelligence === 3) return m.intelligence;
  const n = `${m.id} ${m.label}`.toLowerCase().replace(/[_\s]+/g, '-');
  if (/(^|[-/:])(mini|nano|lite|tiny|small)(?![a-z])|flash-lite|haiku-?3|gemma|phi-?\d|ministral|(^|[^\d.])(0\.\d|1|1\.5|2|3|4|7|8|9|12|14)b\b|\be[24]b\b/.test(n)) return 1;
  if (/opus|fable|sonnet-?(4[.-]5|4[.-]6|5)|gpt-?5|\bo3\b|\bo4\b|gemini-?(2\.5|3)[\w.-]*pro|grok-?[45](?![\w.-]*fast)|deepseek[\w.-]*(r1|v3\.[12]|v4)|kimi-?k2|qwen-?3[\w.-]*(max|coder|235b|480b)|glm-?(4\.[5-9]|5)|minimax-?m2|gpt-?oss-?120b|codex/.test(n)) return 3;
  return 2;
}

const INTEL_NAMES: TranslationKey[] = ['' as TranslationKey, 'ModelMenu.intel_light', 'ModelMenu.intel_capable', 'ModelMenu.intel_frontier'];

/** Three bars, filled up to the model's Intelligence Index: more bars, smarter model. */
export function IntelBars({ level }: { level: 1 | 2 | 3 | null }) {
  const { t } = useTranslation();
  if (!level) return null;
  const tip = t('ModelMenu.intel_tip', { name: t(INTEL_NAMES[level]), n: level });
  return (
    <span className="intel" title={tip} aria-label={tip} role="img">
      {[1, 2, 3].map((i) => <span key={i} className={`intel-bar ${i <= level ? 'on' : ''}`} style={{ height: 4 + i * 3 }} />)}
    </span>
  );
}

/** How the model list is ordered, picked in the menu and kept for next time. Starred models always come first. */
const SORTS = [
  ['cheap', 'ModelMenu.sort_cheap' as TranslationKey],
  ['pricey', 'ModelMenu.sort_pricey' as TranslationKey],
  ['name', 'ModelMenu.sort_name' as TranslationKey],
  ['smart', 'ModelMenu.sort_smart' as TranslationKey],
  ['context', 'ModelMenu.sort_context' as TranslationKey],
] as const;
type Sort = (typeof SORTS)[number][0];
const SORT_KEY = 'scout.modelSort';
const FREE_KEY = 'scout.modelFreeOnly';
/** Set once the menu has shown its tip, the first time it opened. */
const TIP_KEY = 'scout.modelMenuTipSeen3';

function savedSort(): Sort {
  const s = localStorage.getItem(SORT_KEY);
  return SORTS.some(([id]) => id === s) ? (s as Sort) : 'cheap';
}

/** Orders two rows by `sort`. Models with no known price or context stay at the end either way. */
function compare(sort: Sort, a: ModelRow, b: ModelRow): number {
  const last = (x: number, y: number, dir: 1 | -1) => (x === y ? 0 : !Number.isFinite(x) ? 1 : !Number.isFinite(y) ? -1 : (x - y) * dir);
  switch (sort) {
    case 'pricey': return a.key === 'auto' ? -1 : b.key === 'auto' ? 1 : last(price(a), price(b), -1);
    case 'name': return a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });
    case 'context': return last(a.model.context ?? Infinity, b.model.context ?? Infinity, -1);
    case 'smart': return a.key === 'auto' ? -1 : b.key === 'auto' ? 1 : (intelligence(b.model) ?? 0) - (intelligence(a.model) ?? 0) || last(price(a), price(b), 1);
    default: return last(price(a), price(b), 1);
  }
}

/** How often each provider was used (prompts sent and models picked), so search puts the ones used most first. */
const USES_KEY = 'scout.providerUses';

function providerUses(): Record<string, number> {
  try {
    const v = JSON.parse(localStorage.getItem(USES_KEY) ?? '{}');
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

/** Counts one use of a provider: the one the picked model runs on unless told. */
export function noteProviderUse(provider: string = core.get().view.model.provider) {
  if (!provider) return;
  const uses = providerUses();
  uses[provider] = (uses[provider] ?? 0) + 1;
  localStorage.setItem(USES_KEY, JSON.stringify(uses));
}

const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');

/**
 * How well a row matches a search `q` (lower case): 3 its name is the search, 2 its name or a word of it starts with it,
 * 1 its name has it, 0 every word of the search is somewhere in the row (name, id or provider, so "copilot gpt" works),
 * -1 no match. Spaces and punctuation don't count, so "gpt5" finds "GPT-5".
 */
function matchScore(r: ModelRow, q: string): number {
  const name = r.name.toLowerCase();
  const sq = squash(q) || '\0';
  const sn = squash(name);
  if (name === q || sn === sq) return 3;
  if (name.startsWith(q) || sn.startsWith(sq) || name.split(/[\s\-/:_.()]+/).some((w) => w.startsWith(q))) return 2;
  if (name.includes(q) || sn.includes(sq)) return 1;
  const hay = `${name} ${r.key} ${r.star} ${r.provider} ${runsOn(r.provider)}`.toLowerCase();
  const flat = squash(hay);
  return q.split(/\s+/).every((w) => hay.includes(w) || flat.includes(squash(w))) ? 0 : -1;
}

function runsOn(id: string): string {
  const a = core.get().statics.additionalProviders.find((p) => p.id === id);
  return a?.name ?? TABS.find(([t]) => t === id)?.[1] ?? id;
}

/** Provider logos drawn on a coloured square, which can't be shown as a plain mark. */
const SQUARE_LOGOS = ['kilo', 'kiro'];

/** A Home model's icon (makers.ts `homeIcon`), from what admins set and its name and ids. */
const homeMaker = (h: HomeModel) => homeIcon(h.icon, [h.name, ...h.routeModels]);

/** What a custom agent's icon is suggested from: its name and each step's model, by id and name. */
const routerTexts = (r: AgentRouter, models: Model[]) => [r.name, ...r.steps.map((s) => `${s.key} ${models.find((m) => m.id === s.key)?.label ?? ''}`)];
/** A custom agent's icon: the one picked, none once taken off, else the maker its models are most from (Opus, Sonnet and Haiku get Claude's). */
const routerMaker = (r: AgentRouter, models: Model[]) => homeIcon(r.icon, routerTexts(r, models));

/**
 * The logo beside a model's name, in the theme's colour: who made it, or where it runs when that isn't known. Auto
 * picks for you, so it gets a sparkle. `maker` is one already decided (a Home model's icon); null draws none.
 */
export function MakerIcon({ id, name = '', provider, size = 15, maker }: { id: string; name?: string; provider: string; size?: number; maker?: Maker | null }) {
  if (id === 'auto') return <span className="maker-logo"><Icon name="sparkle" size={size} /></span>;
  if (provider === 'router' && !maker) return <span className="maker-logo"><Icon name="route" size={size} /></span>;
  const hit = maker === undefined ? makerOf(`${id} ${name}`) : maker;
  const src = hit ? hit.logo : maker === null ? '' : provider === 'scoutcode' ? makerLogo('scout') : TABS.some(([t]) => t === provider) && !isApiTab(provider) && !SQUARE_LOGOS.includes(provider) ? logo(provider) : '';
  return (
    <span className="maker-logo" title={hit?.name}>
      {src ? <span className="maker-mark" style={{ width: size, height: size, '--mark': `url("${src}")` } as CSSProperties} /> : <Icon name="layers" size={size} />}
    </span>
  );
}

export function RailIcon({ tab, size = 16 }: { tab: Tab; size?: number }) {
  if (tab === 'home') return <Icon name="home" size={size} />;
  if (tab === 'chatbots') return <Icon name="chat" size={size} />;
  const src = logo(tab);
  return <img className="logo" src={src || scoutLogo} width={size} height={size} alt="" draggable={false} />;
}

/** Pages on the rail that aren't a provider you sign in to. */
const NOT_PROVIDERS: Tab[] = ['home', 'chatbots'];
export const isProviderTab = (t: Tab): boolean => !NOT_PROVIDERS.includes(t);

/** Which rail tabs are signed in (or need nothing), and which this user may see at all. */
export function useTabAccess(picking = false) {
  const cfg = useView('cfg');
  const link = useView('link');
  const { additionalProviders } = useCore((s) => s.statics);
  // An API-key provider is linked with its key, or with nothing when it's free; one of the user's own always is.
  const apiLinked = (t: ApiTab) => cfg.additional.some((l) => l.id === t) || additionalProviders.some((a) => a.id === t && a.custom);
  // Home's models and custom agents can't be handed to a picker: they're run here, through several providers.
  // A provider of the user's own that they removed may still be on a saved rail.
  const shownTab = (t: Tab) => (!picking || (t !== 'home' && !CHATBOT_ONLY_PAGES.includes(t))) && (!isApiTab(t) || additionalProviders.some((a) => a.id === t));
  const signedIn = (t: Tab): boolean => isApiTab(t) ? apiLinked(t) : { scoutcode: cfg.hasKey || cfg.guest, openrouter: cfg.openrouterKeys.length > 0, nvidia: cfg.nvidiaKey !== null, opencode: cfg.opencode, copilot: cfg.copilot, devin: cfg.devin, kiro: cfg.kiro, antigravity: cfg.antigravity, vibe: cfg.vibe, codebuddy: cfg.codebuddy, minimax: cfg.minimax, muse: cfg.muse, freebuff: true, codex: cfg.codex, claude: cfg.claude, grok: cfg.grokSignedIn || cfg.grokKey !== null, hermes: cfg.hermesSignedIn || cfg.hermesKey !== null, local: cfg.local.models.length > 0, home: true, kilo: true, chatbots: link.on }[t];
  return { shownTab, signedIn };
}

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

const EFFORT_KEYS: Record<string, TranslationKey> = {
  none: 'ModelMenu.effort_none',
  low: 'ModelMenu.effort_low',
  medium: 'ModelMenu.effort_medium',
  high: 'ModelMenu.effort_high',
  minimal: 'ModelMenu.effort_minimal',
  xhigh: 'ModelMenu.effort_xhigh',
  max: 'ModelMenu.effort_max',
};
/** An effort level's name in the interface language; one Scout doesn't know goes by the name its CLI gave, else capitalised. */
const effortLabel = (e: string, tr: (key: TranslationKey) => string, named = '') => (EFFORT_KEYS[e] ? tr(EFFORT_KEYS[e]) : named || capital(e));

/** The chosen model's effort levels, the one the user's pick comes to there, and its name. `name` is null when the
 *  model takes no effort at all, so there's nothing to show. */
function useEffort() {
  const { t } = useTranslation();
  const levels = useView('effortLevels') ?? [];
  const now = useView('effortNow');
  const level = levels.find((l) => l.value === now);
  const name = !levels.length ? null : now ? effortLabel(now, t, level?.name) : t('ModelMenu.effort_default');
  return { levels, now, name };
}

/** What the details panel is about: the model row, Home model or Agent Router under the pointer, else the one in use. */
type Hover = { row?: ModelRow; router?: AgentRouter; home?: HomeModel };

/** What a row's own provider charges, as tiles: per million tokens, per request, or just its price tier. */
function costTiles(r: ModelRow): [string, string, string][] | null {
  const m = r.model;
  if (r.key === 'auto' || r.provider === 'nvidia') return null;
  if (rowFree(r)) return [[t('ModelMenu.price'), t('ModelMenu.free'), '']];
  const tierOnly = r.provider === 'kilo' ? m.kiloTier : r.provider === 'openrouter' && m.hosted ? m.openrouterTier : undefined;
  if (tierOnly !== undefined) return tierOnly ? [[t('ModelMenu.price'), '$'.repeat(tierOnly), '']] : null;
  const cost = m.cost ?? '';
  const perToken = /\$([\d.]+) in · \$([\d.]+) out/.exec(cost);
  const perRequest = /\$([\d.]+) \/ request/.exec(cost);
  const tiles: [string, string, string][] = [];
  if (perToken) tiles.push([t('ModelMenu.input'), `$${perToken[1]}`, '/ 1M'], [t('ModelMenu.output'), `$${perToken[2]}`, '/ 1M']);
  if (perRequest) tiles.push([t('ModelMenu.request'), `$${perRequest[1]}`, t('ModelMenu.each')]);
  if (tiles.length) return tiles;
  return cost ? [[t('ModelMenu.price'), cost, '']] : m.tier ? [[t('ModelMenu.price'), '$'.repeat(m.tier), '']] : null;
}

/** The reasoning effort, as a slider along the bottom of the menu with a stop for each level the chosen model has (each
 *  provider and model has its own). Left out for a model that takes none. Picking a level is the user's wish for every
 *  model: another runs on the nearest it has (see gui/src/efforts.rs). */
function EffortSlider() {
  const { t } = useTranslation();
  const { levels, now, name } = useEffort();
  if (!name) return null;
  // Left to its own default (a level it doesn't have, such as None on a model that can't turn it off): nothing lit.
  const at = levels.findIndex((l) => l.value === now);
  const last = Math.max(1, levels.length - 1);
  if (levels.length === 1) {
    return (
      <div className="effort-slider">
        <div className="row">
          <span className="small grow">{t('ModelMenu.reasoning_effort')}</span>
          <span className="small strong">{effortLabel(levels[0].value, t, levels[0].name)}</span>
        </div>
      </div>
    );
  }
  return (
    <div className="effort-slider">
      <div className="row">
        <span className="small grow">{t('ModelMenu.reasoning_effort')}</span>
        <span className="small strong">{name}</span>
      </div>
      <div className="effort-track" style={{ '--at': Math.max(0, at) / last } as CSSProperties}>
        {at >= 0 && <span className="effort-fill" />}
        {levels.map((l, i) => (
          <span key={l.value} className={`effort-stop ${at >= 0 && i <= at ? 'on' : ''}`} style={{ '--i': i / last } as CSSProperties} title={effortLabel(l.value, t, l.name)} />
        ))}
        <input
          type="range"
          min={0}
          max={levels.length - 1}
          step={1}
          value={Math.max(0, at)}
          aria-label={t('ModelMenu.reasoning_effort')}
          aria-valuetext={name}
          onChange={(e) => act('setEffort', { effort: levels[Number(e.target.value)].value })}
          // At its default nothing is picked, so a click on the first stop (no change) still picks it.
          onPointerUp={(e) => at < 0 && act('setEffort', { effort: levels[Number(e.currentTarget.value)].value })}
        />
      </div>
    </div>
  );
}

/** The details of the row under the pointer, in a hover card beside the menu: the pin and the model's details are in it. */
function ModelCard({ hover, pinned, picking, onOrder }: { hover: Hover; pinned: boolean; picking: boolean; onOrder?: (id: string) => void }) {
  const { t } = useTranslation();
  const { name: effort } = useEffort();
  const models = useCore((s) => s.models);
  const frame = { className: 'model-info' };
  const effortName = !picking && effort && <span className="chip-effort"> {effort}</span>;
  if (hover.router) {
    return (
      <div {...frame}>
        <div className="ellipsis"><b className="strong">{hover.router.name}</b>{effortName}</div>
        <div className="tiny dim">{routeSummary(hover.router)}</div>
      </div>
    );
  }
  if (hover.home) {
    const h = hover.home;
    const first = h.steps[0] && models.find((x) => x.id === h.steps[0].key);
    const level = first ? intelligence(first) : null;
    return (
      <div {...frame}>
        <div className="ellipsis"><b className="strong">{h.name}</b>{effortName}</div>
        {first?.context ? <div className="tiny dim">{t('ModelMenu.context', { n: tokens(first.context) })}</div> : null}
        {h.description && <div className="small muted">{h.description}</div>}
        {level && (
          <div className="mc-row">
            <span className="small dim">{t('ModelMenu.intel_index')}</span>
            <span className="mc-intel small"><IntelBars level={level} />{t(INTEL_NAMES[level])}</span>
          </div>
        )}
        <hr />
        <div className="tiny dim strong">{t('ModelMenu.home_order')}</div>
        {h.steps.length ? (
          <div className="stack" style={{ gap: 4 }}>
            {h.steps.map((s, i) => (
              <div key={`${s.provider}:${s.key}`} className="row small" style={{ gap: 6 }}>
                <span className="dim mono">{i + 1}.</span>
                {logo(s.provider) && <img className="logo row-logo" src={logo(s.provider)} width={13} height={13} alt="" />}
                <span className="grow ellipsis">{runsOn(s.provider)}</span>
              </div>
            ))}
          </div>
        ) : (
          <div className="small dim">{t('ModelMenu.home_none_on')}</div>
        )}
        {!picking && onOrder && (
          <div><button type="button" className="button compact" onClick={() => onOrder(h.id)}>{t('ModelMenu.home_change_order')}</button></div>
        )}
      </div>
    );
  }
  const r = hover.row!;
  const m = r.model;
  const level = intelligence(m);
  const tiles = costTiles(r);
  const caps: [string, string][] = [];
  if (m.vision) caps.push(['eye', t('ModelMenu.vision_tip')]);
  if (m.tools) caps.push(['hammer', t('ModelMenu.tools_tip')]);
  const on = [m.hosted && 'ScoutCode', m.openrouterId && 'OpenRouter', m.nvidiaId && 'NVIDIA NIM', m.opencodeId && 'OpenCode', m.kiloId && 'Kilo Code', m.hermesId && 'Hermes', m.additional && runsOn(m.additional[0])].filter(Boolean).join(` ${t('ModelMenu.or')} `);
  const stats: [string, string | null | undefined][] = [[t('ModelMenu.runs_on'), on], [t('ModelMenu.providers'), r.provider === 'scoutcode' ? null : m.providers.join(', ')], [t('ModelMenu.tries'), m.routesTo.join(' → ')]];
  return (
    <div {...frame}>
      <div className="mc-head">
        <div className="grow min0">
          <div className="ellipsis"><b className="strong">{r.name}</b>{effortName}</div>
          <div className="tiny dim ellipsis">{[m.context ? t('ModelMenu.context', { n: tokens(m.context) }) : null, runsOn(r.provider)].filter(Boolean).join(' · ')}</div>
        </div>
        <button type="button" className={`mc-pin ${pinned ? 'on' : ''}`} aria-pressed={pinned} title={pinned ? t('ModelMenu.unpin') : t('ModelMenu.pin_tip')} aria-label={pinned ? t('ModelMenu.unpin') : t('ModelMenu.pin_tip')} onClick={() => act('toggleStar', { id: r.star })}>
          <Icon name="pin" size={15} />
        </button>
      </div>
      {m.description && <div className="small muted">{m.description}</div>}
      {caps.length > 0 && (
        <div className="mc-caps">
          {caps.map(([icon, tip]) => <span key={icon} className="mc-cap" data-tip={tip} aria-label={tip} role="img"><Icon name={icon} size={15} /></span>)}
        </div>
      )}
      {level && (
        <div className="mc-row">
          <span className="small dim">{t('ModelMenu.intel_index')}</span>
          <span className="mc-intel small"><IntelBars level={level} />{t(INTEL_NAMES[level])}</span>
        </div>
      )}
      {tiles && (
        <>
          <hr />
          <div className="mc-tiles">
            {tiles.map(([k, v, unit]) => (
              <div key={k} className="mc-tile">
                <div className="tiny dim">{k}</div>
                <div className="ellipsis"><b className="strong">{v}</b>{unit && <span className="tiny dim"> {unit}</span>}</div>
              </div>
            ))}
          </div>
        </>
      )}
      {stats.filter(([, v]) => v).map(([k, v]) => <div key={k} className="stat-row"><span className="small dim">{k}</span><span className="small">{v}</span></div>)}
    </div>
  );
}

/** Which of several saved accounts (or keys) a provider's models run on. Shown once there are two or more. */
function AccountSwitch({ label, options, at, onPick }: { label: string; options: string[]; at: number; onPick: (at: number) => void }) {
  return (
    <label className="row account-switch">
      <span className="tiny dim">{label}</span>
      <Select className="input select compact grow" aria-label={label} value={Math.max(at, 0)} onChange={(e) => onPick(Number(e.target.value))}>
        {options.map((o, i) => <option key={i} value={i}>{o}</option>)}
      </Select>
    </label>
  );
}

/** Whether a provider's models only run inside a custom agent: OpenRouter's. API-key providers list theirs to pick. */
export const isAgentOnly = (provider: string): boolean => provider === 'openrouter';

/** What a linked OpenRouter page shows instead of its models: they go in a custom agent. */
function AgentOnlyNote({ tab, onOpen }: { tab: Tab; onOpen?: () => void }) {
  const { t } = useTranslation();
  const name = tabName(tab);
  return (
    <div className="card-note stack">
      <div className="small"><b className="strong">{t('ModelMenu.use_in_agent', { name })}</b></div>
      <div className="small dim">
        {t('ModelMenu.models_of', { name })} {t('ModelMenu.agent_only_body')} {name} {t('ModelMenu.under')} <b>{t('ModelMenu.add_to_route')}</b>.
      </div>
      {onOpen && <div><button type="button" className="button compact primary" onClick={onOpen}>{t('ModelMenu.open_custom_agents')}</button></div>}
    </div>
  );
}

/** Freebuff's page: Scout runs no models on it, it only opens Freebuff's own terminal app in the panel. */
function FreebuffPage({ close }: { close: () => void }) {
  const { t } = useTranslation();
  const hideAds = useHideFreebuffAds();
  const ownUi = useFreebuffUi();
  return (
    <div className="card-note stack">
      <div className="small dim">{t(FREEBUFF_NOTE)}</div>
      <button type="button" className="button primary wide" onClick={() => { close(); openCli('freebuff'); }}>
        <Icon name="terminal" size={14} />{t('Accounts.open_freebuff')}
      </button>
      <div className="row">
        <div className="grow min0">
          <div className="small strong">{t('Accounts.hide_cli_ads')}</div>
          <div className="tiny dim">{t('Accounts.hide_cli_ads_sub')}</div>
        </div>
        <Switch label={t('Accounts.hide_cli_ads')} on={hideAds} onChange={setHideFreebuffAds} />
      </div>
      <div className="row">
        <div className="grow min0">
          <div className="small strong">{t('Accounts.freebuff_ui')}</div>
          <div className="tiny dim">{t('Accounts.freebuff_ui_sub')}</div>
        </div>
        <Switch label={t('Accounts.freebuff_ui')} on={ownUi} onChange={setFreebuffUi} />
      </div>
    </div>
  );
}

/** `bare`: without the heading, for onboarding's setup cards, which show the provider's name and price themselves. */
function SignedOut({ tab, bare = false, asked }: { tab: Tab; bare?: boolean; /** A locked model picked in a search, to say it needs this sign-in. */ asked?: string }) {
  const { t } = useTranslation();
  if (tab === 'local') return <LocalSetup mode="menu" />;
  const name = tabName(tab);
  const status = providerStatus(tab);
  const login = useView('login');
  // A free API provider (OVH Cloud) has nothing to sign in to: one button turns it on.
  const noKey = core.get().statics.additionalProviders.some((a) => a.id === tab && !a.needsKey);
  const setupRef = useRef<HTMLDivElement>(null);
  const [ask, setAsk] = useState<string | null>(asked ?? null);
  const askFor = (model: string) => {
    setAsk(model);
    setupRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  };
  return (
    <div className="stack">
      <div ref={setupRef} className={`stack ${ask ? 'setup-ask' : ''}`}>
      {ask && <div className="small strong">{t('ModelMenu.unlock_ask', { name, model: ask })}</div>}
      {!bare && <div className="row">
        <b className="strong grow">{tab === 'opencode' ? t('ModelMenu.set_up_opencode') : noKey ? name : t('ModelMenu.must_sign_in', { name })}</b>
        <span className={`badge ${status === 'Paid' ? 'paid' : ''}`}>{statusLabel(status)}</span>
      </div>}
      {tab === 'scoutcode' && (
        <>
          <div className="small dim">{t('ModelMenu.no_key_needed')}</div>
          <BrowserEntry />
          <GuestEntry />
        </>
      )}
      {tab === 'openrouter' && (
        <>
          <div className="small dim">{t('ModelMenu.openrouter_saved')}</div>
          <div className="small dim">{t(AGENT_ONLY_NOTE)}</div>
          <Link href="https://openrouter.ai/settings/keys" className="small">{t('ModelMenu.make_openrouter_key')}</Link>
          <KeyField hint="sk-or-…" button={t('ModelMenu.save_openrouter_key')} onSave={(key) => act('addOpenrouterKey', { name: 'OpenRouter', key })} />
        </>
      )}
      {tab === 'nvidia' && (
        <>
          <div className="small dim">{t('ModelMenu.nvidia_saved')}</div>
          <NvidiaEntry />
        </>
      )}
      {isApiTab(tab) && <AdditionalEntry id={tab} keyFirst={bare} />}
      {(['opencode', 'codex', 'copilot', 'devin', 'kiro', 'antigravity', 'vibe', 'codebuddy', 'minimax', 'muse', 'hermes'] as const).map((w) => tab === w && <SetupSquares key={w} which={w} />)}
      {tab === 'opencode' && !login.opencode && <button type="button" className="button wide" onClick={() => act('setOpencode', { on: true, uninstall: false })}>{t('Accounts.use_opencode_free')}</button>}
      {tab === 'hermes' && !login.hermes && <HermesKeyEntry />}
      </div>
      {!bare && <LockedModels tab={tab} onAsk={askFor} />}
    </div>
  );
}

/** Each provider's preview list, kept for the session so switching tabs doesn't load it again. */
const previews = new Map<string, Model[]>();
const previewLoads = new Map<string, Promise<Model[]>>();

/** A provider's preview list for search, asked once at a time and kept in `previews`. */
function loadPreview(tab: string): Promise<Model[]> {
  let p = previewLoads.get(tab);
  if (!p) {
    p = invoke<Model[]>('preview_models', { provider: tab }).then((m) => { previews.set(tab, m); return m; }).finally(() => previewLoads.delete(tab));
    previewLoads.set(tab, p);
  }
  return p;
}

/** A signed-out provider's models under its setup, each locked: clicking one asks for the setup above. */
function LockedModels({ tab, onAsk }: { tab: Tab; onAsk: (model: string) => void }) {
  const { t } = useTranslation();
  const [list, setList] = useState<Model[] | undefined>(() => previews.get(tab));
  useEffect(() => {
    let live = true;
    setList(previews.get(tab));
    invoke<Model[]>('preview_models', { provider: tab }).then(
      (models) => { previews.set(tab, models); if (live) setList(models); },
      () => { if (live) setList((l) => l ?? []); },
    );
    return () => { live = false; };
  }, [tab]);
  if (list === undefined) return <div className="small dim pad">{t('ModelMenu.loading_models')}</div>;
  if (list.length === 0) return null;
  const name = tabName(tab);
  return (
    <div className="stack compact locked-models">
      <span className="tiny dim strong">{t('ModelMenu.locked_models_caps')}</span>
      {list.map((m) => {
        const r: ModelRow = { key: m.id, provider: tab, name: m.label, star: m.id, model: m };
        return (
          <button key={m.id} type="button" className="model-row locked" title={t('ModelMenu.unlock_ask', { name, model: m.label })} onClick={() => onAsk(m.label)}>
            <MakerIcon id={m.id} name={m.label} provider={tab} size={17} />
            <span className="grow ellipsis">{m.label}</span>
            {rowFree(r) && <span className="badge">{t('ModelMenu.free')}</span>}
            <Icon name="lock" size={13} />
          </button>
        );
      })}
    </div>
  );
}

/** The rail's + page: each provider not on the rail; picking one puts it on the rail and opens it. */
function AddProviders({ tabs, search, signedIn, onAdd, onOwn }: { tabs: Tab[]; search: string; signedIn: (t: Tab) => boolean; onAdd: (t: Tab) => void; onOwn: () => void }) {
  const { t: tx } = useTranslation();
  const shown = tabs.filter((t) => !search || tabName(t).toLowerCase().includes(search));
  const ownName = tx('Settings.your_own_provider');
  // Also found by what it's for, since nobody searches for "your own".
  const own = !search || [ownName, 'openai', 'anthropic', 'custom', 'api', 'ollama', 'lm studio'].some((w) => w.toLowerCase().includes(search));
  return (
    <div className="model-list">
      <b className="strong add-providers-head">{tx('ModelMenu.add_provider_title')}</b>
      {shown.length === 0 && !own && <div className="small dim pad">{tx('ModelMenu.no_providers_match')}</div>}
      {own && (
        <button type="button" className="model-row" onClick={onOwn}>
          <img className="logo" src={logo(CUSTOM_NEW)} alt="" width={17} height={17} draggable={false} />
          <span className="grow ellipsis">{ownName}</span>
          <span className="tiny dim">OpenAI · Anthropic</span>
          <Icon name="plus" size={13} />
        </button>
      )}
      {shown.map((t) => (
        <button key={t} type="button" className="model-row" onClick={() => onAdd(t)}>
          <RailIcon tab={t} size={17} />
          <span className="grow ellipsis">{tabName(t)}</span>
          {isProviderTab(t) && !signedIn(t) && <span className="tiny dim">{statusLabel(providerStatus(t))}</span>}
          <Icon name="plus" size={13} />
        </button>
      ))}
    </div>
  );
}

function Menu({ close, startTab, onPick, preview = false, tab: shownAs, onTab }: {
  close: () => void;
  startTab: Tab;
  onPick?: (key: string, provider: string) => void;
  /** Onboarding's copy: each rail icon gets an X to take it off, and nothing here closes. */
  preview?: boolean;
  /** Set to control which page shows from outside. */
  tab?: Tab;
  onTab?: (t: Tab) => void;
}) {
  // Named tx: several callbacks below take a Tab called t.
  const { t: tx } = useTranslation();
  const models = useCore((s) => s.models);
  const cfg = useView('cfg');
  const starred = useView('starred');
  const current = useView('model');
  const uncensored = useView('uncensored');
  const loading = useView('modelsLoading');
  const additionalErrors = useView('additionalErrors');
  const kiroError = useView('kiroModelsError');
  const antigravityError = useView('antigravityModelsError');
  const vibeError = useView('vibeModelsError');
  const codebuddyError = useView('codebuddyModelsError');
  const minimaxError = useView('minimaxModelsError');
  const museError = useView('museModelsError');
  const codexError = useView('codexModelsError');
  const claudeError = useView('claudeModelsError');
  const opencodeError = useView('opencodeModelsError');
  const grokError = useView('grokModelsError');
  const hermesError = useView('hermesModelsError');
  const { kiloWarning, additionalProviders } = useCore((s) => s.statics);
  const [ownTab, setOwnTab] = useState<Tab>(startTab);
  const tab = shownAs ?? ownTab;
  const setTab = onTab ?? setOwnTab;
  const [search, setSearch] = useState('');
  const [sort, setSortState] = useState<Sort>(savedSort);
  const [freeOnly, setFreeOnlyState] = useState(() => localStorage.getItem(FREE_KEY) === '1');
  const setSort = (s: Sort) => { setSortState(s); localStorage.setItem(SORT_KEY, s); };
  const setFreeOnly = (on: boolean) => { setFreeOnlyState(on); localStorage.setItem(FREE_KEY, on ? '1' : '0'); };
  const [adding, setAdding] = useState(false);
  // The rail's + page: the providers not on the rail, to add one.
  const [addPage, setAddPage] = useState(false);
  const rail = useRail();
  // The + page's form for a provider of the user's own: the ids there were when it opened, so the new one is known.
  const [ownForm, setOwnForm] = useState<string[] | null>(null);
  const customIds = cfg.customProviders.map((c) => c.id).join(' ');
  useEffect(() => {
    const made = ownForm && cfg.customProviders.find((c) => !ownForm.includes(c.id));
    if (!made || !isTab(made.id)) return;
    if (!rail.includes(made.id)) setRail([...rail, made.id]);
    openTab(made.id);
  }, [customIds]);
  // A provider's right-click menu, or a Home model's (no tab); placed inside the menu.
  const [ctx, setCtx] = useState<{ tab: Tab | null; home?: HomeModel; x: number; y: number } | null>(null);
  const [tip, setTip] = useState(() => !preview && localStorage.getItem(TIP_KEY) !== '1');
  const dismissTip = () => setTip(false);
  // Shown the first time the menu opens, and not again.
  useEffect(() => { if (!preview) localStorage.setItem(TIP_KEY, '1'); }, [preview]);
  const menuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!ctx) return;
    const down = (e: MouseEvent) => { if (!(e.target as HTMLElement).closest('.rail-menu')) setCtx(null); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setCtx(null); } };
    document.addEventListener('mousedown', down);
    window.addEventListener('keydown', key, true);
    return () => { document.removeEventListener('mousedown', down); window.removeEventListener('keydown', key, true); };
  }, [ctx]);
  const [hover, setHover] = useState<Hover | null>(null);
  const detail = preview ? null : hover;
  // The card sits right of the menu, or left of it when the window has no room there.
  const [flip, setFlip] = useState(false);
  useLayoutEffect(() => {
    const box = menuRef.current?.getBoundingClientRect();
    if (box) setFlip(box.right + 16 + 220 > window.innerWidth - 8 && box.left - 16 - 220 >= 8);
  }, [!!detail]);
  // The card follows the pointer a beat late, so crossing other rows on the way to it doesn't swap it, and it stays
  // while the pointer is on it.
  const hoverTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const hoverSoon = (next: Hover | null, ms: number) => {
    clearTimeout(hoverTimer.current);
    hoverTimer.current = setTimeout(() => setHover(next), ms);
  };
  useEffect(() => () => clearTimeout(hoverTimer.current), []);
  const { shownTab, signedIn } = useTabAccess(!!onPick);
  const onRail = rail.filter(shownTab);
  // Onboarding's copy with nothing on the rail: it shows how to fill it.
  const bare = preview && onRail.length === 0;
  const offRail = allTabs().filter((t) => shownTab(t) && !rail.includes(t));
  const removeTab = (t: Tab) => {
    setRail(rail.filter((x) => x !== t));
    if (tab === t) {
      const i = onRail.indexOf(t);
      const next = onRail[i + 1] ?? onRail[i - 1];
      if (next) setTab(next);
    }
  };
  // On the + page the search box filters providers, not models.
  const q = addPage ? '' : search.trim().toLowerCase();
  // Signed-out providers on the rail whose models a search lists locked. OpenRouter's would only run in a custom agent
  // once set up, so they're left out; ScoutCode's are in the list already.
  const lockable = onRail.filter((t) => isProviderTab(t) && !CHATBOT_ONLY_PAGES.includes(t) && t !== 'scoutcode' && t !== 'local' && !signedIn(t) && !isAgentOnly(t));
  const lockKey = lockable.join(' ');
  const [previewed, setPreviewed] = useState<Record<string, Model[]>>(() => Object.fromEntries(previews));
  useEffect(() => {
    if (!q) return;
    for (const t of lockable) if (!previews.has(t)) loadPreview(t).then((list) => setPreviewed((p) => ({ ...p, [t]: list })), () => {});
  }, [!!q, lockKey]);
  const { rows, locked } = useMemo(() => {
    const all = allRows(models);
    const pos = (r: ModelRow) => { const i = starred.indexOf(r.star); return i < 0 ? Infinity : i; };
    const free = (r: ModelRow) => !freeOnly || r.key === 'auto' || rowFree(r);
    if (!q) {
      const list = isAgentOnly(tab) ? [] : all.filter((r) => r.provider === tab && (tab !== 'scoutcode' || signedIn('scoutcode') || r.model.free) && free(r));
      // Starred first, in the order they were starred; then the sort picked. Ties keep their order.
      return { rows: list.sort((a, b) => (pos(a) !== pos(b) ? pos(a) - pos(b) : compare(sort, a, b))), locked: [] };
    }
    // A search: starred first, then how well each matches, then the providers used most, then the sort picked.
    const uses = providerUses();
    const score = new Map<ModelRow, number>();
    const matching = (list: ModelRow[]) => list.filter((r) => { const s = matchScore(r, q); score.set(r, s); return s >= 0 && free(r); });
    const order = (a: ModelRow, b: ModelRow) => pos(a) - pos(b) || score.get(b)! - score.get(a)! || (uses[b.provider] ?? 0) - (uses[a.provider] ?? 0) || compare(sort, a, b);
    // OpenRouter's models only run inside a custom agent, so they're never listed to pick.
    const usable = all.filter((r) => rail.includes(r.provider as Tab) && !isAgentOnly(r.provider));
    const scoutLocked = (r: ModelRow) => r.provider === 'scoutcode' && !signedIn('scoutcode') && !r.model.free;
    const seen = new Set(usable.map((r) => `${r.provider}:${r.key}`));
    const previewRows = lockable.flatMap((t) => (previewed[t] ?? []).map((m): ModelRow => ({ key: m.id, provider: t, name: m.label, star: m.id, model: m }))).filter((r) => !seen.has(`${r.provider}:${r.key}`));
    // Models of providers not signed in to go last, locked.
    return {
      rows: matching(usable.filter((r) => !scoutLocked(r))).sort(order),
      locked: matching([...usable.filter(scoutLocked), ...previewRows]).sort((a, b) => score.get(b)! - score.get(a)! || (uses[b.provider] ?? 0) - (uses[a.provider] ?? 0) || compare(sort, a, b)),
    };
  }, [models, q, tab, starred, additionalProviders, cfg, sort, freeOnly, rail, previewed, lockKey]);
  const [asked, setAsked] = useState<string | null>(null);
  // ScoutCode always lists its free models; signing in only adds the rest and a banner suggests it.
  // A chatbot's page shows its own sign-in (ChatbotPage), so it never gets the plain sign-in screen.
  const signIn = !q && !bare && !isBotPage(tab) && tab !== 'scoutcode' && (!signedIn(tab) || (tab === 'local' && adding));
  // A chatbot's page holds its link; Claude and Grok also list their models under it. Chatbots bring their own model.
  const botPage = !q && !bare && isBotPage(tab);
  const chatbotOnly = !q && !bare && CHATBOT_ONLY_PAGES.includes(tab);
  const homeTab = !q && !bare && tab === 'home';
  // The Home model whose provider order is being changed, from its card's button.
  const [ordering, setOrdering] = useState<string | null>(null);
  // Whether the model list shows: not for the sign-in, the router, or a chatbot-only page.
  const agentOnlyTab = !q && !bare && !signIn && isAgentOnly(tab);
  const freebuffTab = !q && !bare && tab === 'freebuff';
  const listed = !bare && !homeTab && !signIn && !chatbotOnly && !agentOnlyTab && !freebuffTab && !(botPage && !signedIn(tab));
  const empty = loading > 0 ? tx('ModelMenu.loading_models') : q ? tx('ModelMenu.no_models_match') : tx('ModelMenu.no_models_yet');
  const openTab = (t: Tab) => { setTab(t); setSearch(''); setAdding(false); setAddPage(false); setOwnForm(null); setOrdering(null); setAsked(null); };
  const menuItem = (t: Tab) => (t === 'opencode' ? tx('ModelMenu.set_up_opencode') : t === 'local' ? tx('ModelMenu.set_up_local') : t === 'chatbots' ? tx('ModelMenu.connect_chatbot') : tx('ModelMenu.sign_in_to', { name: tabName(t) }));
  return (
    <div className={`model-menu ${preview ? 'preview' : ''}`} ref={menuRef}>
      <SortableRail
        items={onRail}
        onReorder={(next) => setRail([...next, ...rail.filter((t) => !next.includes(t))])}
        render={(t, leaving) => {
          const name = tabName(t);
          const ready = signedIn(t);
          const label = ready || !isProviderTab(t) ? name : tx('ModelMenu.with_status', { name, status: statusLabel(providerStatus(t)) });
          return (
            <>
              <button
                type="button"
                title={label}
                aria-label={label}
                tabIndex={leaving ? -1 : undefined}
                className={`rail-tab ${tab === t && !q && !addPage ? 'on' : ''} ${ready ? '' : 'off'}`}
                onClick={() => openTab(t)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  if (preview) return;
                  const box = menuRef.current!.getBoundingClientRect();
                  setCtx({ tab: t, x: e.clientX - box.left, y: e.clientY - box.top });
                  if (tip) dismissTip();
                }}
              >
                <RailIcon tab={t} size={20} />
              </button>
              {preview && !leaving && (
                <button type="button" className="rail-x" title={tx('ModelMenu.remove_named', { name })} aria-label={tx('ModelMenu.remove_named', { name })} onPointerDown={(e) => e.stopPropagation()} onClick={() => removeTab(t)}>
                  <Icon name="close" size={9} />
                </button>
              )}
            </>
          );
        }}
      >
        {!preview && (
          <button type="button" className={`rail-tab rail-add ${addPage ? 'on' : ''}`} title={tx('ModelMenu.add_to_rail', { n: offRail.length + 1 })} aria-label={tx('ModelMenu.add_to_rail', { n: offRail.length + 1 })} aria-pressed={addPage} onClick={() => {
            setAddPage(true);
            setOwnForm(null);
            setSearch('');
            setHover(null);
          }}>
            <Icon name="plus" size={18} />
          </button>
        )}
      </SortableRail>
      {ctx && (
        <div className="rail-menu" style={{ left: Math.min(ctx.x, (menuRef.current?.clientWidth ?? 400) - 200), top: Math.max(0, Math.min(ctx.y, (menuRef.current?.clientHeight ?? 470) - 48 - (ctx.home ? 4 : 2) * 32)) }}>
          {ctx.home ? (
            <HomeRowMenu
              key={ctx.home.id}
              home={ctx.home}
              onUse={() => { setCtx(null); act('chooseModel', { key: ctx.home!.id, provider: 'home' }); close(); }}
              onOrder={() => { setCtx(null); setHover(null); setOrdering(ctx.home!.id); }}
              done={() => setCtx(null)}
            />
          ) : ctx.tab && (() => {
            const t = ctx.tab;
            return (
              <>
                <div className="tiny dim rail-menu-head">{tabName(t)}{!signedIn(t) && isProviderTab(t) ? ` · ${statusLabel(providerStatus(t))}` : ''}</div>
                {!signedIn(t) && (
                  <button type="button" className="menu-item" onClick={() => { openTab(t); setCtx(null); }}>
                    <Icon name="user" /><span className="grow">{menuItem(t)}</span>
                  </button>
                )}
                <button type="button" className="menu-item" onClick={() => { removeTab(t); setCtx(null); }}>
                  <Icon name="close" /><span className="grow">{tx('ModelMenu.remove_from_menu')}</span>
                </button>
              </>
            );
          })()}
        </div>
      )}
      <div className="model-column">
        {!(addPage && ownForm) && (
          <div className="model-search-row">
            <label className="model-search">
              <Icon name="search" size={17} />
              <input key={addPage ? 'providers' : 'models'} autoFocus={!preview} placeholder={tx(addPage ? 'ModelMenu.search_providers' : 'ModelMenu.search_models')} value={search} onChange={(e) => setSearch(e.target.value)} />
            </label>
          </div>
        )}
        {addPage && ownForm ? (
          <div className="model-list own-provider">
            <div className="row">
              <IconButton icon="back" tip={tx('ModelMenu.back')} size={26} onClick={() => setOwnForm(null)} />
              <b className="strong small">{tx('Settings.your_own_provider')}</b>
            </div>
            <CustomProviderForm />
            <div className="tiny dim">{tx(CUSTOM_NOTE)}</div>
          </div>
        ) : addPage ? (
          <AddProviders tabs={offRail} search={search.trim().toLowerCase()} signedIn={signedIn} onAdd={(t) => { setRail([...rail, t]); openTab(t); }} onOwn={() => { setOwnForm(cfg.customProviders.map((c) => c.id)); setSearch(''); }} />
        ) : (<>
        {listed && (
          <div className="model-sorts" role="radiogroup" aria-label={tx('ModelMenu.sort_models')}>
            <Icon name="filter" size={14} />
            {SORTS.map(([id, label]) => (
              <button key={id} type="button" role="radio" aria-checked={sort === id} className={`sort-chip ${sort === id ? 'on' : ''}`} onClick={() => setSort(id)}>
                {tx(label)}
              </button>
            ))}
            <button type="button" aria-pressed={freeOnly} title={tx('ModelMenu.free_only_tip')} className={`sort-chip free ${freeOnly ? 'on' : ''}`} onClick={() => setFreeOnly(!freeOnly)}>
              {freeOnly && <Icon name="check" size={12} />}{tx('ModelMenu.free_only')}
            </button>
          </div>
        )}
        {tip && (
          <div className="card-note menu-tip">
            <div className="row">
              <b className="strong grow small">{tx('ModelMenu.tip_title')}</b>
              <IconButton icon="close" tip={tx('ModelMenu.got_it')} size={22} onClick={dismissTip} />
            </div>
            <div className="small dim">{tx('ModelMenu.tip_body')}</div>
          </div>
        )}
        {tab === 'kilo' && <div className="tiny dim">{kiloWarning}</div>}
        {tab === 'scoutcode' && !q && !signedIn('scoutcode') && (
          <div className="card-note">
            <div className="small"><b className="strong">{tx('ModelMenu.sign_in_more_free')}</b> <span className="dim">{tx('ModelMenu.sign_in_more_free_rest')}</span></div>
            <BrowserEntry />
          </div>
        )}
        {tab === 'scoutcode' && cfg.guest && <div className="tiny dim">{tx(GUEST_NOTE)} {tx('ModelMenu.sign_in_settings')}</div>}
        {tab === 'kiro' && cfg.kiro && kiroError && <ErrorText className="tiny red" text={kiroError} />}
        {tab === 'antigravity' && cfg.antigravity && antigravityError && <ErrorText className="tiny red" text={antigravityError} />}
        {tab === 'vibe' && cfg.vibe && vibeError && <ErrorText className="tiny red" text={vibeError} />}
        {tab === 'codebuddy' && cfg.codebuddy && codebuddyError && <ErrorText className="tiny red" text={codebuddyError} />}
        {tab === 'minimax' && cfg.minimax && minimaxError && <ErrorText className="tiny red" text={minimaxError} />}
        {tab === 'muse' && cfg.muse && museError && <ErrorText className="tiny red" text={museError} />}
        {tab === 'codex' && cfg.codex && codexError && <ErrorText className="tiny red" text={codexError} />}
        {tab === 'claude' && cfg.claude && claudeError && <ErrorText className="tiny red" text={claudeError} />}
        {tab === 'grok' && signedIn('grok') && grokError && <ErrorText className="tiny red" text={grokError} />}
        {tab === 'hermes' && signedIn('hermes') && (
          <>
            <div className="tiny dim">{tx(HERMES_WARNING)}</div>
            {hermesError && <ErrorText className="tiny red" text={hermesError} />}
          </>
        )}
        {tab === 'opencode' && cfg.opencode && (
          <>
            <div className="tiny dim">{tx(OPENCODE_WARNING)}</div>
            {opencodeError && <ErrorText className="tiny red" text={opencodeError} />}
            {!cfg.opencodeSignedIn && <SignInEntry which="opencode" />}
          </>
        )}
        {tab === 'local' && !q && signedIn('local') && (
          <div className="row">
            <b className="strong grow">{tx('ModelMenu.local_models')}</b>
            <button type="button" className="button" onClick={() => setAdding(!adding)}>{adding ? tx('ModelMenu.back') : tx('ModelMenu.get_more_models')}</button>
          </div>
        )}
        {isApiTab(tab) && !q && signedIn(tab) && additionalErrors.filter((e) => e.startsWith(`${tabName(tab)}: `)).map((e) => <div key={e} className="tiny red">{e}</div>)}
        {!q && (tab === 'codex' || tab === 'claude' || tab === 'grok' || tab === 'opencode' || tab === 'copilot') && signedIn(tab) && cfg.agentAccounts[tab].list.length >= 2 && (
          <AccountSwitch
            label={tx('ModelMenu.account')}
            options={cfg.agentAccounts[tab].list.map(accountLabel)}
            at={cfg.agentAccounts[tab].list.findIndex((a) => a.id === cfg.agentAccounts[tab].active)}
            onPick={(at) => act('switchAccount', { which: tab, id: cfg.agentAccounts[tab].list[at].id })}
          />
        )}
        {!q && tab === 'openrouter' && cfg.openrouterKeys.length >= 2 && (
          <AccountSwitch label={tx('ModelMenu.key')} options={cfg.openrouterKeys.map((k) => k.name)} at={0} onPick={(at) => act('editOpenrouterKey', { at, op: 'first' })} />
        )}
        <div key={q ? "search" : tab} className="model-list" onMouseLeave={() => hoverSoon(null, 240)}>
          {bare && <div className="rail-empty small dim"><Icon name="plus" size={18} />{tx('ModelMenu.rail_empty')}</div>}
          {botPage && <ChatbotPage key={tab} tab={tab} close={close} />}
          {!q && !bare && !signIn && isApiTab(tab) && cfg.additional.some((l) => l.id === tab && !l.masked) && <KeyNote id={tab} />}
          {agentOnlyTab && <AgentOnlyNote tab={tab} onOpen={shownTab('home') ? () => openTab('home') : undefined} />}
          {freebuffTab && <FreebuffPage close={close} />}
          {homeTab ? (
            <HomePanel
              close={close}
              ordering={ordering}
              setOrdering={(id) => { setOrdering(id); setHover(null); }}
              onHomeHover={(home) => hoverSoon({ home }, hover ? 120 : 40)}
              onRouterHover={(router) => hoverSoon({ router }, hover ? 120 : 40)}
              onHomeMenu={preview ? undefined : (home, e) => {
                const box = menuRef.current!.getBoundingClientRect();
                hoverSoon(null, 0);
                setCtx({ tab: null, home, x: e.clientX - box.left, y: e.clientY - box.top });
              }}
            />
          ) : signIn ? <SignedOut tab={tab} asked={asked ?? undefined} /> : rows.map((r) => {
            const m = r.model;
            // NIM's list has no prices, and what another provider charges says nothing about it.
            const free = rowFree(r);
            const tier = r.provider === 'nvidia' ? null : r.provider === 'kilo' ? m.kiloTier : r.provider === 'openrouter' && m.hosted ? m.openrouterTier : m.tier;
            const selected = current.key === r.key && current.provider === r.provider;
            const on = starred.includes(r.star);
            return (
              <div
                key={`${r.provider}:${r.key}`}
                className={`model-row ${selected ? 'selected' : ''}`}
                onMouseEnter={() => hoverSoon({ row: r }, hover ? 120 : 40)}
                onClick={() => {
                  const pick = () => { noteProviderUse(r.provider); if (onPick) onPick(r.key, r.provider); else act('chooseModel', { key: r.key, provider: r.provider }); };
                  // An uncensored model needs an account that agreed to its terms: the popup asks first, then picks it.
                  if (r.provider === 'scoutcode' && m.uncensored && !(uncensored?.signedIn && uncensored.accepted)) ui.set({ uncensored: { name: r.name, pick } });
                  else pick();
                  close();
                }}
              >
                <MakerIcon id={`${r.key} ${r.model.id}`} name={r.name} provider={r.provider} size={17} />
                <span className="grow ellipsis">{r.name}</span>
                {on && <span className="row-pin" title={tx('ModelMenu.pinned')} aria-label={tx('ModelMenu.pinned')}><Icon name="pin" size={13} /></span>}
                {r.provider === 'scoutcode' && m.uncensored && <span className="badge warn" title={tx('ModelMenu.uncensored_tip')}>18+</span>}
                {free ? <span className="badge">{tx('ModelMenu.free')}</span> : tier ? <span className="tiny dim">{'$'.repeat(tier)}</span> : null}
                {/* Every row on a provider's page shares its logo, so it only shows when a search mixes providers. */}
                {q && logo(r.provider) && <img className="logo row-logo" src={logo(r.provider)} width={13} height={13} alt="" />}
              </div>
            );
          })}
          {locked.length > 0 && (
            <div className="stack compact locked-models">
              <span className="tiny dim strong">{tx('ModelMenu.locked_models_caps')}</span>
              {locked.map((r) => {
                const name = tabName(r.provider as Tab);
                return (
                  <button
                    key={`${r.provider}:${r.key}`}
                    type="button"
                    className="model-row locked"
                    title={tx('ModelMenu.unlock_ask', { name, model: r.name })}
                    onMouseEnter={() => hoverSoon({ row: r }, hover ? 120 : 40)}
                    onClick={() => { hoverSoon(null, 0); openTab(r.provider as Tab); setAsked(r.name); }}
                  >
                    <MakerIcon id={`${r.key} ${r.model.id}`} name={r.name} provider={r.provider} size={17} />
                    <span className="grow ellipsis">{r.name}</span>
                    {rowFree(r) && <span className="badge">{tx('ModelMenu.free')}</span>}
                    {logo(r.provider) && <img className="logo row-logo" src={logo(r.provider)} width={13} height={13} alt="" />}
                    <Icon name="lock" size={13} />
                  </button>
                );
              })}
            </div>
          )}
          {listed && rows.length === 0 && locked.length === 0 && (
            <div className="small dim pad">
              {empty}
              {loading === 0 && !q && (
                <div><button type="button" className="button compact" onClick={() => act('reloadModels')}>{tx('ModelMenu.reload_models')}</button></div>
              )}
            </div>
          )}
        </div>
        </>)}
        {!onPick && !preview && <EffortSlider />}
      </div>
      {detail && (
        <aside className={`model-detail ${flip ? 'flip' : ''}`} onMouseEnter={() => clearTimeout(hoverTimer.current)} onMouseLeave={() => hoverSoon(null, 240)}>
          <ModelCard
            key={detail.row ? `${detail.row.provider}:${detail.row.key}` : detail.home ? `home:${detail.home.id}` : detail.router?.id}
            hover={detail}
            pinned={!!detail.row && starred.includes(detail.row.star)}
            picking={!!onPick}
            onOrder={(id) => { clearTimeout(hoverTimer.current); setHover(null); setOrdering(id); setTab('home'); }}
          />
        </aside>
      )}
    </div>
  );
}

/** Providers that run on the user's own API keys: a Home model only uses them once the user turns them on in its order. */
const isKeyProvider = (provider: string, additionalProviders: { id: string }[]) => provider === 'nvidia' || provider === 'openrouter' || additionalProviders.some((a) => a.id === provider);

/**
 * The Home tab: the models admins set, each listed once and run on the user's linked providers in order, then the
 * user's custom agents. A Home model's card shows its order and has the button that opens `HomeOrderEditor`.
 */
function HomePanel({ close, ordering, setOrdering, onHomeHover, onRouterHover, onHomeMenu }: {
  close: () => void;
  ordering: string | null;
  setOrdering: (id: string | null) => void;
  onHomeHover: (h: HomeModel, el: HTMLElement) => void;
  onRouterHover: (r: AgentRouter, el: HTMLElement) => void;
  /** A right-click on a Home model, to manage it. */
  onHomeMenu?: (h: HomeModel, e: ReactMouseEvent) => void;
}) {
  const { t } = useTranslation();
  const home = useView('home') ?? [];
  const current = useView('model');
  const editing = ordering ? home.find((h) => h.id === ordering) : undefined;
  if (editing) return <HomeOrderEditor home={editing} onBack={() => setOrdering(null)} />;
  return (
    <div className="stack">
      <div className="router-panel stack compact">
        <span className="tiny dim strong">{t('ModelMenu.home_models_caps')}</span>
        {home.length === 0 ? (
          <div className="small dim pad router-empty">{t('ModelMenu.home_empty')}</div>
        ) : (
          <div className="stack" style={{ gap: 2 }}>
            {home.map((h) => {
              const selected = current.provider === 'home' && current.key === h.id;
              return (
                <div
                  key={h.id}
                  className={`model-row ${selected ? 'selected' : ''}`}
                  onMouseEnter={(e) => onHomeHover(h, e.currentTarget)}
                  onContextMenu={onHomeMenu && ((e) => { e.preventDefault(); onHomeMenu(h, e); })}
                  onClick={() => {
                    // With none of its providers on, it opens on its order to turn one on.
                    if (h.steps.length === 0) return setOrdering(h.id);
                    act('chooseModel', { key: h.id, provider: 'home' });
                    close();
                  }}
                >
                  <MakerIcon id={h.id} name={h.name} provider="home" size={17} maker={homeMaker(h)} />
                  <span className="grow ellipsis">{h.name}</span>
                  {h.steps.length === 0 && <span className="tiny dim">{t('ModelMenu.home_off')}</span>}
                  {h.steps.slice(0, 3).map((s) => logo(s.provider) && <img key={s.provider} className="logo row-logo" src={logo(s.provider)} width={13} height={13} alt="" title={runsOn(s.provider)} />)}
                </div>
              );
            })}
          </div>
        )}
      </div>
      <AgentRouterPanel compact close={close} onRowHover={onRouterHover} />
    </div>
  );
}

/** A Home model's right-click menu: use it, change or reset its order, and for admins delete it for everyone. */
function HomeRowMenu({ home, onUse, onOrder, done }: { home: HomeModel; onUse: () => void; onOrder: () => void; done: () => void }) {
  const { t } = useTranslation();
  const admin = !!useView('usage').info?.admin;
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const remove = () => {
    setBusy(true);
    setError('');
    invoke('home_delete', { id: home.id }).then(done, (e) => { setBusy(false); setError(String(e)); });
  };
  return (
    <>
      <div className="tiny dim rail-menu-head ellipsis">{home.name}</div>
      {home.steps.length > 0 && (
        <button type="button" className="menu-item" onClick={onUse}><Icon name="check" /><span className="grow">{t('ModelMenu.use')}</span></button>
      )}
      <button type="button" className="menu-item" onClick={onOrder}><Icon name="route" /><span className="grow">{t('ModelMenu.home_change_order')}</span></button>
      {home.order && (
        <button type="button" className="menu-item" onClick={() => { act('setHomeOrder', { id: home.id, order: null }); done(); }}>
          <Icon name="refresh" /><span className="grow">{t('ModelMenu.home_reset_order')}</span>
        </button>
      )}
      {admin && (
        <button type="button" className={`menu-item ${confirm ? 'red' : ''}`} disabled={busy} onClick={() => (confirm ? remove() : setConfirm(true))}>
          <Icon name="trash" /><span className="grow ellipsis">{busy ? t('ModelMenu.home_deleting') : confirm ? t('ModelMenu.home_delete_confirm', { name: home.name }) : t('ModelMenu.home_delete')}</span>
        </button>
      )}
      {admin && confirm && !error && <div className="tiny dim rail-menu-head">{t('ModelMenu.home_delete_note')}</div>}
      {error && <div className="tiny red rail-menu-head">{error}</div>}
    </>
  );
}

/**
 * The order a Home model's providers are tried in: on ones from the top, each moved on from when it fails. API-key
 * providers start off. Every change is saved at once; Reset goes back to the order admins set.
 */
function HomeOrderEditor({ home, onBack }: { home: HomeModel; onBack: () => void }) {
  const { t } = useTranslation();
  const models = useCore((s) => s.models);
  const { additionalProviders } = useCore((s) => s.statics);
  const same = (a: ModelRef, b: ModelRef) => a.provider === b.provider && a.key === b.key;
  type Item = ModelRef & { works: boolean; on: boolean };
  const items: Item[] = useMemo(() => {
    const on = home.order ?? home.options.filter((o) => o.default);
    const found = (m: ModelRef) => home.options.find((o) => same(o, m));
    return [
      ...on.map((m) => ({ key: m.key, provider: m.provider, works: found(m)?.works ?? false, on: true })),
      ...home.options.filter((o) => !on.some((m) => same(m, o))).map((o) => ({ key: o.key, provider: o.provider, works: o.works, on: false })),
    ];
  }, [home]);
  const save = (next: Item[]) => act('setHomeOrder', { id: home.id, order: next.filter((i) => i.on).map(({ key, provider }) => ({ key, provider })) });
  const move = (i: number, dir: -1 | 1) => {
    const j = i + dir;
    if (j < 0 || j >= items.length) return;
    const next = [...items];
    [next[i], next[j]] = [next[j], next[i]];
    save(next);
  };
  return (
    <div className="router-panel stack compact">
      <div className="router-header row">
        <IconButton icon="back" tip={t('ModelMenu.back')} size={24} onClick={onBack} />
        <b className="strong grow ellipsis">{home.name}</b>
        {home.order && <button type="button" className="button compact" onClick={() => act('setHomeOrder', { id: home.id, order: null })}>{t('ModelMenu.home_reset')}</button>}
      </div>
      <div className="tiny dim">{t('ModelMenu.home_order_note')}</div>
      <div className="router-steps stack">
        {items.map((it, i) => {
          const name = models.find((m) => m.id === it.key)?.label ?? it.key.split('/').pop();
          return (
            <div key={`${it.provider}:${it.key}`} className="router-step">
              <div className="row" style={{ gap: 6 }}>
                <span className="dim small mono">{i + 1}.</span>
                {logo(it.provider) && <img className="logo row-logo" src={logo(it.provider)} width={14} height={14} alt="" />}
                <span className={`grow ellipsis small ${it.on && it.works ? 'strong' : 'dim'}`} title={name}>{runsOn(it.provider)}</span>
                {isKeyProvider(it.provider, additionalProviders) && <span className="badge">{t('ModelMenu.home_api_key')}</span>}
                {!it.works && <span className="tiny dim">{t('ModelMenu.home_not_linked')}</span>}
                <IconButton icon="chevronUp" tip={t('ModelMenu.move_up')} size={20} disabled={i === 0} onClick={() => move(i, -1)} />
                <IconButton icon="chevronDown" tip={t('ModelMenu.move_down')} size={20} disabled={i === items.length - 1} onClick={() => move(i, 1)} />
                <Switch on={it.on} onChange={(on) => save(items.map((x, j) => (j === i ? { ...x, on } : x)))} label={t('ModelMenu.home_use_provider', { name: runsOn(it.provider) })} />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

const newRouterId = () => `router-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/** A one-line description of a router's route, for its row. */
function routeSummary(r: AgentRouter): string {
  if (r.steps.length === 0) return t('ModelMenu.route_none');
  const n = r.steps.length === 1 ? t('ModelMenu.route_model_one') : t('ModelMenu.route_models', { n: r.steps.length });
  return r.useJev ? t('ModelMenu.route_jev', { count: n }) : t('ModelMenu.route_in_order', { count: n });
}

/**
 * The Agent Routers: a list to pick from like models, each with an edit button, and a button to make another.
 * Shared by the Model Menu tab and Settings > Custom agents.
 */
export function AgentRouterPanel({ compact = false, close, onRowHover }: { compact?: boolean; close?: () => void; onRowHover?: (r: AgentRouter, el: HTMLElement) => void }) {
  const { t } = useTranslation();
  const cfg = useView('cfg');
  const current = useView('model');
  const routers: AgentRouter[] = cfg.agentRouters ?? [];
  const [editing, setEditing] = useState<string | null>(null);
  const editingRouter = editing ? routers.find((r) => r.id === editing) : undefined;
  const saveAll = (next: AgentRouter[]) => act('setAgentRouters', { agentRouters: next });
  const activeId = current.provider === 'router' ? (routers.some((r) => r.id === current.key) ? current.key : routers[0]?.id) : null;

  const create = () => {
    const used = new Set(routers.map((r) => r.name));
    let n = routers.length + 1;
    while (used.has(`Agent ${n}`)) n++;
    const r: AgentRouter = { id: newRouterId(), name: `Agent ${n}`, useJev: false, steps: [], lastProvider: null };
    saveAll([...routers, r]);
    setEditing(r.id);
  };

  const choose = (id: string) => {
    act('chooseModel', { key: id, provider: 'router' });
    close?.();
  };
  const models = useCore((s) => s.models);
  // A custom agent's right-click menu, where the click was.
  const [menu, setMenu] = useState<{ router: AgentRouter; x: number; y: number } | null>(null);

  if (editingRouter) {
    return (
      <AgentRouterEditor
        compact={compact}
        router={editingRouter}
        active={activeId === editingRouter.id}
        onSave={(next) => saveAll(routers.map((r) => (r.id === next.id ? next : r)))}
        onDelete={() => { saveAll(routers.filter((r) => r.id !== editingRouter.id)); setEditing(null); }}
        onUse={() => choose(editingRouter.id)}
        onBack={() => setEditing(null)}
      />
    );
  }

  return (
    <div className={`router-panel stack ${compact ? 'compact' : ''}`}>
      <div className="row">
        <span className="tiny dim strong grow">{t('ModelMenu.custom_agents_caps')}</span>
        <button type="button" className="button compact" title={t('ModelMenu.make_new_agent')} onClick={create}>{t('ModelMenu.new_agent')}</button>
      </div>
      {routers.length === 0 ? (
        <div className="small dim pad router-empty">
          {t('ModelMenu.no_agents_1')} <b>{t('ModelMenu.new_agent')}</b> {t('ModelMenu.no_agents_2')}
        </div>
      ) : (
        <div className="stack" style={{ gap: 2 }}>
          {routers.map((r) => (
            <div
              key={r.id}
              className={`model-row router-row ${activeId === r.id ? 'selected' : ''}`}
              title={onRowHover ? undefined : t('ModelMenu.use_named', { name: r.name })}
              onMouseEnter={onRowHover && ((e) => onRowHover(r, e.currentTarget))}
              onContextMenu={(e) => { e.preventDefault(); setMenu({ router: r, x: e.clientX, y: e.clientY }); }}
              onClick={() => choose(r.id)}
            >
              <MakerIcon id={r.id} name={r.name} provider="router" size={compact ? 17 : 14} maker={routerMaker(r, models)} />
              <span className="grow ellipsis">
                {r.name}
                <span className="tiny dim"> · {routeSummary(r)}</span>
              </span>
              <IconButton icon="pencil" tip={t('ModelMenu.edit_named', { name: r.name })} size={24} onClick={(e) => { e.stopPropagation(); setEditing(r.id); }} />
            </div>
          ))}
        </div>
      )}
      {menu && (
        <RouterRowMenu
          key={menu.router.id}
          {...menu}
          onUse={() => { setMenu(null); choose(menu.router.id); }}
          onEdit={() => { setMenu(null); setEditing(menu.router.id); }}
          onDelete={() => { setMenu(null); saveAll(routers.filter((r) => r.id !== menu.router.id)); }}
          onClose={() => setMenu(null)}
        />
      )}
    </div>
  );
}

/**
 * A custom agent's right-click menu: use it, edit it, or delete it (a second click confirms). Floats over the window
 * where the click was; `data-popover-part` keeps the model menu it may be in open while it's clicked.
 */
function RouterRowMenu({ router, x, y, onUse, onEdit, onDelete, onClose }: {
  router: AgentRouter; x: number; y: number; onUse: () => void; onEdit: () => void; onDelete: () => void; onClose: () => void;
}) {
  const { t } = useTranslation();
  const [confirm, setConfirm] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const p = panel.current!.getBoundingClientRect();
    setPos({ left: Math.max(8, Math.min(x, window.innerWidth - p.width - 8)), top: Math.max(8, Math.min(y, window.innerHeight - p.height - 8)) });
  }, [x, y, confirm]);
  useEffect(() => {
    const down = (e: MouseEvent) => { if (!panel.current?.contains(e.target as Node)) onClose(); };
    document.addEventListener('mousedown', down, true);
    window.addEventListener('blur', onClose);
    window.addEventListener('resize', onClose);
    return () => {
      document.removeEventListener('mousedown', down, true);
      window.removeEventListener('blur', onClose);
      window.removeEventListener('resize', onClose);
    };
  }, [onClose]);
  return createPortal(
    <div ref={panel} data-popover-part className="popover router-menu" style={pos ?? { left: x, top: y, visibility: 'hidden' }} onContextMenu={(e) => e.preventDefault()}>
      <div className="tiny dim rail-menu-head ellipsis">{router.name}</div>
      <button type="button" className="menu-item" onClick={onUse}><Icon name="check" /><span className="grow">{t('ModelMenu.use')}</span></button>
      <button type="button" className="menu-item" onClick={onEdit}><Icon name="pencil" /><span className="grow">{t('ModelMenu.router_edit')}</span></button>
      <button type="button" className={`menu-item ${confirm ? 'red' : ''}`} onClick={() => (confirm ? onDelete() : setConfirm(true))}>
        <Icon name="trash" /><span className="grow ellipsis">{confirm ? t('ModelMenu.home_delete_confirm', { name: router.name }) : t('ModelMenu.router_delete')}</span>
      </button>
    </div>,
    document.body,
  );
}

/** The icon row of a custom agent's editor: the suggested icon unless one was picked or taken off with ×, the other suggestions, and every icon. */
function RouterIconPicker({ router, onChange }: { router: AgentRouter; onChange: (icon: string | null) => void }) {
  const { t } = useTranslation();
  const models = useCore((s) => s.models);
  const [all, setAll] = useState(false);
  const texts = routerTexts(router, models);
  const current = homeIcon(router.icon, texts);
  const others = suggestIcons(texts).filter((m) => m.id !== current?.id);
  const mark = (m: Maker, size = 15) => <span className="maker-mark" style={{ width: size, height: size, '--mark': `url("${m.logo}")` } as CSSProperties} />;
  return (
    <div className="router-option stack" style={{ gap: 8 }}>
      <div className="row" style={{ gap: 10 }}>
        <MakerIcon id={router.id} provider="router" size={18} maker={current} />
        <div className="grow">
          <div className="small strong">{t('ModelMenu.icon')}</div>
          <div className="tiny dim">{current ? (router.icon ? current.name : t('ModelMenu.icon_suggested', { name: current.name })) : t('ModelMenu.icon_none')}</div>
        </div>
        {current && <IconButton icon="close" tip={t('ModelMenu.icon_remove')} size={24} onClick={() => onChange(NO_ICON)} />}
      </div>
      <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
        {others.map((m) => (
          <button key={m.id} type="button" className="sort-chip" title={t('ModelMenu.icon_use', { name: m.name })} onClick={() => onChange(m.id)}>{mark(m, 13)}{m.name}</button>
        ))}
        {router.icon && <button type="button" className="sort-chip" onClick={() => onChange(null)}>{t('ModelMenu.icon_suggest')}</button>}
        <button type="button" className={`sort-chip ${all ? 'on' : ''}`} aria-expanded={all} onClick={() => setAll(!all)}>{all ? t('ModelMenu.icon_fewer') : t('ModelMenu.icon_all')}</button>
      </div>
      {all && (
        <div className="icon-grid">
          {MAKERS.map((m) => (
            <button key={m.id} type="button" className={`icon-pick ${current?.id === m.id ? 'on' : ''}`} title={m.name} aria-label={m.name} aria-pressed={current?.id === m.id} onClick={() => onChange(m.id)}>
              {mark(m, 17)}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** One Agent Router's name, Jev switch and route, saved as they change. */
function AgentRouterEditor({ compact, router, active, onSave, onDelete, onUse, onBack }: {
  compact: boolean;
  router: AgentRouter;
  active: boolean;
  onSave: (next: AgentRouter) => void;
  onDelete: () => void;
  onUse: () => void;
  onBack: () => void;
}) {
  const models = useCore((s) => s.models);
  const cfg = useView('cfg');
  const current = useView('model');
  const { additionalProviders } = useCore((s) => s.statics);
  const [name, setName] = useState(router.name);
  const { t } = useTranslation();
  const [confirmDelete, setConfirmDelete] = useState(false);
  useEffect(() => setName(router.name), [router.id]);

  const rows = useMemo(() => allRows(models), [models]);

  const providers = useMemo(() => {
    const base: { id: string; name: string }[] = [
      { id: 'scoutcode', name: 'ScoutCode' },
      { id: 'claude', name: 'Claude Code' },
      { id: 'codex', name: 'Codex' },
      { id: 'openrouter', name: 'OpenRouter' },
      { id: 'nvidia', name: 'NVIDIA NIM' },
      { id: 'opencode', name: 'OpenCode' },
      { id: 'kilo', name: 'Kilo Code' },
      { id: 'copilot', name: 'GitHub Copilot' },
      { id: 'devin', name: 'Devin' },
      { id: 'kiro', name: 'Kiro' },
      { id: 'antigravity', name: 'Antigravity' },
      { id: 'vibe', name: 'Mistral Vibe' },
      { id: 'codebuddy', name: 'CodeBuddy' },
      { id: 'minimax', name: 'MiniMax Code' },
      { id: 'muse', name: 'Muse Code' },
      { id: 'grok', name: 'Grok Build' },
      { id: 'hermes', name: 'Hermes' },
    ];
    if (cfg.local.models.length) base.push({ id: 'local', name: 'Local models' });
    for (const a of additionalProviders) {
      if (cfg.additional.some((l) => l.id === a.id) || rows.some((r) => r.provider === a.id)) {
        base.push({ id: a.id, name: a.name });
      }
    }
    return base;
  }, [additionalProviders, cfg.additional, cfg.local.models.length, rows]);

  const defaultProvider = useMemo(() => {
    if (router.lastProvider && providers.some((p) => p.id === router.lastProvider)) return router.lastProvider;
    const lastStep = router.steps[router.steps.length - 1];
    if (lastStep && providers.some((p) => p.id === lastStep.provider)) return lastStep.provider;
    if (current.provider !== 'router' && providers.some((p) => p.id === current.provider)) return current.provider;
    return 'scoutcode';
  }, [router.lastProvider, router.steps, current.provider, providers]);

  // A new router opens straight on adding its first model.
  const [adding, setAdding] = useState(router.steps.length === 0);
  const [addProvider, setAddProvider] = useState(defaultProvider);
  const [addSearch, setAddSearch] = useState('');
  const [addKey, setAddKey] = useState('');

  const providerRows = useMemo(() => {
    const q = addSearch.trim().toLowerCase();
    return rows
      .filter((r) => r.provider === addProvider && r.key !== 'auto' && (!q || [r.key, r.name, r.star].some((s) => s.toLowerCase().includes(q))))
      .sort((a, b) => compare('smart', a, b));
  }, [rows, addProvider, addSearch]);

  useEffect(() => {
    if (providerRows.length > 0 && !providerRows.some((r) => r.key === addKey)) {
      setAddKey(providerRows[0].key);
    } else if (providerRows.length === 0) {
      setAddKey('');
    }
  }, [providerRows, addKey]);

  const save = onSave;

  const commitName = () => {
    const n = name.trim();
    if (!n) setName(router.name);
    else if (n !== router.name) save({ ...router, name: n });
  };

  const openAdd = () => {
    setAddProvider(defaultProvider);
    setAddSearch('');
    setAdding(true);
  };

  const addStep = (key: string, provider: string) => {
    if (!key) return;
    const found = rows.find((r) => r.provider === provider && r.key === key)?.model ?? models.find((m) => m.id === key);
    const intel = (found ? intelligence(found) : null) ?? 2;
    const nextStep: AgentRouteStep = { key, provider, intelligence: intel, retryRateLimit: false };
    save({ ...router, lastProvider: provider, steps: [...router.steps, nextStep] });
    setAdding(false);
    setAddSearch('');
  };

  const updateStep = (idx: number, patch: Partial<AgentRouteStep>) => {
    save({ ...router, steps: router.steps.map((s, i) => (i === idx ? { ...s, ...patch } : s)) });
  };

  const moveStep = (idx: number, dir: -1 | 1) => {
    const target = idx + dir;
    if (target < 0 || target >= router.steps.length) return;
    const next = [...router.steps];
    const [item] = next.splice(idx, 1);
    next.splice(target, 0, item);
    save({ ...router, steps: next });
  };

  const removeStep = (idx: number) => {
    save({ ...router, steps: router.steps.filter((_, i) => i !== idx) });
  };

  return (
    <div className={`router-panel stack ${compact ? 'compact' : ''}`}>
      <div className="router-header row">
        <IconButton icon="back" tip={t('ModelMenu.all_custom_agents')} size={24} onClick={() => { commitName(); onBack(); }} />
        <input
          className="input compact grow"
          aria-label={t('ModelMenu.agent_name')}
          placeholder={t('ModelMenu.agent_name')}
          value={name}
          onChange={(e) => setName(e.target.value)}
          onBlur={commitName}
          onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
        />
        <button type="button" className={`button compact ${active ? '' : 'primary'}`} disabled={active && !compact} onClick={() => { commitName(); onUse(); }}>
          {active ? t('ModelMenu.in_use') : t('ModelMenu.use')}
        </button>
      </div>

      <RouterIconPicker router={router} onChange={(icon) => save({ ...router, icon })} />

      <div className="router-option row">
        <div className="grow">
          <div className="small strong">{t('ModelMenu.use_jev')}</div>
          <div className="tiny dim">
            {t('ModelMenu.jev_desc')}
          </div>
        </div>
        <Switch on={router.useJev} onChange={(v) => save({ ...router, useJev: v })} label={t('ModelMenu.use_jev')} />
      </div>

      <div className="router-steps stack">
        <div className="row">
          <span className="tiny dim strong grow">
            {router.useJev ? t('ModelMenu.route_jev_heading') : t('ModelMenu.route_order_heading')}
          </span>
          <button type="button" className="button compact" title={t('ModelMenu.add_to_route_tip')} onClick={() => (adding ? setAdding(false) : openAdd())}>
            {adding ? t('ModelMenu.cancel') : t('ModelMenu.add_to_route')}
          </button>
        </div>

        {adding && (
          <div className="router-add stack">
            <div className="row" style={{ gap: 8 }}>
              <label className="stack grow" style={{ gap: 4 }}>
                <span className="tiny dim">{t('ModelMenu.provider')}</span>
                <Select
                  className="input select compact"
                  value={addProvider}
                  onChange={(e) => {
                    setAddProvider(e.target.value);
                    save({ ...router, lastProvider: e.target.value });
                  }}
                >
                  {providers.map((p) => (
                    <option key={p.id} value={p.id}>{p.id === 'local' ? t('ModelMenu.local_models') : p.name}</option>
                  ))}
                </Select>
              </label>
              <label className="stack grow" style={{ gap: 4 }}>
                <span className="tiny dim">{t('ModelMenu.filter_models')}</span>
                <input
                  className="input compact"
                  placeholder={t('ModelMenu.search_provider_models', { name: runsOn(addProvider) })}
                  value={addSearch}
                  onChange={(e) => setAddSearch(e.target.value)}
                />
              </label>
            </div>

            {providerRows.length > 0 ? (
              <>
                <div className="row" style={{ gap: 8 }}>
                  <Select
                    className="input select compact grow"
                    aria-label={t('ModelMenu.model')}
                    value={addKey}
                    onChange={(e) => setAddKey(e.target.value)}
                  >
                    {providerRows.map((r) => {
                      const lvl = intelligence(r.model);
                      const tag = lvl ? ` · ${t(INTEL_NAMES[lvl])}` : '';
                      return (
                        <option key={r.key} value={r.key}>
                          {r.name}{tag}{rowFree(r) ? ` ${t('ModelMenu.free_option')}` : ''}
                        </option>
                      );
                    })}
                  </Select>
                  <button type="button" className="button primary compact" onClick={() => addStep(addKey, addProvider)}>
                    {t('ModelMenu.add')}
                  </button>
                </div>
                <div className="router-add-list">
                  {providerRows.slice(0, 25).map((r) => (
                    <div
                      key={`${r.provider}:${r.key}`}
                      className={`model-row compact ${addKey === r.key ? 'selected' : ''}`}
                      onClick={() => addStep(r.key, r.provider)}
                    >
                      {logo(r.provider) && <img className="logo row-logo" src={logo(r.provider)} width={13} height={13} alt="" />}
                      <span className="grow ellipsis small">{r.name}</span>
                      <IntelBars level={intelligence(r.model)} />
                      {rowFree(r) && <span className="badge">{t('ModelMenu.free')}</span>}
                    </div>
                  ))}
                </div>
              </>
            ) : (
              <div className="tiny dim pad">{t('ModelMenu.no_models_for', { name: runsOn(addProvider) })}</div>
            )}
          </div>
        )}

        {router.steps.length === 0 ? (
          <div className="small dim pad router-empty">
            {t('ModelMenu.no_route_1')} <b>{t('ModelMenu.add_to_route')}</b> {t('ModelMenu.no_route_2')}
          </div>
        ) : (
          router.steps.map((step, i) => (
            <AgentRouteStepRow
              key={`${i}:${step.provider}:${step.key}`}
              step={step}
              index={i}
              total={router.steps.length}
              useJev={router.useJev}
              onUpdate={(patch) => updateStep(i, patch)}
              onMove={(dir) => moveStep(i, dir)}
              onRemove={() => removeStep(i)}
            />
          ))
        )}
      </div>

      <div className="row" style={{ gap: 6 }}>
        <div className="grow" />
        {confirmDelete ? (
          <>
            <button type="button" className="button compact" onClick={() => setConfirmDelete(false)}>{t('ModelMenu.keep_it')}</button>
            <button type="button" className="button compact danger" onClick={onDelete}>{t('ModelMenu.delete_named', { name: router.name })}</button>
          </>
        ) : (
          <button type="button" className="button compact" onClick={() => setConfirmDelete(true)}>{t('ModelMenu.delete_router')}</button>
        )}
      </div>
    </div>
  );
}

function AgentRouteStepRow({
  step,
  index,
  total,
  useJev,
  onUpdate,
  onMove,
  onRemove,
}: {
  step: AgentRouteStep;
  index: number;
  total: number;
  useJev: boolean;
  onUpdate: (patch: Partial<AgentRouteStep>) => void;
  onMove: (dir: -1 | 1) => void;
  onRemove: () => void;
}) {
  const { t } = useTranslation();
  const models = useCore((s) => s.models);
  const found = models.find(
    (x) =>
      x.id === step.key ||
      x.openrouterId === step.key ||
      x.nvidiaId === step.key ||
      x.opencodeId === step.key ||
      x.kiloId === step.key ||
      x.copilotId === step.key ||
      x.devinId === step.key ||
      x.kiroId === step.key ||
      x.antigravityId === step.key ||
      x.vibeId === step.key ||
      x.codebuddyId === step.key ||
      x.minimaxId === step.key ||
      x.museId === step.key ||
      x.codexId === step.key ||
      x.claudeId === step.key ||
      x.grokId === step.key ||
      x.hermesId === step.key
  );
  const modelLabel = found?.label ?? (step.key.split('/').pop()?.split(':')[0] ?? step.key);
  const providerLabel = runsOn(step.provider);
  const level: 1 | 2 | 3 = step.intelligence === 1 || step.intelligence === 3 ? step.intelligence : 2;

  return (
    <div className="router-step">
      <div className="row" style={{ gap: 6 }}>
        <span className="dim small mono">{index + 1}.</span>
        {logo(step.provider) && <img className="logo row-logo" src={logo(step.provider)} width={14} height={14} alt="" />}
        <span className="grow ellipsis strong small">{modelLabel}</span>
        <span className="badge">{providerLabel}</span>
        <IconButton icon="chevronUp" tip={t('ModelMenu.move_up')} size={20} disabled={index === 0} onClick={() => onMove(-1)} />
        <IconButton icon="chevronDown" tip={t('ModelMenu.move_down')} size={20} disabled={index === total - 1} onClick={() => onMove(1)} />
        <IconButton icon="close" tip={t('ModelMenu.remove_from_route')} size={20} onClick={onRemove} />
      </div>
      <div className="row router-step-controls">
        <label className="row" style={{ gap: 6 }} title={t('ModelMenu.jev_rank_tip')}>
          <IntelBars level={level} />
          <span className="tiny dim">{useJev ? t('ModelMenu.jev_rank') : t('ModelMenu.intelligence_label')}</span>
          <Select
            className="input select compact tiny-select"
            value={level}
            onChange={(e) => onUpdate({ intelligence: Number(e.target.value) as 1 | 2 | 3 })}
          >
            <option value={1}>{`1 · ${t(INTEL_NAMES[1])}`}</option>
            <option value={2}>{`2 · ${t(INTEL_NAMES[2])}`}</option>
            <option value={3}>{`3 · ${t(INTEL_NAMES[3])}`}</option>
          </Select>
        </label>
        <button
          type="button"
          className={`chip tiny-chip ${step.retryRateLimit ? 'on' : ''}`}
          aria-pressed={step.retryRateLimit}
          title={
            step.retryRateLimit
              ? t('ModelMenu.retry_on_tip')
              : t('ModelMenu.retry_off_tip')
          }
          onClick={() => onUpdate({ retryRateLimit: !step.retryRateLimit })}
        >
          {step.retryRateLimit ? t('ModelMenu.retry_on') : t('ModelMenu.retry_off')}
        </button>
      </div>
    </div>
  );
}

/** A button that opens the model menu and hands back the pick, without choosing it itself. */
export function ModelPicker({ label, onPick }: { label: string; onPick: (key: string, provider: string) => void }) {
  return (
    <Popover side="top" className="model-popover" trigger={(_, toggle) => <button type="button" className="button" onClick={toggle}>{label}</button>}>
      {(close) => <Menu close={close} startTab="scoutcode" onPick={onPick} />}
    </Popover>
  );
}

/** A signed-out provider's setup (download, sign-in or key), as its model menu page has it; Claude and Grok's are their app's sign-in. */
export function ProviderSetup({ tab }: { tab: Tab }) {
  if (tab === 'claude') return <SignInEntry which="claude" />;
  if (tab === 'grok') return <GrokEntry />;
  return <SignedOut tab={tab} bare />;
}

/** Onboarding's live copy of the model menu: the same pages and sign-ins, with an X on each rail icon to take it off. */
export function ModelMenuPreview({ tab, onTab }: { tab: Tab; onTab: (t: Tab) => void }) {
  return <Menu close={() => {}} startTab={tab} tab={tab} onTab={onTab} preview />;
}

/** The model, as a menu with search and where it runs, with its logo on the left. The Code agent's leaves out the reasoning effort. */
export function ModelChip({ code = false }: { code?: boolean }) {
  const { t } = useTranslation();
  const current = useView('model');
  const models = useCore((s) => s.models);
  const home = useView('home');
  const isRouter = current.provider === 'router';
  const isHome = current.provider === 'home';
  const homeModel = isHome ? home?.find((h) => h.id === current.key) : undefined;
  const routers = useView('cfg').agentRouters ?? [];
  const router = isRouter ? routers.find((r) => r.id === current.key) ?? routers[0] : undefined;
  const chipMaker = homeModel ? homeMaker(homeModel) : router ? routerMaker(router, models) : undefined;
  const label = isRouter ? current.short || t('ModelMenu.custom_agent') : isHome ? current.short : models.find((m) => m.id === current.key)?.label ?? current.short;
  const shown = label.length > 26 ? `${label.slice(0, 25)}…` : label;
  const { name: effort } = useEffort();
  const hint = isRouter
    ? t('ModelMenu.hint_agent', { short: current.short })
    : isHome
      ? current.via ? t('ModelMenu.hint_home_via', { provider: runsOn(current.via) }) : t('ModelMenu.hint_home')
      : current.provider === 'scoutcode' && !current.via ? t('ModelMenu.model') : t('ModelMenu.hint_running', { provider: runsOn(current.via ?? current.provider) });
  const start: Tab = isRouter || isHome ? 'home' : isTab(current.provider) ? current.provider : 'scoutcode';
  const [key, setKey] = useState(0);
  return (
    <Popover align="end" side="top" className="model-popover" onOpen={() => setKey(key + 1)} trigger={(open, toggle) => (
      <button type="button" className={`chip model-chip ${open ? 'open' : ''}`} title={code || !effort ? hint : t('ModelMenu.reasoning_effort_title', { hint, effort })} onClick={toggle}>
        <MakerIcon id={current.key} name={label} provider={current.provider} size={14} maker={chipMaker} />
        <span className="ellipsis">{shown}</span>
        {!code && effort && <span className="chip-effort">{effort}</span>}
        <Icon name="chevronDown" size={12} />
      </button>
    )}>
      {(close) => <Menu key={key} close={close} startTab={start} />}
    </Popover>
  );
}


/** A model's name and, off ScoutCode, where it runs. */
export function useModelName(m?: Partial<ModelRef> | null): string {
  const { t } = useTranslation();
  const models = useCore((s) => s.models);
  const home = useView('home');
  if (!m?.key) return '';
  if (m.provider === 'router' || m.key === 'router') return t('ModelMenu.custom_agent');
  if (m.provider === 'home') return home?.find((h) => h.id === m.key)?.name ?? m.key;
  const key = m.key;
  const found = models.find(
    (x) =>
      x.id === key ||
      x.openrouterId === key ||
      x.nvidiaId === key ||
      x.opencodeId === key ||
      x.kiloId === key ||
      x.copilotId === key ||
      x.devinId === key ||
      x.kiroId === key ||
      x.antigravityId === key ||
      x.vibeId === key ||
      x.codebuddyId === key ||
      x.minimaxId === key ||
      x.museId === key ||
      x.codexId === key ||
      x.claudeId === key ||
      x.grokId === key ||
      x.hermesId === key
  );
  let label = found?.label;
  if (!label) {
    const s = key.split('/').pop()?.split(':')[0] ?? key;
    label = s === 'auto' ? t('ModelMenu.auto') : s;
  }
  if (!m.provider || m.provider === 'scoutcode') return label;
  return `${label} · ${runsOn(m.provider)}`;
}

function ModelListRow({ m, n, onRemove }: { m: ModelRef; n: number; onRemove: () => void }) {
  const { t } = useTranslation();
  const name = useModelName(m);
  return (
    <div className="fallback-row">
      <span className="dim small">{n}.</span>
      {logo(m.provider) && <img className="logo row-logo" src={logo(m.provider)} width={13} height={13} alt="" />}
      <span className="grow ellipsis">{name}</span>
      <IconButton icon="close" tip={t('ModelMenu.remove')} size={22} onClick={onRemove} />
    </div>
  );
}

/** Models in the order they're tried, with a picker to add up to `max`. */
export function ModelList({ value, onChange, max = 3 }: { value: ModelRef[]; onChange: (v: ModelRef[]) => void; max?: number }) {
  const { t } = useTranslation();
  const add = (key: string, provider: string) => {
    if (!value.some((m) => m.key === key && m.provider === provider)) onChange([...value, { key, provider }]);
  };
  return (
    <div className="fallback-list">
      {value.map((m, i) => <ModelListRow key={`${m.provider}:${m.key}`} m={m} n={i + 1} onRemove={() => onChange(value.filter((_, j) => j !== i))} />)}
      {value.length < max && <div><ModelPicker label={value.length ? t('ModelMenu.add_another') : t('ModelMenu.add_a_model')} onPick={add} /></div>}
    </div>
  );
}
