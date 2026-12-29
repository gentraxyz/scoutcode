// Two small stores: `core`, what Rust last said, and `ui`, what's only about this window.
import { useSyncExternalStore } from 'react';
import { flushSync } from 'react-dom';
import { listen } from '@tauri-apps/api/event';
import { invoke, type AdditionalProvider, type Item, type Model, type Snapshot, type Statics, type View } from './api';
import { adoptLinked, setCustomTabs } from './rail';

const reducedMotion = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null;

/** The view transition in flight, from either store. */
let moving: ViewTransition | null = null;
/** How many transitions in flight want each class on <html>: one that's cut short by the next must not take off a
 *  class the next one put on too. */
const marked = new Map<string, number>();
/** The prompt box and the chat's first message, as styles.css names them for a `box-move first-send` transition. */
const PROMPT_BOX = '.home-prompt .input-box, .main-body > .chat > .composer .input-box';
const SENT_MESSAGE = '.main-body > .chat:not(.app-chat) .transcript .user-row';

/** `morph` says when a change rearranges the window (a page, a panel, a dialog): the old look then cross-fades into the
 *  new one through a view transition, where the WebView has them, instead of snapping. The state itself changes at once.
 *  It can answer with classes for <html> to wear during that transition (they pick what moves on its own, styles.css). */
export function createStore<T>(initial: T, morph?: (prev: T, patch: Partial<T>) => boolean | string) {
  let state = initial;
  /** What the window shows. It trails `state` from the moment a view transition is asked for until the WebView has
   *  taken its picture of the old look: anything drawn in between (the other store changing, say) would otherwise
   *  already show the new state, and nothing would be left to animate. */
  let shown = initial;
  let held = false;
  const subs = new Set<() => void>();
  const notify = () => {
    shown = state;
    subs.forEach((f) => f());
  };
  const apply = (patch: Partial<T>, marks = ''): ViewTransition | undefined => {
    const prev = state;
    state = { ...state, ...patch };
    // Shown with the held change, when its transition starts.
    if (held) return;
    const how = morph && 'startViewTransition' in document && !reducedMotion?.matches && !document.hidden && morph(prev, patch);
    if (!how) return void notify();
    const names = `${marks} ${how === true ? '' : how}`.split(' ').filter(Boolean);
    const root = document.documentElement;
    for (const n of names) {
      marked.set(n, (marked.get(n) ?? 0) + 1);
      root.classList.add(n);
    }
    // A first message rises out of the box it was typed in: `--sent-rise` is how far under its place in the chat
    // that box was (`vt-sent-in` in styles.css).
    const boxTop = names.includes('first-send') ? document.querySelector(PROMPT_BOX)?.getBoundingClientRect().top : undefined;
    held = true;
    const vt = document.startViewTransition(() => {
      held = false;
      flushSync(notify);
      const sent = boxTop === undefined ? null : document.querySelector(SENT_MESSAGE);
      if (sent) root.style.setProperty('--sent-rise', `${Math.min(Math.max(boxTop! - sent.getBoundingClientRect().top, 40), 360)}px`);
    });
    moving = vt;
    const done = () => {
      if (moving === vt) moving = null;
      for (const n of names) {
        const left = (marked.get(n) ?? 1) - 1;
        marked.set(n, left);
        if (left === 0) root.classList.remove(n);
      }
    };
    vt.finished.then(done, done);
    return vt;
  };
  return {
    get: () => state,
    /** For drawing (the hooks below): `get` is the truth, this is what's on screen. */
    shown: () => shown,
    set(patch: Partial<T>) {
      apply(patch);
    },
    /** `set` with classes for <html> to wear while its view transition runs. */
    transit: apply,
    subscribe(f: () => void) {
      subs.add(f);
      return () => subs.delete(f);
    },
  };
}

export type CoreState = { view: View; models: Model[]; items: Item[]; statics: Statics };
/** The classes for a transition that moves the prompt box (styles.css): `box-move` lets the box glide to its new
 *  place, and `first-send` lets the chat's only message rise in (a name on more than one row would cancel it all). */
export const boxMove = (items: Item[]) => (items.filter((i) => i.kind === 'user').length === 1 ? 'box-move first-send' : 'box-move');

export const core = createStore<CoreState>(null as unknown as CoreState, (prev, patch) => {
  // On the chat page the box sits mid-window on a blank chat and at the bottom of a started one. Home's own first
  // message changes the page too (CodePrompt in Home.tsx), and a change that lands mid-transition just shows.
  if (!prev || !patch.items || moving || ui.get().page !== 'chat' || ui.get().settings) return false;
  return (prev.items.length === 0) !== (patch.items.length === 0) && boxMove(patch.items);
});

/** A tab in the panel: one of its pages, the New Tab page, a sub-agent's work (by its tool item's id), a background
 *  shell. */
export type DockTab = 'terminal' | `terminal:${number}` | 'changes' | 'files' | 'games' | 'social' | 'review' | 'new' | `new:${number}` | `task:${number}` | `shell:${string}`;
/** A coding agent's own terminal app that can hold a chat (`app` on a chat, AppChat.tsx). */
export type CliApp = 'freebuff';
export type SettingsTab = 'appearance' | 'preferences' | 'agents' | 'providers' | 'router' | 'skills' | 'mcp' | 'account' | 'updates' | 'logs';

export const ui = createStore({
  sidebar: true,
  /** Home (the page the app opens on: the Code prompt box, Home.tsx), one agent's chat ('agent', Agent.tsx), the Code
   *  agent ('code', CodeAgent.tsx), one of its Code Agents (the coding chats, 'chat'), or another page. */
  page: 'home' as 'home' | 'agent' | 'code' | 'chat' | 'mission',
  /** What the sidebar lists (AgentSidebar): the Code agent with the code chats, or the agents. */
  sideView: (localStorage.getItem('scout.sideView') === 'agents' ? 'agents' : 'code') as 'code' | 'agents',
  /** The Usage popup is up (over whatever page is open, like Settings). */
  usageOpen: false,
  /** The Scout Season popup is up (Season.tsx). */
  seasonOpen: false,
  /** The first-run setup is showing: on first run, or reopened from Settings. */
  onboarding: false,
  /** Which setup: all of it, only signing in and meeting an agent (from the Agent page), or only ScoutCode's steps (from Home's offer). */
  onboardingMode: 'full' as 'full' | 'agent' | 'code',
  dockOpen: false,
  dockTab: 'new' as DockTab,
  /** The panel's open tabs, in the strip's order. */
  dockTabs: [] as DockTab[],
  /** The folder each terminal tab's shell is in, for its title. */
  termFolders: {} as Record<string, string>,
  /** Restart to update was pressed: the window shows that it's installing until it closes. */
  restarting: false,
  /** A file the Files tab should open, from a double click in Changes or a file link in a reply. */
  openFile: null as string | null,
  /** The line to show in it, from a link like src/main.rs:42. */
  openLine: null as number | null,
  editorDirty: false,
  settings: null as SettingsTab | null,
  deleting: null as { id: string; title: string } | null,
  /** The window was asked to close and "Close Scout?" is up. */
  /** A model marked uncensored was picked before the account could use it: the popup asks, then `pick` picks it. */
  uncensored: null as { name: string; pick: () => void } | null,
  renaming: null as string | null,
  /** The folder picker is up, to add a project ('temp': to open a folder as a temporary project). */
  pickingFolder: false as boolean | 'temp',
  /** The same picker is up, to attach files to the message. */
  pickingFiles: false,
  input: '',
  attachments: [] as string[],
  focusEpoch: 0,
  findOpen: false,
  findEpoch: 0,
  dropping: false,
  /** The floating game card is up. In the panel, the game is open when the panel shows its tab. */
  gameOpen: false,
  /** The floating music player card is up. Closing it keeps music playing in the background. */
  musicOpen: false,
}, (prev, patch) =>
  // Dialogs (Settings, delete, the pickers) don't count: they animate themselves, and in a view transition the named
  // sidebar, chat and dock are drawn over the root picture, so the dialog would be hidden under them until it ends.
  ('page' in patch && patch.page !== prev.page) || ('sidebar' in patch && patch.sidebar !== prev.sidebar)
    || ('dockOpen' in patch && patch.dockOpen !== prev.dockOpen));

export function useCore<T>(pick: (s: CoreState) => T): T {
  return useSyncExternalStore(core.subscribe, () => pick(core.shown()));
}

export function useView<K extends keyof View>(key: K): View[K] {
  return useSyncExternalStore(core.subscribe, () => core.shown().view[key]);
}

export function useUi<T>(pick: (s: ReturnType<typeof ui.get>) => T): T {
  return useSyncExternalStore(ui.subscribe, () => pick(ui.shown()));
}

export function focusComposer() {
  ui.set({ focusEpoch: ui.get().focusEpoch + 1 });
}

/**
 * Starts listening, then reads where things stand. What arrives before the snapshot is held back, and only what's newer
 * than the snapshot is then applied: Rust sends each change once, so one lost here would stay lost.
 */
/** The built-in additional providers, as the snapshot gave them: the user's own are added to them from each new view. */
let builtIn: AdditionalProvider[] = [];

function withCustom(statics: Statics, view: View): Statics {
  const custom = view.cfg?.customProviders ?? [];
  setCustomTabs(custom);
  const additionalProviders = [
    ...builtIn,
    ...custom.map((c): AdditionalProvider => ({ id: c.id, name: c.name, needsKey: false, note: `${c.kind === 'anthropic' ? 'Anthropic API' : 'OpenAI-compatible API'} at ${c.url}`, keyUrl: '', keyLink: '', keyHint: 'API key', accountHint: '', keyNote: '', custom: c })),
  ];
  return { ...statics, additionalProviders };
}

export async function connect() {
  let ready = false;
  const held: { seq: number; apply: () => void }[] = [];
  const on = <T extends { seq: number }>(name: string, apply: (payload: T) => void) =>
    listen<T>(name, ({ payload }) => {
      if (ready) apply(payload);
      else held.push({ seq: payload.seq, apply: () => apply(payload) });
    });
  await on<{ seq: number; data: Partial<View> }>('view', (p) => {
    const view = { ...core.get().view, ...p.data };
    core.set(p.data.cfg ? { view, statics: withCustom(core.get().statics, view) } : { view });
  });
  await on<{ seq: number; data: Model[] }>('models', (p) => core.set({ models: p.data }));
  await on<{ seq: number; reset: boolean; items?: Item[]; changes?: { at: number; item: Item }[] }>('items', (p) => {
    if (p.reset) return core.set({ items: p.items ?? [] });
    const items = core.get().items.slice();
    for (const c of p.changes ?? []) items[c.at] = c.item;
    core.set({ items });
  });
  const { seq, view, models, items, ...statics } = await invoke<Snapshot & { seq: number }>('snapshot');
  builtIn = statics.additionalProviders;
  core.set({ view, models, items, statics: withCustom(statics as Statics, view) });
  adoptLinked((view.cfg?.additional ?? []).map((l) => l.id));
  ready = true;
  for (const h of held) if (h.seq > seq) h.apply();
}
