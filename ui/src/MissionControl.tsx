// IDE (formerly Mission Control): the project in a full code editor, opened from the Code page's "Switch to IDE". An activity bar (files, search, outline,
// source control), editor tabs that keep their edits while you move between them (and come back after a restart), a
// terminal panel, quick open (Ctrl+P, with @ for symbols and : for lines), a command palette (Ctrl+Shift+P), Scout
// actions on the selection, and a status bar. One CodeMirror view shows whichever tab is in front; each tab keeps its
// own editor state, so undo history, selection and scroll survive switching. When Scout (or anything else) changes an
// open file, only the changed part is swapped in and flashed, so the caret and scroll stay where they were.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { basicSetup, EditorView } from 'codemirror';
import { Compartment, EditorState, StateEffect, StateField, type Extension, type Range } from '@codemirror/state';
import { Decoration, keymap, showTooltip, type DecorationSet, type Tooltip } from '@codemirror/view';
import { LanguageDescription } from '@codemirror/language';
import { languages } from '@codemirror/language-data';
import { act, invoke } from './api';
import { Composer } from './Composer';
import { Transcript } from './Transcript';
import { ChangesTab, editorTheme, highlight, TerminalSession } from './Dock';
import { Resizer } from './Sidebar';
import { createStore, focusComposer, ui, useUi, useView } from './store';
import { Icon, IconButton, MenuItem, Modal, Spinner } from './widgets';
import { t, useTranslation, type TranslationKey } from './i18n';
import './mission.css';

const WIN = navigator.userAgent.includes('Windows');
/** The same file, however its path was spelt: Windows paths ignore case and take either slash. */
const keyOf = (p: string) => (WIN ? p.replaceAll('/', '\\').toLowerCase() : p);
const baseName = (p: string) => p.split(/[\\/]/).pop() ?? p;
const dirName = (p: string) => p.replace(/[\\/][^\\/]*$/, '');
const sepOf = (root: string) => (root.includes('\\') ? '\\' : '/');
const join = (root: string, rel: string) => `${root.replace(/[\\/]+$/, '')}${sepOf(root)}${rel.replaceAll('/', sepOf(root))}`;
/** `path` relative to `root`, with `/`, or the whole path when it's somewhere else. */
const relTo = (root: string, path: string) => {
  const r = keyOf(root.replace(/[\\/]+$/, '')) + (WIN ? '\\' : '/');
  return keyOf(path).startsWith(r) ? path.slice(r.length).replaceAll('\\', '/') : path;
};
/** Whether `path` is `dir` or inside it. */
const within = (path: string, dir: string) => { const a = keyOf(path), b = keyOf(dir.replace(/[\\/]+$/, '')); return a === b || a.startsWith(b + (WIN ? '\\' : '/')); };
const copy = (text: string) => { void navigator.clipboard.writeText(text).catch(() => {}); };

type Side = 'explorer' | 'search' | 'outline' | 'scm';
type Tab = { path: string; saved: string; crlf: boolean; mtime: number | null; blocked: string | null; image: string | null; dirty: boolean; lang: string; stale: boolean; touched: number };
type FileRead = { text: string; crlf: boolean; mtime: number | null; blocked: string | null; dir: boolean; image: string | null };
type Node = { name: string; path: string; dir: boolean };
type Term = { id: number; cwd: string };
type MenuEntry = { label: string; icon?: string; keys?: string; run: () => void; disabled?: boolean; danger?: boolean } | 'sep';
type Confirm = { title: string; body: string; ok: string; danger?: boolean; run: () => void | Promise<void> };

const SIDE_KEY = 'scout:missionLayout';
const TABS_KEY = 'scout:missionTabs';
const RECENT_KEY = 'scout:missionRecent';
const SIDES: (Side | null)[] = ['explorer', 'search', 'outline', 'scm', null];
function savedLayout() {
  let v: Record<string, unknown> = {};
  try { v = JSON.parse(localStorage.getItem(SIDE_KEY) ?? '{}'); } catch { /* defaults */ }
  const num = (x: unknown, lo: number, hi: number, d: number) => (Number(x) >= lo && Number(x) <= hi ? Number(x) : d);
  return {
    side: (SIDES.includes(v.side as Side) ? v.side : 'explorer') as Side | null,
    sideWidth: num(v.sideWidth, 180, 520, 260),
    panel: !!v.panel,
    panelHeight: num(v.panelHeight, 100, 800, 240),
    agent: v.agent !== false,
    agentWidth: num(v.agentWidth, 300, 900, 400),
    wrap: !!v.wrap,
    fontSize: num(v.fontSize, 9, 28, 13),
    autoSave: !!v.autoSave,
    selTips: v.selTips !== false,
  };
}
function savedRecent(): string[] {
  try { const v = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]'); return Array.isArray(v) ? v.filter((x) => typeof x === 'string').slice(0, 40) : []; } catch { return []; }
}

/** Everything Mission Control shows, kept while the page is closed so tabs and layout come back as they were. */
export const mc = createStore({
  tabs: [] as Tab[],
  active: null as string | null,
  ...savedLayout(),
  expanded: [] as string[],
  palette: null as null | 'files' | 'commands' | 'symbols' | 'line',
  /** A tab with edits the user asked to close: the dialog asks whether to save them. */
  confirmClose: null as string | null,
  /** A question to answer before something that can't easily be undone (delete, replace in files). */
  confirm: null as Confirm | null,
  terms: [] as Term[],
  term: null as number | null,
  error: null as string | null,
  /** Bumped to make the explorer read its folders again. */
  treeEpoch: 0,
  /** A new file or folder being named, in `dir`. */
  creating: null as null | { dir: string; folder: boolean },
  /** The explorer row being renamed. */
  renaming: null as string | null,
  searchFocus: 0,
  menu: null as null | { x: number; y: number; items: MenuEntry[] },
  /** Git's view of the project: each changed file's status letter, and the folders that hold one. */
  git: {} as Record<string, string>,
  gitDirs: {} as Record<string, string>,
  gitEpoch: 0,
  recent: savedRecent(),
});
mc.subscribe(() => {
  const s = mc.get();
  try {
    localStorage.setItem(SIDE_KEY, JSON.stringify({ side: s.side, sideWidth: s.sideWidth, panel: s.panel, panelHeight: s.panelHeight, agent: s.agent, agentWidth: s.agentWidth, wrap: s.wrap, fontSize: s.fontSize, autoSave: s.autoSave, selTips: s.selTips }));
    if (restored) localStorage.setItem(TABS_KEY, JSON.stringify({ tabs: s.tabs.map((x) => x.path), active: s.active }));
    localStorage.setItem(RECENT_KEY, JSON.stringify(s.recent));
  } catch { /* layout just isn't kept */ }
});
const useMc = <T,>(pick: (s: ReturnType<typeof mc.get>) => T): T => useSyncExternalStore(mc.subscribe, () => pick(mc.get()));

/** Where the caret is, in its own store: it changes on every key, and only the status bar and outline care. */
const caret = createStore({ line: 1, col: 1, selected: 0, lines: 1 });
/** Bumped (after a pause) when the text in front changes, for the outline. */
const docTick = createStore({ n: 0 });

/** The project Mission Control has open, for the helpers outside components. */
let currentRoot = '';
let restored = false;

// ---------- editor states ----------

/** Each tab's editor state while it isn't in front. The tab in front lives in `view`. */
const states = new Map<string, EditorState>();
let view: EditorView | null = null;
const language = new Compartment();
const wrapping = new Compartment();
const EMPTY = EditorState.create({ doc: '', extensions: [EditorState.readOnly.of(true)] });

const tabOf = (path: string | null) => (path ? mc.get().tabs.find((x) => keyOf(x.path) === keyOf(path)) : undefined);
const isActive = (path: string) => { const a = mc.get().active; return !!a && keyOf(a) === keyOf(path); };
/** The newest state of a tab: the view's when it's in front. */
const stateOf = (path: string) => (view && isActive(path) ? view.state : states.get(keyOf(path)));

function patchTab(path: string, patch: Partial<Tab>) {
  mc.set({ tabs: mc.get().tabs.map((x) => (keyOf(x.path) === keyOf(path) ? { ...x, ...patch } : x)) });
}

function reportCaret(s: EditorState) {
  const sel = s.selection.main;
  const line = s.doc.lineAt(sel.head);
  const next = { line: line.number, col: sel.head - line.from + 1, selected: Math.abs(sel.to - sel.from), lines: s.doc.lines };
  const c = caret.get();
  if (c.line !== next.line || c.col !== next.col || c.selected !== next.selected || c.lines !== next.lines) caret.set(next);
}

async function languageFor(path: string): Promise<{ ext: Extension; name: string }> {
  const desc = LanguageDescription.matchFilename(languages, baseName(path));
  if (!desc) return { ext: [], name: 'Plain Text' };
  try {
    return { ext: await desc.load(), name: desc.name };
  } catch {
    return { ext: [], name: desc.name };
  }
}

// Lines that just changed on disk light up for a moment.
const flashEffect = StateEffect.define<{ from: number; to: number } | null>();
const flashField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    deco = deco.map(tr.changes);
    for (const e of tr.effects) {
      if (!e.is(flashEffect)) continue;
      if (!e.value) { deco = Decoration.none; continue; }
      const doc = tr.state.doc;
      const a = doc.lineAt(Math.min(e.value.from, doc.length)).number;
      const b = doc.lineAt(Math.min(Math.max(e.value.from, e.value.to), doc.length)).number;
      const marks: Range<Decoration>[] = [];
      for (let n = a; n <= Math.min(b, a + 400); n++) marks.push(Decoration.line({ class: 'mc-flash' }).range(doc.line(n).from));
      deco = Decoration.set(marks);
    }
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});
let flashTimer = 0;
function clearFlashSoon() {
  clearTimeout(flashTimer);
  flashTimer = window.setTimeout(() => { if (view && view.state.field(flashField, false)?.size) view.dispatch({ effects: flashEffect.of(null) }); }, 1800);
}

// A small bar over the selection: Scout's actions on it.
function selectionTips(state: EditorState): readonly Tooltip[] {
  const r = state.selection.main;
  if (r.empty || !mc.get().selTips || state.sliceDoc(r.from, Math.min(r.to, r.from + 200)).trim() === '') return [];
  return [{
    pos: r.from,
    above: true,
    strictSide: false,
    arrow: false,
    create: () => {
      const dom = document.createElement('div');
      dom.className = 'mc-seltip';
      const add = (label: string, kind: ScoutKind, title: string) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = label;
        b.title = title;
        b.onmousedown = (e) => e.preventDefault();
        b.onclick = () => void scoutDo(kind);
        dom.appendChild(b);
      };
      add(t('MissionControl.act_ask'), 'ask', t('MissionControl.ask_scout_tip'));
      add(t('MissionControl.act_explain'), 'explain', t('MissionControl.act_explain_tip'));
      add(t('MissionControl.act_fix'), 'fix', t('MissionControl.act_fix_tip'));
      add(t('MissionControl.act_tests'), 'tests', t('MissionControl.act_tests_tip'));
      return { dom };
    },
  }];
}
const selTipField = StateField.define<readonly Tooltip[]>({
  create: selectionTips,
  update: (tips, tr) => (tr.docChanged || tr.selection ? selectionTips(tr.state) : tips),
  provide: (f) => showTooltip.computeN([f], (s) => s.field(f)),
});

const autoSaveTimers = new Map<string, number>();
/** Where each editor state's file is now: a rename moves it, and the state's handlers read it from here. */
const pathRefs = new Map<string, { path: string }>();
let tickTimer = 0;

function makeState(file: string, text: string, lang: Extension): EditorState {
  const ref = { path: file };
  pathRefs.set(keyOf(file), ref);
  return EditorState.create({
    doc: text,
    extensions: [
      keymap.of([
        { key: 'Mod-s', preventDefault: true, run: () => { void saveTab(ref.path); return true; } },
        { key: 'Alt-z', preventDefault: true, run: () => { toggleWrap(); return true; } },
      ]),
      basicSetup,
      editorTheme,
      highlight,
      language.of(lang),
      wrapping.of(mc.get().wrap ? EditorView.lineWrapping : []),
      flashField,
      selTipField,
      EditorView.updateListener.of((u) => {
        if (u.docChanged) {
          const path = ref.path;
          const x = tabOf(path);
          // Compare lengths first: most edits change it, and it's far cheaper than the whole text.
          const dirty = !!x && (u.state.doc.length !== x.saved.length || u.state.doc.toString() !== x.saved);
          if (x && x.dirty !== dirty) patchTab(path, { dirty });
          if (dirty && mc.get().autoSave) {
            clearTimeout(autoSaveTimers.get(keyOf(path)));
            autoSaveTimers.set(keyOf(path), window.setTimeout(() => { autoSaveTimers.delete(keyOf(path)); if (tabOf(path)?.dirty) void saveTab(path); }, 1000));
          }
          clearTimeout(tickTimer);
          tickTimer = window.setTimeout(() => docTick.set({ n: docTick.get().n + 1 }), 350);
        }
        if (u.docChanged || u.selectionSet) reportCaret(u.state);
      }),
    ],
  });
}

/** Brings a state up to date with the editor's settings, which may have changed while it waited in the background. */
function settle(v: EditorView) {
  const want = mc.get().wrap;
  const has = v.contentDOM.classList.contains('cm-lineWrapping');
  if (want !== has) v.dispatch({ effects: wrapping.reconfigure(want ? EditorView.lineWrapping : []) });
  if (v.state.field(flashField, false)?.size) clearFlashSoon();
}

/** Puts `path`'s tab in front, keeping the one that was there. */
function activate(path: string | null) {
  const prev = mc.get().active;
  if (prev && view) states.set(keyOf(prev), view.state);
  mc.set({ active: path });
  if (path) remember(path);
  if (!view) return;
  const next = path ? states.get(keyOf(path)) : undefined;
  view.setState(next ?? EMPTY);
  if (next) settle(view);
  reportCaret(view.state);
  docTick.set({ n: docTick.get().n + 1 });
  if (next && !tabOf(path)?.blocked) requestAnimationFrame(() => view?.focus());
}

/** The files opened lately, newest first, for quick open. */
function remember(path: string) {
  if (!restored) return;
  const r = mc.get().recent;
  if (r[0] && keyOf(r[0]) === keyOf(path)) return;
  mc.set({ recent: [path, ...r.filter((x) => keyOf(x) !== keyOf(path))].slice(0, 40) });
}

type Find = { query: string; caseSensitive: boolean; regex: boolean };
const findRe = (f: Find, flags = '') => { try { return new RegExp(f.regex ? f.query : f.query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), (f.caseSensitive ? '' : 'i') + flags); } catch { return null; } };

/** Goes to `line`: the whole line selected, or just the match of `find` (or `word`) in it. */
function jumpTo(line: number, opts?: { find?: Find; word?: string; start?: boolean }) {
  if (!view) return;
  const doc = view.state.doc;
  const l = doc.line(Math.min(Math.max(1, line), doc.lines));
  let anchor = l.from, head = opts?.start ? l.from : l.to;
  const re = opts?.find ? findRe(opts.find) : opts?.word ? new RegExp(`\\b${opts.word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`) : null;
  const m = re?.exec(l.text);
  if (m) { anchor = l.from + m.index; head = anchor + m[0].length; } else if (opts?.word) { head = anchor = l.from + (l.text.length - l.text.trimStart().length); }
  view.dispatch({ selection: { anchor, head }, effects: EditorView.scrollIntoView(anchor, { y: 'center' }) });
  view.focus();
}

/** Opens a file in its own tab (or goes to its tab), at `line` when given. */
export async function openFile(path: string, line?: number, find?: Find) {
  if (tabOf(path)) {
    activate(tabOf(path)!.path);
    if (line) jumpTo(line, { find });
    return;
  }
  try {
    const [r, lang] = await Promise.all([invoke<FileRead>('file_read', { path }), languageFor(path)]);
    if (r.dir) return revealFolder(path);
    // Opened twice in a row before the first read finished.
    if (tabOf(path)) return activate(tabOf(path)!.path);
    states.set(keyOf(path), makeState(path, r.text, lang.ext));
    const tab: Tab = { path, saved: r.text, crlf: r.crlf, mtime: r.mtime, blocked: r.blocked, image: r.image, dirty: false, lang: lang.name, stale: false, touched: 0 };
    // A new tab goes just after the one in front, like an editor's.
    const tabs = mc.get().tabs.slice();
    const at = tabs.findIndex((x) => isActive(x.path));
    tabs.splice(at < 0 ? tabs.length : at + 1, 0, tab);
    mc.set({ tabs, error: null });
    activate(path);
    if (line) jumpTo(line, { find });
  } catch (e) {
    mc.set({ error: t('MissionControl.open_failed', { name: baseName(path), error: String(e) }) });
  }
}

async function saveTab(path: string): Promise<boolean> {
  const x = tabOf(path);
  const s = stateOf(path);
  if (!x || !s || x.blocked) return false;
  const text = s.doc.toString();
  try {
    const mtime = await invoke<number | null>('file_save', { path: x.path, text, crlf: x.crlf });
    // Typing may have gone on while it saved: it's only clean if the text is still what was written.
    const now = stateOf(path)?.doc.toString() ?? text;
    patchTab(path, { saved: text, mtime, dirty: now !== text, stale: false });
    mc.set({ error: null, gitEpoch: mc.get().gitEpoch + 1 });
    return true;
  } catch (e) {
    mc.set({ error: String(e) });
    return false;
  }
}

async function saveAll() {
  for (const x of mc.get().tabs) if (x.dirty) await saveTab(x.path);
}

/** Closes a tab, asking first when it has edits (unless `force`). */
function closeTab(path: string, force = false) {
  const x = tabOf(path);
  if (!x) return;
  if (x.dirty && !force) return mc.set({ confirmClose: x.path });
  const tabs = mc.get().tabs;
  const i = tabs.findIndex((y) => keyOf(y.path) === keyOf(path));
  const rest = tabs.filter((_, j) => j !== i);
  const wasActive = isActive(path);
  states.delete(keyOf(path));
  pathRefs.delete(keyOf(path));
  if (wasActive) {
    // Take the tab out of the store before showing the next, so activate doesn't keep the closed one's state.
    mc.set({ tabs: rest, active: null, confirmClose: null });
    activate(rest[Math.min(i, rest.length - 1)]?.path ?? null);
  } else {
    mc.set({ tabs: rest, confirmClose: null });
  }
}

/** Closes the tabs `pick` chooses that have no unsaved edits; ones with edits stay. */
function closeWhere(pick: (x: Tab, i: number) => boolean) {
  const doomed = mc.get().tabs.filter((x, i) => pick(x, i) && !x.dirty).map((x) => x.path);
  for (const p of doomed) closeTab(p);
}

function cycleTab(step: number) {
  const { tabs, active } = mc.get();
  if (tabs.length < 2) return;
  const i = tabs.findIndex((x) => active && keyOf(x.path) === keyOf(active));
  activate(tabs[(i + step + tabs.length) % tabs.length].path);
}

function moveTab(from: string, to: string, after: boolean) {
  const tabs = mc.get().tabs.slice();
  const i = tabs.findIndex((x) => keyOf(x.path) === keyOf(from));
  if (i < 0 || keyOf(from) === keyOf(to)) return;
  const [x] = tabs.splice(i, 1);
  let j = tabs.findIndex((y) => keyOf(y.path) === keyOf(to));
  if (j < 0) return;
  if (after) j++;
  tabs.splice(j, 0, x);
  mc.set({ tabs });
}

/** Reads open files that changed on disk again; a tab with edits is marked instead of losing them. */
async function checkDisk() {
  for (const x of mc.get().tabs) {
    const m = await invoke<number | null>('file_mtime', { path: x.path }).catch(() => x.mtime);
    if (m === x.mtime) continue;
    const now = tabOf(x.path);
    if (!now) continue;
    if (now.dirty) { patchTab(x.path, { stale: true, mtime: m }); continue; }
    await reloadTab(x.path, true);
  }
}

/** Loads the file from disk again. `inPlace` swaps in only what changed, keeping the caret, scroll and undo. */
async function reloadTab(path: string, inPlace = false) {
  const x = tabOf(path);
  if (!x) return;
  const r = await invoke<FileRead>('file_read', { path }).catch(() => null);
  if (!r || r.dir) return;
  const s = stateOf(path);
  if (inPlace && s && !r.blocked && !x.blocked) {
    const old = s.doc.toString();
    if (old === r.text) return patchTab(path, { mtime: r.mtime, crlf: r.crlf, stale: false });
    let a = 0;
    const max = Math.min(old.length, r.text.length);
    while (a < max && old.charCodeAt(a) === r.text.charCodeAt(a)) a++;
    let b = 0;
    while (b < max - a && old.charCodeAt(old.length - 1 - b) === r.text.charCodeAt(r.text.length - 1 - b)) b++;
    const insert = r.text.slice(a, r.text.length - b);
    // The new text is what's saved, so the change doesn't count as an edit.
    patchTab(path, { saved: r.text, crlf: r.crlf, mtime: r.mtime, dirty: false, stale: false, touched: Date.now() });
    const spec = { changes: { from: a, to: old.length - b, insert }, effects: flashEffect.of({ from: a, to: a + insert.length }) };
    if (view && isActive(path)) { view.dispatch(spec); clearFlashSoon(); } else if (s) states.set(keyOf(path), s.update(spec).state);
    return;
  }
  const lang = await languageFor(path);
  const fresh = makeState(path, r.text, lang.ext);
  if (view && isActive(path)) {
    view.setState(fresh);
    settle(view);
    reportCaret(fresh);
  } else {
    states.set(keyOf(path), fresh);
  }
  patchTab(path, { saved: r.text, crlf: r.crlf, mtime: r.mtime, blocked: r.blocked, image: r.image, dirty: false, stale: false, lang: lang.name });
}

function toggleWrap() {
  mc.set({ wrap: !mc.get().wrap });
  if (view) settle(view);
}
const zoom = (step: number) => mc.set({ fontSize: step === 0 ? 13 : Math.max(9, Math.min(28, mc.get().fontSize + step)) });

function toggleTerminal() {
  const { panel, terms } = mc.get();
  if (panel) return mc.set({ panel: false });
  if (!terms.length) return newTerminal();
  mc.set({ panel: true });
}

/** Mission Control's shells are numbered from 9001, apart from the panel's. */
let nextTerm = 9001;
function newTerminal(cwd = currentRoot) {
  const id = nextTerm++;
  mc.set({ terms: [...mc.get().terms, { id, cwd }], term: id, panel: true });
}
function closeTerminal(id: number) {
  const terms = mc.get().terms.filter((x) => x.id !== id);
  mc.set({ terms, term: mc.get().term === id ? terms[terms.length - 1]?.id ?? null : mc.get().term, panel: terms.length > 0 && mc.get().panel });
}

// ---------- Scout ----------

type ScoutKind = 'ask' | 'explain' | 'fix' | 'tests' | 'refactor' | 'docs';
const PROMPTS: Record<Exclude<ScoutKind, 'ask'>, TranslationKey> = {
  explain: 'MissionControl.prompt_explain',
  fix: 'MissionControl.prompt_fix',
  tests: 'MissionControl.prompt_tests',
  refactor: 'MissionControl.prompt_refactor',
  docs: 'MissionControl.prompt_docs',
};

/** What's selected in the tab in front, quoted for a message: or just the file, when nothing is. */
function quoteSelection(file?: string): string | null {
  const root = currentRoot;
  if (file) return `\`${relTo(root, file)}\``;
  const x = tabOf(mc.get().active);
  if (!x || !view) return null;
  const s = view.state;
  const sel = s.selection.main;
  const rel = relTo(root, x.path);
  if (sel.empty) return `\`${rel}\``;
  const a = s.doc.lineAt(sel.from).number;
  const b = s.doc.lineAt(sel.to).number;
  const lang = rel.split('.').pop() ?? '';
  return `\`${rel}\` (lines ${a}${b !== a ? `–${b}` : ''}):\n\`\`\`${lang}\n${s.sliceDoc(sel.from, sel.to)}\n\`\`\``;
}

/** Puts text in the message box of the Scout panel (or the chat, from anywhere else), after what's there. */
function toComposer(text: string) {
  const had = ui.get().input;
  if (ui.get().page === 'mission') mc.set({ agent: true });
  else ui.set({ page: 'chat' });
  ui.set({ input: had ? `${had}\n${text}` : text });
  requestAnimationFrame(focusComposer);
}

/** Hands the selection (or a file) to Scout: quoted in the message box for `ask`, or sent with an instruction. */
async function scoutDo(kind: ScoutKind, file?: string) {
  const quote = quoteSelection(file);
  if (!quote) return;
  if (kind === 'ask') return toComposer(`${t('MissionControl.prompt_in')} ${quote}\n`);
  const text = `${t(PROMPTS[kind])}\n\n${quote}`;
  mc.set({ agent: true });
  // Busy or blocked: it waits in the message box instead, to send when ready.
  const taken = await invoke<boolean>('send', { text, files: [], steer: false }).catch(() => false);
  if (!taken) toComposer(text);
}

// ---------- files and folders ----------

const dirCache = new Map<string, Node[]>();
const refreshTree = () => { dirCache.clear(); mc.set({ treeEpoch: mc.get().treeEpoch + 1, gitEpoch: mc.get().gitEpoch + 1 }); };

/** Moves the tabs (and their editor states) of `from`, or of files inside it, to their new path under `to`. */
function retarget(from: string, to: string) {
  const s = mc.get();
  const map = (p: string) => (within(p, from) ? to + p.slice(from.replace(/[\\/]+$/, '').length) : p);
  if (view && s.active) states.set(keyOf(s.active), view.state);
  for (const x of s.tabs) {
    if (!within(x.path, from)) continue;
    const st = states.get(keyOf(x.path));
    states.delete(keyOf(x.path));
    if (st) states.set(keyOf(map(x.path)), st);
    const ref = pathRefs.get(keyOf(x.path));
    pathRefs.delete(keyOf(x.path));
    if (ref) { ref.path = map(x.path); pathRefs.set(keyOf(ref.path), ref); }
  }
  mc.set({
    tabs: s.tabs.map((x) => (within(x.path, from) ? { ...x, path: map(x.path) } : x)),
    active: s.active ? map(s.active) : null,
    expanded: s.expanded.map(map),
    recent: s.recent.map(map),
  });
}

async function renamePath(from: string, to: string): Promise<string | null> {
  if (from === to) return null;
  try {
    await invoke('path_rename', { from, to });
    retarget(from, to);
    refreshTree();
    return null;
  } catch (e) {
    return String(e);
  }
}

function askDelete(path: string, dir: boolean) {
  const name = baseName(path);
  mc.set({
    confirm: {
      title: t(dir ? 'MissionControl.delete_folder_title' : 'MissionControl.delete_file_title', { name }),
      body: t(WIN ? 'MissionControl.delete_recycle' : 'MissionControl.delete_forever'),
      ok: t('MissionControl.delete'),
      danger: true,
      run: async () => {
        try {
          await invoke('path_delete', { path });
          for (const x of mc.get().tabs) if (within(x.path, path)) closeTab(x.path, true);
          mc.set({ recent: mc.get().recent.filter((x) => !within(x, path)), error: null });
          refreshTree();
        } catch (e) {
          mc.set({ error: String(e) });
        }
      },
    },
  });
}

/** Opens the explorer down to the file in front, and shows its row. */
function revealActive() {
  const a = mc.get().active;
  if (!a || !currentRoot || !within(a, currentRoot)) return mc.set({ side: 'explorer' });
  const parts = relTo(currentRoot, a).split('/').slice(0, -1);
  const add: string[] = [];
  for (let i = 1; i <= parts.length; i++) add.push(join(currentRoot, parts.slice(0, i).join('/')));
  const have = new Set(mc.get().expanded.map(keyOf));
  mc.set({ side: 'explorer', expanded: [...mc.get().expanded, ...add.filter((p) => !have.has(keyOf(p)))] });
  setTimeout(() => document.querySelector('.mc-side .mc-tree-row.selected')?.scrollIntoView({ block: 'center' }), 120);
}

/** A folder a link pointed at: opened in the explorer when it's in the project, else in the system's file manager. */
function revealFolder(path: string) {
  if (!currentRoot || !within(path, currentRoot)) return void invoke('reveal', { path });
  const parts = relTo(currentRoot, path).split('/').filter(Boolean);
  const add = parts.map((_, i) => join(currentRoot, parts.slice(0, i + 1).join('/')));
  const have = new Set(mc.get().expanded.map(keyOf));
  mc.set({ side: 'explorer', expanded: [...mc.get().expanded, ...add.filter((p) => !have.has(keyOf(p)))] });
  setTimeout(() => document.querySelector(`.mc-side .mc-tree-row[title="${CSS.escape(parts.join('/'))}"]`)?.scrollIntoView({ block: 'center' }), 120);
}

function openMenu(e: { clientX: number; clientY: number; preventDefault: () => void; stopPropagation: () => void }, items: MenuEntry[]) {
  e.preventDefault();
  e.stopPropagation();
  mc.set({ menu: { x: e.clientX, y: e.clientY, items } });
}

function pathMenu(path: string, dir: boolean, root: string): MenuEntry[] {
  const folder = dir ? path : dirName(path);
  return [
    ...(dir ? [] : [{ label: t('MissionControl.menu_open'), icon: 'file', run: () => void openFile(path) }, 'sep' as const]),
    { label: t('MissionControl.menu_new_file'), icon: 'plus', run: () => startCreate(folder, false) },
    { label: t('MissionControl.menu_new_folder'), icon: 'folderPlus', run: () => startCreate(folder, true) },
    'sep',
    { label: t('MissionControl.menu_rename'), icon: 'pencil', keys: 'F2', run: () => mc.set({ renaming: path }) },
    { label: t('MissionControl.delete'), icon: 'trash', keys: 'Del', danger: true, run: () => askDelete(path, dir) },
    'sep',
    { label: t('MissionControl.menu_copy_path'), icon: 'copy', run: () => copy(path) },
    { label: t('MissionControl.menu_copy_rel'), icon: 'copy', run: () => copy(relTo(root, path)) },
    { label: t('MissionControl.menu_reveal_os'), icon: 'folderOpen', run: () => void invoke('reveal', { path }) },
    { label: t('MissionControl.menu_open_terminal'), icon: 'terminal', run: () => newTerminal(folder) },
    'sep',
    { label: t('MissionControl.menu_ask_file'), icon: 'sparkle', run: () => void scoutDo('ask', path) },
    ...(dir ? [] : [{ label: t('MissionControl.menu_explain_file'), icon: 'sparkle', run: () => void scoutDo('explain', path) }]),
  ];
}

function startCreate(dir: string, folder: boolean) {
  const e = mc.get().expanded;
  const open = keyOf(dir) === keyOf(currentRoot) || e.some((x) => keyOf(x) === keyOf(dir));
  mc.set({ side: 'explorer', creating: { dir, folder }, renaming: null, expanded: open ? e : [...e, dir] });
}

// ---------- git ----------

type Changes = { repo: string; files: { path: string; status: string }[] };
const GIT_CLASS: Record<string, string> = { M: 'mc-git-m', A: 'mc-git-a', U: 'mc-git-a', '?': 'mc-git-a', D: 'mc-git-d', R: 'mc-git-r' };

function useGit(root: string) {
  const filesEpoch = useView('filesEpoch');
  const epoch = useMc((s) => s.gitEpoch);
  const [focus, setFocus] = useState(0);
  useEffect(() => {
    const f = () => setFocus((n) => n + 1);
    window.addEventListener('focus', f);
    return () => window.removeEventListener('focus', f);
  }, []);
  useEffect(() => {
    if (!root) return mc.set({ git: {}, gitDirs: {} });
    let stale = false;
    const timer = setTimeout(() => {
      invoke<Changes>('changes_load', { cwd: root }).then((r) => {
        if (stale) return;
        const git: Record<string, string> = {};
        const dirs: Record<string, string> = {};
        const top = keyOf(root.replace(/[\\/]+$/, ''));
        for (const f of r.files) {
          const abs = join(r.repo.replaceAll('/', sepOf(root)), f.path);
          git[keyOf(abs)] = f.status;
          // Every folder up to the project shows that something inside it changed.
          let d = dirName(abs);
          while (d.length > 1 && keyOf(d).startsWith(top) && keyOf(d) !== top) {
            const k = keyOf(d);
            if (!dirs[k] || f.status === 'M') dirs[k] = f.status;
            d = dirName(d);
          }
        }
        mc.set({ git, gitDirs: dirs });
      }, () => { if (!stale) mc.set({ git: {}, gitDirs: {} }); });
    }, 250);
    return () => { stale = true; clearTimeout(timer); };
  }, [root, filesEpoch, epoch, focus]);
}

// ---------- explorer ----------

let dragging: string | null = null;

function NameRow({ depth, initial, folder, onDone }: { depth: number; initial: string; folder: boolean; onDone: (name: string | null) => Promise<string | null> }) {
  const { t } = useTranslation();
  const [name, setName] = useState(initial);
  const [error, setError] = useState('');
  const box = useRef<HTMLInputElement>(null);
  const ended = useRef(false);
  useEffect(() => {
    const b = box.current;
    if (!b) return;
    b.focus();
    // Like an editor: the name is selected without its extension.
    const dot = folder ? -1 : initial.lastIndexOf('.');
    b.setSelectionRange(0, dot > 0 ? dot : initial.length);
  }, []); // eslint-disable-line
  const finish = async (keep: boolean) => {
    if (ended.current) return;
    ended.current = true;
    const err = await onDone(keep ? name.trim() : null);
    // A name that didn't work stays open to fix.
    if (err) { ended.current = false; setError(err); }
  };
  return (
    <div className="mc-newfile" style={{ paddingLeft: 8 + depth * 12 }}>
      <div className="row">
        <span className="mc-tree-space" />
        <FileIcon name={name || 'x'} dir={folder} />
        <input
          ref={box}
          className="input"
          placeholder={folder ? t('MissionControl.new_folder_placeholder') : t('MissionControl.new_file_placeholder')}
          value={name}
          onChange={(e) => { setName(e.target.value); setError(''); }}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Enter') void finish(true);
            if (e.key === 'Escape') { e.preventDefault(); void finish(false); }
          }}
          onBlur={() => { if (!error) void finish(name.trim() !== initial && name.trim() !== ''); }}
        />
      </div>
      {error && <div className="tiny red">{error}</div>}
    </div>
  );
}

function CreateRow({ dir, folder, depth }: { dir: string; folder: boolean; depth: number }) {
  const { t } = useTranslation();
  return (
    <NameRow depth={depth} initial="" folder={folder} onDone={async (name) => {
      const rel = name?.replace(/^[\\/]+/, '');
      if (!rel) { mc.set({ creating: null }); return null; }
      const path = join(dir, rel);
      try {
        await invoke('path_create', { path, dir: folder });
      } catch (e) {
        const s = String(e);
        return s.includes('already there') ? t('MissionControl.file_exists') : s;
      }
      mc.set({ creating: null });
      // The folders on the way to it open, so it shows.
      const parts = rel.split(/[\\/]/).slice(0, folder ? undefined : -1);
      const add = parts.map((_, i) => join(dir, parts.slice(0, i + 1).join('/')));
      mc.set({ expanded: [...mc.get().expanded, ...add] });
      refreshTree();
      if (!folder) void openFile(path);
      return null;
    }} />
  );
}

function Folder({ dir, depth, root }: { dir: string; depth: number; root: string }) {
  const { t } = useTranslation();
  const epoch = useMc((s) => s.treeEpoch);
  const filesEpoch = useView('filesEpoch');
  const expanded = useMc((s) => s.expanded);
  const active = useMc((s) => s.active);
  const tabs = useMc((s) => s.tabs);
  const creating = useMc((s) => s.creating);
  const renaming = useMc((s) => s.renaming);
  const git = useMc((s) => s.git);
  const gitDirs = useMc((s) => s.gitDirs);
  const [nodes, setNodes] = useState<Node[] | null>(() => dirCache.get(dir) ?? null);
  const [over, setOver] = useState<string | null>(null);
  useEffect(() => {
    let stale = false;
    invoke<Node[]>('dir_read', { dir }).then((n) => { if (stale) return; dirCache.set(dir, n); setNodes(n); }, () => { if (!stale) setNodes([]); });
    return () => { stale = true; };
  }, [dir, epoch, filesEpoch]);
  const open = useMemo(() => new Set(expanded.map(keyOf)), [expanded]);
  const unsaved = useMemo(() => new Set(tabs.filter((x) => x.dirty).map((x) => keyOf(x.path))), [tabs]);
  const here = creating && keyOf(creating.dir) === keyOf(dir) ? <CreateRow dir={dir} folder={creating.folder} depth={depth} /> : null;
  if (nodes === null) return depth === 0 ? <div className="mc-pad"><Spinner size={14} /></div> : null;
  if (depth === 0 && nodes.length === 0 && !here) return <div className="mc-empty small dim">{t('MissionControl.empty_folder')}</div>;
  const drop = async (target: string) => {
    const from = dragging;
    dragging = null;
    setOver(null);
    if (!from || within(target, from) || keyOf(dirName(from)) === keyOf(target)) return;
    const err = await renamePath(from, join(target, baseName(from)));
    if (err) mc.set({ error: err });
  };
  return (
    <>
      {here}
      {nodes.map((n) => {
        const k = keyOf(n.path);
        const isOpen = n.dir && open.has(k);
        const status = n.dir ? gitDirs[k] : git[k];
        if (renaming && keyOf(renaming) === k) {
          return (
            <div key={n.path}>
              <NameRow depth={depth} initial={n.name} folder={n.dir} onDone={async (name) => {
                if (!name || name === n.name) { mc.set({ renaming: null }); return null; }
                const err = await renamePath(n.path, join(dirName(n.path), name));
                if (!err) mc.set({ renaming: null });
                return err;
              }} />
              {isOpen && <Folder dir={n.path} depth={depth + 1} root={root} />}
            </div>
          );
        }
        return (
          <div key={n.path}>
            <button
              type="button"
              className={`mc-tree-row ${!n.dir && active && keyOf(active) === k ? 'selected' : ''} ${over === n.path ? 'drop' : ''} ${status ? GIT_CLASS[status] ?? '' : ''}`}
              style={{ paddingLeft: 8 + depth * 12 }}
              title={relTo(root, n.path)}
              draggable
              onDragStart={(e) => { dragging = n.path; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', n.path); }}
              onDragEnd={() => { dragging = null; setOver(null); }}
              onDragOver={(e) => { if (n.dir && dragging) { e.preventDefault(); e.stopPropagation(); if (over !== n.path) setOver(n.path); } }}
              onDragLeave={() => { if (over === n.path) setOver(null); }}
              onDrop={(e) => { if (n.dir) { e.preventDefault(); e.stopPropagation(); void drop(n.path); } }}
              onContextMenu={(e) => openMenu(e, pathMenu(n.path, n.dir, root))}
              onKeyDown={(e) => {
                if (e.key === 'F2') { e.preventDefault(); mc.set({ renaming: n.path }); }
                if (e.key === 'Delete') { e.preventDefault(); askDelete(n.path, n.dir); }
              }}
              onClick={() => {
                if (!n.dir) return void openFile(n.path);
                const e = mc.get().expanded;
                mc.set({ expanded: isOpen ? e.filter((x) => keyOf(x) !== k) : [...e, n.path] });
              }}
            >
              {n.dir ? <Icon name={isOpen ? 'chevronDown' : 'chevronRight'} size={12} /> : <span className="mc-tree-space" />}
              <FileIcon name={n.name} dir={n.dir} open={isOpen} />
              <span className="ellipsis grow mc-tree-name">{n.name}</span>
              {unsaved.has(k) && <span className="mc-dot" />}
              {status && (n.dir ? <span className="mc-git-dot" /> : <span className="mc-git-letter">{status === '?' ? 'U' : status}</span>)}
            </button>
            {isOpen && <Folder dir={n.path} depth={depth + 1} root={root} />}
          </div>
        );
      })}
    </>
  );
}

/** A small colored badge for a file's kind, like an editor's file icons. */
const KINDS: [RegExp, string, string][] = [
  [/\.(tsx?|mts|cts)$/i, 'TS', '#4d8fff'], [/\.(jsx?|mjs|cjs)$/i, 'JS', '#e5c07b'], [/\.rs$/i, 'RS', '#e3794b'],
  [/\.py$/i, 'PY', '#4ac27d'], [/\.(css|scss|less)$/i, '#', '#c678dd'], [/\.html?$/i, '<>', '#e86464'], [/\.json$/i, '{}', '#e5c07b'],
  [/\.(md|mdx)$/i, 'M', '#56b6c2'], [/\.(toml|ya?ml|ini)$/i, '⚙', '#a3a3a3'], [/\.go$/i, 'GO', '#56b6c2'], [/\.(c|h|cpp|hpp|cc)$/i, 'C', '#4d8fff'],
  [/\.(sh|ps1|bat|cmd)$/i, '$', '#4fbf7f'], [/\.astro$/i, 'A', '#f5a524'], [/\.(png|jpe?g|gif|svg|webp|ico)$/i, '▣', '#c678dd'],
  [/\.(java|kt)$/i, 'J', '#e3794b'], [/\.(cs)$/i, 'C#', '#a07de0'], [/\.(rb)$/i, 'RB', '#e86464'], [/\.(php)$/i, 'P', '#8892bf'],
  [/\.(sql)$/i, 'DB', '#e5c07b'], [/\.(vue|svelte)$/i, 'V', '#4fbf7f'], [/\.(lock)$/i, '🔒', '#a3a3a3'], [/^\.(env|gitignore|git\w*)/i, '·', '#a3a3a3'],
];
function FileIcon({ name, dir, open }: { name: string; dir: boolean; open?: boolean }) {
  if (dir) return <span className="mc-ficon dir"><Icon name={open ? 'folderOpen' : 'folder'} size={13} /></span>;
  const kind = KINDS.find(([re]) => re.test(name));
  return kind ? <span className="mc-ficon" style={{ color: kind[2] }}>{kind[1]}</span> : <span className="mc-ficon"><Icon name="file" size={13} /></span>;
}

function Explorer({ root, project }: { root: string; project: string }) {
  const { t } = useTranslation();
  const active = useMc((s) => s.active);
  const [over, setOver] = useState(false);
  // The file in front shows in the tree when its row is there.
  useEffect(() => { document.querySelector('.mc-side .mc-tree-row.selected')?.scrollIntoView({ block: 'nearest' }); }, [active]);
  return (
    <div className="mc-side-body">
      <div className="mc-side-head">
        <span className="grow ellipsis">{project.toUpperCase()}</span>
        <IconButton icon="plus" tip={t('MissionControl.new_file_tip')} size={22} onClick={() => startCreate(root, false)} />
        <IconButton icon="folderPlus" tip={t('MissionControl.new_folder_tip')} size={22} onClick={() => startCreate(root, true)} />
        <IconButton icon="eye" tip={t('MissionControl.reveal_active_tip')} size={22} onClick={revealActive} />
        <IconButton icon="refresh" tip={t('MissionControl.refresh')} size={22} onClick={refreshTree} />
        <IconButton icon="chevronUp" tip={t('MissionControl.collapse_folders')} size={22} onClick={() => mc.set({ expanded: [] })} />
      </div>
      <div
        className={`mc-scroll ${over ? 'drop' : ''}`}
        onContextMenu={(e) => { if (root && e.target === e.currentTarget) openMenu(e, [
          { label: t('MissionControl.menu_new_file'), icon: 'plus', run: () => startCreate(root, false) },
          { label: t('MissionControl.menu_new_folder'), icon: 'folderPlus', run: () => startCreate(root, true) },
          'sep',
          { label: t('MissionControl.menu_reveal_os'), icon: 'folderOpen', run: () => void invoke('reveal', { path: root }) },
          { label: t('MissionControl.menu_open_terminal'), icon: 'terminal', run: () => newTerminal(root) },
        ]); }}
        onDragOver={(e) => { if (dragging) { e.preventDefault(); setOver(true); } }}
        onDragLeave={(e) => { if (e.target === e.currentTarget) setOver(false); }}
        onDrop={async (e) => {
          e.preventDefault();
          setOver(false);
          const from = dragging;
          dragging = null;
          if (!from || keyOf(dirName(from)) === keyOf(root.replace(/[\\/]+$/, ''))) return;
          const err = await renamePath(from, join(root, baseName(from)));
          if (err) mc.set({ error: err });
        }}
      >
        {root ? <Folder dir={root} depth={0} root={root} /> : <div className="mc-empty small dim">{t('MissionControl.open_project')}</div>}
      </div>
    </div>
  );
}

// ---------- search ----------

type Hit = { path: string; line: number; text: string };

function Highlighted({ text, re }: { text: string; re: RegExp | null }) {
  if (!re) return <>{text}</>;
  const out: ReactNode[] = [];
  let at = 0;
  re.lastIndex = 0;
  for (let m = re.exec(text); m && out.length < 40; m = re.exec(text)) {
    if (!m[0]) { re.lastIndex++; continue; }
    out.push(text.slice(at, m.index), <mark key={m.index}>{m[0]}</mark>);
    at = m.index + m[0].length;
  }
  out.push(text.slice(at));
  return <>{out}</>;
}

/** "src, *.ts, !test" style file patterns: a glob matches a whole path, a name matches any folder or file of it. */
function globs(list: string): RegExp[] {
  return list.split(',').map((g) => g.trim()).filter(Boolean).map((g) => {
    const body = g.replace(/^\.?\//, '').replace(/\/$/, '').replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*\/?/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replaceAll('\u0000', '(.*/)?');
    return new RegExp(`(^|/)${body}($|/)`, 'i');
  });
}

function Search({ root }: { root: string }) {
  const { t } = useTranslation();
  const focus = useMc((s) => s.searchFocus);
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [replace, setReplace] = useState('');
  const [showReplace, setShowReplace] = useState(false);
  const [showFilters, setShowFilters] = useState(false);
  const [include, setInclude] = useState('');
  const [exclude, setExclude] = useState('');
  const [caseSensitive, setCase] = useState(false);
  const [regex, setRegex] = useState(false);
  const [word, setWord] = useState(false);
  const [tick, setTick] = useState(0);
  const [state, setState] = useState<{ hits: Hit[]; busy: boolean; error: string | null }>({ hits: [], busy: false, error: null });
  const [closed, setClosed] = useState<Set<string>>(new Set());
  const [gone, setGone] = useState<Set<string>>(new Set());
  useEffect(() => { input.current?.focus(); input.current?.select(); }, [focus]);
  // The backend gets the whole-word pattern as a regular expression.
  const q = word ? `\\b${regex ? `(?:${query})` : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b` : query;
  const isRe = regex || word;
  useEffect(() => {
    if (!query.trim() || !root) return setState({ hits: [], busy: false, error: null });
    let stale = false;
    setState((s) => ({ ...s, busy: true }));
    // Waits for a pause in typing: each search reads the whole project.
    const timer = setTimeout(() => {
      invoke<Hit[]>('files_search', { root, query: q, case: caseSensitive, regex: isRe }).then(
        (hits) => { if (!stale) { setState({ hits, busy: false, error: null }); setClosed(new Set()); setGone(new Set()); } },
        (e) => { if (!stale) setState({ hits: [], busy: false, error: String(e) }); },
      );
    }, 280);
    return () => { stale = true; clearTimeout(timer); };
  }, [q, caseSensitive, isRe, root, tick]);
  const groups = useMemo(() => {
    const inc = globs(include), exc = globs(exclude);
    const m = new Map<string, Hit[]>();
    for (const h of state.hits) {
      if (gone.has(h.path) || gone.has(`${h.path}:${h.line}`)) continue;
      if (inc.length && !inc.some((r) => r.test(h.path))) continue;
      if (exc.some((r) => r.test(h.path))) continue;
      (m.get(h.path) ?? m.set(h.path, []).get(h.path)!).push(h);
    }
    return [...m.entries()];
  }, [state.hits, include, exclude, gone]);
  const re = useMemo(() => findRe({ query: q, caseSensitive, regex: isRe }, 'g'), [q, caseSensitive, isRe]);
  const total = groups.reduce((n, [, h]) => n + h.length, 0);
  const runReplace = (paths: string[], count: number) => {
    const files = paths.length;
    mc.set({
      confirm: {
        title: t('MissionControl.replace_title', { n: count, files }),
        body: t('MissionControl.replace_body', { query, with: replace || t('MissionControl.replace_nothing') }),
        ok: t('MissionControl.replace_all'),
        run: async () => {
          // Edits waiting in open tabs go to disk first, so the replace sees them and they aren't lost.
          for (const x of mc.get().tabs) if (x.dirty && paths.some((p) => keyOf(join(root, p)) === keyOf(x.path))) await saveTab(x.path);
          try {
            // Whole word alone searches with a pattern, but the replacement is still plain text.
            const w = isRe && !regex ? replace.replaceAll('$', '$$$$') : replace;
            await invoke('files_replace', { root, paths, query: q, with: w, case: caseSensitive, regex: isRe });
            mc.set({ error: null });
            void checkDisk();
            refreshTree();
            setTick((n) => n + 1);
          } catch (e) {
            mc.set({ error: String(e) });
          }
        },
      },
    });
  };
  const toggle = (on: boolean, set: (v: boolean) => void, label: string, tip: string) => (
    <button type="button" className={`mc-toggle ${on ? 'on' : ''}`} title={tip} onClick={() => set(!on)}>{label}</button>
  );
  return (
    <div className="mc-side-body">
      <div className="mc-side-head">
        <span className="grow">{t('MissionControl.search_header')}</span>
        <IconButton icon="refresh" tip={t('MissionControl.refresh')} size={22} onClick={() => setTick(tick + 1)} />
        <IconButton icon="chevronUp" tip={t('MissionControl.collapse_all')} size={22} onClick={() => setClosed(new Set(groups.map(([p]) => p)))} />
        <IconButton icon="close" tip={t('MissionControl.clear_search')} size={22} onClick={() => { setQuery(''); setReplace(''); input.current?.focus(); }} />
      </div>
      <div className="mc-search-wrap">
        <button type="button" className="mc-search-twist" title={t('MissionControl.toggle_replace')} onClick={() => setShowReplace(!showReplace)}>
          <Icon name={showReplace ? 'chevronDown' : 'chevronRight'} size={12} />
        </button>
        <div className="mc-search-fields">
          <div className="mc-search-box">
            <input ref={input} className="input" placeholder={t('MissionControl.search_placeholder')} value={query} onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') setTick(tick + 1); }} />
            {toggle(caseSensitive, setCase, 'Aa', t('MissionControl.match_case'))}
            {toggle(word, setWord, 'ab', t('MissionControl.whole_word'))}
            {toggle(regex, setRegex, '.*', t('MissionControl.use_regex'))}
          </div>
          {showReplace && (
            <div className="mc-search-box">
              <input className="input" placeholder={t('MissionControl.replace_placeholder')} value={replace} onChange={(e) => setReplace(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && total) runReplace(groups.map(([p]) => p), total); }} />
              <button type="button" className="mc-toggle" disabled={!total} title={t('MissionControl.replace_all_tip')} onClick={() => runReplace(groups.map(([p]) => p), total)}>
                <Icon name="check" size={13} />
              </button>
            </div>
          )}
        </div>
      </div>
      <div className="mc-search-meta tiny dim row">
        <span className="grow ellipsis">
          {state.busy ? t('MissionControl.searching') : state.error ? <span className="red">{state.error}</span> : query.trim() ? t('MissionControl.search_results', { n: `${total}${state.hits.length >= 2000 ? '+' : ''}`, files: groups.length }) : ''}
        </span>
        <button type="button" className={`mc-toggle ${showFilters || include || exclude ? 'on' : ''}`} title={t('MissionControl.filters_tip')} onClick={() => setShowFilters(!showFilters)}>…</button>
      </div>
      {showFilters && (
        <div className="mc-filters">
          <label className="tiny dim">{t('MissionControl.files_include')}</label>
          <input className="input" placeholder="src, *.ts" value={include} onChange={(e) => setInclude(e.target.value)} />
          <label className="tiny dim">{t('MissionControl.files_exclude')}</label>
          <input className="input" placeholder="*.test.ts, dist" value={exclude} onChange={(e) => setExclude(e.target.value)} />
        </div>
      )}
      <div className="mc-scroll">
        {groups.map(([path, hits]) => {
          const shut = closed.has(path);
          return (
            <div key={path}>
              <div className="mc-hit-file-row">
                <button type="button" className="mc-tree-row mc-hit-file" onClick={() => { const n = new Set(closed); if (shut) n.delete(path); else n.add(path); setClosed(n); }}
                  onContextMenu={(e) => openMenu(e, pathMenu(join(root, path), false, root))}>
                  <Icon name={shut ? 'chevronRight' : 'chevronDown'} size={12} />
                  <FileIcon name={baseName(path)} dir={false} />
                  <span className="ellipsis grow"><span className="strong">{baseName(path)}</span> <span className="tiny dim">{path.slice(0, -baseName(path).length)}</span></span>
                  <span className="mc-count">{hits.length}</span>
                </button>
                <span className="mc-hit-tools">
                  {showReplace && <IconButton icon="check" tip={t('MissionControl.replace_file_tip')} size={20} onClick={() => runReplace([path], hits.length)} />}
                  <IconButton icon="close" tip={t('MissionControl.dismiss')} size={20} onClick={() => setGone(new Set(gone).add(path))} />
                </span>
              </div>
              {!shut && hits.map((h) => (
                <div key={h.line} className="mc-hit-row">
                  <button type="button" className="mc-hit" title={`${path}:${h.line}`} onClick={() => void openFile(join(root, path), h.line, { query: q, caseSensitive, regex: isRe })}>
                    <span className="ellipsis">
                      {showReplace && replace !== '' ? <ReplacePreview text={h.text} re={re} with={replace} regex={regex} /> : <Highlighted text={h.text} re={re} />}
                    </span>
                    <span className="tiny dim">{h.line}</span>
                  </button>
                  <span className="mc-hit-tools"><IconButton icon="close" tip={t('MissionControl.dismiss')} size={18} onClick={() => setGone(new Set(gone).add(`${path}:${h.line}`))} /></span>
                </div>
              ))}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** A matched line as the replace would leave it: the old text struck out, the new beside it. */
function ReplacePreview({ text, re, with: w, regex }: { text: string; re: RegExp | null; with: string; regex: boolean }) {
  if (!re) return <>{text}</>;
  const out: ReactNode[] = [];
  let at = 0;
  re.lastIndex = 0;
  for (let m = re.exec(text); m && out.length < 40; m = re.exec(text)) {
    if (!m[0]) { re.lastIndex++; continue; }
    const groups = m;
    const next = regex ? w.replace(/\$(\d+|&)/g, (_, g: string) => (g === '&' ? groups[0] : groups[Number(g)] ?? '')) : w;
    out.push(text.slice(at, m.index), <del key={`d${m.index}`}>{m[0]}</del>, <ins key={`i${m.index}`}>{next}</ins>);
    at = m.index + m[0].length;
  }
  out.push(text.slice(at));
  return <>{out}</>;
}

// ---------- outline ----------

type Sym = { name: string; kind: string; line: number; depth: number };
const SYMBOL_RULES: [RegExp, string, number][] = [
  // [pattern, kind, which group is the name]
  [/^(\s*)(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/, 'class', 2],
  [/^(\s*)(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/, 'function', 2],
  [/^(\s*)(?:export\s+)?(?:declare\s+)?(?:interface|type)\s+([A-Za-z_$][\w$]*)/, 'type', 2],
  [/^(\s*)(?:export\s+)?(?:declare\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/, 'enum', 2],
  [/^(\s*)(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>/, 'function', 2],
  [/^(\s*)(?:export\s+)?(?:const|let|var)\s+([A-Z][\w$]*)\s*(?::[^=]+)?=\s*(?:createStore|React\.memo|memo|forwardRef|styled|\{|\[)/, 'variable', 2],
  [/^(\s+)(?:(?:public|private|protected|static|async|readonly|override|get|set)\s+)*(?!(?:if|for|while|switch|catch|return|function|else|do|new|await|typeof)\b)([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\([^)]*\)\s*(?::\s*[^{]+)?\{\s*$/, 'method', 2],
  [/^(\s*)(?:pub(?:\([^)]*\))?\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+"[^"]*"\s+)?fn\s+([A-Za-z_]\w*)/, 'function', 2],
  [/^(\s*)(?:pub(?:\([^)]*\))?\s+)?(?:struct|union)\s+([A-Za-z_]\w*)/, 'class', 2],
  [/^(\s*)(?:pub(?:\([^)]*\))?\s+)?enum\s+([A-Za-z_]\w*)/, 'enum', 2],
  [/^(\s*)(?:pub(?:\([^)]*\))?\s+)?trait\s+([A-Za-z_]\w*)/, 'type', 2],
  [/^(\s*)impl(?:<[^>]*>)?\s+(?:[\w:<>, ]+\s+for\s+)?([A-Za-z_][\w:]*)/, 'impl', 2],
  [/^(\s*)(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_]\w*)/, 'module', 2],
  [/^(\s*)(?:async\s+)?def\s+([A-Za-z_]\w*)/, 'function', 2],
  [/^(\s*)class\s+([A-Za-z_]\w*)\s*[(:]/, 'class', 2],
  [/^()func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/, 'function', 2],
  [/^()type\s+([A-Za-z_]\w*)\s+(?:struct|interface)/, 'class', 2],
];
const KIND_BADGE: Record<string, [string, string]> = {
  class: ['C', '#e5c07b'], function: ['ƒ', '#c678dd'], method: ['m', '#c678dd'], type: ['T', '#56b6c2'], enum: ['E', '#e3794b'],
  variable: ['V', '#4d8fff'], impl: ['I', '#56b6c2'], module: ['{}', '#a3a3a3'], heading: ['#', '#56b6c2'], selector: ['#', '#c678dd'],
};

/** The symbols of a file worth jumping to, found line by line: good enough for most languages, no language server needed. */
const symbolCache = new WeakMap<object, { lang: string; syms: Sym[] }>();
function symbolsOf(state: EditorState | undefined, lang: string): Sym[] {
  if (!state) return [];
  // The text is immutable: the same document has the same symbols, whichever panel asks.
  const hit = symbolCache.get(state.doc);
  if (hit && hit.lang === lang) return hit.syms;
  const syms = findSymbols(state, lang);
  symbolCache.set(state.doc, { lang, syms });
  return syms;
}

function findSymbols(state: EditorState, lang: string): Sym[] {
  const out: Sym[] = [];
  const md = /markdown/i.test(lang);
  const css = /css|less|sass/i.test(lang);
  let fence = false;
  const n = Math.min(state.doc.lines, 20000);
  for (let i = 1; i <= n && out.length < 2000; i++) {
    const text = state.doc.line(i).text;
    if (md) {
      if (/^\s*```/.test(text)) fence = !fence;
      const h = !fence && /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(text);
      if (h) out.push({ name: h[2], kind: 'heading', line: i, depth: h[1].length - 1 });
      continue;
    }
    if (css) {
      const s = /^([^\s@}][^{]*?)\s*\{/.exec(text);
      if (s) out.push({ name: s[1].trim(), kind: 'selector', line: i, depth: 0 });
      continue;
    }
    if (text.length > 400 || /^\s*(\/\/|#|\*|\/\*)/.test(text)) continue;
    for (const [re, kind, g] of SYMBOL_RULES) {
      const m = re.exec(text);
      if (!m) continue;
      const indent = m[1].replace(/\t/g, '    ').length;
      out.push({ name: m[g], kind, line: i, depth: Math.min(6, Math.floor(indent / 2)) });
      break;
    }
  }
  // Depths as steps from the shallowest, so a file indented throughout still starts at the left.
  const least = Math.min(...out.map((s) => s.depth), 99);
  const levels = [...new Set(out.map((s) => s.depth))].sort((a, b) => a - b);
  return out.map((s) => ({ ...s, depth: least === 99 ? 0 : levels.indexOf(s.depth) }));
}

function useSymbols(): Sym[] {
  const tick = useSyncExternalStore(docTick.subscribe, () => docTick.get().n);
  const active = useMc((s) => s.active);
  const lang = useMc((s) => tabOf(s.active)?.lang ?? '');
  return useMemo(() => (active ? symbolsOf(stateOf(active), lang) : []), [tick, active, lang]); // eslint-disable-line
}

function SymbolBadge({ kind }: { kind: string }) {
  const [label, color] = KIND_BADGE[kind] ?? ['·', '#a3a3a3'];
  return <span className="mc-ficon" style={{ color }}>{label}</span>;
}

function Outline() {
  const { t } = useTranslation();
  const symbols = useSymbols();
  const active = useMc((s) => s.active);
  const line = useSyncExternalStore(caret.subscribe, () => caret.get().line);
  const [filter, setFilter] = useState('');
  const shown = filter ? symbols.filter((s) => fuzzy(filter.toLowerCase(), s.name.toLowerCase()) >= 0) : symbols;
  let current = -1;
  for (let i = 0; i < shown.length; i++) if (shown[i].line <= line) current = i;
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => { list.current?.querySelector('.mc-tree-row.selected')?.scrollIntoView({ block: 'nearest' }); }, [current]);
  return (
    <div className="mc-side-body">
      <div className="mc-side-head"><span className="grow">{t('MissionControl.outline_header')}</span></div>
      <div className="mc-search-box"><input className="input" placeholder={t('MissionControl.outline_filter')} value={filter} onChange={(e) => setFilter(e.target.value)} /></div>
      <div className="mc-scroll mc-outline" ref={list}>
        {!active && <div className="mc-empty small dim">{t('MissionControl.outline_none')}</div>}
        {active && shown.length === 0 && <div className="mc-empty small dim">{t('MissionControl.outline_empty')}</div>}
        {shown.map((s, i) => (
          <button key={`${s.line}:${s.name}`} type="button" className={`mc-tree-row ${i === current ? 'selected' : ''}`} style={{ paddingLeft: 12 + (filter ? 0 : s.depth) * 12 }} onClick={() => jumpTo(s.line, { word: s.kind === 'heading' || s.kind === 'selector' ? undefined : s.name, start: true })}>
            <SymbolBadge kind={s.kind} />
            <span className="ellipsis grow">{s.name}</span>
            <span className="tiny dim">{s.line}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

// ---------- quick open and commands ----------

let fileList: { root: string; files: string[]; at: number } | null = null;

/** How well `q` matches `s` in order, or -1 when it doesn't: runs, word starts and the file name score higher. */
function fuzzy(q: string, s: string): number {
  const name = s.slice(s.lastIndexOf('/') + 1);
  let qi = 0, score = 0, last = -2;
  for (let i = 0; i < s.length && qi < q.length; i++) {
    if (s[i] !== q[qi]) continue;
    score += i === last + 1 ? 6 : 1;
    if (i === 0 || '/._- '.includes(s[i - 1])) score += 4;
    last = i;
    qi++;
  }
  if (qi < q.length) return -1;
  if (name.startsWith(q)) score += 25; else if (name.includes(q)) score += 12;
  return score - s.length * 0.02;
}

type Command = { id: string; label: string; keys?: string; run: () => void };

function commands(root: string): Command[] {
  const s = mc.get();
  const active = s.active;
  const on = (b: boolean) => (b ? ' ✓' : '');
  return [
    { id: 'files', label: t('MissionControl.cmd_go_to_file'), keys: 'Ctrl+P', run: () => mc.set({ palette: 'files' }) },
    { id: 'symbol', label: t('MissionControl.cmd_go_to_symbol'), keys: 'Ctrl+Shift+O', run: () => mc.set({ palette: 'symbols' }) },
    { id: 'line', label: t('MissionControl.cmd_go_to_line'), keys: 'Ctrl+G', run: () => mc.set({ palette: 'line' }) },
    { id: 'save', label: t('MissionControl.cmd_save'), keys: 'Ctrl+S', run: () => { if (active) void saveTab(active); } },
    { id: 'saveAll', label: t('MissionControl.cmd_save_all'), keys: 'Ctrl+Alt+S', run: () => void saveAll() },
    { id: 'autoSave', label: t('MissionControl.cmd_auto_save') + on(s.autoSave), run: () => mc.set({ autoSave: !mc.get().autoSave }) },
    { id: 'new', label: t('MissionControl.cmd_new_file'), keys: 'Ctrl+N', run: () => startCreate(root, false) },
    { id: 'newFolder', label: t('MissionControl.cmd_new_folder'), run: () => startCreate(root, true) },
    { id: 'rename', label: t('MissionControl.cmd_rename'), keys: 'F2', run: () => { if (active) { revealActive(); mc.set({ renaming: active }); } } },
    { id: 'delete', label: t('MissionControl.cmd_delete'), run: () => { if (active) askDelete(active, false); } },
    { id: 'close', label: t('MissionControl.cmd_close_editor'), keys: 'Ctrl+W', run: () => { if (active) closeTab(active); } },
    { id: 'closeOthers', label: t('MissionControl.cmd_close_others'), run: () => closeWhere((x) => !isActive(x.path)) },
    { id: 'closeSaved', label: t('MissionControl.cmd_close_saved'), run: () => closeWhere(() => true) },
    { id: 'closeAll', label: t('MissionControl.cmd_close_all'), run: () => closeWhere(() => true) },
    { id: 'revert', label: t('MissionControl.cmd_revert'), run: () => { if (active) void reloadTab(active); } },
    { id: 'copyPath', label: t('MissionControl.cmd_copy_path'), run: () => { if (active) copy(active); } },
    { id: 'copyRel', label: t('MissionControl.cmd_copy_rel'), run: () => { if (active) copy(relTo(root, active)); } },
    { id: 'revealOs', label: t('MissionControl.menu_reveal_os'), run: () => { if (active) void invoke('reveal', { path: active }); } },
    { id: 'explorer', label: t('MissionControl.cmd_show_explorer'), keys: 'Ctrl+Shift+E', run: () => mc.set({ side: 'explorer' }) },
    { id: 'reveal', label: t('MissionControl.cmd_reveal_active'), run: revealActive },
    { id: 'search', label: t('MissionControl.cmd_search_files'), keys: 'Ctrl+Shift+F', run: () => mc.set({ side: 'search', searchFocus: mc.get().searchFocus + 1 }) },
    { id: 'outline', label: t('MissionControl.cmd_outline'), run: () => mc.set({ side: 'outline' }) },
    { id: 'scm', label: t('MissionControl.cmd_source_control'), keys: 'Ctrl+Shift+G', run: () => mc.set({ side: 'scm' }) },
    { id: 'sidebar', label: t('MissionControl.cmd_toggle_side'), keys: 'Ctrl+B', run: () => mc.set({ side: mc.get().side ? null : 'explorer' }) },
    { id: 'terminal', label: t('MissionControl.cmd_toggle_terminal'), keys: 'Ctrl+`', run: toggleTerminal },
    { id: 'newTerminal', label: t('MissionControl.cmd_new_terminal'), keys: 'Ctrl+Shift+`', run: () => newTerminal() },
    { id: 'wrap', label: t('MissionControl.cmd_word_wrap') + on(s.wrap), keys: 'Alt+Z', run: toggleWrap },
    { id: 'zoomIn', label: t('MissionControl.cmd_zoom_in'), keys: 'Ctrl+=', run: () => zoom(1) },
    { id: 'zoomOut', label: t('MissionControl.cmd_zoom_out'), keys: 'Ctrl+-', run: () => zoom(-1) },
    { id: 'zoomReset', label: t('MissionControl.cmd_zoom_reset'), keys: 'Ctrl+0', run: () => zoom(0) },
    { id: 'selTips', label: t('MissionControl.cmd_sel_tips') + on(s.selTips), run: () => mc.set({ selTips: !mc.get().selTips }) },
    { id: 'ask', label: t('MissionControl.cmd_ask_selection'), keys: 'Ctrl+L', run: () => void scoutDo('ask') },
    { id: 'explain', label: t('MissionControl.cmd_explain'), run: () => void scoutDo('explain') },
    { id: 'fix', label: t('MissionControl.cmd_fix'), run: () => void scoutDo('fix') },
    { id: 'tests', label: t('MissionControl.cmd_tests'), run: () => void scoutDo('tests') },
    { id: 'refactor', label: t('MissionControl.cmd_refactor'), run: () => void scoutDo('refactor') },
    { id: 'docs', label: t('MissionControl.cmd_docs'), run: () => void scoutDo('docs') },
    { id: 'agent', label: t('MissionControl.cmd_toggle_scout'), keys: 'Ctrl+Alt+B', run: () => mc.set({ agent: !mc.get().agent }) },
    { id: 'newChat', label: t('MissionControl.cmd_new_chat'), run: () => { mc.set({ agent: true }); act('newChat'); requestAnimationFrame(focusComposer); } },
    { id: 'agents', label: t('MissionControl.cmd_back_agents'), run: () => ui.set({ page: 'home' }) },
  ];
}

const PREFIX: Record<string, string> = { commands: '>', symbols: '@', line: ':', files: '' };

function Palette({ root }: { root: string }) {
  const { t, lang } = useTranslation();
  const mode = useMc((s) => s.palette);
  const [q, setQ] = useState(PREFIX[mode ?? 'files']);
  const [sel, setSel] = useState(0);
  const [files, setFiles] = useState<string[] | null>(fileList && fileList.root === root ? fileList.files : null);
  const symbols = useSymbols();
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // The list is read again when it's older than a few seconds: files come and go while agents work.
    if (fileList && fileList.root === root && Date.now() - fileList.at < 8000) return;
    let stale = false;
    invoke<string[]>('files_list', { root }).then((f) => { fileList = { root, files: f, at: Date.now() }; if (!stale) setFiles(f); }, () => { if (!stale) setFiles([]); });
    return () => { stale = true; };
  }, [root]);
  const close = () => { mc.set({ palette: null }); requestAnimationFrame(() => view?.focus()); };
  const isCommand = q.startsWith('>');
  const isSymbol = q.startsWith('@');
  const lineOnly = /^:\d*$/.test(q.trim());
  const [fileQ, lineQ] = (() => { const m = /^(.*?):(\d+)$/.exec(q.trim()); return m ? [m[1], Number(m[2])] : [q.trim(), 0]; })();
  const rows = useMemo((): { label: ReactNode; detail?: string; keys?: string; run: () => void }[] => {
    if (isCommand) {
      const cq = q.slice(1).trim().toLowerCase();
      const all = commands(root);
      const scored = cq ? all.map((c) => [fuzzy(cq, c.label.toLowerCase()), c] as const).filter(([s]) => s >= 0).sort((a, b) => b[0] - a[0]).map(([, c]) => c) : all;
      return scored.map((c) => ({ label: c.label, keys: c.keys, run: c.run }));
    }
    if (isSymbol) {
      const sq = q.slice(1).trim().toLowerCase();
      const picked = sq ? symbols.map((s) => [fuzzy(sq, s.name.toLowerCase()), s] as const).filter(([n]) => n >= 0).sort((a, b) => b[0] - a[0]).map(([, s]) => s) : symbols;
      return picked.slice(0, 200).map((s) => ({
        label: <><SymbolBadge kind={s.kind} /><span>{s.name}</span></>,
        detail: t('MissionControl.line_n', { n: s.line }),
        run: () => jumpTo(s.line, { word: s.kind === 'heading' || s.kind === 'selector' ? undefined : s.name, start: true }),
      }));
    }
    if (lineOnly) {
      const n = Number(q.trim().slice(1));
      return n ? [{ label: t('MissionControl.go_to_line', { n }), run: () => jumpTo(n, { start: true }) }] : [{ label: t('MissionControl.type_line', { n: caret.get().lines }), run: () => {} }];
    }
    const fq = fileQ.toLowerCase().replaceAll('\\', '/');
    const all = files ?? [];
    let picked: string[];
    if (!fq) {
      // Nothing typed: the files opened lately first, then the open tabs, then the project from the top.
      const recent = mc.get().recent.filter((p) => !root || within(p, root)).map((p) => relTo(root, p));
      const open = mc.get().tabs.map((tb) => relTo(root, tb.path));
      const seen = new Set<string>();
      picked = [...recent, ...open, ...all].filter((f) => (seen.has(f.toLowerCase()) ? false : (seen.add(f.toLowerCase()), true))).slice(0, 60);
    } else {
      const recentRank = new Map(mc.get().recent.map((p, i) => [relTo(root, p).toLowerCase(), i]));
      const scored: [number, string][] = [];
      for (const f of all) {
        let s = fuzzy(fq, f.toLowerCase());
        if (s < 0) continue;
        const r = recentRank.get(f.toLowerCase());
        if (r !== undefined) s += Math.max(2, 12 - r);
        scored.push([s, f]);
      }
      scored.sort((a, b) => b[0] - a[0]);
      picked = scored.slice(0, 60).map(([, f]) => f);
    }
    const recentSet = new Set(mc.get().recent.map((p) => keyOf(p)));
    return picked.map((f) => {
      const abs = /^([a-z]:[\\/]|\/)/i.test(f) ? f : join(root, f);
      return {
        label: <><FileIcon name={baseName(f)} dir={false} /><span className="strong">{baseName(f)}</span></>,
        detail: f.slice(0, -baseName(f).length).replace(/\/$/, ''),
        keys: !fq && recentSet.has(keyOf(abs)) ? t('MissionControl.recent') : undefined,
        run: () => void openFile(abs, lineQ || undefined),
      };
    });
  }, [q, files, root, lang, symbols]); // eslint-disable-line
  useEffect(() => setSel(0), [q]);
  useEffect(() => { list.current?.querySelector('.mc-pal-row.on')?.scrollIntoView({ block: 'nearest' }); }, [sel]);
  const pick = (i: number) => { const r = rows[i]; if (!r) return; close(); r.run(); };
  const placeholder = isCommand ? t('MissionControl.palette_commands') : isSymbol ? t('MissionControl.palette_symbols') : lineOnly ? t('MissionControl.palette_line') : t('MissionControl.palette_files');
  return (
    <div className="mc-palette-back" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="mc-palette">
        <input
          autoFocus
          className="input"
          value={q}
          placeholder={placeholder}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
            else if (e.key === 'ArrowDown') { e.preventDefault(); setSel(Math.min(rows.length - 1, sel + 1)); }
            else if (e.key === 'ArrowUp') { e.preventDefault(); setSel(Math.max(0, sel - 1)); }
            else if (e.key === 'PageDown') { e.preventDefault(); setSel(Math.min(rows.length - 1, sel + 10)); }
            else if (e.key === 'PageUp') { e.preventDefault(); setSel(Math.max(0, sel - 10)); }
            else if (e.key === 'Enter') { e.preventDefault(); pick(sel); }
          }}
        />
        {!isCommand && !isSymbol && !lineOnly && !q && <div className="mc-pal-hints tiny dim">{t('MissionControl.palette_hints')}</div>}
        <div className="mc-pal-list" ref={list}>
          {!isCommand && !isSymbol && !lineOnly && files === null && <div className="mc-pad"><Spinner size={14} /></div>}
          {rows.map((r, i) => (
            <button key={i} type="button" className={`mc-pal-row ${i === sel ? 'on' : ''}`} onMouseMove={() => i !== sel && setSel(i)} onClick={() => pick(i)}>
              <span className="mc-pal-label">{r.label}</span>
              {r.detail && <span className="tiny dim ellipsis">{r.detail}</span>}
              <span className="grow" />
              {r.keys && <kbd>{r.keys}</kbd>}
            </button>
          ))}
          {rows.length === 0 && (files !== null || isCommand || isSymbol) && <div className="mc-empty small dim">{t('MissionControl.no_matches')}</div>}
        </div>
      </div>
    </div>
  );
}

// ---------- menus and questions ----------

function ContextMenu() {
  const m = useMc((s) => s.menu);
  const panel = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    if (!m || !panel.current) return setPos(null);
    const p = panel.current.getBoundingClientRect();
    setPos({ left: Math.max(8, Math.min(m.x, window.innerWidth - p.width - 8)), top: Math.max(8, Math.min(m.y, window.innerHeight - p.height - 8)) });
  }, [m]);
  useEffect(() => {
    if (!m) return;
    const down = (e: MouseEvent) => { if (!panel.current?.contains(e.target as globalThis.Node)) mc.set({ menu: null }); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); mc.set({ menu: null }); } };
    const away = () => mc.set({ menu: null });
    document.addEventListener('mousedown', down, true);
    window.addEventListener('keydown', key, true);
    window.addEventListener('blur', away);
    window.addEventListener('resize', away);
    return () => {
      document.removeEventListener('mousedown', down, true);
      window.removeEventListener('keydown', key, true);
      window.removeEventListener('blur', away);
      window.removeEventListener('resize', away);
    };
  }, [m]);
  if (!m) return null;
  return (
    <div ref={panel} className="popover mc-menu" style={pos ?? { left: m.x, top: m.y, visibility: 'hidden' }} onContextMenu={(e) => e.preventDefault()}>
      {m.items.map((x, i) => x === 'sep' ? (i > 0 && m.items[i - 1] !== 'sep' ? <div key={i} className="mc-menu-sep" /> : null) : (
        <div key={i} className={x.danger ? 'mc-menu-danger' : ''}>
          <MenuItem icon={x.icon} disabled={x.disabled} onClick={() => { mc.set({ menu: null }); x.run(); }}>
            <span className="row">{x.label}<span className="grow" />{x.keys && <span className="tiny dim">{x.keys}</span>}</span>
          </MenuItem>
        </div>
      ))}
    </div>
  );
}

function ConfirmDialog() {
  const { t } = useTranslation();
  const c = useMc((s) => s.confirm);
  const [busy, setBusy] = useState(false);
  if (!c) return null;
  return (
    <Modal onClose={() => !busy && mc.set({ confirm: null })}>
      <b className="strong big">{c.title}</b>
      <p className="small dim">{c.body}</p>
      <div className="row end">
        <button type="button" className="button ghost" disabled={busy} onClick={() => mc.set({ confirm: null })}>{t('MissionControl.cancel')}</button>
        <button type="button" autoFocus className={`button ${c.danger ? 'danger' : 'primary'}`} disabled={busy} onClick={async () => {
          setBusy(true);
          try { await c.run(); } finally { setBusy(false); mc.set({ confirm: null }); }
        }}>{busy ? <Spinner size={12} /> : c.ok}</button>
      </div>
    </Modal>
  );
}

// ---------- the editor ----------

function tabMenu(path: string, root: string): MenuEntry[] {
  const i = mc.get().tabs.findIndex((x) => keyOf(x.path) === keyOf(path));
  return [
    { label: t('MissionControl.cmd_close_editor'), keys: 'Ctrl+W', run: () => closeTab(path) },
    { label: t('MissionControl.cmd_close_others'), run: () => closeWhere((x) => keyOf(x.path) !== keyOf(path)) },
    { label: t('MissionControl.cmd_close_right'), run: () => closeWhere((_, j) => j > i) },
    { label: t('MissionControl.cmd_close_saved'), run: () => closeWhere(() => true) },
    'sep',
    { label: t('MissionControl.menu_copy_path'), icon: 'copy', run: () => copy(path) },
    { label: t('MissionControl.menu_copy_rel'), icon: 'copy', run: () => copy(relTo(root, path)) },
    { label: t('MissionControl.cmd_reveal_active'), icon: 'files', run: () => { activate(path); revealActive(); } },
    { label: t('MissionControl.menu_reveal_os'), icon: 'folderOpen', run: () => void invoke('reveal', { path }) },
    'sep',
    { label: t('MissionControl.menu_ask_file'), icon: 'sparkle', run: () => void scoutDo('ask', path) },
  ];
}

function TabStrip({ root }: { root: string }) {
  const { t } = useTranslation();
  const tabs = useMc((s) => s.tabs);
  const active = useMc((s) => s.active);
  const git = useMc((s) => s.git);
  const strip = useRef<HTMLDivElement>(null);
  const [drop, setDrop] = useState<{ path: string; after: boolean } | null>(null);
  const drag = useRef<string | null>(null);
  useEffect(() => { strip.current?.querySelector('.mc-tab.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }, [active]);
  // Two tabs with the same name say which folder each is in.
  const names = new Map<string, number>();
  for (const x of tabs) names.set(baseName(x.path), (names.get(baseName(x.path)) ?? 0) + 1);
  return (
    <div className="mc-tabs" ref={strip} onWheel={(e) => { if (strip.current && e.deltaY) strip.current.scrollLeft += e.deltaY; }}
      onDoubleClick={(e) => { if (e.target === e.currentTarget) mc.set({ palette: 'files' }); }}>
      {tabs.map((tb) => {
        const on = !!active && keyOf(active) === keyOf(tb.path);
        const rel = relTo(root, tb.path);
        const dir = rel.split('/').slice(-2, -1)[0];
        const status = git[keyOf(tb.path)];
        return (
          <div
            key={tb.path}
            className={`mc-tab ${on ? 'on' : ''} ${tb.dirty ? 'dirty' : ''} ${drop?.path === tb.path ? (drop.after ? 'drop-after' : 'drop-before') : ''} ${status ? GIT_CLASS[status] ?? '' : ''}`}
            title={rel}
            draggable
            onDragStart={(e) => { drag.current = tb.path; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', tb.path); }}
            onDragEnd={() => { drag.current = null; setDrop(null); }}
            onDragOver={(e) => {
              if (!drag.current) return;
              e.preventDefault();
              const r = e.currentTarget.getBoundingClientRect();
              const after = e.clientX > r.left + r.width / 2;
              if (drop?.path !== tb.path || drop.after !== after) setDrop({ path: tb.path, after });
            }}
            onDrop={(e) => { e.preventDefault(); if (drag.current && drop) moveTab(drag.current, drop.path, drop.after); drag.current = null; setDrop(null); }}
            onContextMenu={(e) => openMenu(e, tabMenu(tb.path, root))}
            onMouseDown={(e) => { if (e.button === 1) { e.preventDefault(); closeTab(tb.path); } else if (e.button === 0) activate(tb.path); }}
          >
            {tb.touched > 0 && <span key={tb.touched} className="mc-tab-touched" />}
            <FileIcon name={baseName(tb.path)} dir={false} />
            <span className="ellipsis mc-tab-name">{baseName(tb.path)}</span>
            {(names.get(baseName(tb.path)) ?? 0) > 1 && dir && <span className="tiny dim">{dir}</span>}
            <button type="button" className="mc-tab-x" title={tb.dirty ? t('MissionControl.unsaved_close') : t('MissionControl.close_tip')} onMouseDown={(e) => e.stopPropagation()} onClick={() => closeTab(tb.path)}>
              <span className="mc-dot" />
              <Icon name="close" size={12} />
            </button>
          </div>
        );
      })}
    </div>
  );
}

function Breadcrumbs({ root }: { root: string }) {
  const { t } = useTranslation();
  const active = useMc((s) => s.active);
  const tab = useMc((s) => tabOf(s.active));
  const wrap = useMc((s) => s.wrap);
  const symbols = useSymbols();
  const line = useSyncExternalStore(caret.subscribe, () => caret.get().line);
  if (!active) return null;
  const parts = relTo(root, active).split('/');
  let here: Sym | undefined;
  for (const s of symbols) if (s.line <= line) here = s;
  return (
    <div className="mc-crumbs">
      {parts.map((p, i) => (
        <span key={i} className="row mc-crumb">
          {i > 0 && <Icon name="chevronRight" size={11} />}
          <button type="button" className={i === parts.length - 1 ? 'strong' : ''} onClick={() => (i === parts.length - 1 ? mc.set({ palette: 'symbols' }) : revealActive())}>{p}</button>
        </span>
      ))}
      {here && (
        <span className="row mc-crumb">
          <Icon name="chevronRight" size={11} />
          <button type="button" onClick={() => mc.set({ palette: 'symbols' })}><SymbolBadge kind={here.kind} />{here.name}</button>
        </span>
      )}
      <span className="grow" />
      {tab && !tab.blocked && (
        <>
          <button type="button" className="mc-crumb-btn" title={t('MissionControl.ask_scout_tip')} onClick={() => void scoutDo('ask')}><Icon name="sparkle" size={13} />{t('MissionControl.ask_scout')}</button>
          <button type="button" className={`mc-crumb-btn ${wrap ? 'on' : ''}`} title={t('MissionControl.wrap_tip')} onClick={toggleWrap}>{t('MissionControl.wrap')}</button>
          {tab.dirty && <button type="button" className="mc-crumb-btn" title={t('MissionControl.save_tip')} onClick={() => void saveTab(tab.path)}>{t('MissionControl.save')}</button>}
        </>
      )}
    </div>
  );
}

function Welcome() {
  const { t } = useTranslation();
  const all = useMc((s) => s.recent);
  const recent = useMemo(() => all.filter((p) => !currentRoot || within(p, currentRoot)).slice(0, 6), [all]);
  const keys: [string, string][] = [
    [t('MissionControl.key_go_file'), 'Ctrl+P'], [t('MissionControl.key_palette'), 'Ctrl+Shift+P'], [t('MissionControl.key_symbol'), 'Ctrl+Shift+O'], [t('MissionControl.key_search'), 'Ctrl+Shift+F'],
    [t('MissionControl.key_new_file'), 'Ctrl+N'], [t('MissionControl.key_terminal'), 'Ctrl+`'], [t('MissionControl.key_sidebar'), 'Ctrl+B'], [t('MissionControl.key_ask'), 'Ctrl+L'],
    [t('MissionControl.key_scout_panel'), 'Ctrl+Alt+B'], [t('MissionControl.key_back'), t('MissionControl.key_esc_twice')],
  ];
  return (
    <div className="mc-welcome">
      <div className="mc-welcome-mark"><Icon name="mission" size={44} /></div>
      <b className="strong big">{t('MissionControl.welcome_title')}</b>
      <span className="small dim">{t('MissionControl.welcome_sub')}</span>
      {recent.length > 0 && (
        <div className="mc-recent">
          <div className="tiny dim mc-recent-head">{t('MissionControl.recent_files')}</div>
          {recent.map((p) => (
            <button key={p} type="button" className="mc-recent-row" onClick={() => void openFile(p)}>
              <FileIcon name={baseName(p)} dir={false} /><span className="strong">{baseName(p)}</span><span className="tiny dim ellipsis">{relTo(currentRoot, dirName(p))}</span>
            </button>
          ))}
        </div>
      )}
      <div className="mc-keys">
        {keys.map(([label, k]) => <div key={label} className="mc-key-row"><span className="small">{label}</span><kbd>{k}</kbd></div>)}
      </div>
    </div>
  );
}

function editorMenu(): MenuEntry[] {
  const hasSel = !!view && !view.state.selection.main.empty;
  return [
    { label: t('MissionControl.ask_scout'), icon: 'sparkle', keys: 'Ctrl+L', run: () => void scoutDo('ask') },
    { label: t('MissionControl.cmd_explain'), icon: 'sparkle', run: () => void scoutDo('explain') },
    { label: t('MissionControl.cmd_fix'), icon: 'sparkle', run: () => void scoutDo('fix') },
    { label: t('MissionControl.cmd_tests'), icon: 'sparkle', run: () => void scoutDo('tests') },
    { label: t('MissionControl.cmd_refactor'), icon: 'sparkle', run: () => void scoutDo('refactor') },
    { label: t('MissionControl.cmd_docs'), icon: 'sparkle', run: () => void scoutDo('docs') },
    'sep',
    { label: t('MissionControl.menu_cut'), keys: 'Ctrl+X', disabled: !hasSel, run: () => {
      if (!view) return;
      const r = view.state.selection.main;
      copy(view.state.sliceDoc(r.from, r.to));
      view.dispatch({ changes: { from: r.from, to: r.to, insert: '' } });
      view.focus();
    } },
    { label: t('MissionControl.menu_copy'), keys: 'Ctrl+C', disabled: !hasSel, run: () => { if (view) { const r = view.state.selection.main; copy(view.state.sliceDoc(r.from, r.to)); view.focus(); } } },
    { label: t('MissionControl.menu_paste'), keys: 'Ctrl+V', run: async () => {
      const clip = await invoke<{ text: string | null }>('clipboard_read').catch(() => null);
      if (!view || !clip?.text) return;
      view.dispatch(view.state.replaceSelection(clip.text));
      view.focus();
    } },
    { label: t('MissionControl.menu_select_all'), keys: 'Ctrl+A', run: () => { if (view) { view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } }); view.focus(); } } },
    'sep',
    { label: t('MissionControl.cmd_go_to_symbol'), keys: 'Ctrl+Shift+O', run: () => mc.set({ palette: 'symbols' }) },
    { label: t('MissionControl.cmd_go_to_line'), keys: 'Ctrl+G', run: () => mc.set({ palette: 'line' }) },
    { label: t('MissionControl.palette_label'), keys: 'Ctrl+Shift+P', run: () => mc.set({ palette: 'commands' }) },
  ];
}

function Editor({ root }: { root: string }) {
  const { t } = useTranslation();
  const host = useRef<HTMLDivElement>(null);
  const tab = useMc((s) => tabOf(s.active));
  const hasTabs = useMc((s) => s.tabs.length > 0);
  const fontSize = useMc((s) => s.fontSize);
  useEffect(() => {
    const a = mc.get().active;
    view = new EditorView({ parent: host.current!, state: (a && states.get(keyOf(a))) || EMPTY });
    if (a && states.get(keyOf(a))) settle(view);
    reportCaret(view.state);
    return () => {
      const now = mc.get().active;
      if (now && view) states.set(keyOf(now), view.state);
      view?.destroy();
      view = null;
    };
  }, []);
  // The font size is a CSS change; CodeMirror measures again so the gutters and caret line up.
  useEffect(() => { view?.requestMeasure(); }, [fontSize]);
  return (
    <div className="mc-editor">
      <TabStrip root={root} />
      {tab && <Breadcrumbs root={root} />}
      {tab?.stale && (
        <div className="file-banner">
          {t('MissionControl.changed_on_disk', { name: baseName(tab.path) })}
          <button type="button" className="text-button" onClick={() => void reloadTab(tab.path, true)}>{t('MissionControl.load_theirs')}</button>
          <button type="button" className="text-button" onClick={() => patchTab(tab.path, { stale: false })}>{t('MissionControl.keep_mine')}</button>
        </div>
      )}
      <div
        className="mc-code"
        style={{ display: tab && !tab.blocked ? undefined : 'none', ['--mc-font' as string]: `${fontSize}px` }}
        ref={host}
        onContextMenu={(e) => openMenu(e, editorMenu())}
      />
      {tab?.image ? <div className="file-image"><img src={tab.image} alt={baseName(tab.path)} /></div> : tab?.blocked && <div className="placeholder">{tab.blocked}</div>}
      {!hasTabs && <Welcome />}
    </div>
  );
}

// ---------- terminal panel ----------

function Panel() {
  const { t } = useTranslation();
  const panel = useMc((s) => s.panel);
  const terms = useMc((s) => s.terms);
  const term = useMc((s) => s.term);
  const panelHeight = useMc((s) => s.panelHeight);
  const page = useUi((u) => u.page);
  const [max, setMax] = useState(false);
  if (!terms.length) return null;
  return (
    <div className={`mc-panel ${max ? 'max' : ''}`} style={{ height: max ? undefined : panelHeight, display: panel ? undefined : 'none' }}>
      <div
        className="mc-panel-resize"
        onMouseDown={(e) => {
          e.preventDefault();
          setMax(false);
          const start = e.clientY;
          const h = mc.get().panelHeight;
          const move = (m: MouseEvent) => mc.set({ panelHeight: Math.max(100, Math.min(window.innerHeight - 200, h + start - m.clientY)) });
          const up = () => { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); };
          window.addEventListener('mousemove', move);
          window.addEventListener('mouseup', up);
        }}
      />
      <div className="mc-panel-head">
        <span className="mc-panel-title">{t('MissionControl.terminal_title')}</span>
        <div className="mc-term-tabs">
          {terms.map((x, i) => (
            <button key={x.id} type="button" className={`mc-term-tab ${x.id === term ? 'on' : ''}`} title={x.cwd} onClick={() => mc.set({ term: x.id })}>
              <Icon name="terminal" size={12} />{WIN ? 'powershell' : t('MissionControl.shell')} {i + 1}
              {keyOf(x.cwd) !== keyOf(currentRoot) && <span className="tiny dim">{baseName(x.cwd)}</span>}
              <span className="mc-term-x" role="button" title={t('MissionControl.kill_terminal')} onClick={(e) => { e.stopPropagation(); closeTerminal(x.id); }}><Icon name="close" size={11} /></span>
            </button>
          ))}
        </div>
        <span className="grow" />
        <IconButton icon="plus" tip={t('MissionControl.new_terminal_tip')} size={24} onClick={() => newTerminal()} />
        <IconButton icon={max ? 'restore' : 'maximize'} tip={max ? t('MissionControl.restore_panel') : t('MissionControl.maximize_panel')} size={24} onClick={() => setMax(!max)} />
        <IconButton icon="chevronDown" tip={t('MissionControl.hide_panel_tip')} size={24} onClick={() => mc.set({ panel: false })} />
      </div>
      <div className="mc-panel-body">
        {terms.map((x) => (
          <div key={x.id} className="terminal-tab" style={{ display: x.id === term ? undefined : 'none' }}>
            <TerminalSession id={x.id} cwd={x.cwd} visible={panel && x.id === term && page === 'mission'} onExit={() => closeTerminal(x.id)} onFolder={() => {}} />
          </div>
        ))}
      </div>
    </div>
  );
}

// ---------- status bar ----------

function StatusBar({ project }: { project: string }) {
  const { t } = useTranslation();
  const tab = useMc((s) => tabOf(s.active));
  const unsaved = useMc((s) => s.tabs.filter((x) => x.dirty).length);
  const error = useMc((s) => s.error);
  const changed = useMc((s) => Object.keys(s.git).length);
  const autoSave = useMc((s) => s.autoSave);
  const fontSize = useMc((s) => s.fontSize);
  const run = useView('run');
  const agent = useMc((s) => s.agent);
  const c = useSyncExternalStore(caret.subscribe, caret.get);
  return (
    <footer className="mc-status">
      <button type="button" className="mc-status-item" title={t('MissionControl.status_back_tip')} onClick={() => ui.set({ page: 'home' })}><Icon name="code" size={12} />{t('MissionControl.status_agents')}</button>
      <span className="mc-status-item"><Icon name="folder" size={12} />{project}</span>
      {changed > 0 && <button type="button" className="mc-status-item" title={t('MissionControl.scm_tip')} onClick={() => mc.set({ side: 'scm' })}><Icon name="changes" size={12} />{changed}</button>}
      {unsaved > 0 && <button type="button" className="mc-status-item" title={t('MissionControl.save_all_tip')} onClick={() => void saveAll()}>{t('MissionControl.unsaved_count', { n: unsaved })}</button>}
      {run?.running && (
        <button type="button" className="mc-status-item mc-status-busy" title={t('MissionControl.scout_working_tip')} onClick={() => mc.set({ agent: true })}>
          <Spinner size={10} />{agent ? t('MissionControl.scout_working') : run.status || t('MissionControl.scout_working')}
        </button>
      )}
      {error && <button type="button" className="mc-status-item red ellipsis" title={error} onClick={() => mc.set({ error: null })}>{error}</button>}
      <span className="grow" />
      {tab && !tab.blocked && (
        <>
          <button type="button" className="mc-status-item" title={t('MissionControl.cmd_go_to_line')} onClick={() => mc.set({ palette: 'line' })}>{t('MissionControl.ln_col', { line: c.line, col: c.col })}{c.selected ? t('MissionControl.selected', { n: c.selected }) : ''}</button>
          <span className="mc-status-item">{t('MissionControl.lines', { n: c.lines })}</span>
          {fontSize !== 13 && <button type="button" className="mc-status-item" title={t('MissionControl.cmd_zoom_reset')} onClick={() => zoom(0)}>{Math.round((fontSize / 13) * 100)}%</button>}
          <button type="button" className={`mc-status-item ${autoSave ? 'accent' : ''}`} title={t('MissionControl.cmd_auto_save')} onClick={() => mc.set({ autoSave: !autoSave })}>{autoSave ? t('MissionControl.auto_save_on') : t('MissionControl.auto_save_off')}</button>
          <span className="mc-status-item">UTF-8</span>
          <span className="mc-status-item">{tab.crlf ? 'CRLF' : 'LF'}</span>
          <span className="mc-status-item">{tab.lang}</span>
        </>
      )}
      <button type="button" className="mc-status-item" title={t('MissionControl.toggle_terminal_tip')} onClick={toggleTerminal}><Icon name="terminal" size={12} /></button>
    </footer>
  );
}

// ---------- Scout, on the right ----------

/** The chat with Scout beside the editor, like an editor's chat panel: the same chat and message box as the agents
 *  page, so a turn started here carries on there and the other way round. */
function AgentPanel() {
  const { t } = useTranslation();
  const width = useMc((s) => s.agentWidth);
  const title = useView('chat').title;
  const active = useMc((s) => s.active);
  return (
    <aside className="mc-agent" style={{ width }}>
      <Resizer side="left" width={width} min={300} max={Math.max(320, Math.min(900, window.innerWidth - 520))} onChange={(w) => mc.set({ agentWidth: w })} />
      <div className="mc-side-head mc-agent-head">
        <span className="mc-agent-title ellipsis grow" title={title}>{t('MissionControl.scout_header')}{title ? <span className="mc-agent-chat"> · {title}</span> : null}</span>
        <IconButton icon="plus" tip={t('MissionControl.new_chat_tip')} size={22} onClick={() => { act('newChat'); requestAnimationFrame(focusComposer); }} />
        <IconButton icon="maximize" tip={t('MissionControl.open_in_code')} size={22} onClick={() => ui.set({ page: 'chat' })} />
        <IconButton icon="close" tip={t('MissionControl.hide_tip')} size={22} onClick={() => mc.set({ agent: false })} />
      </div>
      <div className="mc-agent-chat-body chat">
        <Transcript />
        {active && (
          <div className="mc-agent-context">
            <button type="button" className="mc-chip" title={t('MissionControl.attach_file_tip')} onClick={() => void scoutDo('ask', active)}>
              <Icon name="paperclip" size={11} /><FileIcon name={baseName(active)} dir={false} />{baseName(active)}
            </button>
            <SelectionChip />
          </div>
        )}
        <Composer />
      </div>
    </aside>
  );
}

function SelectionChip() {
  const { t } = useTranslation();
  const c = useSyncExternalStore(caret.subscribe, caret.get);
  if (!c.selected) return null;
  return (
    <button type="button" className="mc-chip" title={t('MissionControl.attach_selection_tip')} onMouseDown={(e) => e.preventDefault()} onClick={() => void scoutDo('ask')}>
      <Icon name="paperclip" size={11} />{t('MissionControl.selection_chars', { n: c.selected })}
    </button>
  );
}

// ---------- the page ----------

function useMissionKeys() {
  useEffect(() => {
    let lastEsc = 0;
    const key = (e: KeyboardEvent) => {
      const u = ui.get();
      const s = mc.get();
      if (u.page !== 'mission' || u.settings || e.defaultPrevented || s.palette || s.confirmClose || s.confirm || s.menu) return;
      const k = e.key.toLowerCase();
      const ctrl = e.ctrlKey || e.metaKey;
      const run = (f: () => void) => { e.preventDefault(); f(); };
      const typing = !!document.activeElement?.closest('input, textarea');
      if (ctrl && e.shiftKey && k === 'p') return run(() => mc.set({ palette: 'commands' }));
      if (ctrl && e.shiftKey && k === 'o') return run(() => mc.set({ palette: 'symbols' }));
      if (ctrl && !e.shiftKey && k === 'p') return run(() => mc.set({ palette: 'files' }));
      if (ctrl && !e.shiftKey && k === 'g') return run(() => mc.set({ palette: 'line' }));
      if (ctrl && e.shiftKey && k === 'f') return run(() => mc.set({ side: 'search', searchFocus: s.searchFocus + 1 }));
      if (ctrl && e.shiftKey && k === 'e') return run(() => mc.set({ side: 'explorer' }));
      if (ctrl && e.shiftKey && k === 'g') return run(() => mc.set({ side: 'scm' }));
      if (ctrl && !e.shiftKey && !e.altKey && k === 'b') return run(() => mc.set({ side: s.side ? null : 'explorer' }));
      if (ctrl && e.shiftKey && (e.key === '`' || e.key === '~')) return run(() => newTerminal());
      if (ctrl && e.key === '`') return run(toggleTerminal);
      if (ctrl && !e.shiftKey && k === 'n') return run(() => startCreate(currentRoot, false));
      if (ctrl && !e.shiftKey && k === 'w') return run(() => { if (s.active) closeTab(s.active); });
      if (ctrl && !e.shiftKey && !e.altKey && k === 's') return run(() => { if (s.active) void saveTab(s.active); });
      if (ctrl && k === 'tab') return run(() => cycleTab(e.shiftKey ? -1 : 1));
      if (ctrl && !e.shiftKey && k === 'l') return run(() => void scoutDo('ask'));
      if (ctrl && e.altKey && k === 'b') return run(() => mc.set({ agent: !s.agent }));
      if (ctrl && e.shiftKey && k === 'i') return run(() => { mc.set({ agent: true }); requestAnimationFrame(focusComposer); });
      if (ctrl && !e.shiftKey && (e.key === '=' || e.key === '+')) return run(() => zoom(1));
      if (ctrl && !e.shiftKey && e.key === '-') return run(() => zoom(-1));
      if (ctrl && !e.shiftKey && e.key === '0') return run(() => zoom(0));
      if (e.altKey && !ctrl && k === 'z' && !typing) return run(toggleWrap);
      // Alt+1…9 goes to that tab, like an editor's.
      if (e.altKey && !ctrl && /^[1-9]$/.test(e.key)) { const x = s.tabs[e.key === '9' ? s.tabs.length - 1 : Number(e.key) - 1]; if (x) return run(() => activate(x.path)); }
      // In the Scout panel's message box, as in the chat: Shift+Tab cycles the permission mode.
      if (e.shiftKey && e.key === 'Tab' && document.activeElement?.matches('.composer textarea.prompt')) return run(() => act('cycleMode'));
      if (ctrl && e.altKey && k === 's') return run(() => void saveAll());
      if (e.key === 'F2' && !typing && s.active && !document.activeElement?.closest('.mc-side')) return run(() => { revealActive(); mc.set({ renaming: s.active }); });
      // Esc twice, outside the editor and the terminal, goes back to the agents.
      if (e.key === 'Escape' && !document.activeElement?.closest('.cm-editor, .xterm, input, textarea, .mc-agent')) {
        const now = Date.now();
        if (now - lastEsc < 500) ui.set({ page: 'chat' });
        lastEsc = now;
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);
}

/** Opens the tabs that were open last time, once, in the order they were. */
async function restoreTabs(root: string) {
  if (restored) return;
  try {
    if (mc.get().tabs.length) return;
    const saved = JSON.parse(localStorage.getItem(TABS_KEY) ?? 'null') as { tabs?: string[]; active?: string | null } | null;
    const paths = (saved?.tabs ?? []).filter((p) => typeof p === 'string' && (!root || within(p, root))).slice(0, 30);
    for (const p of paths) {
      if ((await invoke<number | null>('file_mtime', { path: p }).catch(() => null)) === null) continue;
      await openFile(p);
    }
    const a = saved?.active;
    if (a && tabOf(a)) activate(tabOf(a)!.path);
  } catch { /* starts empty */ } finally {
    restored = true;
  }
}

export function MissionControl() {
  const { t } = useTranslation();
  const { cwd, project } = useView('chat');
  const filesEpoch = useView('filesEpoch');
  const page = useUi((u) => u.page);
  const side = useMc((s) => s.side);
  const sideWidth = useMc((s) => s.sideWidth);
  const palette = useMc((s) => s.palette);
  const confirm = useMc((s) => s.confirmClose);
  const agent = useMc((s) => s.agent);
  const request = useUi((u) => u.openFile);
  const root = cwd;
  currentRoot = root;
  useMissionKeys();
  useGit(root);

  useEffect(() => { void restoreTabs(root); }, []); // eslint-disable-line
  // Files the agents changed, and changes made outside the app when the window comes back.
  useEffect(() => { void checkDisk(); }, [filesEpoch]);
  useEffect(() => {
    const f = () => { if (ui.get().page === 'mission') void checkDisk(); };
    window.addEventListener('focus', f);
    return () => window.removeEventListener('focus', f);
  }, []);
  // A file opened from elsewhere (a double click in Source Control) opens here while Mission Control is in front.
  useEffect(() => {
    if (!request || page !== 'mission') return;
    const line = ui.get().openLine ?? undefined;
    ui.set({ openFile: null, openLine: null });
    void openFile(request, line);
  }, [request, page]);
  // Coming back to the page puts the caret back in the editor.
  useEffect(() => { if (page === 'mission') requestAnimationFrame(() => view?.focus()); }, [page]);

  const items: [Side, string, string][] = [
    ['explorer', 'files', t('MissionControl.explorer_tip')],
    ['search', 'search', t('MissionControl.search_tip')],
    ['outline', 'layers', t('MissionControl.outline_tip')],
    ['scm', 'changes', t('MissionControl.scm_tip')],
  ];
  const changed = useMc((s) => Object.keys(s.git).length);
  const confirmTab = tabOf(confirm);
  return (
    <div className="mission">
      <div className="mc-body">
        <nav className="mc-activity" aria-label={t('MissionControl.activity_aria')}>
          {items.map(([id, icon, tip]) => (
            <button key={id} type="button" className={`mc-act ${side === id ? 'on' : ''}`} title={tip} aria-label={tip} onClick={() => mc.set({ side: side === id ? null : id, ...(id === 'search' ? { searchFocus: mc.get().searchFocus + 1 } : {}) })}>
              <Icon name={icon} size={20} />
              {id === 'scm' && changed > 0 && <span className="mc-act-badge">{changed > 99 ? '99+' : changed}</span>}
            </button>
          ))}
          <button type="button" className="mc-act" title={t('MissionControl.palette_tip')} aria-label={t('MissionControl.palette_label')} onClick={() => mc.set({ palette: 'commands' })}><Icon name="bolt" size={19} /></button>
          <span className="grow" />
          <button type="button" className="mc-act" title={t('MissionControl.terminal_tip')} aria-label={t('MissionControl.terminal_label')} onClick={toggleTerminal}><Icon name="terminal" size={19} /></button>
          <button type="button" className={`mc-act ${agent ? 'on-quiet' : ''}`} title={t('MissionControl.scout_panel_tip')} aria-label={t('MissionControl.scout_panel_label')} onClick={() => mc.set({ agent: !agent })}><Icon name="chat" size={19} /></button>
        </nav>
        {side && (
          <aside className="mc-side" style={{ width: sideWidth }}>
            {side === 'explorer' && <Explorer root={root} project={project} />}
            {side === 'search' && <Search root={root} />}
            {side === 'outline' && <Outline />}
            {side === 'scm' && (
              <div className="mc-side-body">
                <div className="mc-side-head"><span className="grow">{t('MissionControl.source_control_header')}</span></div>
                <div className="mc-scm"><ChangesTab cwd={root} /></div>
                <div className="tiny dim mc-pad">{t('MissionControl.double_click')}</div>
              </div>
            )}
            <Resizer side="right" width={sideWidth} min={180} max={520} onChange={(w) => mc.set({ sideWidth: w })} />
          </aside>
        )}
        <div className="mc-main">
          <Editor root={root} />
          <Panel />
        </div>
        {agent && page === 'mission' && <AgentPanel />}
      </div>
      <StatusBar project={project} />
      {palette && <Palette key={palette} root={root} />}
      <ContextMenu />
      <ConfirmDialog />
      {confirmTab && (
        <Modal onClose={() => mc.set({ confirmClose: null })}>
          <b className="strong big">{t('MissionControl.save_changes_title', { name: baseName(confirmTab.path) })}</b>
          <p className="small dim">{t('MissionControl.lost_warning')}</p>
          <div className="row end">
            <button type="button" className="button ghost" onClick={() => mc.set({ confirmClose: null })}>{t('MissionControl.cancel')}</button>
            <button type="button" className="button" onClick={() => closeTab(confirmTab.path, true)}>{t('MissionControl.dont_save')}</button>
            <button type="button" className="button primary" onClick={async () => { if (await saveTab(confirmTab.path)) closeTab(confirmTab.path, true); else mc.set({ confirmClose: null }); }}>{t('MissionControl.save')}</button>
          </div>
        </Modal>
      )}
    </div>
  );
}

/** How many open files have edits that aren't saved, for the rail's badge. */
export const useMissionUnsaved = () => useMc((s) => s.tabs.reduce((n, x) => n + (x.dirty ? 1 : 0), 0));
