// The end of setup: the Finish button lifts off, glides to the middle of the window as a pill, and opens up into
// Home's prompt box, which takes the keyboard. It lives outside React (two elements on <body>), because the screen
// under it changes from onboarding to the app half way through. Styles: `.launch-*` in styles.css.

const GLIDE = 'cubic-bezier(.5, 0, .2, 1)';
const OPEN = 'cubic-bezier(.3, 1.25, .45, 1)';
const BOX = '.home-prompt .input-box';

let running = false;

const frame = (r: { left: number; top: number; width: number; height: number }, radius: string) => ({
  left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px`, borderRadius: radius,
});

/** The element once it's laid out, or null when it hasn't shown up in `ms`. */
function waitFor(selector: string, ms: number): Promise<HTMLElement | null> {
  const until = performance.now() + ms;
  return new Promise((resolve) => {
    const look = () => {
      const el = document.querySelector<HTMLElement>(selector);
      if (el && el.getBoundingClientRect().width > 0) requestAnimationFrame(() => resolve(el));
      else if (performance.now() > until) resolve(null);
      else requestAnimationFrame(look);
    };
    look();
  });
}

/** Plays it from `from` (the button pressed); `done` swaps onboarding for the app, under cover. */
export function playLaunch(from: HTMLElement | null, done: () => void) {
  if (running) return;
  if (!from || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
    done();
    return;
  }
  running = true;
  const root = document.documentElement;
  const veil = document.createElement('div');
  veil.className = 'launch-veil';
  const box = document.createElement('div');
  box.className = 'launch-box';
  box.append(document.createElement('i'));
  document.body.append(veil, box);
  root.classList.add('launching');
  let swapped = false;
  const swap = () => {
    if (!swapped) done();
    swapped = true;
  };
  const end = () => {
    swap();
    veil.remove();
    box.remove();
    root.classList.remove('launching');
    running = false;
  };

  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const pill = { left: vw / 2 - 90, top: vh / 2 - 22, width: 180, height: 44 };
  veil.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 420, easing: 'ease-out', fill: 'forwards' });
  box.animate([frame(from.getBoundingClientRect(), '10px'), frame(pill, '22px')], { duration: 560, easing: GLIDE, fill: 'forwards' }).finished
    .then(async () => {
      swap();
      const target = await waitFor(BOX, 1500);
      const width = Math.min(700, vw - 48);
      const to = target?.getBoundingClientRect() ?? { left: (vw - width) / 2, top: vh / 2 - 56, width, height: 112 };
      box.classList.add('open');
      veil.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 620, delay: 240, easing: 'ease', fill: 'forwards' });
      await box.animate([frame(pill, '22px'), frame(to, target ? getComputedStyle(target).borderRadius : '24px')], { duration: 760, easing: OPEN, fill: 'forwards' }).finished;
      // The real box takes over under the ghost, which fades off it with a ring.
      root.classList.remove('launching');
      target?.querySelector<HTMLElement>('textarea, [contenteditable="true"]')?.focus();
      await box.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 480, easing: 'ease-out', fill: 'forwards' }).finished;
    })
    .catch(() => {})
    .finally(end);
}
