// Scout's built-in Pinyin input, for typing Chinese in a prompt box without a system input method. Offered when the
// interface language is Chinese. The letters being typed sit in the box itself; the words they could mean show in a bar
// above it. The engine and its dictionary (pinyin/) are read only once it's turned on.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { useTranslation, useUiLanguage } from './i18n';
import type { Candidate, Engine } from './pinyin/engine';
import { Icon, IconButton } from './widgets';

/** 'on' types Chinese, 'en' is on but typing English for now (Shift flips the two), 'off' is off. Null: never asked. */
type Pref = 'on' | 'en' | 'off' | null;
const KEY = 'scout.pinyin';
const PAGE = 9;
const MAX_LETTERS = 48;

function read(): Pref {
  try {
    const v = localStorage.getItem(KEY);
    return v === 'on' || v === 'en' || v === 'off' ? v : null;
  } catch {
    return null;
  }
}

let pref = read();
let engine: Engine | null = null;
let loading = false;
let version = 0;
const subs = new Set<() => void>();
const changed = () => { version++; subs.forEach((f) => f()); };
const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };

function load() {
  if (engine || loading) return;
  loading = true;
  Promise.all([import('./pinyin/engine'), import('./pinyin/dict.txt?raw')]).then(
    ([m, dict]) => { engine = m.build(dict.default); loading = false; changed(); },
    (e) => { loading = false; console.error('pinyin', e); },
  );
}

function setPref(next: Exclude<Pref, null>) {
  pref = next;
  try { localStorage.setItem(KEY, next); } catch { /* still applies for this run */ }
  if (next !== 'off') load();
  changed();
}

function usePref() {
  useSyncExternalStore(subscribe, () => version);
  const chinese = useUiLanguage() === 'Chinese';
  useEffect(() => { if (chinese && pref && pref !== 'off') load(); }, [chinese]);
  return { chinese, pref: chinese ? pref : null, engine: chinese && pref === 'on' ? engine : null };
}

/** Letters being typed: they are `letters` in the box's text from `start`, and `pick` is the highlighted candidate. */
type Typing = { start: number; letters: string; pick: number };

const PUNCTUATION: Record<string, string> = { ',': '，', '.': '。', '?': '？', '!': '！', ':': '：', ';': '；' };
const CHINESE = /[\u3400-\u9fff\u3000-\u303f\uff00-\uffef]/;
/** Right after these the user is in the middle of English: a word, a path, a /command, an @mention, `code`. */
const ENGLISH_BEFORE = /[A-Za-z/@._\\:`#$-]/;

/**
 * Pinyin for one prompt box. `keyDown` goes first in the box's own key handler and says whether it took the key;
 * `keyUp` and `blur` go on the box too, and `bar` is drawn inside the box's frame (which must be positioned).
 */
export function usePinyin(box: RefObject<HTMLTextAreaElement | null>, value: string, setValue: (text: string) => void) {
  const { t } = useTranslation();
  const { chinese, pref, engine } = usePref();
  const [typing, setTyping] = useState<Typing | null>(null);
  /** Where the caret goes once the new text is in the box. */
  const caret = useRef<number | null>(null);
  const shiftAlone = useRef(false);
  useLayoutEffect(() => {
    if (caret.current === null) return;
    box.current?.setSelectionRange(caret.current, caret.current);
    caret.current = null;
  });

  // Only while the letters are still where they were typed: anything else that changed the text ends it.
  const live = engine && typing && value.slice(typing.start, typing.start + typing.letters.length) === typing.letters ? typing : null;
  const list = useMemo(() => (engine && live ? engine.candidates(live.letters) : []), [engine, live?.letters]); // eslint-disable-line

  const put = (text: string, at: number, next: Typing | null) => {
    caret.current = at;
    setValue(text);
    setTyping(next);
  };
  /** Swaps the letters for `with_` and types on after it with what's left of them. */
  const swap = (now: Typing, with_: string, used: number, after = '') => {
    const rest = now.letters.slice(used).replace(/^'+/, '');
    const start = now.start + with_.length;
    const text = value.slice(0, now.start) + with_ + rest + after + value.slice(now.start + now.letters.length);
    put(text, start + rest.length + after.length, rest && !after ? { start, letters: rest, pick: 0 } : null);
  };
  const choose = (now: Typing, c: Candidate) => swap(now, c.text, c.used);
  const retype = (now: Typing, letters: string) => {
    const text = value.slice(0, now.start) + letters + value.slice(now.start + now.letters.length);
    put(text, now.start + letters.length, letters ? { start: now.start, letters, pick: 0 } : null);
  };
  const highlight = (now: Typing, pick: number) => {
    if (pick >= 0 && pick < list.length) setTyping({ ...now, pick });
  };

  const keyDown = (e: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return false;
    const modified = e.ctrlKey || e.metaKey || e.altKey;
    shiftAlone.current = e.key === 'Shift' && !e.repeat && !modified;
    const el = box.current;
    if (!engine || !el || modified) return false;
    const from = el.selectionStart;
    const to = el.selectionEnd;
    const now = live && from === to && to === live.start + live.letters.length ? live : null;
    if (typing && !now) setTyping(null);
    const k = e.key;

    if (!now) {
      const before = value[from - 1] ?? '';
      if (/^[a-z]$/.test(k) && !ENGLISH_BEFORE.test(before)) {
        e.preventDefault();
        put(value.slice(0, from) + k + value.slice(to), from + 1, { start: from, letters: k, pick: 0 });
        return true;
      }
      if (PUNCTUATION[k] && CHINESE.test(before)) {
        e.preventDefault();
        put(value.slice(0, from) + PUNCTUATION[k] + value.slice(to), from + 1, null);
        return true;
      }
      return false;
    }

    const page = Math.floor(now.pick / PAGE);
    if (/^[a-z]$/.test(k) || k === "'") {
      if (now.letters.length < MAX_LETTERS && !(k === "'" && now.letters.endsWith("'"))) retype(now, now.letters + k);
    } else if (k === 'Backspace') retype(now, now.letters.slice(0, -1));
    else if (k === 'Escape') retype(now, '');
    else if (k === 'Enter') setTyping(null);
    else if (k === ' ') {
      // With nothing to pick, the letters stay as typed and the space goes in after them.
      if (list.length === 0) { setTyping(null); return false; }
      choose(now, list[now.pick] ?? list[0]);
    } else if (/^[1-9]$/.test(k)) {
      const c = list[page * PAGE + Number(k) - 1];
      if (c) choose(now, c);
    } else if (k === 'ArrowRight') highlight(now, now.pick + 1);
    else if (k === 'ArrowLeft') highlight(now, now.pick - 1);
    else if (k === 'ArrowDown' || k === 'PageDown' || k === '=' || k === ']') highlight(now, (page + 1) * PAGE);
    else if (k === 'ArrowUp' || k === 'PageUp' || k === '-' || k === '[') highlight(now, (page - 1) * PAGE);
    else if (k.length === 1) {
      // Any other character picks the highlighted word and goes in after it.
      const c = list[now.pick] ?? list[0];
      const mark = PUNCTUATION[k] && c ? PUNCTUATION[k] : k;
      if (c) swap(now, c.text, c.used, mark);
      else swap(now, now.letters, now.letters.length, mark);
    } else if (k === 'Shift' || k === 'CapsLock' || k === 'Tab') {
      if (k === 'Tab') e.preventDefault();
      return true;
    } else {
      setTyping(null);
      return false;
    }
    e.preventDefault();
    return true;
  };

  /** Shift on its own flips between Chinese and English, as in other Pinyin inputs. */
  const keyUp = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== 'Shift' || !shiftAlone.current || !chinese || (pref !== 'on' && pref !== 'en')) return;
    shiftAlone.current = false;
    setTyping(null);
    setPref(pref === 'on' ? 'en' : 'on');
  };

  const pages = Math.ceil(list.length / PAGE);
  const page = live ? Math.floor(live.pick / PAGE) : 0;
  const hold = (e: React.MouseEvent) => e.preventDefault();
  const bar: ReactNode = live && (
    <div className="pinyin-bar" role="listbox" aria-label={t('Pinyin.candidates')}>
      {list.length === 0 && <span className="small dim pad-x">{t('Pinyin.none')}</span>}
      {list.slice(page * PAGE, page * PAGE + PAGE).map((c, i) => {
        const at = page * PAGE + i;
        return (
          <button key={`${c.used} ${c.text}`} type="button" role="option" aria-selected={at === live.pick} className={`pinyin-word ${at === live.pick ? 'selected' : ''}`} onMouseDown={hold} onClick={() => choose(live, c)}>
            <span className="pinyin-number">{i + 1}</span>{c.text}
          </button>
        );
      })}
      {pages > 1 && (
        <span className="pinyin-pages">
          <button type="button" aria-label={t('Pinyin.previous')} disabled={page === 0} onMouseDown={hold} onClick={() => highlight(live, (page - 1) * PAGE)}><Icon name="chevronUp" size={12} /></button>
          <button type="button" aria-label={t('Pinyin.next')} disabled={page + 1 >= pages} onMouseDown={hold} onClick={() => highlight(live, (page + 1) * PAGE)}><Icon name="chevronDown" size={12} /></button>
        </span>
      )}
    </div>
  );

  return { keyDown, keyUp, blur: () => setTyping(null), bar };
}

/** The switch in a prompt box's controls: 拼 while typing Chinese, 英 while typing English, dim when off. */
export function PinyinChip() {
  const { t } = useTranslation();
  const { chinese, pref } = usePref();
  if (!chinese) return null;
  const on = pref === 'on';
  return (
    <button
      type="button"
      className={`chip pinyin-chip ${on ? 'on' : pref === 'en' ? 'en' : ''}`}
      aria-pressed={on}
      aria-label={t('Pinyin.name')}
      title={t(on ? 'Pinyin.chip_on' : pref === 'en' ? 'Pinyin.chip_en' : 'Pinyin.chip_off')}
      onClick={() => setPref(on ? 'off' : 'on')}
    >
      <b>{pref === 'en' ? '英' : '拼'}</b>
    </button>
  );
}

/** Offers it once, on top of the prompt box, until it's turned on or waved away. */
export function PinyinOffer() {
  const { t } = useTranslation();
  const { chinese, pref } = usePref();
  if (!chinese || pref !== null) return null;
  return (
    <div className="todo-tray pinyin-offer">
      <span className="small ellipsis grow">{t('Pinyin.offer')}</span>
      <button type="button" className="button compact" onClick={() => setPref('on')}>{t('Pinyin.turn_on')}</button>
      <IconButton icon="close" size={24} tip={t('Pinyin.no_thanks')} onClick={() => setPref('off')} />
    </div>
  );
}
