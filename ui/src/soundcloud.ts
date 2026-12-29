// SoundCloud's embedded player, driven through its Widget API (https://developers.soundcloud.com/docs/api/html5-widget).
// One iframe lives for the whole session so music keeps playing while the music card is closed; the card places it in
// its player slot while open (see FloatingMusic), since SoundCloud's player is what credits the uploader and SoundCloud.
//
// api.js and the SoundCloud frame run inside a sandboxed iframe (sc-player.js), never in this window: a third-party
// script here would have the app's whole reach. This side only passes messages across.

export type NowSound = { title: string; artist: string; artwork: string | null; url: string | null; duration: number };

export type Handlers = {
  play(): void;
  pause(): void;
  finish(): void;
  progress(seconds: number): void;
  sound(s: NowSound): void;
  error(): void;
};

const OPTIONS = {
  auto_play: true,
  visual: false,
  show_artwork: false,
  show_comments: false,
  show_user: true,
  show_reposts: false,
  show_teaser: false,
  hide_related: true,
  buying: false,
  sharing: false,
  download: false,
  color: '#ff5500',
};

/** Height of SoundCloud's single-line mini player. */
export const FRAME_HEIGHT = 20;

type Msg = { t: 'sc'; ev?: string; d?: any; id?: number; ok?: boolean; v?: any };

let frame: HTMLIFrameElement | null = null;
let handlers: Handlers | null = null;
let ready = false;
let seq = 0;
const queue: { m: string; a: unknown[]; id: number; res: (v: any) => void }[] = [];
const pending = new Map<number, (v: any) => void>();
// The sandboxed player's bootstrap, bundled as its own asset (see vite's new URL handling).
const PLAYER_JS = new URL('./sc-player.js', import.meta.url).href;

function post(m: Record<string, unknown>) {
  frame?.contentWindow?.postMessage({ t: 'sc', ...m }, '*');
}

function onMessage(e: MessageEvent) {
  if (!frame || e.source !== frame.contentWindow) return;
  const d = e.data as Msg | undefined;
  if (!d || d.t !== 'sc') return;
  if (d.ev === 'ready') {
    ready = true;
    for (const q of queue.splice(0)) post({ m: q.m, a: q.a, id: q.id });
    return;
  }
  if (d.id !== undefined) {
    const res = pending.get(d.id);
    pending.delete(d.id);
    res?.(d.ok ? d.v : null);
    return;
  }
  const h = handlers;
  if (!h) return;
  switch (d.ev) {
    case 'play':
      h.play();
      break;
    case 'pause':
      h.pause();
      break;
    case 'finish':
      h.finish();
      break;
    case 'progress':
      h.progress(((d.d as number) || 0) / 1000);
      break;
    case 'sound': {
      const s = d.d as { title?: string; permalink_url?: string; artwork_url?: string | null; duration?: number; user?: { username?: string } } | null;
      if (s) {
        h.sound({
          title: s.title ?? '',
          artist: s.user?.username ?? '',
          artwork: s.artwork_url ?? null,
          url: s.permalink_url ?? null,
          duration: (s.duration ?? 0) / 1000,
        });
      }
      break;
    }
    case 'error':
      h.error();
      break;
  }
}

window.addEventListener('message', onMessage);

/** A widget call: resolves with its value (or null when the player can't answer), queued until it's ready. */
function call(m: string, a: unknown[] = []): Promise<any> {
  if (!frame) return Promise.resolve(null);
  const id = ++seq;
  return new Promise((res) => {
    pending.set(id, res);
    if (ready) post({ m, a, id });
    else queue.push({ m, a, id, res });
  });
}

function playerSrc(embed: string): string {
  const q = new URLSearchParams({ url: embed });
  for (const [k, v] of Object.entries(OPTIONS)) q.set(k, String(v));
  return `https://w.soundcloud.com/player/?${q}`;
}

/** Starts an entry (a song or playlist source from music.rs) in the player, creating it the first time. */
export async function scPlay(embed: string, h: Handlers): Promise<void> {
  handlers = h;
  if (frame) {
    await call('load', [embed, OPTIONS]);
    return;
  }
  const f = document.createElement('iframe');
  f.className = 'sc-frame away';
  f.title = 'SoundCloud player';
  // Sandboxed: api.js inside can't reach this window, its storage or its IPC.
  f.setAttribute('sandbox', 'allow-scripts');
  f.allow = 'autoplay; encrypted-media';
  f.srcdoc = `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;height:100%;overflow:hidden}iframe{display:block;width:100%;height:100%;border:0}</style><script src="${PLAYER_JS}"><\/script>`;
  f.height = String(FRAME_HEIGHT);
  f.onload = () => post({ m: 'create', src: playerSrc(embed) });
  document.body.appendChild(f);
  frame = f;
}

export const scToggle = () => void call('toggle');
export const scPause = () => void call('pause');
export const scResume = () => void call('play');
export const scSeek = (seconds: number) => void call('seekTo', [Math.max(0, seconds) * 1000]);

export function scVolume(v: number) {
  void call('setVolume', [Math.round(Math.max(0, Math.min(1, v)) * 100)]);
}

/** Within a playlist: moves by `delta` and returns true, or returns false at its ends (or for a single song). */
export async function scStep(delta: 1 | -1): Promise<boolean> {
  if (!frame) return false;
  const [sounds, i] = await Promise.all([call('getSounds'), call('getCurrentSoundIndex')]);
  const to = (i as number) + delta;
  if (!Array.isArray(sounds) || sounds.length <= 1 || to < 0 || to >= sounds.length) return false;
  void call(delta === 1 ? 'next' : 'prev');
  return true;
}

/** Puts the player over `slot` (the card's player area), or out of sight when the card is closed. */
export function scPlace(slot: HTMLElement | null) {
  const f = frame;
  if (!f) return;
  const r = slot?.getBoundingClientRect();
  if (r && r.width > 0) {
    f.style.left = `${r.left}px`;
    f.style.top = `${r.top}px`;
    f.style.width = `${r.width}px`;
    f.classList.remove('away');
  } else {
    f.classList.add('away');
  }
}

export const scActive = () => frame !== null;
