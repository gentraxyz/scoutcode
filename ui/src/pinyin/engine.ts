// The built-in Pinyin input's engine: typed letters in, Chinese candidates out. It and the dictionary (dict.txt, built
// by scripts/pinyin-dict.mjs) are a chunk of their own, read only once Pinyin is turned on (Pinyin.tsx).

/** A word to offer, and how many of the typed characters (letters and ') it stands for. */
export type Candidate = { text: string; used: number };
export type Engine = { candidates: (typed: string) => Candidate[] };

/** `py` is the reading with ' between syllables; `lv` is how common the word is (0-35, a log scale). */
type Entry = { w: string; lv: number; py: string };

const MAX_CANDIDATES = 300;
/** The longest reading in letters; no word spans more. */
const MAX_SPAN = 48;
/** Taken off each word of a sentence, so fewer, longer words win. */
const WORD_COST = 40;
/** Extra cost of ending a sentence on a word whose reading isn't typed out yet. */
const UNFINISHED_COST = 6;

const byLevel = (a: Entry, b: Entry) => b.lv - a.lv;

export function build(dict: string): Engine {
  /** Letters of a reading without the ' (so "xian" finds both xian and xi'an) to its words, most used first. */
  const index = new Map<string, Entry[]>();
  /** First letters of each syllable ("nh") to the words of two or more syllables they could mean. */
  const initials = new Map<string, Entry[]>();
  const mixed = new Set<Entry[]>();
  for (const line of dict.split('\n')) {
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    const py = line.slice(0, tab);
    const syllables = py.split("'");
    const key = syllables.join('');
    let list = index.get(key);
    if (list) mixed.add(list);
    else index.set(key, (list = []));
    const short = syllables.length > 1 ? syllables.map((s) => s[0]).join('') : null;
    let shortList = short ? initials.get(short) : undefined;
    if (short && !shortList) initials.set(short, (shortList = []));
    for (const token of line.slice(tab + 1).split(' ')) {
      const entry = { w: token.slice(1), lv: parseInt(token[0], 36), py };
      list.push(entry);
      shortList?.push(entry);
    }
  }
  for (const list of mixed) list.sort(byLevel);
  for (const list of initials.values()) list.sort(byLevel);
  const keys = [...index.keys()].sort();

  /** Where `keys` starting with `prefix` begin. */
  const firstKey = (prefix: string) => {
    let lo = 0;
    let hi = keys.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (keys[mid] < prefix) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };

  function candidates(typed: string): Candidate[] {
    // `s` is the letters alone; `cuts` are the places in it where a ' was typed, and `end[j]` is how much of `typed`
    // the first j letters take up, with any ' after them.
    let s = '';
    const cuts: number[] = [];
    const end = [0];
    for (const ch of typed) {
      if (ch === "'") {
        if (s && cuts[cuts.length - 1] !== s.length) cuts.push(s.length);
        end[s.length]++;
      } else {
        s += ch;
        end.push(end[end.length - 1] + 1);
      }
    }
    const n = s.length;
    if (n === 0) return [];

    /** Whether every typed ' inside letters i..j falls between two syllables of the entry. */
    const fits = (e: Entry, i: number, j: number) => {
      for (const c of cuts) {
        if (c <= i || c >= j) continue;
        let at = 0;
        let ok = false;
        for (const syllable of e.py.split("'")) {
          at += syllable.length;
          if (at >= c - i) { ok = at === c - i; break; }
        }
        if (!ok) return false;
      }
      return true;
    };
    const exact = (i: number, j: number) => {
      const list = index.get(s.slice(i, j)) ?? [];
      return cuts.length ? list.filter((e) => fits(e, i, j)) : list;
    };
    /** Words whose reading starts with letters i..n, or whose syllables start with those letters; most used first. */
    const unfinished = (i: number, limit: number) => {
      const prefix = s.slice(i);
      const found: Entry[] = [];
      for (let k = firstKey(prefix); k < keys.length && keys[k].startsWith(prefix); k++) {
        if (keys[k].length === prefix.length) continue;
        for (const e of index.get(keys[k])!) if (fits(e, i, n)) found.push(e);
      }
      // First letters have a syllable break after each one, so any typed ' fits.
      if (prefix.length > 1) found.push(...(initials.get(prefix) ?? []));
      return found.sort(byLevel).slice(0, limit);
    };

    /** The likeliest way to read all the letters as words in a row, or null when they can't be. */
    const sentence = () => {
      const score = new Array<number>(n + 1).fill(-Infinity);
      const from = new Array<number>(n + 1).fill(-1);
      const word = new Array<string>(n + 1).fill('');
      score[0] = 0;
      for (let i = 0; i < n; i++) {
        if (score[i] === -Infinity) continue;
        for (let j = i + 1; j <= Math.min(n, i + MAX_SPAN); j++) {
          const best = exact(i, j)[0];
          if (!best) continue;
          const total = score[i] + best.lv - WORD_COST;
          if (total > score[j]) { score[j] = total; from[j] = i; word[j] = best.w; }
        }
        const best = unfinished(i, 1)[0];
        if (!best) continue;
        const total = score[i] + best.lv - WORD_COST - UNFINISHED_COST;
        if (total > score[n]) { score[n] = total; from[n] = i; word[n] = best.w; }
      }
      if (from[n] <= 0) return null;
      let text = '';
      for (let j = n; j > 0; j = from[j]) text = word[j] + text;
      return text;
    };

    const out: Candidate[] = [];
    const seen = new Set<string>();
    const add = (text: string, letters: number) => {
      const used = end[letters];
      const id = `${used} ${text}`;
      if (seen.has(id) || out.length >= MAX_CANDIDATES) return;
      seen.add(id);
      out.push({ text, used });
    };
    const whole = exact(0, n);
    if (whole.length === 0) {
      const text = sentence();
      if (text) add(text, n);
    }
    for (const e of whole) add(e.w, n);
    for (const e of unfinished(0, 12)) add(e.w, n);
    for (let j = n - 1; j > 0; j--) for (const e of exact(0, j)) add(e.w, j);
    return out;
  }

  return { candidates };
}
