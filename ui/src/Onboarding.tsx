// Onboarding sets up ScoutCode: the welcome (free models), then the language, the ScoutCode account (optional), Why
// Scout, providers and options. It ends by flying into Home's prompt box (launch.ts). Nobody has to set up an agent:
// the Code agent sets itself up, and the others are made from the Agent page.
// Steps:
// - Language: a big greeting in the language picked, beside a searchable list, plus the AI reply language
// - ScoutCode: sign in (one glowing card of perks), or go on as a guest
// - Why Scout: a carousel of tall cards, three in view, drifting slowly
// - Providers: Arc-style; unused providers on an arc, the chosen ones in a dock under it, and a 3D stack of setup cards between
// - Options: one sheet with pages for appearance, features and notifications
// `ui.onboardingMode` can also open just the agent's steps (sign in, meet the agent; from the Agent page, signed out) or
// just ScoutCode's (from Home's offer).
import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { act, invoke, setExplore, type View } from './api';
import { MeetAgent } from './agent/MeetAgent';
import { markCodeSetupDone } from './CodeSetupPrompt';
import { BrowserEntry, providerStatus } from './Accounts';
import { BCP47, isFull, replyLanguageFor, setUiLanguage, useTranslation, SUPPORTED_LANGUAGES, type TranslationKey } from './i18n';
import { playLaunch } from './launch';
import { ScoutLogo, LOGOS, logoName, logoSvg } from './logo';
import { isProviderTab, ProviderSetup, RailIcon, useTabAccess } from './ModelMenu';
import { allTabs, DEFAULT_RAIL, hasSavedRail, seedRail, setRail, tabName, useRail, type Tab } from './rail';
import { ui, useCore, useUi, useView } from './store';
import { themeName, themeNote, BACKGROUNDS, ELEMENTS, MATERIALS, getMaterialError, setTheme, useTheme } from './theme';
import { WelcomeIntro } from './WelcomeIntro';
import { Icon, Link, Select, Toggle } from './widgets';

type Cfg = View['cfg'];
type StepId = 'language' | 'scout' | 'meet' | 'special' | 'providers' | 'options';
type Mode = 'full' | 'agent' | 'code';

const STEP_LABEL: Record<StepId, TranslationKey> = {
  language: 'step_language',
  scout: 'step_scoutcode',
  meet: 'Onboarding.step_agent',
  special: 'step_why',
  providers: 'step_providers',
  options: 'step_options',
};

function stepsFor(mode: Mode): StepId[] {
  if (mode === 'agent') return ['scout', 'meet'];
  if (mode === 'code') return ['special', 'providers', 'options'];
  return ['language', 'scout', 'special', 'providers', 'options'];
}

// ---------- Shared frame ----------

const StepCtx = createContext({ index: 1, total: 1 });

interface Next { label: string; onClick: () => void; disabled?: boolean; ghost?: boolean }

/** One step: a centered head and body that scroll when the window is small, over a footer that never moves. */
function StepFrame({ title, sub, wide, children, back, next }: {
  title: string; sub?: ReactNode; wide?: boolean; children: ReactNode; back?: () => void; next: Next;
}) {
  const { index, total } = useContext(StepCtx);
  const { t } = useTranslation();
  return (
    <div className="ob-frame">
      <div className="ob-scroll">
        <div className={`ob-body${wide ? ' wide' : ''}`} key={title}>
          <div className="ob-head">
            <h2>{title}</h2>
            {sub && <p className="small dim">{sub}</p>}
          </div>
          {children}
        </div>
      </div>
      <footer className="ob-footer">
        {back ? <button type="button" className="button tall ob-back" onClick={back}>{t('btn_back')}</button> : <span />}
        <span className="tiny dim ob-count">{t('step_counter', { index, total })}</span>
        <button type="button" className={`button tall ob-next${next.ghost ? '' : ' primary'}`} disabled={next.disabled} onClick={next.onClick}>
          <span className="ellipsis">{next.label}</span>
        </button>
      </footer>
    </div>
  );
}

/** What leaving setup always does, from its last step or from Skip: keep the notification defaults, and fall back to guest mode with no account. */
function finishSetup(cfg: Cfg) {
  if (cfg.notifyFlash === null || cfg.notifyToast === null) {
    act('setNotify', { flash: cfg.notifyFlash ?? true, toast: cfg.notifyToast ?? false });
  }
  if (cfg.loginNeeded) act('setGuest', { on: true });
}

// ---------- Providers ----------

/** ScoutCode Cloud's terms: one line, with the main points folded away under it. */
function CloudTerms() {
  const { t } = useTranslation();
  return (
    <details className="terms small">
      <summary>
        {t('Onboarding.cloud_terms_lead')}{' '}
        <Link href="https://scoutcode.dev/terms">{t('Onboarding.terms_link')}</Link> {t('Onboarding.cloud_terms_and')} <Link href="https://scoutcode.dev/privacy">{t('Onboarding.privacy_link')}</Link>.
      </summary>
      <ul>
        <li>{t('Onboarding.cloud_terms_1')}</li>
        <li>{t('Onboarding.cloud_terms_2')}</li>
        <li>{t('Onboarding.cloud_terms_3')}</li>
        <li>{t('Onboarding.cloud_terms_4')}</li>
      </ul>
    </details>
  );
}

const reducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

// ---------- Language: a greeting in the language picked, beside a searchable list ----------

/** "Hello" in each language, for the big greeting; others show the language's own name. */
const HELLO: Record<string, string> = {
  English: 'Hello', Spanish: 'Hola', French: 'Bonjour', German: 'Hallo', Italian: 'Ciao', Portuguese: 'Olá', Russian: 'Привет',
  Ukrainian: 'Привіт', Polish: 'Cześć', Turkish: 'Merhaba', Dutch: 'Hallo', Chinese: '你好', Japanese: 'こんにちは', Korean: '안녕하세요',
  Arabic: 'مرحبا', Hindi: 'नमस्ते', Vietnamese: 'Xin chào', Swedish: 'Hej', Danish: 'Hej', Norwegian: 'Hei', Finnish: 'Hei', Czech: 'Ahoj',
  Greek: 'Γεια σας', Hungarian: 'Szia', Romanian: 'Salut', Indonesian: 'Halo', Thai: 'สวัสดี', Hebrew: 'שלום', Bengali: 'নমস্কার', Filipino: 'Kumusta',
};

function LanguageStep({ onNext }: { onNext: () => void }) {
  const coreLanguages = useCore((s) => s.statics?.languages);
  const { t, lang: uiLanguage } = useTranslation();
  const [reply, setReply] = useState(replyLanguageFor(uiLanguage));
  const [query, setQuery] = useState('');
  const listRef = useRef<HTMLDivElement>(null);

  const languages = useMemo(() => {
    if (coreLanguages && coreLanguages.length > 0) {
      const map = new Map<string, string>(coreLanguages);
      for (const [id, label] of SUPPORTED_LANGUAGES) {
        if (!map.has(id)) map.set(id, label);
      }
      return [...map.entries()];
    }
    return SUPPORTED_LANGUAGES;
  }, [coreLanguages]);

  useEffect(() => {
    invoke<string>('language_load').then((language) => {
      if (language !== replyLanguageFor(uiLanguage)) setReply(language);
    }).catch(() => {});
    listRef.current?.querySelector('.selected')?.scrollIntoView({ block: 'center' });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const pick = (id: string) => {
    setUiLanguage(id);
    setReply(replyLanguageFor(id));
  };

  const handleContinue = () => {
    invoke('language_save', { language: reply }).catch(() => {});
    onNext();
  };

  const named = useMemo(() => {
    const q = query.trim().toLowerCase();
    return languages
      .filter(([id]) => id !== 'auto')
      .filter(([id, label]) => !q || id.toLowerCase().includes(q) || label.toLowerCase().includes(q));
  }, [languages, query]);

  const shown = uiLanguage;
  const shownLabel = languages.find(([id]) => id === shown)?.[1] ?? shown;

  return (
    <StepFrame
      title={t('lang_title')}
      sub={t('lang_sub')}
      wide
      next={{ label: t('btn_continue'), onClick: handleContinue }}
    >
      <div className="ob-lang">
        <div className="ob-lang-hero">
          <span className="ob-lang-orb" aria-hidden />
          <div className="ob-lang-greet" key={shown}>
            <div className="ob-lang-hello" lang={BCP47[shown]} dir="auto">{HELLO[shown] ?? shownLabel}</div>
            <div className="ob-lang-name">
              <b>{shownLabel}</b>
              {shownLabel !== shown && <span>{shown}</span>}
              <span className={`ob-lang-tag ${isFull(shown) ? 'full' : 'partial'}`}>{isFull(shown) ? t('lang_tag_full') : t('lang_tag_partial')}</span>
            </div>
          </div>
          <div className="ob-lang-reply">
            <label className="row">
              <Icon name="chat" size={14} />
              <span className="small grow">{t('lang_replies_in')}</span>
              <Select className="input select" value={reply} onChange={(e) => setReply(e.target.value)}>
                {languages.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
              </Select>
            </label>
            {!isFull(uiLanguage) && <div className="tiny dim">{t('lang_partial_note', { lang: uiLanguage })}</div>}
          </div>
        </div>

        <div className="ob-lang-picker">
          <div className="ob-lang-search">
            <Icon name="search" size={14} />
            <input
              type="text"
              placeholder={t('lang_search_ph')}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              aria-label={t('lang_search_aria')}
            />
            {query && (
              <button type="button" className="icon-button" style={{ width: 22, height: 22 }} aria-label={t('lang_clear_aria')} onClick={() => setQuery('')}>
                <Icon name="close" size={12} />
              </button>
            )}
          </div>

          <div ref={listRef} className="ob-lang-list" role="radiogroup" aria-label={t('step_language')}>
            {named.length === 0 ? (
              <div className="ob-lang-empty small dim">{t('lang_no_matches')}</div>
            ) : named.map(([id, label]) => {
              const selected = id === uiLanguage;
              return (
                <button
                  key={id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  className={`ob-lang-row${selected ? ' selected' : ''}`}
                  onClick={() => pick(id)}
                >
                  <span className="ob-lang-native ellipsis">{label}</span>
                  {label !== id && <span className="ob-lang-en small dim ellipsis">{id}</span>}
                  <span className="ob-lang-check" aria-hidden>
                    {selected && <Icon name="check" size={13} />}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </StepFrame>
  );
}

// ---------- Why Scout: a carousel of tall cards, three in view, drifting slowly ----------

const SPECIAL_FEATURE_KEYS: { icon: string; titleKey: TranslationKey; descKey: TranslationKey }[] = [
  { icon: 'gift', titleKey: 'special_free_title', descKey: 'special_free_desc' },
  { icon: 'layers', titleKey: 'special_providers_title', descKey: 'special_providers_desc' },
  { icon: 'memory', titleKey: 'special_memory_title', descKey: 'special_memory_desc' },
  { icon: 'search', titleKey: 'opt_explore_title', descKey: 'opt_explore_desc' },
  { icon: 'game', titleKey: 'special_play_title', descKey: 'special_play_desc' },
];

function SpecialStep({ onBack, onNext }: { onBack?: () => void; onNext: () => void }) {
  const { t } = useTranslation();
  return (
    <StepFrame
      title={t('special_title')}
      sub={t('special_sub')}
      wide
      back={onBack}
      next={{ label: t('btn_continue'), onClick: onNext }}
    >
      {/* The cards are there twice, so the track can loop: it slides by exactly one set, then starts over unseen. */}
      <div className="ob-reel">
        <div className="ob-reel-track" role="list" style={{ animationDuration: `${SPECIAL_FEATURE_KEYS.length * 8}s` }}>
          {[0, 1].map((copy) => SPECIAL_FEATURE_KEYS.map((f, i) => (
            <article key={`${copy}-${f.titleKey}`} role="listitem" aria-hidden={copy === 1 || undefined} className="ob-reel-card">
              <div className="ob-reel-art">
                <span className="ob-reel-num">{String(i + 1).padStart(2, '0')}</span>
                <span className="ob-reel-icon"><Icon name={f.icon} size={26} /></span>
              </div>
              <b className="strong">{t(f.titleKey)}</b>
              <p className="small dim">{t(f.descKey)}</p>
            </article>
          )))}
        </div>
      </div>
    </StepFrame>
  );
}

// ---------- ScoutCode: sign in, or go on as a guest ----------

const ACCOUNT_PERKS: [string, TranslationKey][] = [
  ['credit', 'scout_perk_credit'],
  ['layers', 'scout_perk_limits'],
  ['gift', 'scout_perk_rewards'],
  ['phone', 'scout_perk_sync'],
];

/** `required` (the agent's own setup): agents live on the account, so there's no guest way on and Continue waits for a sign-in. */
function ScoutLoginStep({ onBack, onNext, required }: { onBack?: () => void; onNext: () => void; required?: boolean }) {
  const cfg = useView('cfg');
  const { t } = useTranslation();
  const guest = () => {
    if (!cfg.hasKey) act('setGuest', { on: true });
    onNext();
  };
  const next: Next = cfg.hasKey
    ? { label: t('btn_continue'), onClick: onNext }
    : required
      ? { label: t('btn_continue'), onClick: onNext, disabled: true }
      : { label: t('btn_skip'), onClick: guest, ghost: true };
  return (
    <StepFrame
      title={required && !cfg.hasKey ? t('Onboarding.scout_required_title') : t('scout_title')}
      sub={required ? t('Onboarding.scout_required_sub') : t('scout_sub')}
      wide
      back={onBack}
      next={next}
    >
      <div className="ob-account">
        <section className={`ob-account-card${cfg.hasKey ? ' in' : ''}`}>
          <div className="ob-account-mark">
            <ScoutLogo size={46} />
            {cfg.hasKey && <span className="ob-account-ok"><Icon name="check" size={11} /></span>}
          </div>
          <div className="ob-account-title">
            <b>{!cfg.hasKey ? t('scout_signin_title') : cfg.username ? t('scout_signed_in_as', { name: cfg.username }) : t('scout_signed_in')}</b>
            <span className="small dim">{cfg.hasKey ? t('scout_credit_ready') : t('scout_signin_sub')}</span>
          </div>
          <ul className="ob-account-perks">
            {ACCOUNT_PERKS.map(([icon, key]) => (
              <li key={key}><span className="ob-account-perk-icon"><Icon name={icon} size={15} /></span><span>{t(key)}</span></li>
            ))}
          </ul>
          <div className="ob-account-action">
            {cfg.hasKey
              ? <button type="button" className="button" onClick={() => act('signOut')}>{t('btn_sign_out')}</button>
              : <BrowserEntry />}
          </div>
        </section>
        {!required && !cfg.hasKey && (
          <button type="button" className={`ob-account-guest${cfg.guest ? ' selected' : ''}`} onClick={guest}>
            <span className="ob-guest-icon"><Icon name="user" size={16} /></span>
            <span className="stack tight grow min0">
              <b className="strong">{t('scout_guest_title')}</b>
              <span className="tiny dim">{t('scout_guest_p2')}</span>
            </span>
            <Icon name={cfg.guest ? 'check' : 'arrowRight'} size={14} />
          </button>
        )}
      </div>
      <div className="ob-fineprint">
        <CloudTerms />
      </div>
    </StepFrame>
  );
}

// ---------- Meet: the agent sets itself up in a chat ----------

function MeetStep({ onBack, onNext }: { onBack?: () => void; onNext: () => void }) {
  const [ready, setReady] = useState(false);
  const { t } = useTranslation();
  return (
    <StepFrame
      title={t('Onboarding.meet_title')}
      sub={t('Onboarding.meet_sub')}
      back={onBack}
      next={ready ? { label: t('btn_continue'), onClick: onNext } : { label: t('Onboarding.meet_skip'), onClick: onNext, ghost: true }}
    >
      <MeetAgent onReady={() => setReady(true)} />
    </StepFrame>
  );
}

// ---------- Providers: an arc of providers over a dock of the chosen ones ----------

/** How far above the arc's ends its ellipse stops short of a half (radians). */
const ARC_END = 0.07 * Math.PI;
const TILE = 48;
const CARD_H = 340;
/** How much of each card behind the front one shows above it, and how many show at all. */
const PEEK = 16;
const DECK_SHOWN = 3;
const SPRING = 'cubic-bezier(.34, 1.36, .5, 1)';

type Spot = { x: number; y: number };

/** `n` spots along the top of an ellipse, evenly by length (not angle), at most `gap` apart and centred on its top. */
function arcSpots(n: number, cx: number, cy: number, rx: number, ry: number, gap = 72): Spot[] {
  const steps = 240;
  const pts: Spot[] = [];
  const len = [0];
  for (let i = 0; i <= steps; i++) {
    const a = Math.PI - ARC_END - ((Math.PI - 2 * ARC_END) * i) / steps;
    pts.push({ x: cx + rx * Math.cos(a), y: cy - ry * Math.sin(a) });
    if (i) len.push(len[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y));
  }
  const step = n > 1 ? Math.min(gap, len[steps] / (n - 1)) : 0;
  const start = (len[steps] - step * (n - 1)) / 2;
  const spots: Spot[] = [];
  let j = 0;
  for (let k = 0; k < n; k++) {
    const at = start + step * k;
    while (j < steps - 1 && len[j + 1] < at) j++;
    const f = Math.min(1, Math.max(0, (at - len[j]) / Math.max(1e-6, len[j + 1] - len[j])));
    spots.push({ x: pts[j].x + (pts[j + 1].x - pts[j].x) * f, y: pts[j].y + (pts[j + 1].y - pts[j].y) * f });
  }
  return spots;
}

/** Plays an element's move from `from` to where it is now (FLIP); `lift` makes it arc up on the way, like a toss. */
function flipFrom(el: HTMLElement, from: DOMRect, ms: number, lift = 0) {
  const to = el.getBoundingClientRect();
  const dx = from.left + from.width / 2 - (to.left + to.width / 2);
  const dy = from.top + from.height / 2 - (to.top + to.height / 2);
  if (Math.abs(dx) < 1 && Math.abs(dy) < 1) return;
  const start = { transform: `translate(${dx}px, ${dy}px) scale(${from.width / Math.max(1, to.width)})` };
  el.animate(lift
    ? [start, { transform: `translate(${dx * 0.45}px, ${dy * 0.45 - lift}px) scale(1.14)`, offset: 0.55 }, { transform: 'none' }]
    : [start, { transform: 'none' }], { duration: ms, easing: lift ? 'cubic-bezier(.45, 0, .2, 1)' : SPRING });
}

function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);
  return [ref, width] as const;
}

type Drag = { id: Tab; from: 'arc' | 'dock'; x: number; y: number; ox: number; oy: number; size: number; over: boolean };

/**
 * Arc-style: the providers not in use sit on an arc; clicking or dragging one drops it into the dock along the bottom
 * (the model menu's rail), and its X takes it back out. Each one in the dock that still needs a download or sign-in
 * gets a card in a 3D stack between the two, which leaves once it's set up.
 */
function ProvidersStep({ onBack, onNext }: { onBack: () => void; onNext: () => void }) {
  const cfg = useView('cfg');
  const { t } = useTranslation();
  const rail = useRail();
  const { shownTab, signedIn } = useTabAccess();
  const docked = rail.filter(shownTab);
  const loose = allTabs().filter((x) => shownTab(x) && !rail.includes(x));
  const needs = (x: Tab) => isProviderTab(x) && !signedIn(x);
  const count = docked.filter((x) => isProviderTab(x) && signedIn(x)).length;

  // The setup cards: ones they picked last, or brought to the front, go first.
  const pending = docked.filter(needs);
  const [order, setOrder] = useState<Tab[]>([]);
  const deck = [...order.filter((x) => pending.includes(x)), ...pending.filter((x) => !order.includes(x))];
  const toFront = (x: Tab) => setOrder([x, ...deck.filter((y) => y !== x)]);
  // The front card plays its way out: up and away once it's set up, down into the dock when it's taken off.
  const [leaving, setLeaving] = useState<{ id: Tab; done: boolean }[]>([]);
  const before = useRef(deck);
  const deckKey = deck.join();
  useEffect(() => {
    const front = before.current[0];
    before.current = deck;
    if (!front || deck.includes(front) || reducedMotion()) return;
    const item = { id: front, done: rail.includes(front) };
    setLeaving((l) => [...l.filter((x) => x.id !== front), item]);
    setTimeout(() => setLeaving((l) => l.filter((x) => x !== item)), item.done ? 1300 : 420);
  }, [deckKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const gone = leaving.filter((x) => !deck.includes(x.id));

  const [arcRef, width] = useWidth<HTMLDivElement>();
  const dockRef = useRef<HTMLDivElement>(null);
  const [intro, setIntro] = useState(true);
  useEffect(() => { const id = setTimeout(() => setIntro(false), 1400); return () => clearTimeout(id); }, []);

  // Moves between the arc and the dock are played FLIP style: where things were is noted before the rail changes.
  const flip = useRef<{ rects: Map<string, DOMRect>; from?: { id: Tab; rect: DOMRect } } | null>(null);
  const snapshot = (from?: { id: Tab; rect: DOMRect }) => {
    const rects = new Map<string, DOMRect>();
    dockRef.current?.querySelectorAll<HTMLElement>('[data-dock]').forEach((el) => rects.set(el.dataset.dock!, el.getBoundingClientRect()));
    flip.current = { rects, from };
  };
  useLayoutEffect(() => {
    const f = flip.current;
    flip.current = null;
    if (!f || reducedMotion()) return;
    dockRef.current?.querySelectorAll<HTMLElement>('[data-dock]').forEach((el) => {
      const flown = f.from?.id === el.dataset.dock;
      const old = flown ? f.from!.rect : f.rects.get(el.dataset.dock!);
      if (old) flipFrom(el, old, flown ? 620 : 420, flown ? 46 : 0);
    });
    const back = f.from && !rail.includes(f.from.id) && arcRef.current?.querySelector<HTMLElement>(`[data-arc="${f.from.id}"]`);
    if (back) flipFrom(back, f.from!.rect, 620, 40);
  }, [rail]); // eslint-disable-line react-hooks/exhaustive-deps

  const add = (x: Tab, rect?: DOMRect) => {
    snapshot(rect && { id: x, rect });
    setRail([...rail, x]);
    // Kilo Code needs no sign-in: putting it on the menu turns it on.
    if (x === 'kilo' && !cfg.kilo) act('saveKilo', { enabled: true, key: null });
    if (needs(x)) setOrder([x, ...order.filter((y) => y !== x)]);
  };
  const remove = (x: Tab, rect?: DOMRect) => {
    snapshot(rect && { id: x, rect });
    setRail(rail.filter((y) => y !== x));
  };

  // Hold and drag: from the arc down to the dock adds, from the dock up out of it removes; let go elsewhere and it springs back.
  const [drag, setDrag] = useState<Drag | null>(null);
  const dragged = useRef(false);
  const press = (e: ReactPointerEvent<HTMLElement>, id: Tab, from: 'arc' | 'dock') => {
    if (e.button !== 0) return;
    const el = e.currentTarget;
    const r = el.getBoundingClientRect();
    const sx = e.clientX;
    const sy = e.clientY;
    let moved = false;
    let over = false;
    const move = (ev: PointerEvent) => {
      if (!moved && Math.hypot(ev.clientX - sx, ev.clientY - sy) < 5) return;
      moved = true;
      const dock = dockRef.current?.getBoundingClientRect();
      over = !!dock && (from === 'arc' ? ev.clientY > dock.top - 60 : ev.clientY < dock.top - 40);
      setDrag({ id, from, x: ev.clientX, y: ev.clientY, ox: sx - r.left, oy: sy - r.top, size: r.width, over });
    };
    const up = (ev: PointerEvent) => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      if (!moved) return;
      dragged.current = true;
      setTimeout(() => { dragged.current = false; }, 0);
      setDrag(null);
      const ghost = new DOMRect(ev.clientX - (sx - r.left), ev.clientY - (sy - r.top), r.width, r.height);
      if (over && ev.type === 'pointerup') (from === 'arc' ? add : remove)(id, ghost);
      else if (!reducedMotion()) requestAnimationFrame(() => flipFrom(el, ghost, 460));
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  };

  const handleNext = () => {
    if (rail.includes('kilo') && !cfg.kilo) act('saveKilo', { enabled: true, key: null });
    if (count === 0 && !cfg.hasKey && !cfg.guest) act('setGuest', { on: true });
    onNext();
  };
  const nextLabel = count === 0
    ? (cfg.hasKey ? t('btn_continue') : t('prov_continue_free'))
    : t('prov_continue_count', { count, s: count === 1 ? '' : 's' });

  // The arc wraps round the cards when it's wide enough to; otherwise the cards go under it. It shrinks as they leave.
  const cards = deck.length + gone.length;
  const deckH = cards ? CARD_H + PEEK * (Math.min(DECK_SHOWN, Math.max(1, deck.length)) - 1) : 0;
  const wrap = width >= 640;
  const rx = Math.max(140, Math.min(width / 2 - TILE / 2 - 8, 470));
  // Tall enough for every provider on it to have room: a half ellipse is about π·√((rx² + ry²) / 2) long.
  const span = ((loose.length - 1) * (TILE + 6)) / (Math.PI - 2 * ARC_END);
  const ry = Math.max(wrap ? Math.max(150, deckH + 90) : 140, Math.sqrt(Math.max(0, 2 * span * span - rx * rx)));
  const arcH = ry + TILE / 2 + 44;
  const cx = width / 2;
  const cy = arcH - 10;
  const spots = width ? arcSpots(loose.length, cx, cy, rx, ry) : [];
  const ends = [Math.PI - ARC_END, ARC_END].map((a) => `${cx + rx * Math.cos(a)} ${cy - ry * Math.sin(a)}`);
  const arcPath = { d: `path("M ${ends[0]} A ${rx} ${ry} 0 0 1 ${ends[1]}")` } as CSSProperties;
  const label = (x: Tab) => (
    <span className="ob-label">
      {tabName(x)}
      {isProviderTab(x) && !signedIn(x) && providerStatus(x) === 'Paid' && <span className="ob-tag paid">{t('prov_paid')}</span>}
    </span>
  );
  const card = (id: Tab, i: number, out?: { done: boolean }) => {
    const paid = providerStatus(id) === 'Paid';
    const front = i === 0 && !out;
    return (
      <section
        key={id}
        className={`ob-card3d${front ? ' front' : ''}${i > 0 ? ' back' : ''}${out ? (out.done ? ' done' : ' gone') : ''}`}
        aria-hidden={!front || undefined}
        style={{
          transform: `translate3d(0, ${-i * PEEK}px, ${-i * 64}px) rotateX(${i ? 3 : 0}deg)`,
          zIndex: out ? 20 : 10 - i,
          opacity: i >= DECK_SHOWN ? 0 : 1,
          pointerEvents: i >= DECK_SHOWN ? 'none' : undefined,
          '--shade': Math.min(0.7, i * 0.26),
        } as CSSProperties}
        onClick={i > 0 ? () => toFront(id) : undefined}
      >
        <header className="ob-card3d-head">
          <span className="ob-card3d-logo"><RailIcon tab={id} size={26} /></span>
          <div className="stack tight grow min0">
            <b className="strong ellipsis">{tabName(id)}</b>
            <span className="tiny dim">{t('Onboarding.card_sub')}</span>
          </div>
          <span className={`ob-tag ${paid ? 'paid' : 'free'}`}>{paid ? t('prov_paid') : t('prov_free')}</span>
        </header>
        <div className="ob-card3d-body">{front && <ProviderSetup key={id} tab={id} />}</div>
        {front && (
          <footer className="ob-card3d-foot">
            <span className="tiny dim grow">{t('Onboarding.card_count', { index: 1, total: deck.length })}</span>
            {deck.length > 1 && <button type="button" className="button compact" onClick={() => setOrder([...deck.slice(1), id])}>{t('Onboarding.card_later')}</button>}
          </footer>
        )}
        {out?.done && (
          <div className="ob-card3d-done">
            <span className="ob-card3d-check"><Icon name="check" size={30} /></span>
            <b className="strong">{id === 'kilo' ? t('prov_ready') : t('prov_linked')}</b>
          </div>
        )}
      </section>
    );
  };

  return (
    <StepFrame title={t('prov_title')} sub={t('Onboarding.prov_sub')} wide back={onBack} next={{ label: nextLabel, onClick: handleNext }}>
      <div className={`ob-stage${drag ? ' dragging' : ''}`}>
        <div ref={arcRef} className={`ob-arc${intro ? ' intro' : ''}`} style={{ height: arcH }} role="list" aria-label={t('Onboarding.arc_aria')}>
          {width > 0 && (
            <svg aria-hidden>
              <defs>
                <linearGradient id="ob-arc-grad" x1="0" x2="1" y1="0" y2="0">
                  <stop offset="0" stopColor="var(--strong)" stopOpacity="0" />
                  <stop offset="0.5" stopColor="var(--strong)" stopOpacity="0.32" />
                  <stop offset="1" stopColor="var(--strong)" stopOpacity="0" />
                </linearGradient>
              </defs>
              <path className="ob-arc-glow" style={arcPath} />
              <path className="ob-arc-line" style={arcPath} />
            </svg>
          )}
          {width > 0 && loose.length === 0 && <div className="ob-arc-empty small dim" style={{ top: cy - ry - 12 }}>{t('Onboarding.arc_empty')}</div>}
          {loose.map((x, i) => spots[i] && (
            <div key={x} role="listitem" className="ob-arc-spot" style={{ transform: `translate(${spots[i].x - TILE / 2}px, ${spots[i].y - TILE / 2}px)`, '--i': i } as CSSProperties}>
              <button
                type="button"
                data-arc={x}
                className={`ob-arc-tile${drag?.id === x ? ' dragging' : ''}`}
                aria-label={t('prov_add', { name: tabName(x) })}
                onPointerDown={(e) => press(e, x, 'arc')}
                onClick={(e) => { if (!dragged.current) add(x, e.currentTarget.getBoundingClientRect()); }}
              >
                <RailIcon tab={x} size={24} />
              </button>
              {label(x)}
            </div>
          ))}
        </div>

        <div className="ob-deck" style={{ height: deckH, marginTop: wrap ? -deckH - 14 : cards ? 8 : 0 }} aria-live="polite">
          {deck.map((id, i) => card(id, i))}
          {gone.map((g) => card(g.id, 0, g))}
        </div>

        <div className="ob-dock-row">
          <div
            ref={dockRef}
            className={`ob-dock${drag?.from === 'arc' ? ' target' : ''}${drag?.from === 'arc' && drag.over ? ' over' : ''}`}
            role="list"
            aria-label={t('Onboarding.dock_aria')}
          >
            {docked.length === 0 && <span className="ob-dock-empty small dim">{t('Onboarding.dock_empty')}</span>}
            {docked.map((x) => {
              const name = tabName(x);
              return (
                <div key={x} role="listitem" data-dock={x} className={`ob-dock-item${drag?.id === x ? ' dragging' : ''}${drag?.id === x && drag.over ? ' out' : ''}`}>
                  <div className="ob-dock-lift">
                    <button
                      type="button"
                      className={`ob-dock-tile${deck[0] === x ? ' front' : ''}`}
                      aria-label={name}
                      onPointerDown={(e) => press(e, x, 'dock')}
                      onClick={() => { if (!dragged.current && needs(x)) toFront(x); }}
                    >
                      <RailIcon tab={x} size={26} />
                    </button>
                    <button
                      type="button"
                      className="ob-dock-x"
                      title={t('prov_remove', { name })}
                      aria-label={t('prov_remove', { name })}
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={(e) => remove(x, e.currentTarget.previousElementSibling!.getBoundingClientRect())}
                    >
                      <Icon name="close" size={9} />
                    </button>
                    {label(x)}
                  </div>
                  {isProviderTab(x) && <span className={`ob-dock-dot ${needs(x) ? 'setup' : 'ready'}`} />}
                </div>
              );
            })}
          </div>
        </div>
      </div>
      {drag && createPortal(
        <div className="ob-arc-tile ob-ghost" style={{ left: drag.x - drag.ox, top: drag.y - drag.oy, width: drag.size, height: drag.size }}>
          <RailIcon tab={drag.id} size={26} />
        </div>,
        document.body,
      )}
    </StepFrame>
  );
}

// ---------- Options: one sheet with pages for appearance, features and notifications ----------

function OptGroup({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="ob-opt-group">
      <div className="ob-opt-label">{label}</div>
      {children}
    </div>
  );
}

/** `nested`: a setting that only matters while the one above it is on. */
function OptRow({ icon, title, sub, badge, nested, children }: { icon: string; title: string; sub: string; badge?: string; nested?: boolean; children: ReactNode }) {
  return (
    <div className={`ob-opt-row${nested ? ' nested' : ''}`}>
      <span className="ob-opt-icon"><Icon name={icon} size={16} /></span>
      <div className="grow min0">
        <div className="ob-opt-title">{title}{badge && <span className="ob-badge">{badge}</span>}</div>
        <div className="small dim">{sub}</div>
      </div>
      <div className="row ob-opt-control">{children}</div>
    </div>
  );
}

function AppearancePane() {
  const theme = useTheme();
  const { t } = useTranslation();
  const elements = ELEMENTS.find((e) => e.id === theme.elements)!.vars;
  return (
    <>
      <OptGroup label={t('app_bg')}>
        <div className="swatches" role="radiogroup" aria-label={t('app_bg')}>
          {BACKGROUNDS.map((b) => (
            <button key={b.id} type="button" role="radio" aria-checked={b.id === theme.background} className={`swatch ${b.id === theme.background ? 'selected' : ''}`} onClick={() => setTheme({ background: b.id })}>
              <span className="swatch-preview">
                <i style={{ width: '30%', background: b.vars.sidebar }} />
                <i style={{ flex: 1, background: b.vars.bg, padding: 6 }}>
                  <i style={{ height: 7, width: '70%', borderRadius: 3, background: b.vars.surface }} />
                  <i style={{ height: 7, width: '40%', marginTop: 4, marginLeft: 'auto', borderRadius: 3, background: elements.primary }} />
                </i>
              </span>
              {themeName(b)}
            </button>
          ))}
        </div>
      </OptGroup>

      <OptGroup label={t('app_elements')}>
        <div className="ob-dots" role="radiogroup" aria-label={t('app_elements')}>
          {ELEMENTS.map((e) => (
            <button key={e.id} type="button" role="radio" aria-checked={e.id === theme.elements} title={themeName(e)} className={`ob-dot ${e.id === theme.elements ? 'selected' : ''}`} onClick={() => setTheme({ elements: e.id })}>
              <span className="swatch-dot" style={{ background: e.vars.primary }} />
              <span className="tiny">{themeName(e)}</span>
            </button>
          ))}
        </div>
      </OptGroup>

      <OptGroup label={t('app_material')}>
        <div className="swatches materials" role="radiogroup" aria-label={t('app_material')}>
          {MATERIALS.map((m) => (
            <button key={m.id} type="button" role="radio" aria-checked={m.id === theme.material} title={themeNote(m)} className={`swatch ${m.id === theme.material ? 'selected' : ''}`} onClick={() => setTheme({ material: m.id })}>
              <span className={`swatch-preview material-preview ${m.id}`}>
                <i style={{ width: '30%' }} />
                <i style={{ flex: 1, padding: 6 }}>
                  <i style={{ height: 7, width: '70%', borderRadius: 3 }} />
                  <i style={{ height: 7, width: '40%', marginTop: 4, marginLeft: 'auto', borderRadius: 3, background: elements.primary }} />
                </i>
              </span>
              {themeName(m)}
            </button>
          ))}
        </div>
        <div className="tiny dim">{themeNote(MATERIALS.find((m) => m.id === theme.material)!)}</div>
        {getMaterialError() && <div className="small red">{getMaterialError()}</div>}
      </OptGroup>

      <OptGroup label={t('app_logo')}>
        <div className="ob-logos" role="radiogroup" aria-label={t('app_logo')}>
          {LOGOS.map((l) => (
            <button key={l.id} type="button" role="radio" aria-checked={l.id === theme.logo} title={logoName(l)} className={`ob-dot ${l.id === theme.logo ? 'selected' : ''}`} onClick={() => setTheme({ logo: l.id })}>
              {l.id === 'classic' ? <ScoutLogo size={28} id="classic" /> : <img src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(logoSvg(l))}`} width={28} height={28} alt="" />}
              <span className="tiny">{logoName(l)}</span>
            </button>
          ))}
        </div>
      </OptGroup>
    </>
  );
}

function FeaturesPane() {
  const cfg = useView('cfg');
  const sm = useView('scoutMote');
  const { t } = useTranslation();
  return (
    <>
      <OptRow icon="search" title={t('opt_explore_enable')} sub={t('opt_explore_enable_sub')} badge={t('opt_suggested')}>
        <Toggle label={t('opt_explore_enable')} on={cfg.explore.on} onChange={(on) => setExplore(on, cfg.explore.models)} />
      </OptRow>
      {cfg.hasKey && (
        <OptRow icon="phone" title={t('opt_scoutmote_enable')} sub={t('opt_scoutmote_enable_sub', { name: sm.name })}>
          <Toggle label={t('opt_scoutmote_title')} on={sm.on} onChange={(on) => act('setScoutMote', { on })} />
        </OptRow>
      )}
      <OptRow icon="discord" title={t('opt_discord_show')} sub={t('opt_discord_show_sub')}>
        <Toggle label={t('opt_discord_show')} on={cfg.discordPresence} onChange={(on) => act('setDiscord', { presence: on, project: on && cfg.discordProject })} />
      </OptRow>
      {cfg.discordPresence && (
        <OptRow nested icon="folder" title={t('opt_discord_project')} sub={t('opt_discord_project_sub')}>
          <Toggle label={t('opt_discord_project')} on={cfg.discordProject} onChange={(on) => act('setDiscord', { presence: true, project: on })} />
        </OptRow>
      )}
    </>
  );
}

function AlertsPane() {
  const cfg = useView('cfg');
  const updater = useView('updater');
  const { t } = useTranslation();
  const flash = cfg.notifyFlash ?? true;
  const toast = cfg.notifyToast ?? false;
  return (
    <>
      <OptRow icon="bell" title={t('opt_notify_flash')} sub={t('opt_notify_flash_sub')}>
        <Toggle label={t('opt_notify_flash')} on={flash} onChange={(on) => act('setNotify', { flash: on, toast })} />
      </OptRow>
      <OptRow icon="desktop" title={t('opt_notify_toast')} sub={t('opt_notify_toast_sub')}>
        <Toggle label={t('opt_notify_toast')} on={toast} onChange={(on) => act('setNotify', { flash, toast: on })} />
      </OptRow>
      {updater.enabled && (
        <OptRow icon="download" title={t('opt_update_auto')} sub={t('opt_update_auto_sub')}>
          <Toggle label={t('opt_update_auto')} on={cfg.autoUpdate} onChange={(on) => act('setAutoUpdate', { on })} />
        </OptRow>
      )}
    </>
  );
}

type Pane = 'look' | 'features' | 'alerts';

function OptionsStep({ onBack, onDone }: { onBack?: () => void; onDone: () => void }) {
  const updater = useView('updater');
  const { t } = useTranslation();
  const [pane, setPane] = useState<Pane>('look');

  const notify = updater.enabled ? t('opt_notify_title_with_updates') : t('opt_notify_title');
  const panes: { id: Pane; icon: string; label: string; title: string; sub: string }[] = [
    { id: 'look', icon: 'palette', label: t('step_appearance'), title: t('app_title'), sub: t('app_sub') },
    { id: 'features', icon: 'sliders', label: t('Onboarding.opt_features'), title: t('Onboarding.opt_features'), sub: t('Onboarding.opt_features_sub') },
    { id: 'alerts', icon: 'bell', label: t('opt_notify_title'), title: notify, sub: t('opt_notify_desc') },
  ];
  const current = panes.find((p) => p.id === pane)!;

  return (
    <StepFrame
      title={t('opt_title')}
      sub={t('opt_sub')}
      wide
      back={onBack}
      next={{ label: t('opt_finish'), onClick: onDone }}
    >
      <div className="ob-sheet">
        <nav className="ob-sheet-nav" role="tablist" aria-label={t('step_options')}>
          {panes.map((p) => (
            <button key={p.id} type="button" role="tab" aria-selected={p.id === pane} className={`ob-sheet-tab${p.id === pane ? ' active' : ''}`} onClick={() => setPane(p.id)}>
              <span className="ob-sheet-tab-icon"><Icon name={p.icon} size={15} /></span>
              <span className="grow ellipsis">{p.label}</span>
            </button>
          ))}
        </nav>
        <div className="ob-sheet-pane" role="tabpanel" key={pane}>
          <header className="ob-sheet-head">
            <b>{current.title}</b>
            <span className="small dim">{current.sub}</span>
          </header>
          {pane === 'look' && <AppearancePane />}
          {pane === 'features' && <FeaturesPane />}
          {pane === 'alerts' && <AlertsPane />}
        </div>
      </div>
    </StepFrame>
  );
}

// ---------- Main Onboarding Container ----------

export function Onboarding({ onDone }: { onDone: () => void }) {
  const mode = useUi((u) => u.onboardingMode);
  const steps = stepsFor(mode);
  // 0 is the welcome (only in full setup); 1..steps.length are the steps.
  const [step, setStep] = useState<number>(mode === 'full' ? 0 : 1);
  useState(() => { if (!hasSavedRail()) seedRail(DEFAULT_RAIL); return true; });
  const { t } = useTranslation();
  const cfg = useView('cfg');

  /** Leaving setup from its last step: into Home's prompt box, or onto the Agent page after the agent's own steps. */
  const finish = () => {
    finishSetup(cfg);
    if (mode !== 'agent') markCodeSetupDone();
    const agent = mode === 'agent' && cfg.hasKey;
    ui.set({ page: agent ? 'agent' : 'home' });
    if (agent) onDone();
    else playLaunch(document.querySelector<HTMLElement>('.ob-next'), onDone);
  };

  // Changing step plays the page out (`leaving`) before the next one comes in; `rev` when going back.
  const [leaving, setLeaving] = useState(false);
  const [rev, setRev] = useState(false);
  const leaveTimer = useRef(0);
  useEffect(() => () => clearTimeout(leaveTimer.current), []);
  const go = (to: number) => {
    if (to === step || leaving) return;
    setRev(to < step);
    if (reducedMotion()) return setStep(to);
    setLeaving(true);
    leaveTimer.current = window.setTimeout(() => { setLeaving(false); setStep(to); }, 140);
  };

  // The stepper's pill follows the active step; it only slides once it has been placed.
  const stepsRef = useRef<HTMLElement>(null);
  const [pill, setPill] = useState<{ x: number; w: number; moving: boolean } | null>(null);
  useLayoutEffect(() => {
    const nav = stepsRef.current;
    if (!nav) return;
    const place = () => {
      const el = nav.querySelector<HTMLElement>('.ob-step.active');
      if (!el) return;
      const x = el.offsetLeft, w = el.offsetWidth;
      setPill((p) => (p && p.x === x && p.w === w ? p : { x, w, moving: p !== null }));
    };
    place();
    const ro = new ResizeObserver(place);
    ro.observe(nav);
    return () => ro.disconnect();
  }, [step, t]);

  if (step === 0) return <WelcomeIntro onStart={() => setStep(1)} />;
  const current = steps[Math.min(step, steps.length) - 1];
  const isLast = step >= steps.length;
  const first = step === 1;
  // Opened from the Agent page or Home's offer, Back on the first step goes back to the app, changing nothing.
  const back = !first ? () => go(step - 1) : mode !== 'full' ? onDone : undefined;
  const next = () => (isLast ? finish() : go(step + 1));
  // The agent needs an account: until they sign in, nothing past the sign-in step can be opened.
  const needsAccount = mode === 'agent';
  const lockedAfter = needsAccount && !cfg.hasKey ? steps.indexOf('scout') + 1 : Infinity;
  // Steps that are never first always have one before them.
  const back1 = back ?? (() => go(1));

  return (
    <div className={`ob-shell${leaving ? ' leaving' : ''}${rev ? ' rev' : ''}`}>
      <nav className="ob-steps" ref={stepsRef} aria-label={t('Onboarding.steps_aria')}>
        {pill && <span className={`ob-steps-pill${pill.moving ? ' moving' : ''}`} style={{ width: pill.w, transform: `translateX(${pill.x}px)` }} aria-hidden />}
        {steps.map((id, i) => {
          const label = STEP_LABEL[id];
          return (
            <button
              key={id}
              type="button"
              className={`ob-step${i + 1 === step ? ' active' : ''}${i + 1 < step ? ' done' : ''}`}
              aria-current={i + 1 === step ? 'step' : undefined}
              disabled={lockedAfter > 0 && i + 1 > lockedAfter}
              onClick={() => go(i + 1)}
            >
              <span className="ob-step-num">{i + 1 < step ? <Icon name="check" size={10} /> : i + 1}</span>
              <span className="ob-step-label">{t(label)}</span>
            </button>
          );
        })}
      </nav>

      <StepCtx.Provider value={{ index: step, total: steps.length }}>
        {current === 'language' && <LanguageStep onNext={next} />}
        {current === 'scout' && <ScoutLoginStep onBack={back} onNext={next} required={needsAccount} />}
        {current === 'meet' && <MeetStep onBack={back} onNext={next} />}
        {current === 'special' && <SpecialStep onBack={back} onNext={next} />}
        {current === 'providers' && <ProvidersStep onBack={back1} onNext={next} />}
        {current === 'options' && <OptionsStep onBack={back} onDone={finish} />}
      </StepCtx.Provider>
    </div>
  );
}
