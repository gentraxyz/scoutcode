// Builds src/pinyin/dict.txt, the dictionary of the built-in Pinyin input (src/Pinyin.tsx), from the Android Open
// Source Project's PinyinIME word list (Apache License 2.0; see src/pinyin/NOTICE.txt).
//
//   node scripts/pinyin-dict.mjs [path to rawdict_utf16_65105_freq.txt]
//
// Without a path it downloads the list. The result is committed, so a normal build needs no network.
//
// Each line of dict.txt is one pinyin reading and its words, most used first:
//   ni'hao<TAB>k你好 9拟好
// The character before each word is how common it is (0-z, a log scale), which lets the engine compare words of
// different readings. Left out: characters outside GB2312 (rare and Traditional forms; the list marks them).
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const SOURCE = 'https://android.googlesource.com/platform/packages/inputmethods/PinyinIME/+/refs/heads/master/jni/data/rawdict_utf16_65105_freq.txt?format=TEXT';
const OUT = fileURLToPath(new URL('../src/pinyin/dict.txt', import.meta.url));

async function raw() {
  if (process.argv[2]) return readFileSync(process.argv[2]);
  const res = await fetch(SOURCE);
  if (!res.ok) throw new Error(`${res.status} from ${SOURCE}`);
  // Gitiles sends files as base64.
  return Buffer.from(await res.text(), 'base64');
}

const text = new TextDecoder('utf-16le').decode(await raw()).replace(/^\ufeff/, '');
/** reading -> [word, frequency][] */
const byReading = new Map();
let kept = 0;
for (const line of text.split(/\r?\n/)) {
  const [word, freq, rare, ...syllables] = line.trim().split(' ');
  if (!word || rare !== '0' || syllables.length === 0 || syllables.some((s) => !/^[a-z]+$/.test(s))) continue;
  const reading = syllables.join("'");
  if (!byReading.has(reading)) byReading.set(reading, []);
  byReading.get(reading).push([word, Number(freq)]);
  kept++;
}
if (kept < 50000) throw new Error(`only ${kept} words read; is this the right file?`);

const level = (freq) => Math.max(0, Math.min(35, Math.round((Math.log(freq) + 1.4) * 2))).toString(36);
const lines = [...byReading.keys()].sort().map((reading) => {
  const words = byReading.get(reading).sort((a, b) => b[1] - a[1]);
  return `${reading}\t${words.map(([w, f]) => level(f) + w).join(' ')}`;
});
writeFileSync(OUT, lines.join('\n'));
console.log(`${kept} words, ${lines.length} readings -> ${OUT}`);
