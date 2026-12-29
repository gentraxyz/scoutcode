// Covers Freebuff's ads in its own terminal app (the cli:freebuff panel tab) with a plain yellow "Ads blocked" box.
// Freebuff agreed to this in writing (Dec 2026) on one condition: nothing of ours goes in the ad's place, only the box.
// Off until the user turns it on. Scout only draws over the screen; Freebuff gets no keys or clicks from it.
import { useSyncExternalStore } from 'react';
import type { IBufferCell, Terminal } from '@xterm/xterm';
import { MARK } from './logo';

const KEY = 'scout.hideFreebuffAds';
const subs = new Set<() => void>();
let on = localStorage.getItem(KEY) === '1';

export function setHideFreebuffAds(next: boolean) {
  on = next;
  localStorage.setItem(KEY, next ? '1' : '0');
  subs.forEach((f) => f());
}
export const useHideFreebuffAds = () => useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, () => on);

/** One cell of the screen, as much as finding an ad needs. */
export type Cell = { ch: string; dim: boolean; underline: boolean };
/** Where an ad is: buffer lines `top`..`bottom` and columns `left`..`right`, all inclusive. */
export type AdRect = { top: number; bottom: number; left: number; right: number };

/** The tallest box taken for an ad: the expanded detail panel; the cards are 4 and 5 rows. */
const MAX_AD_ROWS = 20;
// The pinned CLI (0.2.38) puts its report button after the disclosure: "… Ad [Report 1]", and while it's used
// "[Sending… 1]", "[Reported 1]" or "[Retry 1]".
const REPORT = String.raw`\s+\[(?:Report|Sending…|Reported|Retry) \d+\]`;
const ENDS_AD = new RegExp(String.raw`(^|\s)Ad(${REPORT})?$`);
const SIDES = '│┃┆┊╎|├┤';
const SPONSORED = /^Sponsored · |(^|\s)Sponsored$/;

/**
 * Freebuff's ads, from its source (`cli/src/components/ad-banner.tsx`): rounded boxes (╭╮╰╯) whose first row ends in
 * "Ad" (the card above the input, the cards on the landing screen, the inline card in an answer) or starts with
 * "Sponsored · " / ends in "Sponsored" (the dock and its detail panel), and the one-line link ad: underlined text, then
 * a dim "Ad". `rows` are buffer lines from `first` on, one Cell per column.
 */
export function findAds(rows: Cell[][], first = 0): AdRect[] {
  const at = (y: number, x: number) => rows[y]?.[x]?.ch ?? '';
  const ads: AdRect[] = [];
  const inside = (y: number, x: number) => ads.some((a) => y >= a.top - first && y <= a.bottom - first && x >= a.left && x <= a.right);
  for (let y = 0; y < rows.length; y++) {
    for (let x = 0; x < rows[y].length; x++) {
      if (at(y, x) !== '╭' || inside(y, x)) continue;
      let r = x + 1;
      while ('─┄┈╌━┬'.includes(at(y, r) || '?')) r++;
      if (at(y, r) !== '╮' || r - x < 4) continue;
      let b = y + 1;
      while (b - y <= MAX_AD_ROWS && at(b, x) !== '╰' && SIDES.includes(at(b, x) || '?')) b++;
      if (at(b, x) !== '╰' || at(b, r) !== '╯') continue;
      const line = (yy: number) => rows[yy].slice(x + 1, r).map((c) => c.ch).join('').trim();
      const head = line(y + 1);
      if (ENDS_AD.test(head) || SPONSORED.test(head)) ads.push({ top: first + y, bottom: first + b, left: x, right: r });
    }
    // The link ad: a dim "Ad" after a space, right after an underlined run, maybe with its "[Report n]" after.
    const row = rows[y];
    const text = row.map((c) => c.ch).join('');
    for (let x = 2; x + 1 < row.length; x++) {
      if (row[x].ch !== 'A' || row[x + 1].ch !== 'd' || !row[x].dim || row[x - 1].ch !== ' ') continue;
      const tail = text.slice(x + 2).match(new RegExp(String.raw`^(${REPORT})?(?=\s|$)`));
      if (!tail) continue;
      let l = x - 1;
      while (l > 0 && row[l - 1].underline) l--;
      if (x - 1 - l >= 3 && !inside(y, x)) ads.push({ top: first + y, bottom: first + y, left: l, right: x + 1 + tail[0].length });
    }
  }
  return ads;
}

export function cells(term: Terminal, y: number, scratch: IBufferCell): Cell[] {
  const line = term.buffer.active.getLine(y);
  const out: Cell[] = [];
  for (let x = 0; x < term.cols; x++) {
    const c = line?.getCell(x, scratch);
    out.push({ ch: c?.getChars() || ' ', dim: !!c?.isDim(), underline: !!c?.isUnderline() });
  }
  return out;
}

function markSvg() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '3 3 26 26');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', MARK);
  svg.appendChild(path);
  return svg;
}

/** Draws the yellow box over each ad on screen, kept in step with the terminal. `label` is "Ads blocked by Scout". */
export function attachAdCover(term: Terminal, label: () => string) {
  const screen = term.element!.querySelector('.xterm-screen') as HTMLElement;
  const layer = document.createElement('div');
  layer.className = 'term-adcover-layer';
  screen.appendChild(layer);
  let frame = 0;
  let last = '';
  const place = () => {
    frame = 0;
    if (!on || !screen.clientWidth) {
      if (last) layer.replaceChildren();
      last = '';
      return;
    }
    const buf = term.buffer.active;
    // A box that's partly scrolled off is still found, from the lines around the view.
    const first = Math.max(0, buf.viewportY - MAX_AD_ROWS);
    const end = Math.min(buf.length, buf.viewportY + term.rows + MAX_AD_ROWS);
    const scratch = buf.getNullCell();
    const rows: Cell[][] = [];
    for (let y = first; y < end; y++) rows.push(cells(term, y, scratch));
    const ads = findAds(rows, first)
      .map((a) => ({ ...a, top: Math.max(a.top, buf.viewportY) - buf.viewportY, bottom: Math.min(a.bottom, buf.viewportY + term.rows - 1) - buf.viewportY }))
      .filter((a) => a.top <= a.bottom);
    const cw = screen.clientWidth / term.cols;
    const ch = screen.clientHeight / term.rows;
    const key = `${cw}:${ch}:${label()}:${JSON.stringify(ads)}`;
    if (key === last) return;
    last = key;
    layer.replaceChildren(...ads.map((a) => {
      const box = document.createElement('div');
      box.className = a.bottom - a.top >= 2 ? 'term-adcover tall' : 'term-adcover';
      Object.assign(box.style, { left: `${a.left * cw}px`, top: `${a.top * ch}px`, width: `${(a.right - a.left + 1) * cw}px`, height: `${(a.bottom - a.top + 1) * ch}px` });
      const text = document.createElement('span');
      text.textContent = label();
      box.replaceChildren(markSvg(), text);
      // Clicks stop here, so a click on the box never reaches the ad under it.
      for (const ev of ['mousedown', 'mouseup', 'click', 'dblclick', 'mousemove']) box.addEventListener(ev, (e) => e.stopPropagation());
      return box;
    }));
  };
  const schedule = () => { if (!frame) frame = requestAnimationFrame(place); };
  const disposers = [term.onRender(schedule), term.onScroll(schedule), term.onResize(schedule)];
  subs.add(schedule);
  schedule();
  return () => {
    cancelAnimationFrame(frame);
    disposers.forEach((d) => d.dispose());
    subs.delete(schedule);
    layer.remove();
  };
}
