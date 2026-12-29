// Provider Hop: an endless run like Chrome's dinosaur, where the things to jump are the providers this user has linked.
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { logo } from './Accounts';
import { crisp, FONT, loadNum, loop, noise, saveNum, SoundToggle, themeColors, tone, type Colors } from './arcade';
import { t, useTranslation } from './i18n';
import { isProviderTab, useTabAccess } from './ModelMenu';
import { allTabs, tabName } from './rail';

const W = 280;
const H = 200;
const GROUND = 30;
const FLOOR = H - GROUND;
const RUN_X = 44;
const BOX = 22;
/** How far a flying crate's underside is off the ground: a duck fits under, standing doesn't. */
const FLY = 15;
const GRAVITY = 1700;
const JUMP = -520;
/** Letting go early caps the rise at this, for a short hop. */
const HOP = -220;
const START_SPEED = 160;
const TOP_SPEED = 330;
const SAVE_KEY = 'scout.hop';

type Provider = { name: string; src: string };
type Crate = { x: number; y: number; who: Provider; passed: boolean; flies: boolean };
type Tag = { x: number; y: number; text: string; life: number };
type Phase = 'ready' | 'play' | 'paused' | 'over';
type State = {
  phase: Phase; y: number; vy: number; duck: boolean; crates: Crate[]; tags: Tag[]; deck: Provider[];
  score: number; t: number; speed: number; dist: number; next: number; shake: number; overAt: number;
};

const rand = (a: number, b: number) => a + Math.random() * (b - a);

function newState(): State {
  return { phase: 'ready', y: FLOOR, vy: 0, duck: false, crates: [], tags: [], deck: [], score: 0, t: 0, speed: START_SPEED, dist: 0, next: 0, shake: 0, overAt: 0 };
}

const pics = new Map<string, HTMLImageElement>();
function pic(src: string) {
  let im = pics.get(src);
  if (!im) {
    im = new Image();
    im.src = src;
    pics.set(src, im);
  }
  return im.complete && im.naturalWidth ? im : null;
}

/** The providers the user has linked, in the rail's order. Freebuff has no account to link, so it's left out. */
function useLinked(): Provider[] {
  const { shownTab, signedIn } = useTabAccess();
  return allTabs().filter((tab) => isProviderTab(tab) && tab !== 'freebuff' && shownTab(tab) && signedIn(tab)).map((tab) => ({ name: tabName(tab), src: logo(tab) }));
}

export function ProviderHop({ onEscape, autoFocus }: { onEscape: () => void; autoFocus: boolean }) {
  // Re-renders on a language change; the canvas, drawn from an effect, reads the current `t` on each frame.
  useTranslation();
  const host = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const state = useRef<State>(newState());
  const linked = useRef<Provider[]>([]);
  linked.current = useLinked();
  const [score, setScore] = useState(0);
  const [best, setBest] = useState(() => loadNum(SAVE_KEY));
  const [phase, setPhase] = useState<Phase>('ready');
  const [newBest, setNewBest] = useState(false);
  const bestRef = useRef(best);

  const press = () => {
    const s = state.current;
    if (s.phase === 'over') {
      // A short pause after the crash, so a jump pressed too late doesn't start the next run.
      if (s.t - s.overAt < 0.4) return;
      state.current = newState();
      setScore(0);
      setNewBest(false);
      setPhase('ready');
      return;
    }
    if (s.phase === 'paused') {
      s.phase = 'play';
      setPhase('play');
      return;
    }
    if (s.phase === 'ready') {
      s.phase = 'play';
      s.next = 220;
      setPhase('play');
    }
    if (s.y < FLOOR) return;
    s.vy = JUMP;
    s.duck = false;
    tone(380, 640, 0.09, 'triangle', 0.035);
  };
  const release = () => {
    const s = state.current;
    if (s.vy < HOP) s.vy = HOP;
  };
  const duck = (on: boolean) => {
    state.current.duck = on;
  };

  useEffect(() => {
    if (autoFocus) host.current?.focus();
  }, []);

  useEffect(() => {
    const el = canvas.current!;
    const ctx = el.getContext('2d')!;
    let C: Colors = themeColors(el);
    // The theme can change while the game is open.
    const watch = new MutationObserver(() => { C = themeColors(el); });
    watch.observe(document.documentElement, { attributes: true });
    const still = matchMedia('(prefers-reduced-motion: reduce)').matches;

    /** The next provider to jump. Every linked one comes round before any comes twice. */
    const draw1 = (s: State): Provider => {
      if (!s.deck.length) {
        s.deck = [...linked.current];
        for (let i = s.deck.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [s.deck[i], s.deck[j]] = [s.deck[j], s.deck[i]];
        }
      }
      return s.deck.pop() ?? { name: 'Scout', src: logo('scoutcode') };
    };

    const spawn = (s: State) => {
      const x = W + 10;
      const add = (dx: number, y: number, flies = false) => s.crates.push({ x: x + dx, y, who: draw1(s), passed: false, flies });
      const r = Math.random();
      let width = BOX;
      // Wider and taller groups wait for the speed that carries a jump over them.
      if (s.score >= 6 && r < 0.2) add(0, FLOOR - FLY - BOX, true);
      else if (s.score >= 6 && r < 0.4) { add(0, FLOOR - BOX); add(0, FLOOR - BOX * 2); }
      else if (s.speed >= 240 && r < 0.55) { add(0, FLOOR - BOX); add(BOX, FLOOR - BOX); add(BOX * 2, FLOOR - BOX); width = BOX * 3; }
      else if (s.score >= 3 && r < 0.75) { add(0, FLOOR - BOX); add(BOX, FLOOR - BOX); width = BOX * 2; }
      else add(0, FLOOR - BOX);
      s.next = width + s.speed * rand(0.8, 1.5);
    };

    const crash = (s: State) => {
      s.phase = 'over';
      s.overAt = s.t;
      s.shake = still ? 0 : 1;
      setPhase('over');
      noise(0.22, 0.14, 700);
      tone(260, 70, 0.32, 'sawtooth', 0.035);
      if (s.score > bestRef.current) {
        bestRef.current = s.score;
        setBest(s.score);
        setNewBest(true);
        saveNum(SAVE_KEY, s.score);
      }
    };

    const step = (dt: number) => {
      const s = state.current;
      if (s.phase === 'paused') return;
      s.t += dt;
      s.shake = Math.max(0, s.shake - dt * 3);
      for (const g of s.tags) g.life += dt;
      s.tags = s.tags.filter((g) => g.life < 0.9);
      if (s.phase === 'ready') {
        s.dist += 60 * dt;
        return;
      }
      if (s.phase === 'over') return;

      // Holding duck in the air drops the runner fast.
      s.vy += GRAVITY * (s.duck && s.y < FLOOR ? 2.6 : 1) * dt;
      s.y += s.vy * dt;
      if (s.y >= FLOOR) {
        s.y = FLOOR;
        s.vy = 0;
      }

      s.speed = Math.min(TOP_SPEED, s.speed + 3.2 * dt);
      const move = s.speed * dt;
      s.dist += move;
      s.next -= move;
      if (s.next <= 0) spawn(s);

      // The hit box is a little smaller than the drawn bird, so grazes feel fair.
      const low = s.duck && s.y >= FLOOR;
      const [hw, hh] = low ? [9, 11] : [7, 21];
      for (const c of s.crates) {
        c.x -= move;
        if (!c.passed && c.x + BOX < RUN_X - hw) {
          c.passed = true;
          s.score++;
          setScore(s.score);
          s.tags.push({ x: c.x + BOX / 2, y: c.y - 5, text: c.who.name, life: 0 });
          tone(990, 990, 0.05, 'square', 0.02);
        }
        if (RUN_X + hw > c.x + 2 && RUN_X - hw < c.x + BOX - 2 && s.y > c.y + 2 && s.y - hh < c.y + BOX - 2) return crash(s);
      }
      s.crates = s.crates.filter((c) => c.x > -BOX);
    };

    const rect = (x: number, y: number, w: number, h: number, r: number, fill: string) => {
      ctx.fillStyle = fill;
      ctx.beginPath();
      ctx.roundRect(x, y, w, h, r);
      ctx.fill();
    };

    const scene = (s: State) => {
      ctx.fillStyle = C.sidebar;
      ctx.fillRect(0, 0, W, H);
      for (let i = 0; i < 4; i++) {
        const x = ((((i * 97 - s.dist * 0.12) % (W + 60)) + W + 60) % (W + 60)) - 50;
        const y = 22 + ((i * 37) % 58);
        rect(x, y, 34 + (i % 2) * 12, 9, 5, C.surface);
        rect(x + 8, y - 5, 18, 9, 5, C.surface);
      }
      ctx.fillStyle = C.surface;
      ctx.fillRect(0, FLOOR, W, GROUND);
      ctx.fillStyle = C.edge;
      ctx.fillRect(0, FLOOR, W, 1);
      // pebbles, at the crates' speed
      ctx.fillStyle = C.faint;
      for (let i = 0; i < 9; i++) {
        const x = (((i * 43 - s.dist) % (W + 20)) + W + 20) % (W + 20) - 10;
        ctx.fillRect(x, FLOOR + 6 + ((i * 7) % 17), 3 + (i % 3) * 3, 1);
      }
    };

    const crate = (c: Crate, s: State) => {
      if (c.flies) {
        const beat = Math.sin(s.t * 16) * 5;
        ctx.fillStyle = C.accent;
        for (const side of [-1, 1]) {
          const wx = c.x + BOX / 2 + side * (BOX / 2 - 1);
          ctx.beginPath();
          ctx.moveTo(wx, c.y + 8);
          ctx.lineTo(wx + side * 10, c.y + 3 - beat);
          ctx.lineTo(wx, c.y + 15);
          ctx.fill();
        }
      }
      rect(c.x, c.y, BOX, BOX, 5, C.edge);
      rect(c.x + 1, c.y + 1, BOX - 2, BOX - 2, 4, C.surfaceHi);
      const im = c.who.src ? pic(c.who.src) : null;
      if (im) return ctx.drawImage(im, c.x + 4, c.y + 4, BOX - 8, BOX - 8);
      ctx.font = `700 12px ${FONT}`;
      ctx.textAlign = 'center';
      ctx.fillStyle = C.text;
      ctx.fillText(c.who.name.charAt(0).toUpperCase(), c.x + BOX / 2, c.y + 15.5);
    };

    /** Scout's bird, on foot. */
    const runner = (s: State) => {
      const dead = s.phase === 'over';
      const air = s.y < FLOOR;
      const low = s.duck && !air && !dead;
      const stride = s.phase === 'play' && !air ? Math.sin(s.dist / 7) : 0;
      ctx.save();
      ctx.translate(RUN_X, s.y);
      ctx.strokeStyle = '#ff7a3d';
      ctx.lineWidth = 2;
      ctx.lineCap = 'round';
      ctx.beginPath();
      for (const side of [-1, 1]) {
        const lift = air ? 3 : Math.max(0, stride * side) * 4;
        ctx.moveTo(side * 3, -6);
        ctx.lineTo(side * 3 + (air ? -2 : stride * side * 3), -lift);
      }
      ctx.stroke();
      if (low) ctx.scale(1.25, 0.6);
      ctx.translate(0, -14);
      ctx.fillStyle = '#d98a12';
      ctx.beginPath();
      ctx.moveTo(-8, -2);
      ctx.lineTo(-15, -6);
      ctx.lineTo(-13, 0);
      ctx.lineTo(-15, 5);
      ctx.lineTo(-8, 3);
      ctx.fill();
      ctx.fillStyle = dead ? '#c9563a' : '#f5a524';
      ctx.beginPath();
      ctx.ellipse(0, 0, 10.5, 9.5, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#ffe1a6';
      ctx.beginPath();
      ctx.ellipse(2, 3.5, 5.8, 4.2, 0, 0, Math.PI * 2);
      ctx.fill();
      // scout neckerchief
      ctx.fillStyle = '#3fae6e';
      ctx.beginPath();
      ctx.moveTo(1, 2);
      ctx.lineTo(9, 2);
      ctx.lineTo(5, 8);
      ctx.fill();
      ctx.fillStyle = '#e0920f';
      ctx.beginPath();
      ctx.ellipse(-5, 0, 6.5, 3.8, air ? -0.7 : 0.2 + stride * 0.15, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#ff7a3d';
      ctx.beginPath();
      ctx.moveTo(9, -3);
      ctx.lineTo(16, -0.5);
      ctx.lineTo(9, 2);
      ctx.fill();
      ctx.fillStyle = '#fff';
      ctx.beginPath();
      ctx.arc(5, -3.5, 3.4, 0, Math.PI * 2);
      ctx.fill();
      if (dead) {
        ctx.strokeStyle = '#1a1203';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(3.4, -5.1);
        ctx.lineTo(6.6, -1.9);
        ctx.moveTo(6.6, -5.1);
        ctx.lineTo(3.4, -1.9);
        ctx.stroke();
      } else {
        ctx.fillStyle = '#1a1203';
        ctx.beginPath();
        ctx.arc(6, -3.5, 1.7, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    };

    const words = (text: string, y: number, font: string, fill: string) => {
      ctx.font = font;
      ctx.textAlign = 'center';
      ctx.fillStyle = fill;
      ctx.fillText(text, W / 2, y);
    };

    const draw = () => {
      const s = state.current;
      ctx.save();
      if (s.shake > 0) ctx.translate(rand(-1, 1) * 5 * s.shake * s.shake, rand(-1, 1) * 5 * s.shake * s.shake);
      scene(s);
      for (const c of s.crates) crate(c, s);
      runner(s);
      // The name of each provider just cleared drifts up from it.
      ctx.font = `600 10px ${FONT}`;
      ctx.textAlign = 'center';
      ctx.fillStyle = C.text;
      for (const g of s.tags) {
        const half = ctx.measureText(g.text).width / 2 + 3;
        ctx.globalAlpha = 1 - g.life / 0.9;
        ctx.fillText(g.text, Math.max(half, Math.min(W - half, g.x)), g.y - g.life * 26);
      }
      ctx.globalAlpha = 1;
      ctx.restore();

      if (s.phase === 'ready') {
        words(t('ProviderHop.title'), 62, `800 24px ${FONT}`, C.accentHi);
        words(t('ProviderHop.start_hint'), 84, `600 12px ${FONT}`, C.dim);
      } else if (s.phase === 'paused') {
        words(t('ProviderHop.paused'), 62, `800 22px ${FONT}`, C.text);
        words(t('ProviderHop.carry_on'), 84, `600 12px ${FONT}`, C.dim);
      }
    };

    const stopFit = crisp(el, ctx, W, H);
    const stopLoop = loop(step, draw);
    return () => {
      stopLoop();
      stopFit();
      watch.disconnect();
    };
  }, []);

  const jumpKey = (e: KeyboardEvent) => e.key === ' ' || e.key === 'ArrowUp' || e.key === 'w' || e.key === 'W' || e.key === 'Enter';
  const duckKey = (e: KeyboardEvent) => e.key === 'ArrowDown' || e.key === 's' || e.key === 'S';
  const key = (e: KeyboardEvent) => {
    if (e.ctrlKey || e.altKey || e.metaKey) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      return onEscape();
    }
    if (jumpKey(e)) {
      e.preventDefault();
      if (!e.repeat) press();
    } else if (duckKey(e)) {
      e.preventDefault();
      duck(true);
    }
  };
  const keyUp = (e: KeyboardEvent) => {
    if (jumpKey(e)) release();
    else if (duckKey(e)) duck(false);
  };

  // Leaving the game mid-run pauses it, so the bird never runs into a provider unseen.
  const leave = () => {
    const s = state.current;
    s.duck = false;
    if (s.phase !== 'play') return;
    s.phase = 'paused';
    setPhase('paused');
  };

  return (
    <div className="game-hop" ref={host} tabIndex={0} onKeyDown={key} onKeyUp={keyUp} onBlur={leave} aria-label={t('ProviderHop.label')}>
      <div className="row game-scores">
        <div className="game-score"><span>{t('ProviderHop.score')}</span><b>{score}</b></div>
        <div className="game-score"><span>{t('ProviderHop.best')}</span><b key={best} className={newBest ? 'game-best' : ''}>{best}</b></div>
        <span className="grow" />
        <SoundToggle />
      </div>
      <div className="hop-stage" onPointerDown={(e) => { if (e.button > 0) return; e.preventDefault(); host.current?.focus(); press(); }} onPointerUp={release} onPointerCancel={release}>
        <canvas ref={canvas} />
        {phase === 'over' && (
          <div className="arcade-over">
            <b className="arcade-title">{t('ProviderHop.game_over')}</b>
            <div className="arcade-card">
              <div className="arcade-nums">
                <span>{t('ProviderHop.score')}</span><b>{score}</b>
                <span>{t('ProviderHop.best')} {newBest && <i className="arcade-new">{t('ProviderHop.new')}</i>}</span><b>{best}</b>
              </div>
            </div>
            <span className="small dim">{t('ProviderHop.run_again')}</span>
          </div>
        )}
      </div>
      <div className="small dim game-hint">{t('ProviderHop.hint')}</div>
    </div>
  );
}

/** The bird clearing a crate, for the game picker. */
export function HopIcon() {
  return (
    <svg viewBox="0 0 40 40" width="34" height="34" aria-hidden>
      <path d="M3 34H37" stroke="#7a7a7a" strokeWidth="1.5" strokeLinecap="round" />
      <rect x="23" y="22" width="12" height="12" rx="3" fill="#8b8b8b" />
      <path d="M8 13L3 10L4 15L3 19L8 17Z" fill="#d98a12" />
      <ellipse cx="14" cy="15" rx="8" ry="7" fill="#f5a524" />
      <ellipse cx="15.5" cy="17.5" rx="4.4" ry="3.2" fill="#ffe1a6" />
      <path d="M21 13L26 15L21 17Z" fill="#ff7a3d" />
      <circle cx="17.5" cy="12.5" r="2.5" fill="#fff" />
      <circle cx="18.2" cy="12.5" r="1.2" fill="#1a1203" />
      <path d="M12 22V25M16 22V25" stroke="#ff7a3d" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}
