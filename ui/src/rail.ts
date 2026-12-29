import { useSyncExternalStore } from 'react';
import { t, type TranslationKey } from './i18n';

/** The API-key providers built in (`ADDITIONAL` in config.rs). Each is a provider on the rail like any other. */
const API_TABS = ['ovh', 'google', 'deepseek', 'cohere', 'experiential', 'cloudflare', 'zai', 'agnes', 'vercel', 'commandcode', 'groq', 'inferenceport'] as const;
/** The API-key providers: the built-in ones, and the user's own (`new_custom_id` in config.rs). */
export type ApiTab = (typeof API_TABS)[number] | `custom-${string}`;

/** The model menu's rail: the providers (and pages) it shows down its left side, in the order the user put them. */
export type Tab = 'home' | 'scoutcode' | 'claude' | 'codex' | 'grok' | 'openrouter' | 'nvidia' | 'opencode' | 'kilo' | 'copilot' | 'devin' | 'kiro' | 'antigravity' | 'vibe' | 'codebuddy' | 'minimax' | 'muse' | 'freebuff' | 'hermes' | 'local' | 'chatbots' | ApiTab;

// Claude and Grok are also chatbots: their pages hold both the chatbot and its models.
// Home holds the models admins set, run on the user's linked providers, and the user's custom agents.
export const TABS: [Tab, string][] = [
  ['home', 'Home'], ['codex', 'Codex'], ['claude', 'Claude'], ['grok', 'Grok'], ['chatbots', 'Other chatbots'],
  ['scoutcode', 'ScoutCode'], ['openrouter', 'OpenRouter'], ['nvidia', 'NVIDIA NIM'], ['opencode', 'OpenCode'], ['kilo', 'Kilo Code'],
  ['copilot', 'GitHub Copilot'], ['devin', 'Devin'], ['kiro', 'Kiro'], ['antigravity', 'Antigravity'], ['vibe', 'Mistral Vibe'], ['codebuddy', 'CodeBuddy'], ['minimax', 'MiniMax Code'], ['muse', 'Muse Code'], ['freebuff', 'Freebuff'], ['hermes', 'Hermes'], ['local', 'Local models'],
  ['ovh', 'OVH Cloud'], ['google', 'Google AI Studio'], ['deepseek', 'DeepSeek API'], ['cohere', 'Cohere'], ['experiential', 'Experiential Labs'],
  ['cloudflare', 'Cloudflare Workers AI'], ['zai', 'Z.ai API'], ['agnes', 'Agnes AI'], ['vercel', 'Vercel AI Gateway'], ['commandcode', 'Command Code'],
  ['groq', 'Groq'], ['inferenceport', 'InferencePort AI'],
];

/** The user's own providers, which are tabs too. The store sets them whenever the settings change. */
let custom: { id: string; name: string }[] = [];
export function setCustomTabs(list: { id: string; name: string }[]) {
  custom = list;
}

const isCustomTab = (t: unknown): t is `custom-${string}` => typeof t === 'string' && t.startsWith('custom-');
export const isApiTab = (t: unknown): t is ApiTab => API_TABS.some((id) => id === t) || isCustomTab(t);

/** Every tab there is: the built-in ones, then the user's own providers. */
export const allTabs = (): Tab[] => [...TABS.map(([t]) => t), ...custom.map((c) => c.id).filter(isCustomTab)];
const TAB_KEYS: Partial<Record<Tab, TranslationKey>> = { home: 'App.page_home', chatbots: 'ModelMenu.tab_chatbots', local: 'ModelMenu.local_models' };
export const tabName = (tab: Tab): string => {
  const key = TAB_KEYS[tab];
  return key ? t(key) : TABS.find(([id]) => id === tab)?.[1] ?? custom.find((c) => c.id === tab)?.name ?? tab;
};
export const isTab = (t: unknown): t is Tab => TABS.some(([id]) => id === t) || isCustomTab(t);

/** What onboarding starts a new user's rail with. They can add or remove the rest there. */
export const DEFAULT_RAIL: Tab[] = ['home', 'scoutcode', 'kilo', 'opencode', 'claude', 'codex'];

const KEY = 'scout.railOrder';
/** Before the rail could be ordered, providers were hidden from the full list instead. */
const LEGACY_HIDDEN = 'scout.hiddenProviders';
/** Set once Home has been put on a rail saved before it existed. */
const HOME_ADDED = 'scout.railHomeAdded';
/** The CLI providers added since rails could be saved, which a rail saved before one existed gets once. */
const NEW_PROVIDERS = ['codebuddy', 'minimax'] as const;
/** The ones of those that rails have been given already. */
const ACP_ADDED = 'scout.railProvidersAdded';
/** How CodeBuddy alone was remembered, before there were more. */
const CODEBUDDY_ADDED = 'scout.railCodebuddyAdded';
/** Where "Additional Providers" stood on a rail saved while the API-key providers shared that one tab. */
const API_AT = 'scout.railApiAt';

function read(key: string): unknown {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null');
  } catch {
    return null;
  }
}

/**
 * A rail from before Home had a Custom agents tab ("router") instead, which Home took over: Home goes first once, and
 * after that stays where the user puts it (or off, if they take it off).
 */
function withHome(saved: unknown[]): unknown[] {
  let added = false;
  try {
    added = localStorage.getItem(HOME_ADDED) === '1';
    localStorage.setItem(HOME_ADDED, '1');
  } catch {
    // Added again next run.
  }
  if (added || saved.includes('home')) return saved;
  return ['home', ...saved.filter((t) => t !== 'router')];
}

/**
 * CodeBuddy and MiniMax Code are major providers, so a rail saved before one existed gets it once, after the
 * other CLI providers. After that it stays where the user puts it (or off, if they take it off).
 */
function withNewProviders(saved: unknown[]): unknown[] {
  let added: unknown[] = [];
  try {
    const was = read(ACP_ADDED);
    added = Array.isArray(was) ? was : localStorage.getItem(CODEBUDDY_ADDED) === '1' ? ['codebuddy'] : [];
    localStorage.setItem(ACP_ADDED, JSON.stringify(NEW_PROVIDERS));
  } catch {
    // Added again next run.
  }
  const missing = NEW_PROVIDERS.filter((t) => !added.includes(t) && !saved.includes(t));
  if (!missing.length) return saved;
  const anchors = ['codebuddy', 'vibe', 'antigravity', 'kiro', 'codex', 'claude'];
  const at = Math.max(...saved.map((t, i) => (anchors.includes(t as string) ? i : -1)));
  if (at < 0) return [...saved, ...missing];
  return [...saved.slice(0, at + 1), ...missing, ...saved.slice(at + 1)];
}

/** Where the linked API-key providers go on a rail that had "Additional Providers", until `adoptLinked` puts them there. */
let apiAt: number | null = null;

function load(): Tab[] {
  const saved = read(KEY);
  if (Array.isArray(saved)) {
    const list = withNewProviders(withHome(saved));
    const next = [...new Set(list.filter(isTab))];
    const cut = list.indexOf('additional');
    if (cut >= 0) {
      apiAt = new Set(list.slice(0, cut).filter(isTab)).size;
      try {
        localStorage.setItem(API_AT, String(apiAt));
      } catch {
        // They're left off the rail, and can be added from its + button.
      }
    } else {
      const at = read(API_AT);
      if (typeof at === 'number') apiAt = at;
    }
    if (next.length !== saved.length || next.some((t, i) => t !== saved[i])) save(next);
    return next;
  }
  const legacy = read(LEGACY_HIDDEN);
  const hidden: unknown[] = Array.isArray(legacy) ? legacy : [];
  const shown = TABS.map(([t]) => t).filter((t) => !isApiTab(t) && !hidden.includes(t));
  if (!hidden.includes('additional')) apiAt = shown.length;
  return shown;
}

let rail: Tab[] = [];
rail = load();
const subs = new Set<() => void>();

function save(next: Tab[]) {
  rail = [...new Set(next)];
  try {
    localStorage.setItem(KEY, JSON.stringify(rail));
  } catch {
    // Kept for this run only.
  }
}

export function setRail(next: Tab[]) {
  save(next);
  subs.forEach((f) => f());
}

/**
 * The API-key providers used to share one tab, "Additional Providers". A rail that had it gets the ones the user has
 * linked in its place, once, when the app knows which those are; the rest can be added like any other provider.
 */
export function adoptLinked(linked: string[]) {
  if (apiAt === null) return;
  const at = apiAt;
  apiAt = null;
  try {
    localStorage.removeItem(API_AT);
  } catch {
    // Asked again next run, when they're already on the rail.
  }
  const add = [...new Set(linked)].filter((t): t is ApiTab => isApiTab(t) && !rail.includes(t));
  if (!add.length) return;
  const next = [...rail.slice(0, at), ...add, ...rail.slice(at)];
  // A PC with no rail of its own keeps none: onboarding may still seed one.
  if (hasSavedRail()) return setRail(next);
  rail = next;
  subs.forEach((f) => f());
}

/** Whether this PC has a rail of its own yet (onboarding seeds one if not). */
export function hasSavedRail(): boolean {
  try {
    return localStorage.getItem(KEY) !== null;
  } catch {
    return false;
  }
}

/** Sets the starting rail before anything that shows it has rendered, so nothing animates out. */
export function seedRail(next: Tab[]) {
  save(next);
}

export function useRail(): Tab[] {
  return useSyncExternalStore(
    (f) => {
      subs.add(f);
      return () => subs.delete(f);
    },
    () => rail,
  );
}
