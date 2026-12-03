// Faces that fly to their new place when Home's Agents / Code switch flips (FLIP: first, last, invert, play).
// Mark an element with data-flip="<id>"; setHomeMode records where each one was, and useFlip animates it from there.
import { useLayoutEffect } from 'react';

let flipFrom: Map<string, DOMRect> | null = null;

/** Records where every [data-flip] element is now, just before a change moves them. */
export function recordFlip() {
  flipFrom = new Map();
  for (const el of document.querySelectorAll<HTMLElement>('[data-flip]')) flipFrom.set(el.dataset.flip!, el.getBoundingClientRect());
}

/** After `dep` changes, each recorded element starts where it was and glides to where it is now. */
export function useFlip(dep: unknown) {
  useLayoutEffect(() => {
    const from = flipFrom;
    flipFrom = null;
    if (!from || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    document.querySelectorAll<HTMLElement>('[data-flip]').forEach((el, i) => {
      const a = from.get(el.dataset.flip!);
      const b = el.getBoundingClientRect();
      if (!a || !b.width) return;
      el.animate(
        [{ transform: `translate(${a.left - b.left + (a.width - b.width) / 2}px, ${a.top - b.top + (a.height - b.height) / 2}px) scale(${a.width / b.width})` }, { transform: 'none' }],
        { duration: 460, delay: i * 18, easing: 'cubic-bezier(0.3, 1.15, 0.45, 1)', fill: 'backwards' },
      );
    });
  }, [dep]);
}
