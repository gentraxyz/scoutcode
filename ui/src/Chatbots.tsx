import { useEffect, useRef, useState } from 'react';
import { act, openExternal } from './api';
import { CLAUDE_NOTE, CODEX_NOTE, GROK_NOTE, GrokEntry, SignInEntry } from './Accounts';
import { ClaudeSetup } from './ClaudeSetup';
import { WEB_BOTS, type WebBot } from './webbots';
import { ui, useCore, useView } from './store';
import { CopyButton, Select, Spinner } from './widgets';
import { t, tOr, useTranslation, type TranslationKey } from './i18n';

/** A chatbot that reached ScoutCode this recently is counted as connected. */
const ACTIVE_MS = 5 * 60_000;

function ago(ms: number, now: number): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 10) return t('Chatbots.just_now');
  if (s < 60) return t('Chatbots.seconds_ago', { n: s });
  if (s < 3600) return t('Chatbots.minutes_ago', { n: Math.floor(s / 60) });
  if (s < 86400) return t('Chatbots.hours_ago', { n: Math.floor(s / 3600) });
  return t('Chatbots.days_ago', { n: Math.floor(s / 86400) });
}

/** Re-renders now and then, so "2m ago" stays true. */
function useNow(every = 15_000): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), every);
    return () => clearInterval(t);
  }, [every]);
  return now;
}

function Dot({ tone }: { tone: 'on' | 'wait' | 'off' }) {
  return <span className={`link-dot ${tone}`} aria-hidden />;
}

/** The chatbot link is a part of Settings > Providers: open it there, scrolled to that part. */
function openSettings() {
  ui.set({ settings: 'providers' });
  setTimeout(() => document.getElementById('settings-chatbots')?.scrollIntoView({ block: 'start', behavior: 'smooth' }), 60);
}

/** The chatbots Scout can add itself to (ClaudeSetup.tsx), by id; the rest get their steps. */
const AUTO: Record<string, 'claude' | 'gemini'> = { 'claude-web': 'claude', gemini: 'gemini' };

/**
 * The model menu's chatbot pages, by rail tab: each one's WEB_BOTS id. Claude Code and Grok Build are the models of
 * Claude and Grok, so their pages hold those too.
 */
type Page = { bot: string; connector: TranslationKey; provider?: 'codex' | 'claude' | 'grok'; name?: string; site?: string; app?: string };
/**
 * Each page has the chatbot's connector, and for Claude and Grok also its app's models (Claude Code, Grok Build). When only one of the two is set up, the page asks about the other.
 */
const PAGES: Record<string, Page> = {
  claude: { bot: 'claude-web', provider: 'claude', name: 'Claude', site: 'claude.ai', app: 'Claude Code', connector: 'Chatbots.connector_claude' as TranslationKey },
  grok: { bot: 'grok-web', provider: 'grok', name: 'Grok', site: 'grok.com', app: 'Grok Build', connector: 'Chatbots.connector_grok' as TranslationKey },
  chatbots: { bot: 'any', connector: 'Chatbots.connector_other' as TranslationKey },
};
/** The pages that are only a chatbot: they list no models of their own. */
export const CHATBOT_ONLY_PAGES = ['chatbots'];
export const isBotPage = (tab: string): boolean => tab in PAGES;

type Linked = { name: string; seen: number | null };

/** The linked chatbots on a page: the ones named after its chatbot, or for Other, any without a page of its own. */
export function linkedTo(botId: string, bots: Linked[]): Linked[] {
  const named = (name: string, bot: WebBot) => bot.aliases.some((a) => name.toLowerCase().includes(a));
  if (botId === 'any') {
    const paged = Object.values(PAGES).map((p) => p.bot).filter((id) => id !== 'any');
    return bots.filter((b) => !WEB_BOTS.some((w) => paged.includes(w.id) && named(b.name, w)));
  }
  const bot = WEB_BOTS.find((w) => w.id === botId)!;
  return bots.filter((b) => named(b.name, bot));
}

/** How to add Scout to a chatbot yourself: its steps, the address to paste, and a way to open it. */
function Steps({ bot, address }: { bot: WebBot; address: string }) {
  const { t } = useTranslation();
  return (
    <div className="stack tight">
      <ol className="small how-to">
        {bot.steps.map((s, i) => (
          <li key={s.title}>
            <b className="strong">{tOr(`WebBots.${bot.id}_${i}_title`, s.title)}.</b> <span>{tOr(`WebBots.${bot.id}_${i}_detail`, s.detail)}</span>
            {i === 1 && <div className="row address"><span className="mono small ellipsis grow" title={address}>{address}</span><CopyButton text={address} /></div>}
          </li>
        ))}
        <li>{t('Chatbots.start_chat')}</li>
      </ol>
      {bot.url && <button type="button" className="button compact" onClick={() => openExternal(bot.url!)}>{t('Chatbots.open_bot', { name: bot.name })}</button>}
    </div>
  );
}

/** Folder name only, for a short line: C:\…\scout → scout. */
const folderName = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;

/**
 * One chatbot's connection over MCP: lets it use Scout's tools here. Kept to one choice, set it up for me or I'll do it
 * myself, with whether it's working on top and the rest under More options.
 */
export function ChatbotsPanel({ close, botId, hideSetup = false }: { close: () => void; botId: string; hideSetup?: boolean }) {
  const { t } = useTranslation();
  const link = useView('link');
  const cfg = useView('cfg');
  const modes = useCore((s) => s.statics.modes);
  const now = useNow();
  const [how, setHow] = useState<'auto' | 'manual' | null>(null);
  // With a chatbot connected, the list hides until "Connect another".
  const [adding, setAdding] = useState(false);
  const bot = WEB_BOTS.find((b) => b.id === botId)!;
  const address = `${cfg.baseUrl}/mcp`;
  const connected = linkedTo(botId, link.chatbots).filter((b) => b.seen !== null);
  const added = link.edits.reduce((n, e) => n + e.added, 0);
  const removed = link.edits.reduce((n, e) => n + e.removed, 0);
  const last = link.log[link.log.length - 1];

  // One line on whether chatbots can reach Scout, and if not, the one thing to do about it.
  const blocker = !cfg.hasKey ? t('Chatbots.sign_in_first') : !link.cwd ? t('Chatbots.open_project_first') : null;
  // The link can be up while this page's chatbot still isn't linked, so the headline is about that chatbot.
  const who = botId === 'any' ? t('Chatbots.another') : bot.name;
  const linked = connected.length > 0;
  const tone = blocker ? 'off' : linked ? 'on' : link.on ? 'wait' : 'off';
  const headline = blocker ? t('Chatbots.not_ready') : linked ? t('Chatbots.connected_to', { name: who }) : link.online ? t('Chatbots.waiting_for', { name: who }) : link.on ? t('Chatbots.connecting') : link.wanted ? t('Chatbots.not_running') : t('Chatbots.off');
  const detail = blocker ?? (link.online || link.on ? t('Chatbots.working_in', { name: folderName(link.cwd) }) : link.status || t('Chatbots.turn_on_hint'));

  // Changing what chatbots may do restarts the link in the new mode.
  const setMode = (mode: string) => {
    if (link.on) act('toggleLink', { mode });
    act('toggleLink', { mode });
  };

  return (
    <div className="stack chatbots-panel">
      {!hideSetup && <div className="link-card row">
        <Dot tone={tone} />
        <div className="stack tight grow min0">
          <b className="strong small">{headline}</b>
          <span className="tiny dim ellipsis" title={link.cwd}>{detail}</span>
        </div>
        {!blocker && !link.on && <button type="button" className="button compact primary" onClick={() => act('toggleLink', { mode: '' })}>{t('Chatbots.turn_on')}</button>}
      </div>}

      {connected.length > 0 && !adding ? (
        <div className="stack tight">
          {connected.map((b) => (
            <div key={b.name} className="row">
              <Dot tone={b.seen !== null && now - b.seen < ACTIVE_MS ? 'on' : 'off'} />
              <span className="small grow ellipsis">{t('Chatbots.is_connected', { name: b.name })}</span>
              <span className="tiny dim">{ago(b.seen!, now)}</span>
            </div>
          ))}
          <div className="tiny dim">{t('Chatbots.ask_work')} <button type="button" className="text-button" onClick={() => setAdding(true)}>{t('Chatbots.connect_another')}</button></div>
        </div>
      ) : hideSetup ? null : (
        <div className="stack">
          {AUTO[bot.id] ? (
            <>
              <div className="row chatbot-choice">
                <button type="button" className={`button grow${how !== 'manual' ? ' primary' : ''}`} disabled={!!blocker} onClick={() => setHow('auto')}>{t('Chatbots.set_up_for_me')}</button>
                <button type="button" className={`button grow${how === 'manual' ? ' primary' : ''}`} disabled={!!blocker} onClick={() => setHow('manual')}>{t('Chatbots.do_it_myself')}</button>
              </div>
              {how === 'auto' && <div className="link-card"><ClaudeSetup key={bot.id} address={address} disabled={!cfg.hasKey} bare bot={AUTO[bot.id]} /></div>}
              {how === 'manual' && <Steps bot={bot} address={address} />}
            </>
          ) : (
            <Steps bot={bot} address={address} />
          )}
        </div>
      )}

      {(link.running || last) && (
        <div className="stack tight">
          {link.running ? (
            <div className="row"><Spinner /><span className="mono small ellipsis grow" title={link.running}>{link.running.split('\n')[0]}</span></div>
          ) : last && (
            <div className="row">
              <span className={`tiny ${last.ok ? 'green' : 'red'}`}>{last.ok ? t('Chatbots.done') : t('Chatbots.failed')}</span>
              <span className="mono small ellipsis grow" title={`${last.tool} ${last.label}`}>{last.tool} <span className="dim">{last.label.split('\n')[0]}</span></span>
              <span className="tiny dim">{ago(last.at, now)}</span>
            </div>
          )}
          {link.edits.length > 0 && (
            <button type="button" className="button compact" onClick={() => { ui.set({ dockOpen: true, dockTab: 'changes' }); close(); }}>
              {link.edits.length === 1 ? t('Chatbots.review_one', { n: link.edits.length }) : t('Chatbots.review_many', { n: link.edits.length })} <span className="green">+{added}</span> <span className="red">−{removed}</span>
            </button>
          )}
        </div>
      )}

      <details className="stack tight chatbot-more">
        <summary className="tiny dim">{t('Chatbots.more_options')}</summary>
        <div className="stat-row">
          <span className="small dim">{t('Chatbots.may_do')}</span>
          <Select className="input select" value={link.mode ?? 'default'} disabled={!!blocker} onChange={(e) => setMode(e.target.value)}>
            {modes.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
          </Select>
        </div>
        {link.mode === 'yolo' && <div className="tiny red">{t('Chatbots.yolo_warning')}</div>}
        <div className="tiny dim">{t('Chatbots.waits_ok')}</div>
        {link.on && <button type="button" className="text-button tiny" onClick={() => act('toggleLink', { mode: '' })}>{t('Chatbots.turn_link_off')}</button>}
        <div className="tiny dim">{t('Chatbots.nothing_spent')} <button type="button" className="text-button" onClick={() => { openSettings(); close(); }}>{t('Chatbots.settings_chatbots')}</button>.</div>
      </details>
    </div>
  );
}

/**
 * A chatbot's page in the model menu. For Claude and Grok it also holds the Claude Code or Grok Build sign-in and models,
 * so the chatbot and its models are one place.
 */
export function ChatbotPage({ tab, close }: { tab: string; close: () => void }) {
  const { t } = useTranslation();
  const cfg = useView('cfg');
  const link = useView('link');
  const { bot: botId, provider, name, site, app, connector } = PAGES[tab];
  const signedIn = provider === 'codex' ? cfg.codex : provider === 'claude' ? cfg.claude : provider === 'grok' ? cfg.grokSignedIn || cfg.grokKey !== null : false;
  const connected = linkedTo(botId, link.chatbots).some((b) => b.seen !== null);
  const note = { codex: CODEX_NOTE, claude: CLAUDE_NOTE, grok: GROK_NOTE }[provider ?? 'codex'];
  // "Not now" hides the question for this visit only; it comes back the next time the page is opened.
  const [answered, setAnswered] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const connectorRef = useRef<HTMLElement>(null);
  // Only one side set up: ask about the other. Neither set up: the sign-in is the only way to see its models.
  const oneSide = !!provider && signedIn !== connected;
  const neither = !!provider && !signedIn && !connected;
  return (
    <div className="stack chatbot-page">
      {neither && (
        <div className="card-note stack tight">
          <b className="strong small">{t('Chatbots.models_from', { app: app ?? '' })}</b>
          <div className="small dim">{t(note)}</div>
          {provider === 'grok' ? <GrokEntry /> : <SignInEntry which={provider!} compact />}
        </div>
      )}
      {oneSide && !answered && (signedIn ? (
        <div className="card-note stack tight">
          <b className="strong small">{t('Chatbots.use_free', { name: name ?? '', site: site ?? '' })}</b>
          <div className="row">
            <button type="button" className="button compact primary" onClick={() => { setAnswered(true); connectorRef.current?.scrollIntoView({ block: 'start' }); }}>{t('Chatbots.yes')}</button>
            <button type="button" className="button compact" onClick={() => setAnswered(true)}>{t('Chatbots.not_now')}</button>
          </div>
        </div>
      ) : (
        <div className="card-note stack tight">
          <b className="strong small">{t('Chatbots.use_app_models', { app: app ?? '' })}</b>
          {signingIn ? (provider === 'grok' ? <GrokEntry /> : <SignInEntry which={provider!} compact />) : (
            <div className="row">
              <button type="button" className="button compact primary" onClick={() => setSigningIn(true)}>{t('Chatbots.yes')}</button>
              <button type="button" className="button compact" onClick={() => setAnswered(true)}>{t('Chatbots.not_now')}</button>
            </div>
          )}
        </div>
      ))}
      <section ref={connectorRef} className="stack tight">
        <b className="strong small">{t(connector)}</b>
        {/* The question comes first: the setup steps show once it's answered. */}
        <ChatbotsPanel key={botId} close={close} botId={botId} hideSetup={oneSide && signedIn && !answered} />
      </section>
    </div>
  );
}
