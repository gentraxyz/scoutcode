import { useEffect, useRef, useState, type ReactNode } from 'react';
import { accountLabel, act, invoke, money, restartBlocker, num, openExternal, parseUsd, setExplore, shortDate, usd, usedPct, DISCORD_INVITE_URL, type AccountProvider, type Games, type McpIntegration, type McpServer, type ModelRef, type Music, type UsageInfo } from './api';
import { closeGame } from './Games';
import { closeMusic } from './Music';
import { AgentRouterPanel, ModelList } from './ModelMenu';
import { ProviderQuotas, SessionForecast } from './Quota';
import { AdditionalKey, KeyNote, statusLabel, CUSTOM_NEW, CUSTOM_NOTE, CustomProviderDetails, CustomProviderForm, BrowserEntry, CLAUDE_NOTE, CODEX_NOTE, COPILOT_NOTE, DEVIN_NOTE, GROK_NOTE, GUEST_NOTE, GrokEntry, GuestEntry, GrokKeyEntry, HERMES_NOTE, HermesEntry, HermesKeyEntry, KIRO_NOTE, ANTIGRAVITY_NOTE, VIBE_NOTE, CODEBUDDY_NOTE, MINIMAX_NOTE, MUSE_NOTE, FREEBUFF_NOTE, KeyField, NvidiaEntry, logo, OPENCODE_NOTE, OpencodeEntry, providerStatus, SignInEntry } from './Accounts';
import { ui, useCore, useUi, useView, type SettingsTab } from './store';
import { themeName, themeNote, BACKGROUNDS, ELEMENTS, MATERIALS, getMaterialError, setTheme, useTheme } from './theme';
import { LOGOS, logoName, ScoutLogo, logoSvg } from './logo';
import { ClaudeSetup } from './ClaudeSetup';
import { openCli } from './DockTabs';
import { setHideFreebuffAds, useHideFreebuffAds } from './FreebuffAds';
import { setFreebuffUi, useFreebuffUi } from './FreebuffUi';
import { AgentSettings } from './agent/Agent';
import { AppIcon } from './agent/ConnectApps';
import { LocalSetup, localStatus } from './Local';
import { HIDEABLE, HIDEABLE_NAME, hideableWhere, showAllUi, showUi, useHidden } from './Hideable';
import { isFull, setUiLanguage, useUiLanguage, useTranslation, t, SUPPORTED_LANGUAGES, type TranslationKey } from './i18n';
import { ErrorText } from './Offline';
import { CodeBlock, CopyButton, Icon, Link, SectionLabel, Select, Spinner, Toggle } from './widgets';
import { ErrorBoundary } from './ErrorBoundary';
import { useTpm, verifyWithTpm } from './TpmPrompt';

const TABS: { id: SettingsTab; title: TranslationKey; icon: string; group: string; keywords: string }[] = [
  { id: 'appearance', title: 'Settings.tab_appearance' as TranslationKey, icon: 'palette', group: 'General', keywords: 'appearance theme themes colors colours background dark black midnight forest mocha plum buttons look style language interface translation logo material glass mica hidden games game 2048 chess flappy bird scout dash runner play fun waiting music mp3 soundcloud audio song player' },
  { id: 'preferences', title: 'Settings.tab_preferences' as TranslationKey, icon: 'sliders', group: 'General', keywords: 'preferences notifications alerts taskbar flash toast windows attention discord rich presence profile status share activity explore explorer sub-agent subagent search research free qwen save plan tokens limits cheaper scoutmote remote control browser web phone away online computer pc privacy analytics telemetry usage data tracking posthog statistics opt out close closing quit exit confirm ask language reply replies responses russian english' },
  { id: 'agents', title: 'Settings.tab_agents' as TranslationKey, icon: 'chat', group: 'General', keywords: 'agents agent local access commands pc computer auto accept approve ask browser openrouter key memory epsilon' },
  { id: 'providers', title: 'Settings.tab_providers' as TranslationKey, icon: 'layers', group: 'Models', keywords: 'providers link unlink connect sign in sign out key claude code codex chatgpt anthropic openai copilot github openrouter nvidia opencode grok xai hermes nous devin kiro antigravity google gemini mistral vibe devstral codebuddy tencent minimax mcode muse meta spark freebuff codebuff command code commandcode cmd langbase groq inferenceport kilo models local llama llama.cpp gguf gpu offload offline ollama tools small model chatbots chatbot web connector link mcp claude.ai cursor claude desktop' },
  { id: 'router', title: 'Settings.tab_router' as TranslationKey, icon: 'route', group: 'Models', keywords: 'custom agents agent router routing route fallback fallbacks backup fails failed error retry jev rate limit 429 provider models intelligence tier' },
  { id: 'skills', title: 'Settings.tab_skills' as TranslationKey, icon: 'file', group: 'Tools', keywords: 'skills upload directory skills.sh install instructions @ mention' },
  { id: 'mcp', title: 'Settings.tab_mcp' as TranslationKey, icon: 'terminal', group: 'Tools', keywords: 'mcp servers custom tools connect add command url http stdio integrations roblox studio blender luau 3d obsidian vault notes markdown meshy 3d models figma design sfxmint sound effects sfx audio supabase database postgres sql connector' },
  { id: 'account', title: 'Settings.tab_account' as TranslationKey, icon: 'user', group: 'Scout', keywords: 'account scoutcode sign in sign out login key username billing rewards daily streak claim referral referrals invite code bonus credit season scout points battle pass tiers scoutpass' },
  { id: 'updates', title: 'Settings.tab_updates' as TranslationKey, icon: 'download', group: 'Scout', keywords: 'updates version upgrade download restart release notes about' },
  { id: 'logs', title: 'Settings.tab_logs' as TranslationKey, icon: 'files', group: 'Scout', keywords: 'logs log crash crashed crashes error errors bug report debug diagnostics support copy save session' },
];

function Heading({ title, sub }: { title: string; sub: string }) {
  return <div className="settings-heading"><h2>{title}</h2><p className="small dim">{sub}</p></div>;
}

/** The head of one part of a page that holds several, such as Preferences. */
function Part({ title, sub, icon }: { title: string; sub: string; icon?: string }) {
  return <div className="settings-part"><h3>{icon && <Icon name={icon} size={17} />}{title}</h3><p className="small dim">{sub}</p></div>;
}

function SettingRow({ title, sub, children }: { title: string; sub?: ReactNode; children?: ReactNode }) {
  return (
    <div className="setting-row">
      <div className="grow min0"><div className="setting-title">{title}</div>{sub && <div className="small dim pre-wrap">{sub}</div>}</div>
      {children && <div className="row setting-control">{children}</div>}
    </div>
  );
}

function Message({ m }: { m: [boolean, string] | null }) {
  return m ? <div className={`small ${m[0] ? 'muted' : 'red'}`}>{m[1]}</div> : null;
}

// ---------- reply language and memory ----------

/** The language Scout replies in, apart from the interface's. Saved as soon as it's picked. */
function ReplyLanguage() {
  const languages = useCore((s) => s.statics.languages);
  const [language, setLanguage] = useState<string | null>(null);
  const [message, setMessage] = useState<[boolean, string] | null>(null);
  const { t } = useTranslation();
  useEffect(() => { invoke<string>('language_load').then(setLanguage, (e) => setMessage([false, String(e)])); }, []);
  const pick = (next: string) => invoke('language_save', { language: next }).then(() => { setLanguage(next); setMessage([true, t('Settings.saved')]); }, (e) => setMessage([false, String(e)]));
  return (
    <>
      <Part icon="chat" title={t('Settings.language')} sub={t('Settings.language_sub')} />
      <SettingRow title={t('Settings.ai_replies_in')} sub={t('Settings.ai_replies_in_sub')}>
        <Select className="input select" value={language ?? 'auto'} onChange={(e) => pick(e.target.value)}>
          {languages.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </Select>
      </SettingRow>
      <Message m={message} />
    </>
  );
}

function Notifications() {
  const cfg = useView('cfg');
  const flash = cfg.notifyFlash ?? true;
  const toast = cfg.notifyToast ?? false;
  const { t } = useTranslation();
  return (
    <>
      <Part title={t('Settings.notifications')} sub={t('Settings.notifications_sub')} />
      <SettingRow title={t('Settings.flash_taskbar')} sub={t('Settings.flash_taskbar_sub')}><Toggle label={t('Settings.flash_taskbar')} on={flash} onChange={(on) => act('setNotify', { flash: on, toast })} /></SettingRow>
      <SettingRow title={t('Settings.windows_notification')} sub={t('Settings.windows_notification_sub')}><Toggle label={t('Settings.windows_notification')} on={toast} onChange={(on) => act('setNotify', { flash, toast: on })} /></SettingRow>
      <SettingRow title={t('Settings.agent_messages')} sub={t('Settings.agent_messages_sub')}><Toggle label={t('Settings.agent_messages')} on={cfg.notifyAgents ?? true} onChange={(on) => act('setAgentNotify', { on })} /></SettingRow>
      <SettingRow title={t('Settings.try_it')} sub={t('Settings.try_it_sub')}><button type="button" className="button" onClick={() => act('testNotification')}>{t('Settings.send_test')}</button></SettingRow>
    </>
  );
}

function Discord() {
  const cfg = useView('cfg');
  const presence = cfg.discordPresence;
  const project = cfg.discordProject;
  const { t } = useTranslation();
  return (
    <>
      <Part icon="discord" title="Discord" sub={t('Settings.discord_sub')} />
      <SettingRow
        title={t('Settings.discord_server')}
        sub={
          <>
            {t('Settings.discord_join_pre')}{' '}
            <a
              className="link"
              href={DISCORD_INVITE_URL}
              onClick={(e) => {
                e.preventDefault();
                openExternal(DISCORD_INVITE_URL);
              }}
            >
              discord.gg/qJ8kjUntMV
            </a>{' '}
            {t('Settings.discord_join_post')}
          </>
        }
      >
        <button
          type="button"
          className="button"
          onClick={() => openExternal(DISCORD_INVITE_URL)}
        >
          {t('Settings.join_discord')}
        </button>
      </SettingRow>
      <SettingRow title={t('Settings.show_on_discord')} sub={t('Settings.show_on_discord_sub')}><Toggle label={t('Settings.show_on_discord')} on={presence} onChange={(on) => act('setDiscord', { presence: on, project: on && project })} /></SettingRow>
      <SettingRow title={t('Settings.show_folder_name')} sub={t('Settings.show_folder_name_sub')}><Toggle label={t('Settings.show_folder_name')} on={project} onChange={(on) => act('setDiscord', { presence, project: on })} /></SettingRow>
    </>
  );
}

/** Colors, picked from short lists of ones that go together. */
function Appearance() {
  const theme = useTheme();
  const elements = ELEMENTS.find((e) => e.id === theme.elements)!.vars;
  const coreLanguages = useCore((s) => s.statics?.languages);
  const uiLanguage = useUiLanguage();
  const { t } = useTranslation();
  const languages = (coreLanguages && coreLanguages.length > 0 ? (() => {
    const map = new Map<string, string>(coreLanguages);
    for (const [id, label] of SUPPORTED_LANGUAGES) {
      if (!map.has(id)) map.set(id, label);
    }
    return [...map.entries()];
  })() : SUPPORTED_LANGUAGES).filter(([id]) => id !== 'auto');
  return (
    <>
      <Heading title={t('settings_appearance')} sub={t('settings_appearance_sub')} />
      <SettingRow title={t('settings_interface_lang')} sub={isFull(uiLanguage) ? t('settings_interface_lang_full') : t('settings_interface_lang_partial')}>
        <Select
          className="input select"
          value={uiLanguage}
          // Only the interface: the language Scout replies in is its own setting, under Preferences.
          onChange={(e) => setUiLanguage(e.target.value)}
        >
          <optgroup label={t('settings_optgroup_full')}>
            {languages.filter(([id]) => isFull(id)).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </optgroup>
          {languages.some(([id]) => !isFull(id)) && (
            <optgroup label={t('settings_optgroup_partial')}>
              {languages.filter(([id]) => !isFull(id)).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
            </optgroup>
          )}
        </Select>
      </SettingRow>
      <SectionLabel>{t('Settings.background')}</SectionLabel>
      <div className="color-circles" role="radiogroup" aria-label={t('Settings.background')}>
        {BACKGROUNDS.map((b) => (
          <button key={b.id} type="button" role="radio" aria-checked={b.id === theme.background} aria-label={themeName(b)} title={themeName(b)} className={`color-circle ${b.id === theme.background ? 'selected' : ''}`} style={{ background: b.vars.bg }} onClick={() => setTheme({ background: b.id })} />
        ))}
      </div>
      <SectionLabel>{t('Settings.buttons_highlights')}</SectionLabel>
      <div className="color-circles" role="radiogroup" aria-label={t('Settings.buttons_highlights')}>
        {ELEMENTS.map((e) => (
          <button key={e.id} type="button" role="radio" aria-checked={e.id === theme.elements} aria-label={themeName(e)} title={themeName(e)} className={`color-circle ${e.id === theme.elements ? 'selected' : ''}`} style={{ background: e.vars.primary }} onClick={() => setTheme({ elements: e.id })} />
        ))}
      </div>
      <SectionLabel>{t('Settings.window_material')}</SectionLabel>
      <div className="swatches" role="radiogroup" aria-label={t('Settings.window_material')}>
        {MATERIALS.map((m) => (
          <button key={m.id} type="button" role="radio" aria-checked={m.id === theme.material} title={themeNote(m)} className={`swatch ${m.id === theme.material ? 'selected' : ''}`} onClick={() => setTheme({ material: m.id })}>
            <span className={`swatch-preview material-preview ${m.id}`}>
              <i style={{ width: '30%' }} />
              <i style={{ flex: 1, padding: 7 }}>
                <i style={{ height: 8, width: '70%', borderRadius: 3 }} />
                <i style={{ height: 8, width: '40%', marginTop: 5, marginLeft: 'auto', borderRadius: 3, background: elements.primary }} />
              </i>
            </span>
            {themeName(m)}
          </button>
        ))}
      </div>
      <p className="small dim">{themeNote(MATERIALS.find((m) => m.id === theme.material)!)}</p>
      {getMaterialError() && <p className="small red">{getMaterialError()}</p>}
      <SectionLabel>{t('Settings.logo')}</SectionLabel>
      <div className="swatches logos" role="radiogroup" aria-label={t('Settings.logo')}>
        {LOGOS.map((l) => (
          <button key={l.id} type="button" role="radio" aria-checked={l.id === theme.logo} className={`swatch logo-swatch ${l.id === theme.logo ? 'selected' : ''}`} onClick={() => setTheme({ logo: l.id })}>
            {l.id === 'classic' ? <ScoutLogo size={40} id="classic" /> : <img src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(logoSvg(l))}`} width={40} height={40} alt="" />}
            {logoName(l)}
          </button>
        ))}
      </div>
      <p className="small dim">{t('Settings.logo_sub')}</p>
      <Extras />
      <HiddenItems />
      <SectionLabel>{t('Settings.setup')}</SectionLabel>
      <SettingRow title={t('Settings.run_setup_again')} sub={t('Settings.run_setup_again_sub')}>
        <button type="button" className="button" onClick={() => ui.set({ settings: null, onboarding: true, onboardingMode: 'full' })}>{t('Settings.start')}</button>
      </SettingRow>
      <div className="row"><button type="button" className="button ghost compact" onClick={() => setTheme({ background: 'graphite', elements: 'gray', material: 'solid', logo: 'classic' })}>{t('Settings.reset_default')}</button></div>
    </>
  );
}

/** What was hidden with a right-click on the top bar or the sidebar, to bring back. */
function HiddenItems() {
  const hidden = useHidden();
  const { t } = useTranslation();
  return (
    <>
      <SectionLabel>{t('Settings.hidden_items')}</SectionLabel>
      {hidden.length === 0 ? <p className="small dim">{t('Settings.hidden_items_empty')}</p> : (
        <>
          {HIDEABLE.filter(([id]) => hidden.includes(id)).map(([id, name, where]) => (
            <SettingRow key={id} title={t(HIDEABLE_NAME[id]) || name} sub={hideableWhere(where)}><button type="button" className="button" onClick={() => showUi(id)}>{t('Settings.show')}</button></SettingRow>
          ))}
          {hidden.length > 1 && <div className="row"><button type="button" className="button ghost compact" onClick={showAllUi}>{t('Settings.show_all')}</button></div>}
        </>
      )}
    </>
  );
}

// ---------- explore ----------

/** Providers explore can call itself. Claude Code, Codex and the other apps run their own agent, so they can't. */
const EXPLORE_RUNS_ON = new Set(['scoutcode', 'openrouter', 'nvidia', 'kilo', 'local']);

function ExplorePage() {
  const { explore } = useView('cfg');
  const { additionalProviders } = useCore((s) => s.statics);
  const [skipped, setSkipped] = useState('');
  const { t } = useTranslation();
  const runsHere = (p: string) => EXPLORE_RUNS_ON.has(p) || additionalProviders.some((a) => a.id === p);
  const models: ModelRef[] = explore.models.map(({ key, provider }) => ({ key, provider }));
  const change = (next: ModelRef[]) => {
    const ok = next.filter((m) => runsHere(m.provider));
    setSkipped(ok.length < next.length ? t('Settings.explore_skipped') : '');
    setExplore(explore.on, ok);
  };
  return (
    <>
      <Part title={t('Settings.explore')} sub={t('Settings.explore_sub')} />
      <SettingRow title={t('Settings.explore_agents')} sub={t('Settings.explore_agents_sub')}>
        <Toggle label={t('Settings.explore_agents')} on={explore.on} onChange={(on) => setExplore(on, models)} />
      </SettingRow>
      <SettingRow title={t('Settings.models')} sub={models.length ? t('Settings.models_order') : t('Settings.models_default')}>
        {models.length > 0 && <button type="button" className="button ghost compact" onClick={() => change([])}>{t('Settings.use_default')}</button>}
      </SettingRow>
      <ModelList value={models} onChange={change} max={3} />
      <Message m={skipped ? [false, skipped] : null} />
    </>
  );
}


/** Games and music: extras for while Scout works, set with how the window looks. */
function Extras() {
  const cfg = useView('cfg');
  const games = cfg.games;
  const setGames = (next: Partial<Games>) => {
    // A game that's open where it no longer belongs closes, rather than jumping elsewhere.
    if (next.on === false || (next.place && next.place !== games.place)) closeGame();
    act('setGames', { games: { ...games, ...next } });
  };
  const music = cfg.music;
  const setMusic = (next: Partial<Music>) => {
    if (next.on === false) closeMusic(true);
    act('setMusic', { music: { ...music, ...next } });
  };
  const { t } = useTranslation();
  return (
    <>
      <SectionLabel>{t('Settings.games_and_music')}</SectionLabel>
      <SettingRow title={t('Settings.games')} sub={t('Settings.games_sub')}>
        <Toggle label={t('Settings.games')} on={games.on} onChange={(on) => setGames({ on })} />
      </SettingRow>
      {games.on && (
        <SettingRow title={t('Settings.where_it_shows')} sub={games.place === 'panel' ? t('Settings.games_panel_sub') : t('Settings.games_float_sub')}>
          {games.place === 'float' && games.pos && <button type="button" className="button ghost compact" onClick={() => setGames({ pos: null })}>{t('Settings.reset_position')}</button>}
          <Select className="input select" value={games.place} onChange={(e) => setGames({ place: e.target.value as Games['place'] })}>
            <option value="float">{t('Settings.floating_card')}</option>
            <option value="panel">{t('Settings.side_panel')}</option>
          </Select>
        </SettingRow>
      )}
      <SettingRow title={t('Settings.music')} sub={t('Settings.music_sub')}>
        <Toggle label={t('Settings.music')} on={music.on} onChange={(on) => setMusic({ on })} />
      </SettingRow>
    </>
  );
}

function AgentsPage() {
  const { t } = useTranslation();
  return (
    <>
      <Heading title={t('Settings.tab_agents')} sub={t('Settings.agents_sub')} />
      <AgentSettings />
    </>
  );
}

function AgentRouterPage() {
  const { t } = useTranslation();
  return (
    <>
      <Heading
        title={t('Settings.tab_router')}
        sub={t('Settings.router_sub')}
      />
      <AgentRouterPanel />
    </>
  );
}

// ---------- usage ----------

function Tile({ label, value, sub }: { label: string; value: string; sub: string }) {
  return <div className="tile"><div className="tiny dim">{label}</div><div className="tile-value">{value}</div><div className="tiny dim">{sub}</div></div>;
}

const shortTokens = (v: number) => {
  const n = num(v);
  return n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}K` : String(n);
};
/** "Nov 5" for an ISO time, or "soon" when the server didn't send one. */
const isoDay = (iso: unknown) => (typeof iso === 'string' && iso.length >= 10 ? shortDate(iso.slice(0, 10)) : t('Settings.soon'));
/** "14:30", local time, for when a 5-hour window resets. */
const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const validDays = (s: string) => { const d = Number(s.trim()); return Number.isInteger(d) && d >= 1 && d <= 3650 ? d : null; };

/** Admin controls: anyone's limits, giving money, and resetting everyone. */
function UsageAdmin({ info, busy }: { info: UsageInfo; busy: boolean }) {
  const [user, setUser] = useState(info.username);
  const [search, setSearch] = useState('');
  const [mode, setMode] = useState('default');
  const [monthly, setMonthly] = useState('');
  const [cli, setCli] = useState('');
  const [everyone, setEveryone] = useState(false);
  const [banked, setBanked] = useState(false);
  const [amount, setAmount] = useState('');
  const [expiry, setExpiry] = useState('30');
  const [resetDays, setResetDays] = useState('30');
  const [confirm, setConfirm] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const { t } = useTranslation();
  // Puts the chosen user's saved limits in the form.
  useEffect(() => {
    const u = info.users.find((m) => m.username === user);
    if (!u) return;
    setMode(u.mode);
    setMonthly(u.limits?.monthly != null ? money(u.limits.monthly) : '');
    setCli(u.cliLimit != null ? money(u.cliLimit) : '');
  }, [user, info]);
  const change = (body: unknown, said: string) => {
    setConfirm(null);
    setMessage(null);
    act('usageChange', { body, said });
  };
  const q = search.trim().toLowerCase();
  const found = q ? info.users.filter((m) => m.username.includes(q)) : [];
  const planCli = info.users.find((m) => m.username === user)?.cliMonthly ?? 0;
  const saveLimits = () => {
    const m = parseUsd(monthly);
    const c = cli.trim() ? parseUsd(cli) : null;
    if (mode === 'custom' && m === null) return setMessage(t('Settings.money_month_invalid'));
    if (cli.trim() && c === null) return setMessage(t('Settings.desktop_credit_invalid'));
    change({ action: 'set-limits', username: user, limits: mode === 'custom' ? { monthly: m } : mode, cliLimit: c }, t('Settings.saved_limits_for', { user }));
  };
  const give = () => {
    const a = parseUsd(amount);
    const d = validDays(expiry);
    if (a === null || a <= 0) return setMessage(t('Settings.give_amount_invalid'));
    if (banked && d === null) return setMessage(t('Settings.expiry_invalid'));
    if (everyone && confirm !== 'give') return setConfirm('give');
    const body: Record<string, unknown> = { action: banked ? 'give-banked' : 'give-balance', amount: a, expiresInDays: d };
    if (everyone) body.everyone = true; else body.username = user;
    change(body, t('Settings.gave_money', {
      who: everyone ? t('Settings.everyone') : user,
      amount: usd(a),
      what: banked ? t('Settings.banked_balance_lower') : t('Settings.balance_lower'),
    }));
    setAmount('');
  };
  return (
    <fieldset className="admin" disabled={busy}>
      <SectionLabel>{t('Settings.admin')}</SectionLabel>
      <b className="strong">{t('Settings.changing_user', { user })}</b>
      <input className="input field-260" placeholder={t('Settings.find_user')} value={search} onChange={(e) => setSearch(e.target.value)} />
      {found.slice(0, 6).map((m) => (
        <button key={m.username} type="button" className={`user-pick ${m.username === user ? 'selected' : ''}`} onClick={() => { setUser(m.username); setSearch(''); }}>
          {m.username}   {t('Settings.user_pick_stats', {
            spent: usd(m.spentThisMonth),
            desktop: usd(m.harnessSpentThisMonth),
            balance: usd(m.balance),
            banked: usd(m.banked),
          })}
        </button>
      ))}
      {q && found.length === 0 && <div className="small dim">{t('Settings.no_matching_users')}</div>}
      {found.length > 6 && <div className="small dim">{t('Settings.more_users', { n: found.length - 6 })}</div>}

      <div className="small muted">{t('Settings.limits_per_month')}</div>
      <div className="row">
        {[['default', t('Settings.mode_default')], ['custom', t('Settings.mode_custom')], ['unlimited', t('Settings.mode_unlimited')]].map(([id, label]) => <label key={id} className="check"><input type="radio" checked={mode === id} onChange={() => setMode(id)} />{label}</label>)}
      </div>
      <div className="row wrap">
        {mode === 'custom' && <input className="input field-180" placeholder={t('Settings.money_per_month_usd')} value={monthly} onChange={(e) => setMonthly(e.target.value)} />}
        <input className="input field-180" placeholder={t('Settings.desktop_credit_week', { now: usd(planCli) })} value={cli} onChange={(e) => setCli(e.target.value)} />
        <button type="button" className="button primary" onClick={saveLimits}>{t('Settings.save_limits')}</button>
      </div>

      <div className="small muted">{t('Settings.give_money')}</div>
      <div className="row wrap">
        <label className="check"><input type="radio" checked={!banked} onChange={() => setBanked(false)} />{t('Settings.balance')}</label>
        <label className="check"><input type="radio" checked={banked} onChange={() => setBanked(true)} />{t('Settings.banked_balance')}</label>
        <span className="gap" />
        <label className="check"><input type="radio" checked={!everyone} onChange={() => { setEveryone(false); setConfirm(null); }} />{t('Settings.to_user', { user })}</label>
        <label className="check"><input type="radio" checked={everyone} onChange={() => { setEveryone(true); setConfirm(null); }} />{t('Settings.to_everyone')}</label>
      </div>
      <div className="row wrap">
        <input className="input field-140" placeholder={t('Settings.amount_usd')} value={amount} onChange={(e) => setAmount(e.target.value)} />
        {banked && <input className="input field-140" placeholder={t('Settings.expires_in_days')} value={expiry} onChange={(e) => setExpiry(e.target.value)} />}
        <button type="button" className="button primary" onClick={give}>{confirm === 'give' ? t('Settings.confirm_give_everyone') : t('Settings.give')}</button>
      </div>

      <SettingRow title={t('Settings.reset_usage')} sub={t('Settings.reset_usage_sub')}>
        <button type="button" className="button" onClick={() => (confirm === 'reset' ? change({ action: 'reset-all' }, t('Settings.everyone_usage_zero')) : setConfirm('reset'))}>{confirm === 'reset' ? t('Settings.confirm_reset_everyone') : t('Settings.reset_usage')}</button>
      </SettingRow>
      <SettingRow title={t('Settings.banked_reset')} sub={t('Settings.banked_reset_sub')}>
        <button type="button" className="button" onClick={() => {
          const d = validDays(resetDays);
          if (d === null) return setMessage(t('Settings.expiry_invalid'));
          if (confirm === 'banked') change({ action: 'give-banked-reset', everyone: true, expiresInDays: d }, t('Settings.everyone_banked_reset', { days: d }));
          else setConfirm('banked');
        }}>{confirm === 'banked' ? t('Settings.confirm_give_everyone') : t('Settings.banked_reset')}</button>
        <input className="input field-70" placeholder={t('Settings.days')} value={resetDays} onChange={(e) => setResetDays(e.target.value)} />
        <span className="small dim">{t('Settings.expires_in_days')}</span>
      </SettingRow>
      {message && <div className="small red">{message}</div>}
    </fieldset>
  );
}

function RewardsSection({ info, busy }: { info: UsageInfo; busy: boolean }) {
  const { baseUrl } = useView('cfg');
  const [code, setCode] = useState('');
  const dr = info.dailyReward;
  const ref = info.referrals;
  const referred = Array.isArray(ref?.referred) ? ref.referred : [];
  const dl = info.discordLink;
  const season = info.season;
  const ver = info.verification;
  // Probe for the TPM only while the account card is actually open, so a dismissed popup doesn't send its hash
  // at every launch (see TpmPrompt).
  const tpmOpen = useUi((u) => u.settings !== null || u.usageOpen);
  const tpm = useTpm(tpmOpen);
  const { t } = useTranslation();
  if (!dr && !ref && !dl && !season && !ver) return null;
  const site = baseUrl.replace(/\/v1\/?$/, '');
  const redeem = () => {
    const trimmed = code.trim();
    if (!trimmed || busy) return;
    act('usageChange', {
      body: { action: 'redeem-referral', code: trimmed },
      said: t('Settings.redeemed_code'),
    });
    setCode('');
  };
  return (
    <>
      {ver && !ver.verified && (
        <SettingRow
          title={t('Settings.verify_account')}
          sub={t('Settings.verify_sub', { percent: Math.round(ver.unverifiedShare * 100), days: ver.minAgeDays })}
        >
          <button type="button" className="button primary" onClick={() => openExternal(`${site}/account#verify`)}>{t('Settings.verify_in_browser')}</button>
        </SettingRow>
      )}
      {ver && !ver.verified && tpm.available && (
        <SettingRow
          title={t('Settings.verify_with_pc')}
          sub={tpm.error ?? t('Settings.verify_pc_sub')}
        >
          <button type="button" className="button" disabled={tpm.busy} onClick={verifyWithTpm}>{tpm.busy ? t('Settings.verifying') : t('Settings.verify_with_pc')}</button>
        </SettingRow>
      )}
      {season && (
        <SettingRow
          title={season.season ? t('Settings.season_title_tier', { name: season.season.name, tier: season.season.tier }) : t('Settings.scout_season')}
          sub={`${t('Settings.season_sub', { points: num(season.points).toLocaleString(), total: num(season.total).toLocaleString() })}${season.claimable ? ` ${t('Settings.season_claimable', { n: season.claimable })}` : ''}`}
        >
          <button type="button" className={`button ${season.claimable ? 'primary' : ''}`} onClick={() => ui.set({ seasonOpen: true, settings: null, usageOpen: false })}>{t('Settings.open_season')}</button>
        </SettingRow>
      )}
      {dr && (
        <SettingRow
          title={dr.streak > 0 ? t('Settings.daily_reward_streak', { n: dr.streak }) : t('Settings.daily_reward')}
          sub={
            dr.canClaim
              ? t('Settings.daily_claim_sub', { day: dr.nextDay, amount: usd(dr.amount) })
              : t('Settings.daily_claimed_sub', { claimed: usd(dr.claimedToday ?? dr.amount), day: dr.nextDay, amount: usd(dr.amount) })
          }
        >
          <button
            type="button"
            className="button primary"
            disabled={busy || !dr.canClaim}
            onClick={() => act('usageChange', { body: { action: 'claim-daily-reward' }, said: t('Settings.claimed_daily_said', { amount: usd(dr.amount), day: dr.nextDay }) })}
          >
            {dr.canClaim ? t('Settings.claim_amount', { amount: usd(dr.amount) }) : t('Settings.claimed_today')}
          </button>
        </SettingRow>
      )}
      {ref && (
        <>
          <SettingRow
            title={`${ref.partner ? t('Settings.partner_program') : t('Settings.referrals')} (${num(ref.earned) > 0 ? t('Settings.referred_earned', { n: referred.length, earned: usd(ref.earned) }) : t('Settings.referred_count', { n: referred.length })})`}
            sub={t('Settings.referral_sub', { code: ref.code, credit: usd(ref.credit), days: ref.expiryDays, bonus: usd(ref.bonus) })}
          >
            <CopyButton text={ref.code} label={t('Settings.copy_code')} />
            <CopyButton text={`${site}/signup?ref=${encodeURIComponent(ref.code)}`} label={t('Settings.copy_link')} />
          </SettingRow>
          {referred.map((r) => (
            <SettingRow
              key={r.username}
              title={t('Settings.referred_user', { name: r.username })}
              sub={`${isoDay(r.createdAt)} · ${r.rewardedAt ? t('Settings.referred_added', { amount: usd(r.payout) }) : t('Settings.referred_waiting')}`}
            />
          ))}
          {ref.referredBy ? (
            <SettingRow title={t('Settings.referred_by', { name: ref.referredBy })} sub={t('Settings.referred_by_sub', { credit: usd(ref.receivedCredit), days: ref.expiryDays })} />
          ) : (
            ref.canRedeem !== false && (
              <SettingRow title={t('Settings.redeem_code')} sub={t('Settings.redeem_code_sub', { credit: usd(ref.credit), days: ref.expiryDays })}>
                <input
                  className="input field-180"
                  placeholder={t('Settings.friend_username')}
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && redeem()}
                />
                <button type="button" className="button primary" disabled={busy || !code.trim()} onClick={redeem}>
                  {t('Settings.redeem_amount', { amount: usd(ref.credit) })}
                </button>
              </SettingRow>
            )
          )}
        </>
      )}
      {dl && (
        <>
          {dl.linked ? (
            <SettingRow
              title={t('Settings.discord_linked')}
              sub={
                <>
                  {t('Settings.discord_linked_tag', {
                    tag: dl.discordTag || t('Settings.linked_fallback'),
                    on: dl.linkedAt ? t('Settings.on_date', { date: shortDate(dl.linkedAt.slice(0, 10)) }) : '',
                  })}{' '}
                  {t('Settings.discord_earned_chat', { reward: usd(dl.reward ?? 0.25) })}{' '}
                  <a
                    className="link"
                    href={DISCORD_INVITE_URL}
                    onClick={(e) => {
                      e.preventDefault();
                      openExternal(DISCORD_INVITE_URL);
                    }}
                  >
                    Discord
                  </a>.
                </>
              }
            >
              <button
                type="button"
                className="button"
                onClick={() => openExternal(DISCORD_INVITE_URL)}
              >
                {t('Settings.open_discord')}
              </button>
              <span className="small muted">{t('Settings.linked_reward', { amount: usd(dl.reward ?? 0.25) })}</span>
            </SettingRow>
          ) : (
            <SettingRow
              title={t('Settings.link_discord')}
              sub={
                dl.code ? (
                  <>
                    {t('Settings.link_code_pre', { code: dl.code })}{' '}
                    <a
                      className="link"
                      href={DISCORD_INVITE_URL}
                      onClick={(e) => {
                        e.preventDefault();
                        openExternal(DISCORD_INVITE_URL);
                      }}
                    >
                      {t('Settings.our_discord_server')}
                    </a>{' '}
                    {t('Settings.link_code_post', { reward: usd(dl.reward ?? 0.25) })}
                  </>
                ) : (
                  <>
                    {t('Settings.link_discord_sub', { reward: usd(dl.reward ?? 0.25), days: ver?.minAgeDays ?? 30 })}{' '}
                    <a
                      className="link"
                      href={DISCORD_INVITE_URL}
                      onClick={(e) => {
                        e.preventDefault();
                        openExternal(DISCORD_INVITE_URL);
                      }}
                    >
                      {t('Settings.our_discord_server')}
                    </a>.
                  </>
                )
              }
            >
              {dl.code ? (
                <>
                  <CopyButton text={dl.code} label={t('Settings.copy_code')} />
                  <CopyButton text={`/link ${dl.code}`} label={t('Settings.copy_link_command')} />
                  <button
                    type="button"
                    className="button"
                    disabled={busy}
                    onClick={() =>
                      act('usageChange', {
                        body: { action: 'generate-discord-code' },
                        said: t('Settings.generated_new_code'),
                      })
                    }
                  >
                    {t('Settings.new_code')}
                  </button>
                  <button
                    type="button"
                    className="button"
                    onClick={() => openExternal(DISCORD_INVITE_URL)}
                  >
                    {t('Settings.open_discord')}
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    className="button primary"
                    disabled={busy}
                    onClick={() =>
                      act('usageChange', {
                        body: { action: 'generate-discord-code' },
                        said: t('Settings.generated_code'),
                      })
                    }
                  >
                    {t('Settings.get_link_code')}
                  </button>
                  <button
                    type="button"
                    className="button"
                    onClick={() => openExternal(DISCORD_INVITE_URL)}
                  >
                    {t('Settings.join_discord')}
                  </button>
                </>
              )}
            </SettingRow>
          )}
        </>
      )}
    </>
  );
}

function UsageLimits() {
  const { hasKey } = useView('cfg');
  const { info, busy, message } = useView('usage');
  const { t } = useTranslation();
  if (!hasKey) return <p className="muted">{t('Settings.sign_in_credit')}</p>;
  const plan = (p: { limit: number; left: number } | null | undefined): [string, string] => (p ? [t('AccountMenu.used_pct', { pct: usedPct(p.left, p.limit) }), ''] : [t('Settings.unlimited'), t('Settings.requests_free')]);
  const bankedMoney = Array.isArray(info?.bankedMoney) ? info.bankedMoney : [];
  const bankedResets = Array.isArray(info?.bankedResets) ? info.bankedResets : [];
  return (
    <div className="stack">
      {info ? (
        <>
          <div className="tiles three">
            <Tile label={t('Settings.desktop_credit_week_label')} value={plan(info.cli)[0]} sub={plan(info.cli)[1]} />
            {info.cliWindow && (
              <Tile
                label={t('Settings.five_hour_window')}
                value={t('AccountMenu.used_pct', { pct: usedPct(info.cliWindow.left, info.cliWindow.limit) })}
                sub={info.cliWindow.resetsAt ? t('Settings.resets_at', { time: clock(info.cliWindow.resetsAt) }).replace(/^[,，、،]\s*/, '') : ''}
              />
            )}
            <Tile label={t('Settings.money_api_keys')} value={plan(info.money)[0]} sub={plan(info.money)[1]} />
          </div>
          <div className="tiles three">
            <Tile label={t('Settings.banked')} value={usd(bankedMoney.reduce((n, b) => n + num(b.amount), 0))} sub={t('Settings.banked_sub')} />
            <Tile label={t('Settings.balance')} value={usd(info.balance)} sub={t('Settings.balance_sub')} />
          </div>
          <div className="tiny dim">
            {info.cliResetsAt && `${t('Settings.desktop_resets', { date: isoDay(info.cliResetsAt) })} `}{info.resetsAt && t('Settings.money_resets', { date: isoDay(info.resetsAt) })}
          </div>
          {bankedMoney.map((b, i) => <SettingRow key={i} title={t('Settings.banked_amount', { amount: usd(b.amount) })} sub={t('Settings.expires_utc', { date: isoDay(b.expiresAt) })} />)}
          {bankedResets.map((r, i) => (
            <SettingRow key={i} title={t('Settings.banked_reset_lower')} sub={t('Settings.banked_reset_row_sub', { date: isoDay(r.expiresAt) })}>
              {/* The one that runs out soonest goes first, so only the first row has the button. */}
              {i === 0 && <button type="button" className="button primary" disabled={busy} onClick={() => act('usageChange', { body: { action: 'use-banked-reset' }, said: t('Settings.usage_back_to_zero') })}>{t('Settings.use')}</button>}
            </SettingRow>
          ))}
          <RewardsSection info={info} busy={busy} />
          {info.admin && <UsageAdmin info={info} busy={busy} />}
        </>
      ) : busy && <Spinner size={16} />}
      {message && <div className={message[0] ? 'green' : 'red'}>{message[1]}</div>}
    </div>
  );
}

type UsageLog = { today: [number, number]; week: [number, number]; month: [number, number]; days: { day: string; tokens: number; cost: number; requests: number }[]; seededOn: string | null };

function Usage() {
  const [log, setLog] = useState<UsageLog | null>(null);
  const { t } = useTranslation();
  useEffect(() => { invoke<UsageLog>('usage_log').then(setLog); act('usageRefresh'); }, []);
  const max = Math.max(1, ...(log?.days ?? []).map((d) => d.tokens));
  return (
    <>
      <Heading title={t('Settings.usage')} sub={t('Settings.usage_sub')} />
      <UsageLimits />
      <SessionForecast />
      <ProviderQuotas />
      {log && (
        <div className="stack usage-log">
          <div className="tiles three">
            {([[t('Settings.today'), log.today], [t('Settings.last_7_days'), log.week], [t('Settings.last_30_days'), log.month]] as const).map(([label, [tokens, c]]) => <Tile key={label} label={label} value={t('Settings.tokens', { n: shortTokens(tokens) })} sub={usd(c)} />)}
          </div>
          <div className="usage-chart">
            {log.days.map((d) => (
              <div key={d.day} className="usage-bar" title={t('Settings.usage_bar_title', { date: shortDate(d.day), tokens: num(d.tokens).toLocaleString(), cost: usd(d.cost), requests: d.requests })}>
                <span style={{ height: `${d.tokens ? Math.max(2, (d.tokens / max) * 100) : 0}%` }} />
              </div>
            ))}
          </div>
          <div className="row tiny dim"><span className="grow">{log.days[0] && shortDate(log.days[0].day)}</span><span>{log.days.length > 0 && shortDate(log.days[log.days.length - 1].day)}</span></div>
          <div className="tiny dim">{log.seededOn ? t('Settings.usage_seeded', { date: shortDate(log.seededOn) }) : t('Settings.usage_counted')}</div>
        </div>
      )}
    </>
  );
}

/** Usage: a popup in the middle of the window, like Settings. Closed with its X, Esc, or a click outside it. */
export function UsagePopup() {
  const open = useUi((u) => u.usageOpen);
  const close = () => ui.set({ usageOpen: false });
  const { t } = useTranslation();
  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => {
      // A dialog opened from here closes first (this popup's own backdrop doesn't count).
      if (e.key !== 'Escape' || e.defaultPrevented || document.querySelector('.modal-back:not(.usage-backdrop)')) return;
      e.preventDefault();
      close();
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [open]); // eslint-disable-line
  if (!open) return null;
  return (
    <div className="modal-back usage-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) close(); }}>
      <div className="modal settings settings-modal usage-modal" role="dialog" aria-modal aria-label={t('Settings.usage')}>
        <header className="settings-bar">
          <Icon name="chart" size={15} />
          <b className="chat-title">{t('Settings.usage')}</b>
          <span className="grow" />
          <span className="tiny dim usage-exit-hint">{t('Settings.press')} <kbd>Esc</kbd> {t('Settings.or_click_outside')}</span>
          <button type="button" className="settings-close" onClick={close} title={t('Settings.close_esc')} aria-label={t('Settings.close_usage')}><Icon name="close" size={14} /></button>
        </header>
        <div className="settings-scroll">
          <div className="settings-page">
            <ErrorBoundary what={t('Settings.usage_page_error')}><Usage /></ErrorBoundary>
            <div className="usage-exit-foot">
              <button type="button" className="button" onClick={close}>{t('Settings.done')}</button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

// ---------- account ----------

function Account() {
  const cfg = useView('cfg');
  const { info, busy, message } = useView('usage');
  const { t } = useTranslation();
  useEffect(() => { if (cfg.hasKey) act('usageRefresh'); }, [cfg.hasKey]);
  const name = cfg.username ?? (cfg.hasKey ? t('Settings.unknown_until_models') : t('Settings.not_signed_in'));
  const account = () => openExternal(`${cfg.baseUrl.replace(/\/v1$/, '')}/account`);
  return (
    <>
      <Heading title={t('Settings.tab_account')} sub={t('Settings.account_sub')} />
      {cfg.guest ? (
        <>
          <SettingRow title={t('Settings.without_account')} sub={t(GUEST_NOTE)}><button type="button" className="button" onClick={() => { act('setGuest', { on: false }); ui.set({ settings: null }); }}>{t('Settings.stop')}</button></SettingRow>
          <div className="field-420 stack">
            <BrowserEntry />
          </div>
        </>
      ) : (
        <>
          <SettingRow title={t('Settings.signed_in_as')} sub={name} />
          <SettingRow title={t('Settings.browser_sign_in')} sub={t('Settings.browser_sign_in_sub')} />
          <SettingRow title={t('Settings.account_page')} sub={t('Settings.account_page_sub')}><button type="button" className="button" onClick={account}>{t('Settings.open')}</button></SettingRow>
          {info && <RewardsSection info={info} busy={busy} />}
          {message && <div className={`small ${message[0] ? 'green' : 'red'}`}>{message[1]}</div>}
          <SettingRow title={t('Settings.sign_out')} sub={t('Settings.sign_out_sub')}><button type="button" className="button" onClick={() => { act('signOut'); ui.set({ settings: null }); }}>{t('Settings.sign_out')}</button></SettingRow>
        </>
      )}
    </>
  );
}

// ---------- providers ----------

function OpenRouterKeys() {
  const { openrouterKeys: keys } = useView('cfg');
  const [name, setName] = useState('');
  const { t } = useTranslation();
  return (
    <>
      <p className="small dim">{t('Settings.openrouter_sub')}</p>
      {keys.map((k, i) => (
        <SettingRow key={i} title={`${i + 1}. ${k.name}`} sub={k.masked}>
          {i > 0 && <button type="button" className="button" onClick={() => act('editOpenrouterKey', { at: i, op: 'up' })}>{t('Settings.up')}</button>}
          {i + 1 < keys.length && <button type="button" className="button" onClick={() => act('editOpenrouterKey', { at: i, op: 'down' })}>{t('Settings.down')}</button>}
          <button type="button" className="button" onClick={() => act('editOpenrouterKey', { at: i, op: 'remove' })}>{t('Settings.unlink')}</button>
        </SettingRow>
      ))}
      <div className="field-420 stack">
        <input className="input" placeholder={t('Settings.name_example')} value={name} onChange={(e) => setName(e.target.value)} />
        <KeyField hint="sk-or-…" button={keys.length ? t('Settings.add_another_key') : t('Settings.link_with_key')} onSave={(key) => { act('addOpenrouterKey', { name: name.trim(), key }); setName(''); }} />
      </div>
    </>
  );
}

function HideFreebuffAds() {
  const { t } = useTranslation();
  const on = useHideFreebuffAds();
  return (
    <SettingRow title={t('Accounts.hide_cli_ads')} sub={t('Accounts.hide_cli_ads_sub')}>
      <Toggle label={t('Accounts.hide_cli_ads')} on={on} onChange={setHideFreebuffAds} />
    </SettingRow>
  );
}

function FreebuffUiRow() {
  const { t } = useTranslation();
  const on = useFreebuffUi();
  return (
    <SettingRow title={t('Accounts.freebuff_ui')} sub={t('Accounts.freebuff_ui_sub')}>
      <Toggle label={t('Accounts.freebuff_ui')} on={on} onChange={setFreebuffUi} />
    </SettingRow>
  );
}

type OwnWhich = 'copilot' | 'devin' | 'kiro' | 'antigravity' | 'vibe' | 'codebuddy' | 'minimax' | 'muse' | 'codex' | 'claude';

function OwnAccount({ which, title, note, who, planText, planUrl }: { which: OwnWhich; title: string; note: string; who: string | null; planText: string; planUrl: string }) {
  const { t } = useTranslation();
  const rowTitle = which === 'copilot' ? t('Settings.github_account') : which === 'antigravity' ? t('Settings.google_account') : which === 'vibe' ? t('Settings.mistral_account') : t('Settings.provider_account', { name: title });
  return (
    <>
      <p className="small dim">{note}</p>
      {who ? (
        <SettingRow title={rowTitle} sub={who}>
          <button type="button" className="button" onClick={() => act('signOutOf', { which, uninstall: false })}>{t('Settings.sign_out')}</button>
          <button type="button" className="button" onClick={() => act('signOutOf', { which, uninstall: true })}>{t('Settings.sign_out_uninstall')}</button>
        </SettingRow>
      ) : <div className="field-420"><SignInEntry which={which} /></div>}
      {who && (which === 'codex' || which === 'claude' || which === 'copilot') && <AgentAccountList which={which} />}
      <Link href={planUrl} className="small">{planText}</Link>
    </>
  );
}

/** Codex's or Claude Code's accounts on this PC: which one runs, and adding another. */
function AgentAccountList({ which }: { which: AccountProvider }) {
  const p = useView('cfg').agentAccounts[which];
  const busy = !!useView('login')[which];
  const { t } = useTranslation();
  return (
    <>
      {p.list.length >= 2 && p.list.map((a, i) => (
        <SettingRow key={a.id} title={accountLabel(a, i)} sub={a.id === p.active ? t('Settings.in_use') : t('Settings.saved_on_pc')}>
          {a.id !== p.active && <button type="button" className="button" disabled={busy} onClick={() => act('switchAccount', { which, id: a.id })}>{t('Settings.switch')}</button>}
          <button type="button" className="button" disabled={busy} onClick={() => act('removeAccount', { which, id: a.id })}>{a.id === p.active ? t('Settings.sign_out') : t('Settings.remove')}</button>
        </SettingRow>
      ))}
      {busy
        ? <div className="field-420"><SignInEntry which={which} /></div>
        : (
          <SettingRow title={t('Settings.add_another_account')} sub={p.list.length >= 2 ? t('Settings.pick_account') : t('Settings.second_account')}>
            <button type="button" className="button" onClick={() => act('addAccount', { which })}>{t('Settings.add')}</button>
          </SettingRow>
        )}
    </>
  );
}

type ProviderEntry = { id: string; name: string; linked: boolean; status: string; body: ReactNode };

function ProviderRow({ p, open, onToggle }: { p: ProviderEntry; open: boolean; onToggle: () => void }) {
  const unlinkedStatus = !p.linked ? providerStatus(p.id) : null;
  const { t } = useTranslation();
  return (
    <div className={`provider-row ${open ? 'open' : ''}`}>
      <button type="button" className="provider-head" aria-expanded={open} onClick={onToggle}>
        <img className="logo" src={logo(p.id)} width={22} height={22} alt="" />
        <div className="grow min0">
          <div className="setting-title">{p.name}</div>
          {p.linked && <div className="small dim ellipsis">{p.status}</div>}
        </div>
        {p.linked ? <span className="badge">{t('Settings.linked')}</span> : <span className={`badge ${unlinkedStatus === 'Paid' ? 'paid' : ''}`}>{unlinkedStatus && statusLabel(unlinkedStatus)}</span>}
        <Icon name={open ? 'chevronDown' : 'chevronRight'} />
      </button>
      {open && <div className="provider-body stack">{p.body}</div>}
    </div>
  );
}

/** Every provider of models besides ScoutCode: what's linked, and linking or unlinking each one. */
function Providers() {
  const cfg = useView('cfg');
  const login = useView('login');
  const local = useView('local');
  const { plans, kiloWarning, additionalProviders } = useCore((s) => s.statics);
  const [open, setOpen] = useState<string | null>(null);
  const { t } = useTranslation();
  const own = (which: OwnWhich, name: string, note: string, on: boolean, planText: string, who = t('Settings.signed_in')): ProviderEntry => ({
    id: which, name, linked: on, status: login[which] ? t('Settings.signing_in') : on ? who : statusLabel(providerStatus(which)),
    body: <OwnAccount which={which} title={name} note={note} who={on ? who : null} planText={planText} planUrl={plans[which]} />,
  });
  // The account in use, by its email once known, with how many there are.
  const activeAccount = (w: AccountProvider) => {
    const p = cfg.agentAccounts[w];
    const at = p.list.findIndex((a) => a.id === p.active);
    const name = p.list[at]?.name ?? t('Settings.signed_in');
    return p.list.length >= 2 ? t('Settings.account_of', { name, n: at + 1, total: p.list.length }) : name;
  };
  const keyRow = (title: string, masked: string, onRemove: () => void) => <SettingRow title={title} sub={masked}><button type="button" className="button" onClick={onRemove}>{t('Settings.unlink')}</button></SettingRow>;
  const all: ProviderEntry[] = [
    {
      id: 'scoutcode', name: 'ScoutCode', linked: cfg.hasKey || cfg.guest,
      status: cfg.hasKey ? t('Settings.signed_in') : cfg.guest ? t('Settings.free_models_only') : statusLabel(providerStatus('scoutcode')),
      body: (
        <>
          <p className="small dim">{t(GUEST_NOTE)}</p>
          {cfg.hasKey ? (
            <SettingRow title={t('Settings.scoutcode_account')} sub={cfg.username ?? t('Settings.signed_in')}>
              <button type="button" className="button" onClick={() => act('signOut')}>{t('Settings.sign_out')}</button>
            </SettingRow>
          ) : (
            <div className="field-420 stack">
              <BrowserEntry />
              <GuestEntry />
            </div>
          )}
        </>
      ),
    },
    own('claude', 'Claude Code', t(CLAUDE_NOTE), cfg.claude, t('Settings.see_claude_plans'), activeAccount('claude')),
    own('codex', 'Codex', t(CODEX_NOTE), cfg.codex, t('Settings.see_codex_plans'), activeAccount('codex')),
    own('copilot', 'GitHub Copilot', t(COPILOT_NOTE), cfg.copilot, t('Settings.copilot_plan'), activeAccount('copilot')),
    {
      id: 'openrouter', name: 'OpenRouter', linked: cfg.openrouterKeys.length > 0,
      status: cfg.openrouterKeys.length ? (cfg.openrouterKeys.length === 1 ? t('Settings.key_one', { n: 1 }) : t('Settings.key_many', { n: cfg.openrouterKeys.length })) : statusLabel(providerStatus('openrouter')),
      body: <OpenRouterKeys />,
    },
    {
      id: 'nvidia', name: 'NVIDIA NIM', linked: !!cfg.nvidiaKey, status: cfg.nvidiaKey ?? statusLabel(providerStatus('nvidia')),
      body: (
        <>
          <p className="small dim">{t('Settings.nvidia_sub')}</p>
          {cfg.nvidiaKey ? keyRow(t('Settings.nvidia_key'), cfg.nvidiaKey, () => act('saveNvidiaKey', { key: null })) : <div className="field-420"><NvidiaEntry /></div>}
        </>
      ),
    },
    {
      id: 'opencode', name: 'OpenCode', linked: cfg.opencode,
      status: login.opencode ? t('Settings.signing_in') : !cfg.opencode ? providerStatus('opencode') : cfg.opencodeSignedIn ? t('Settings.signed_in') : t('Settings.free_models_only'),
      body: (
        <>
          <p className="small dim">{t(OPENCODE_NOTE)}</p>
          {cfg.opencode ? (
            <>
              <SettingRow title={t('Settings.opencode_account')} sub={cfg.opencodeSignedIn ? activeAccount('opencode') : t('Settings.not_signed_in_free')}>
                {cfg.opencodeSignedIn && <button type="button" className="button" onClick={() => act('signOutOf', { which: 'opencode', uninstall: false })}>{t('Settings.sign_out')}</button>}
                <button type="button" className="button" onClick={() => act('setOpencode', { on: false, uninstall: false })}>{t('Settings.turn_off')}</button>
                <button type="button" className="button" onClick={() => act('setOpencode', { on: false, uninstall: true })}>{t('Settings.turn_off_uninstall')}</button>
              </SettingRow>
              {!cfg.opencodeSignedIn && <div className="field-420"><SignInEntry which="opencode" /></div>}
              {cfg.opencodeSignedIn && <AgentAccountList which="opencode" />}
            </>
          ) : <div className="field-420"><OpencodeEntry /></div>}
          <Link href={plans.opencode} className="small">{t('Settings.open_opencode_console')}</Link>
        </>
      ),
    },
    {
      id: 'grok', name: 'Grok Build', linked: cfg.grokSignedIn || !!cfg.grokKey,
      status: login.grok ? t('Settings.signing_in') : cfg.grokSignedIn ? t('Settings.signed_in') : cfg.grokKey ?? statusLabel(providerStatus('grok')),
      body: (
        <>
          <p className="small dim">{t(GROK_NOTE)}</p>
          {cfg.grokSignedIn || cfg.grokKey ? (
            <>
              <SettingRow title={t('Settings.grok_account')} sub={cfg.grokSignedIn ? activeAccount('grok') : t('Settings.not_signed_in')}>
                {cfg.grokSignedIn && <button type="button" className="button" onClick={() => act('signOutOf', { which: 'grok', uninstall: false })}>{t('Settings.sign_out')}</button>}
                <button type="button" className="button" onClick={() => act('signOutOf', { which: 'grok', uninstall: true })}>{t('Settings.remove_uninstall')}</button>
              </SettingRow>
              {!cfg.grokSignedIn && <div className="field-420"><SignInEntry which="grok" /></div>}
              {cfg.grokSignedIn && <AgentAccountList which="grok" />}
              {cfg.grokKey
                ? keyRow('xAI key', cfg.grokSignedIn ? t('Settings.used_when_signed_out', { key: cfg.grokKey }) : cfg.grokKey, () => act('saveGrokKey', { key: null }))
                : !login.grok && <div className="field-420"><GrokKeyEntry /></div>}
            </>
          ) : <div className="field-420"><GrokEntry /></div>}
          <Link href={plans.grok} className="small">{t('Settings.open_xai_console')}</Link>
        </>
      ),
    },
    {
      id: 'hermes', name: 'Hermes', linked: cfg.hermesSignedIn || !!cfg.hermesKey,
      status: login.hermes ? t('Settings.signing_in') : cfg.hermesSignedIn ? t('Settings.signed_in') : cfg.hermesKey ?? statusLabel(providerStatus('hermes')),
      body: (
        <>
          <p className="small dim">{t(HERMES_NOTE)}</p>
          {cfg.hermesSignedIn || cfg.hermesKey ? (
            <>
              {cfg.hermesSignedIn
                ? <SettingRow title={t('Settings.nous_account')} sub={t('Settings.signed_in')}><button type="button" className="button" onClick={() => act('signOutOf', { which: 'hermes', uninstall: false })}>{t('Settings.sign_out')}</button></SettingRow>
                : <div className="field-420"><SignInEntry which="hermes" /></div>}
              {cfg.hermesKey
                ? keyRow(t('Settings.nous_key'), cfg.hermesSignedIn ? t('Settings.used_when_signed_out', { key: cfg.hermesKey }) : cfg.hermesKey, () => act('saveHermesKey', { key: null }))
                : !login.hermes && <div className="field-420"><HermesKeyEntry /></div>}
            </>
          ) : <div className="field-420"><HermesEntry /></div>}
          <Link href={plans.hermes} className="small">{t('Settings.open_nous_portal')}</Link>
        </>
      ),
    },
    {
      id: 'local', name: t('Settings.local_models'), linked: cfg.local.models.length > 0,
      status: localStatus(cfg.local, local),
      body: <LocalSetup mode="settings" />,
    },
    own('devin', 'Devin', t(DEVIN_NOTE), cfg.devin, t('Settings.see_devin_plans')),
    own('kiro', 'Kiro', t(KIRO_NOTE), cfg.kiro, t('Settings.see_kiro_plans')),
    own('antigravity', 'Antigravity', t(ANTIGRAVITY_NOTE), cfg.antigravity, t('Settings.open_antigravity')),
    own('vibe', 'Mistral Vibe', t(VIBE_NOTE), cfg.vibe, t('Settings.open_mistral_console')),
    own('codebuddy', 'CodeBuddy', t(CODEBUDDY_NOTE), cfg.codebuddy, t('Settings.see_codebuddy_plans')),
    own('minimax', 'MiniMax Code', t(MINIMAX_NOTE), cfg.minimax, t('Settings.see_minimax_plans')),
    own('muse', 'Muse Code', t(MUSE_NOTE), cfg.muse, t('Settings.see_muse_plans')),
    {
      id: 'freebuff', name: 'Freebuff', linked: false, status: statusLabel(providerStatus('freebuff')),
      body: (
        <>
          <p className="small dim">{t(FREEBUFF_NOTE)}</p>
          <SettingRow title={t('Accounts.use_via_cli')} sub={t('Accounts.use_via_cli_sub', { name: 'Freebuff' })}>
            <button type="button" className="button" onClick={() => { ui.set({ settings: null }); openCli('freebuff'); }}>{t('Accounts.open_cli')}</button>
          </SettingRow>
          <HideFreebuffAds />
          <FreebuffUiRow />
        </>
      ),
    },
    ...additionalProviders.map((a): ProviderEntry => {
      const l = cfg.additional.find((x) => x.id === a.id);
      if (a.custom) {
        return { id: a.id, name: a.name, linked: true, status: a.note, body: <CustomProviderDetails p={a.custom} masked={l?.masked ?? null} /> };
      }
      return {
        id: a.id, name: a.name, linked: !!l, status: l ? l.masked ?? t('Settings.free_no_key') : statusLabel(providerStatus(a.id)),
        body: (
          <>
            <p className="small dim">{a.note}</p>
            {l ? (
              <>
                {keyRow(l.masked ? t('Settings.provider_key', { name: a.name }) : t('Settings.free_no_key'), l.masked ?? t('Settings.add_key_higher_limits'), () => act('unlinkAdditional', { id: a.id }))}
                {/* Linked without a key, so one is only for higher limits. */}
                {!l.masked && <div className="field-420"><KeyNote id={a.id} /></div>}
                {!l.masked && <div className="field-420"><AdditionalKey id={a.id} /></div>}
              </>
            ) : a.needsKey
              ? <div className="field-420"><AdditionalKey id={a.id} /></div>
              : <div className="field-420"><button type="button" className="button wide" onClick={() => act('linkAdditional', { id: a.id, key: null })}>{t('Settings.use_for_free', { name: a.name })}</button></div>}
          </>
        ),
      };
    }),
    {
      // Its free models need nothing, so it's always linked; a key only adds the paid ones.
      id: 'kilo', name: 'Kilo Code', linked: true, status: cfg.kiloKey ? t('Settings.kilo_key_status', { key: cfg.kiloKey }) : t('Settings.kilo_free_status'),
      body: (
        <>
          <p className="small dim">{t('Settings.kilo_sub', { warning: kiloWarning })}</p>
          {cfg.kiloKey ? keyRow(t('Settings.kilo_key'), cfg.kiloKey, () => act('removeKiloKey')) : (
            <div className="field-420 stack">
              <p className="small dim">{t('Settings.kilo_optional')}</p>
              <KeyField hint={t('Settings.kilo_api_key')} button={t('Settings.save_kilo_key')} onSave={(key) => act('saveKilo', { enabled: true, key })} />
            </div>
          )}
          <div><button type="button" className="button" onClick={() => act('checkKilo')}>{t('Settings.test_connection')}</button></div>
          {login.kiloCheck && <div className={`small ${login.kiloCheck.ok ? 'muted' : 'red'}`}>{login.kiloCheck.message}</div>}
        </>
      ),
    },
  ];
  const list = (ps: ProviderEntry[]) => <div className="provider-list">{ps.map((p) => <ProviderRow key={p.id} p={p} open={open === p.id} onToggle={() => setOpen(open === p.id ? null : p.id)} />)}</div>;
  const rest = [
    ...all.filter((p) => !p.linked),
    { id: CUSTOM_NEW, name: t('Settings.your_own_provider'), linked: false, status: '', body: <><p className="small dim">{t(CUSTOM_NOTE)}</p><div className="field-420"><CustomProviderForm onDone={() => setOpen(null)} /></div></> },
  ];
  return (
    <>
      <Heading title={t('Settings.tab_providers')} sub={t('Settings.providers_sub')} />
      <SectionLabel>{t('Settings.linked')}</SectionLabel>
      {list(all.filter((p) => p.linked))}
      {rest.length > 0 && <><SectionLabel>{t('Settings.not_linked')}</SectionLabel>{list(rest)}</>}
      <Chatbots />
    </>
  );
}

// ---------- skills ----------

type Listing = { key: string; name: string; source: string; id: string; installs: number; url: string };

function Skills() {
  const skills = useView('skills');
  const [message, setMessage] = useState<[boolean, string] | null>(null);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<Listing[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [installing, setInstalling] = useState<string | null>(null);
  const { t } = useTranslation();
  const search = () => {
    setSearching(true);
    invoke<Listing[]>('skill_search', { query }).then((r) => { setResults(r); setMessage(null); }, (e) => setMessage([false, String(e)])).finally(() => setSearching(false));
  };
  useEffect(search, []); // eslint-disable-line
  const upload = (folder: boolean) => invoke<string[] | null>('skill_upload', { folder }).then((names) => {
    if (names) setMessage([true, t('Settings.skill_added', {
      names: names.map((n) => `@${n}`).join(` ${t('Settings.or')} `),
      which: names.length === 1 ? t('Settings.word_it') : t('Settings.word_one'),
    })]);
  }, (e) => setMessage([false, String(e)]));
  return (
    <>
      <Heading title={t('Settings.tab_skills')} sub={t('Settings.skills_sub')} />
      <div className="row">
        <button type="button" className="button primary" onClick={() => upload(true)}>{t('Settings.upload_folder')}</button>
        <button type="button" className="button" onClick={() => upload(false)}>{t('Settings.upload_file')}</button>
      </div>
      <Message m={message} />
      <SectionLabel>{t('Settings.installed')}</SectionLabel>
      {skills.length === 0 && <p className="small dim">{t('Settings.skills_none')}</p>}
      {skills.map((s) => (
        <SettingRow key={s.name} title={`@${s.name}`} sub={s.about || (s.source ? t('Settings.skill_from', { source: s.source }) : t('Settings.no_description'))}>
          <button type="button" className="button" onClick={() => invoke('reveal', { path: `${s.dir}\\SKILL.md` })}>{t('Settings.show_files')}</button>
          <button type="button" className="button ghost" onClick={() => invoke('skill_remove', { name: s.name }).then(() => setMessage(null), (e) => setMessage([false, String(e)]))}>{t('Settings.remove')}</button>
        </SettingRow>
      ))}
      <SectionLabel>{t('Settings.directory')}</SectionLabel>
      <p className="small dim">{t('Settings.skills_from')} <Link href="https://skills.sh">skills.sh</Link>. {t('Settings.skills_read_first')}</p>
      <div className="row">
        <input className="input field-280" placeholder={t('Settings.search_skills')} value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && search()} />
        <button type="button" className="button" disabled={searching} onClick={search}>{t('Settings.search')}</button>
        {searching && <Spinner />}
      </div>
      {results?.length === 0 && !searching && !message && <p className="small dim">{t('Settings.nothing_matches')}</p>}
      {results?.map((l) => {
        const have = skills.some((s) => s.source === l.key);
        return (
          <SettingRow key={l.key} title={l.name} sub={t('Settings.installs', { source: l.source, n: l.installs })}>
            {installing === l.key ? <Spinner /> : (
              <button type="button" className="button" disabled={installing !== null} onClick={() => {
                setInstalling(l.key);
                setMessage(null);
                invoke<string>('skill_install', { source: l.source, id: l.id, name: l.name, installs: l.installs })
                  .then((name) => setMessage([true, t('Settings.skill_installed', { name })]), (e) => setMessage([false, String(e)]))
                  .finally(() => setInstalling(null));
              }}>{have ? t('Settings.update') : t('Settings.install')}</button>
            )}
            <Link href={l.url} className="small">{t('Settings.read_it')}</Link>
          </SettingRow>
        );
      })}
    </>
  );
}

// ---------- MCP ----------

type McpFormState = { editing: string | null; name: string; remote: boolean; command: string; args: string; env: string; url: string; headers: string };
const EMPTY_MCP: McpFormState = { editing: null, name: '', remote: false, command: '', args: '', env: '', url: '', headers: '' };

function McpStateLine(s: McpServer, t: ReturnType<typeof useTranslation>['t']): string {
  switch (s.state) {
    case 'off': return t('Settings.off');
    case 'approval': return t('Settings.mcp_approval');
    case 'connecting': return t('Settings.connecting');
    case 'ready': return t('Settings.mcp_connected', {
      signedIn: s.signedIn ? t('Settings.mcp_signed_in') : '',
      tools: s.tools.length === 1 ? t('Settings.mcp_tools_one', { n: 1 }) : t('Settings.mcp_tools_many', { n: s.tools.length }),
    });
    case 'signIn': return t('Settings.mcp_needs_sign_in');
    case 'signingIn': return t('Settings.mcp_waiting_sign_in');
    case 'failed': return t('Settings.mcp_failed', { error: s.error });
  }
}

/** One numbered step of a guided setup. */
function Step({ n, children }: { n: number; children: ReactNode }) {
  return <li className="mcp-app-step" value={n}>{children}</li>;
}

type AppId = McpIntegration['id'];
/** What Settings says about each app. `full`: its first button does everything Scout can, unlike only adding the server.
 *  `site`: where its icon comes from. `paid`: it only works on a paid plan of the app. */
const MCP_APPS: Record<AppId, { about: TranslationKey; site: string; missing?: TranslationKey; unsupported?: TranslationKey; autoNote?: TranslationKey; full: boolean; paid?: boolean }> = {
  roblox: { about: 'Settings.mcpi_roblox_about', site: 'https://create.roblox.com', missing: 'Settings.mcpi_roblox_missing', unsupported: 'Settings.mcpi_unsupported', full: false },
  blender: { about: 'Settings.mcpi_blender_about', site: 'https://www.blender.org', autoNote: 'Settings.mcpi_blender_auto_note', full: true },
  obsidian: { about: 'Settings.mcpi_obsidian_about', site: 'https://obsidian.md', missing: 'Settings.mcpi_obsidian_missing', autoNote: 'Settings.mcpi_obsidian_auto_note', full: true },
  meshy: { about: 'Settings.mcpi_meshy_about', site: 'https://www.meshy.ai', full: false },
  figma: { about: 'Settings.mcpi_figma_about', site: 'https://www.figma.com', missing: 'Settings.mcpi_figma_missing', unsupported: 'Settings.mcpi_figma_unsupported', full: false, paid: true },
  sfxmint: { about: 'Settings.mcpi_sfxmint_about', site: 'https://sfxmint.com', full: false },
  supabase: { about: 'Settings.mcpi_supabase_about', site: 'https://supabase.com', full: false },
};

/** The apps Scout sets up itself, as a grid of tiles: set up in a click, or step by step, then shown with their server's state. */
function McpApps({ servers }: { servers: McpServer[] }) {
  const { t } = useTranslation();
  const [apps, setApps] = useState<McpIntegration[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [steps, setSteps] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, { ok: boolean; text: string }>>({});
  const [query, setQuery] = useState('');
  const load = () => invoke<McpIntegration[]>('mcp_integrations').then(setApps, () => setApps([]));
  useEffect(() => { load(); }, []);
  const install = (id: string, full: boolean) => {
    setBusy(id);
    setNotes((n) => ({ ...n, [id]: { ok: true, text: '' } }));
    invoke<string>('mcp_integration_install', { id, full })
      .then((text) => setNotes((n) => ({ ...n, [id]: { ok: true, text } })), (e) => setNotes((n) => ({ ...n, [id]: { ok: false, text: String(e) } })))
      .finally(() => { setBusy(null); load(); });
  };
  const state = (a: McpIntegration): string => {
    const s = servers.find((x) => x.name === a.name);
    const app = MCP_APPS[a.id];
    if (a.setUp && s) return McpStateLine(s, t);
    if (!a.supported) return t(app.unsupported ?? 'Settings.mcpi_unsupported');
    if (a.found) return a.detail ? `${a.detail} · ${t('Settings.mcpi_ready')}` : t('Settings.mcpi_ready');
    return app.missing ? t(app.missing) : a.detail ?? '';
  };
  const scoutButton = (a: McpIntegration) => (
    <button type="button" className="button" disabled={busy !== null} onClick={() => install(a.id, false)}>
      {MCP_APPS[a.id].full ? t('Settings.mcpi_setup_scout') : t('Settings.mcpi_add')}
    </button>
  );
  const addStep = (a: McpIntegration, n: number) => <Step n={n}><span>{t('Settings.mcpi_add_step', { name: a.name })}</span> {scoutButton(a)}</Step>;
  const guide = (a: McpIntegration): ReactNode => {
    switch (a.id) {
      case 'roblox': return (
        <>
          <Step n={1}>{t('Settings.mcpi_roblox_step1')}</Step>
          <Step n={2}>{t('Settings.mcpi_roblox_step2')}</Step>
          <Step n={3}><span>{t('Settings.mcpi_roblox_step3')}</span> {scoutButton(a)}</Step>
          <Step n={4}>{t('Settings.mcpi_roblox_step4')}</Step>
        </>
      );
      case 'blender': return (
        <>
          <Step n={1}>{t('Settings.mcpi_blender_step1')}</Step>
          <Step n={2}>{t('Settings.mcpi_blender_step2')}</Step>
          <Step n={3}>{t('Settings.mcpi_blender_step3')} <code>https://lab.blender.org/</code></Step>
          <Step n={4}><span>{t('Settings.mcpi_blender_step4')}</span> {scoutButton(a)}</Step>
          <Step n={5}>{t('Settings.mcpi_blender_step5')}</Step>
        </>
      );
      case 'obsidian': return (
        <>
          <Step n={1}>{t('Settings.mcpi_obsidian_step1')}</Step>
          {addStep(a, 2)}
          <Step n={3}>{t('Settings.mcpi_obsidian_step3')}</Step>
        </>
      );
      case 'meshy': return (
        <>
          <Step n={1}>{t('Settings.mcpi_meshy_step1')}</Step>
          {addStep(a, 2)}
          <Step n={3}>{t('Settings.mcpi_meshy_step3')}</Step>
        </>
      );
      case 'figma': return (
        <>
          <Step n={1}>{t('Settings.mcpi_figma_step1')}</Step>
          <Step n={2}>{t('Settings.mcpi_figma_step2')}</Step>
          {addStep(a, 3)}
          <Step n={4}>{t('Settings.mcpi_figma_step4')}</Step>
        </>
      );
      case 'sfxmint': return (
        <>
          {addStep(a, 1)}
          <Step n={2}>{t('Settings.mcpi_sfxmint_step2')}</Step>
        </>
      );
      case 'supabase': return (
        <>
          <Step n={1}>{t('Settings.mcpi_supabase_step1')}</Step>
          {addStep(a, 2)}
          <Step n={3}>{t('Settings.mcpi_supabase_step3')}</Step>
          <Step n={4}>{t('Settings.mcpi_supabase_step4')} <code>?project_ref=&lt;id&gt;&amp;read_only=true</code></Step>
        </>
      );
    }
  };
  const q = query.trim().toLowerCase();
  const visible = (apps ?? []).filter((a) => {
    if (!q) return true;
    const app = MCP_APPS[a.id];
    if (!app) return true;
    return a.id.toLowerCase().includes(q) || a.name.toLowerCase().includes(q) || t(app.about).toLowerCase().includes(q);
  });
  return (
    <div className="stack">
      <Part title={t('Settings.mcpi_title')} sub={t('Settings.mcpi_sub')} />
      {!apps && <p className="small dim">{t('Settings.mcpi_checking')}</p>}
      {apps && apps.length > 0 && (
        <label className="mcp-search">
          <Icon name="search" size={14} />
          <input type="search" placeholder={t('Settings.mcpi_search_placeholder')} aria-label={t('Settings.mcpi_search_label')} spellCheck={false} value={query} onChange={(e) => setQuery(e.target.value)} />
        </label>
      )}
      {apps && visible.length === 0 && <p className="small dim">{t('Settings.mcpi_no_match')}</p>}
      <div className="mcp-grid">
        {visible.map((a) => {
          const note = notes[a.id];
          const app = MCP_APPS[a.id];
          const server = a.setUp ? servers.find((x) => x.name === a.name) : undefined;
          const name = a.name.replace('_', ' ');
          const open = steps === a.id;
          return (
            <section key={a.id} className={`mcp-tile${open ? ' open' : ''}`} aria-label={name}>
              <div className="mcp-tile-head">
                <AppIcon id={a.id} name={name} site={app.site} size={36} />
                <div className="grow min0">
                  <div className="setting-title">{name}{app.paid && <> <span className="badge paid">{t('Accounts.status_paid')}</span></>}</div>
                  <div className={`tiny ${server?.state === 'ready' ? 'green' : server?.state === 'failed' ? 'red' : 'dim'}`}>{busy === a.id ? t('Settings.mcpi_working') : state(a)}</div>
                </div>
              </div>
              <p className="small dim mcp-tile-about">{t(app.about)}</p>
              {app.autoNote && !a.setUp && <div className="tiny dim">{t(app.autoNote)}</div>}
              {note?.text && <div className={`small ${note.ok ? '' : 'red'}`}>{note.text}</div>}
              {open && <ol className="mcp-app-steps small">{guide(a)}</ol>}
              <div className="row mcp-tile-actions">
                {server?.state === 'signIn' && <button type="button" className="button primary" onClick={() => act('mcpSignIn', { name: a.name })}>{t('Settings.sign_in')}</button>}
                <button type="button" className={`button ${a.setUp ? '' : 'primary'}`} disabled={!a.supported || busy !== null} onClick={() => install(a.id, true)}>
                  {a.setUp ? t('Settings.mcpi_redo') : app.full || a.id === 'roblox' ? t('Settings.mcpi_auto') : t('Settings.mcpi_add')}
                </button>
                <button type="button" className="button ghost" disabled={!a.supported} aria-expanded={open} onClick={() => setSteps(open ? null : a.id)}>
                  {open ? t('Settings.mcpi_hide_steps') : t('Settings.mcpi_guided')}
                </button>
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}

function Mcp() {
  const { error, servers } = useView('mcp');
  const [form, setForm] = useState<McpFormState | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const { t } = useTranslation();
  const custom = useRef<HTMLElement>(null);
  const open = (f: McpFormState) => {
    setFormError(null);
    setForm(f);
    requestAnimationFrame(() => custom.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
  };
  const field = (label: string, key: keyof McpFormState, hint: string, rows = 1) => (
    <label className="stack">
      <span className="small muted">{label}</span>
      <textarea className="input" rows={rows} placeholder={hint} value={String(form![key] ?? '')} onChange={(e) => setForm({ ...form!, [key]: e.target.value })} />
    </label>
  );
  return (
    <>
      <Heading title={t('Settings.tab_mcp')} sub={t('Settings.mcp_sub')} />
      <section ref={custom} className="card-note mcp-custom" aria-label={t('Settings.mcp_custom_title')}>
        <div className="mcp-tile-head">
          <AppIcon id="custom" name="" site={null} size={36} />
          <div className="grow min0">
            <div className="setting-title">{form?.editing ? t('Settings.change_server') : t('Settings.mcp_custom_title')}</div>
            <div className="small dim">{form?.editing ?? t('Settings.mcp_custom_sub')}</div>
          </div>
          {!form && <button type="button" className="button primary" onClick={() => open(EMPTY_MCP)}>{t('Settings.add_server')}</button>}
        </div>
        {form && (
          <div className="stack">
            {field(t('Settings.name'), 'name', 'github')}
            <div className="row">
              <button type="button" className={`button ${form.remote ? 'ghost' : ''}`} aria-pressed={!form.remote} onClick={() => setForm({ ...form, remote: false })}>{t('Settings.runs_on_computer')}</button>
              <button type="button" className={`button ${form.remote ? '' : 'ghost'}`} aria-pressed={form.remote} onClick={() => setForm({ ...form, remote: true })}>{t('Settings.remote_url')}</button>
            </div>
            {form.remote ? (
              <>
                {field(t('Settings.url_streamable'), 'url', 'https://example.com/mcp')}
                {field(t('Settings.mcp_headers'), 'headers', 'Authorization: Bearer <token>', 2)}
              </>
            ) : (
              <>
                {field(t('Settings.command'), 'command', 'npx')}
                {field(t('Settings.arguments'), 'args', '-y @modelcontextprotocol/server-everything')}
                {field(t('Settings.env_vars'), 'env', 'API_KEY=...', 2)}
              </>
            )}
            <div className="row">
              <button type="button" className="button primary" onClick={() => invoke('mcp_save', { form }).then(() => setForm(null), (e) => setFormError(String(e)))}>{t('Settings.save_connect')}</button>
              <button type="button" className="button ghost" onClick={() => setForm(null)}>{t('Settings.cancel')}</button>
            </div>
            {formError && <ErrorText text={formError} />}
          </div>
        )}
      </section>
      <McpApps servers={servers} />
      <Part title={t('Settings.mcpi_other')} sub="" icon="terminal" />
      {error && <ErrorText text={error} />}
      {servers.length === 0 && <p className="small dim">{t('Settings.none_yet')}</p>}
      {servers.map((s) => (
        <div key={s.name} className="stack">
          <SettingRow title={s.name} sub={`${s.summary}\n${McpStateLine(s, t)}`}>
            {s.state === 'approval' && <button type="button" className="button primary" onClick={() => act('mcpAllow', { name: s.name })}>{t('Settings.allow')}</button>}
            {s.state === 'signIn' && <button type="button" className="button primary" onClick={() => act('mcpSignIn', { name: s.name })}>{t('Settings.sign_in')}</button>}
            {s.state === 'signingIn' && <button type="button" className="button" onClick={() => act('mcpCancelSignIn')}>{t('Settings.cancel_sign_in')}</button>}
            {s.state === 'failed' && s.form.remote && !/^authorization\s*:/im.test(s.form.headers) && <button type="button" className="button" onClick={() => act('mcpSignIn', { name: s.name })}>{t('Settings.sign_in')}</button>}
            {s.signedIn && s.state !== 'signingIn' && <button type="button" className="button ghost" onClick={() => act('mcpSignOut', { name: s.name })}>{t('Settings.sign_out')}</button>}
            <button type="button" className="button" onClick={() => open({ ...s.form, editing: s.name, name: s.name })}>{t('Settings.edit')}</button>
            <button type="button" className="button ghost" onClick={() => act('mcpRemove', { name: s.name })}>{t('Settings.remove')}</button>
            <Toggle label={t('Settings.turn_server_on_off', { name: s.name })} on={!s.disabled} onChange={(on) => act('mcpSetEnabled', { name: s.name, on })} />
          </SettingRow>
          {s.tools.length > 0 && <div className="tiny dim">{s.tools.join(', ')}</div>}
        </div>
      ))}
      <div className="row save-row">
        <button type="button" className="button" onClick={() => act('mcpReconnect')}>{t('Settings.reconnect_all')}</button>
        <button type="button" className="button" onClick={() => invoke('mcp_show_file')}>{t('Settings.show_mcp_json')}</button>
      </div>
      <p className="small dim">{t('Settings.mcp_json_note')}</p>
    </>
  );
}

// ---------- chatbots (a part of the Providers page) ----------

function Chatbots() {
  const link = useView('link');
  const cfg = useView('cfg');
  const { modes, exe } = useCore((s) => s.statics);
  const [mode, setMode] = useState(link.mode ?? 'default');
  const { t } = useTranslation();
  const canLink = cfg.hasKey && !!link.cwd;
  const status = link.status || (!cfg.hasKey ? t('Settings.chatbot_sign_in_first') : t('Settings.off_dot'));
  const address = `${cfg.baseUrl}/mcp`;
  const snippet = JSON.stringify({ mcpServers: { scout: { command: exe, args: ['mcp', '--cwd', link.cwd] } } }, null, 2);
  return (
    <div id="settings-chatbots" className="stack">
      <Part icon="chat" title={t('Settings.tab_chatbots')} sub={t('Settings.chatbots_sub')} />
      <SectionLabel>{t('Settings.web_chatbots')}</SectionLabel>
      <SettingRow title={t('Settings.folder')} sub={link.cwd || t('Settings.open_project_first')} />
      <SettingRow title={t('Settings.what_it_may_do')} sub={t('Settings.what_it_may_do_sub')}>
        <Select className="input select" disabled={link.on} value={mode} onChange={(e) => setMode(e.target.value)}>
          {modes.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
        </Select>
      </SettingRow>
      <SettingRow title={t('Settings.link')} sub={status}><button type="button" className="button" disabled={!link.on && !canLink} onClick={() => act('toggleLink', { mode })}>{link.on ? t('Settings.turn_off') : t('Settings.turn_on')}</button></SettingRow>
      {mode === 'yolo' && <p className="small red">{t('Settings.yolo_warning')}</p>}
      <SettingRow title={t('Settings.connector_address')} sub={address}><CopyButton text={address} /></SettingRow>
      <p className="small dim">{t('Settings.connector_note')}</p>
      <ClaudeSetup address={address} disabled={!cfg.hasKey} />
      <ClaudeSetup address={address} disabled={!cfg.hasKey} bot="gemini" />
      {link.log.length > 0 && (
        <div className="stack">
          <div className="small dim">{t('Settings.latest_calls')}</div>
          {[...link.log].reverse().map((c, i) => <div key={i} className="mono small code-text ellipsis">{`${c.tool} ${c.label}`.split('\n')[0].slice(0, 100)}</div>)}
        </div>
      )}
      <SectionLabel>{t('Settings.desktop_chatbots')}</SectionLabel>
      <p className="small dim">{t('Settings.desktop_chatbots_sub')}</p>
      <CodeBlock code={snippet} />
    </div>
  );
}

function ScoutMote() {
  const sm = useView('scoutMote');
  const cfg = useView('cfg');
  const { t } = useTranslation();
  const status = !cfg.hasKey ? t('Settings.scoutmote_sign_in_first') : sm.status || (sm.on ? t('Settings.connecting') : t('Settings.off_dot'));
  return (
    <>
      <Part title="ScoutMote" sub={t('Settings.scoutmote_sub')} />
      <SettingRow title={t('Settings.control_pc_web')} sub={status}>
        <Toggle label={t('Settings.control_pc_web')} on={sm.on} onChange={(on) => act('setScoutMote', { on })} />
      </SettingRow>
      <SettingRow title={t('Settings.shows_up_as')} sub={sm.name} />
      <p className="small dim">{t('Settings.scoutmote_note')}</p>
    </>
  );
}

// ---------- updates ----------

function Privacy() {
  const { usageAnalytics } = useView('cfg');
  const { t } = useTranslation();
  return (
    <>
      <Part title={t('Settings.privacy')} sub={t('Settings.privacy_sub')} />
      <SettingRow
        title={t('Settings.send_analytics')}
        sub={t('Settings.send_analytics_sub')}
      >
        <Toggle label={t('Settings.send_analytics')} on={usageAnalytics} onChange={(on) => act('setAnalytics', { on })} />
      </SettingRow>
    </>
  );
}

function Updates() {
  const { enabled, version, commit, status } = useView('updater');
  const { autoUpdate } = useView('cfg');
  const { anyRunning } = useView('run');
  const dirty = useUi((u) => u.editorDirty);
  const { t } = useTranslation();
  // The commit it was built from, so this copy can be checked against the source.
  const built = commit && commit !== 'unknown' ? ` ${commit.endsWith('-dirty') ? t('Settings.build_dirty', { sha: commit.slice(0, 7) }) : t('Settings.build_commit', { sha: commit.slice(0, 7) })}` : '';
  const title = t('Settings.app_version', { version, built });
  if (!enabled) return (
    <>
      <Heading title={t('Settings.tab_updates')} sub={t('Settings.updates_sub')} />
      <SettingRow title={title} sub={t('Settings.dev_build_no_update')} />
    </>
  );
  const blocker = restartBlocker(anyRunning, dirty);
  let line = '';
  let notes: { summary: string; changelog: string } | null = null;
  switch (status.state) {
    case 'idle': line = t('Settings.not_checked'); break;
    case 'checking': line = t('Settings.checking'); break;
    case 'upToDate': line = t('Settings.latest_version'); break;
    case 'available': line = t('Settings.version_available', { version: status.version }); notes = status; break;
    case 'downloading': line = t('Settings.downloading_version', { version: status.version, percent: Math.floor((status.got * 100) / Math.max(1, status.total)) }); break;
    case 'ready': line = t('Settings.version_ready', { version: status.version }); notes = status; break;
    case 'failed': line = status.error; break;
  }
  return (
    <>
      <Heading title={t('Settings.tab_updates')} sub={t('Settings.updates_sub')} />
      <SettingRow title={title} sub={line}>
        {status.state === 'ready' && <button type="button" className="button primary" disabled={!!blocker} title={blocker ?? undefined} onClick={() => invoke('restart_to_update')}>{t('Settings.restart_to_update')}</button>}
        {status.state === 'available' && <button type="button" className="button primary" onClick={() => act('downloadUpdate')}>{t('Settings.download')}</button>}
        {(status.state === 'checking' || status.state === 'downloading') && <Spinner size={16} />}
        {(status.state === 'idle' || status.state === 'upToDate' || status.state === 'failed') && <button type="button" className="button" onClick={() => act('checkUpdates')}>{t('Settings.check_now')}</button>}
      </SettingRow>
      <SettingRow title={t('Settings.download_auto')} sub={t('Settings.download_auto_sub')}><Toggle label={t('Settings.download_auto')} on={autoUpdate} onChange={(on) => act('setAutoUpdate', { on })} /></SettingRow>
      {notes?.summary.trim() && (
        <div className="stack">
          <SectionLabel>{t('Settings.update_summary')}</SectionLabel>
          <div className="strong">{notes.summary}</div>
        </div>
      )}
      {notes?.changelog.trim() && (
        <div className="stack">
          <SectionLabel>{t('Settings.changelog')}</SectionLabel>
          <div className="muted pre-wrap">{notes.changelog}</div>
        </div>
      )}
    </>
  );
}

type LogEntry = { name: string; modified: number; bytes: number; current: boolean; closed: boolean };

function sizeLabel(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** One session's log: copy it, or save it as a file. */
function LogRow({ entry, n }: { entry: LogEntry; n: number }) {
  const [copied, setCopied] = useState<'idle' | 'busy' | 'done'>('idle');
  const [error, setError] = useState('');
  const { t } = useTranslation();
  const when = new Date(entry.modified).toLocaleString();
  const title = entry.current ? t('Settings.this_session') : n === 1 ? t('Settings.last_session') : t('Settings.sessions_ago', { n });
  const state = entry.current
    ? t('Settings.running_now', { size: sizeLabel(entry.bytes) })
    : t('Settings.session_state', {
      state: entry.closed ? t('Settings.closed_normally') : t('Settings.not_closed_normally'),
      when,
      size: sizeLabel(entry.bytes),
    });
  const copy = async () => {
    setCopied('busy');
    setError('');
    try {
      await navigator.clipboard.writeText(await invoke<string>('logs_read', { name: entry.name }));
      setCopied('done');
      setTimeout(() => setCopied('idle'), 1500);
    } catch (e) {
      setError(String(e));
      setCopied('idle');
    }
  };
  const save = () => { setError(''); invoke('logs_save', { name: entry.name }).catch((e) => setError(String(e))); };
  return (
    <SettingRow title={title} sub={<>{state}{error && <><br /><span className="red">{error}</span></>}</>}>
      <button type="button" className="button" onClick={copy} disabled={copied === 'busy'}><Icon name="copy" />{copied === 'done' ? t('Settings.copied') : t('Settings.copy')}</button>
      <button type="button" className="button" onClick={save}><Icon name="download" />{t('Settings.save_file')}</button>
    </SettingRow>
  );
}

function Logs() {
  const [logs, setLogs] = useState<LogEntry[] | null>(null);
  const { t } = useTranslation();
  const load = () => { invoke<LogEntry[]>('logs_list').then(setLogs, () => setLogs([])); };
  useEffect(load, []);
  const crashed = logs?.some((l) => !l.current && !l.closed);
  return (
    <>
      <Heading title={t('Settings.tab_logs')} sub={t('Settings.logs_sub')} />
      {crashed && <p className="small">{t('Settings.crashed_note')}</p>}
      {logs === null && <Spinner size={16} />}
      {logs?.length === 0 && <p className="small dim">{t('Settings.no_logs')}</p>}
      {logs?.map((l, i) => <LogRow key={l.name} entry={l} n={logs[0]?.current ? i : i + 1} />)}
      <div className="row">
        <button type="button" className="button ghost" onClick={load}><Icon name="refresh" />{t('Settings.refresh')}</button>
        <button type="button" className="button ghost" onClick={() => invoke('logs_open_folder')}><Icon name="folderOpen" />{t('Settings.show_in_folder')}</button>
      </div>
    </>
  );
}

function Preferences() {
  const { t } = useTranslation();
  return (
    <>
      <Heading title={t('Settings.tab_preferences')} sub={t('Settings.preferences_sub')} />
      <ReplyLanguage />
      <Notifications />
      <Discord />
      <ExplorePage />
      <ScoutMote />
      <Privacy />
    </>
  );
}

const GROUPS = ['General', 'Models', 'Tools', 'Scout'];

/** Settings: a popup in the middle of the window, with its sections grouped down the left and the open one on the right. */
export function Settings() {
  const tab = useUi((u) => u.settings);
  const [search, setSearch] = useState('');
  const { t } = useTranslation();
  const close = () => { ui.set({ settings: null }); setSearch(''); };
  useEffect(() => {
    if (!tab) return;
    const key = (e: KeyboardEvent) => {
      // A dialog opened from here closes first (this popup's own backdrop doesn't count).
      if (e.key !== 'Escape' || e.defaultPrevented || document.querySelector('.modal-back:not(.settings-backdrop)')) return;
      e.preventDefault();
      close();
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [!!tab]); // eslint-disable-line
  if (!tab) return null;
  const groupLabel = (g: string) => (g === 'General' ? t('Settings.group_general') : g === 'Models' ? t('Settings.group_models') : g === 'Tools' ? t('Settings.group_tools') : g);
  const q = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
  // Every word typed has to appear in the section's title or keywords, in any order.
  const shown = TABS.filter((x) => q.every((w) => `${t(x.title).toLowerCase()} ${x.keywords}`.includes(w)));
  const current = TABS.find((x) => x.id === tab);
  return (
    <div className="modal-back settings-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) close(); }}>
    <div className="modal settings settings-modal" role="dialog" aria-modal aria-label={t('Settings.title')}>
      <header className="settings-bar">
        <b className="chat-title">{current ? t('Settings.header_with', { name: t(current.title) }) : t('Settings.title')}</b>
        <span className="grow" />
        <button type="button" className="settings-close" onClick={close} title={t('Settings.close_esc')} aria-label={t('Settings.close_settings')}><Icon name="close" size={14} /></button>
      </header>
      <div className="settings-body">
        <nav className="settings-nav">
          <div className="side-search"><Icon name="search" /><input placeholder={t('Settings.search_settings')} value={search} onChange={(e) => setSearch(e.target.value)} /></div>
          {GROUPS.map((g) => {
            const tabs = shown.filter((x) => x.group === g);
            if (!tabs.length) return null;
            return (
              <div key={g} className="settings-group">
                <SectionLabel>{groupLabel(g)}</SectionLabel>
                {tabs.map((x) => (
                  <button key={x.id} type="button" className={`settings-link ${x.id === tab ? 'selected' : ''}`} onClick={() => ui.set({ settings: x.id })}>
                    <Icon name={x.icon} />{t(x.title)}
                  </button>
                ))}
              </div>
            );
          })}
          {shown.length === 0 && <div className="small dim">{t('Settings.nothing_matches')}</div>}
        </nav>
        <div className="settings-scroll">
          <div className="settings-page" key={tab}>
            <ErrorBoundary what={current ? t('Settings.page_error', { name: t(current.title) }) : t('Settings.this_page')}>
            {tab === 'appearance' && <Appearance />}
            {tab === 'preferences' && <Preferences />}
            {tab === 'agents' && <AgentsPage />}
            {tab === 'providers' && <Providers />}
            {tab === 'router' && <AgentRouterPage />}
            {tab === 'skills' && <Skills />}
            {tab === 'mcp' && <Mcp />}
            {tab === 'account' && <Account />}
            {tab === 'updates' && <Updates />}
            {tab === 'logs' && <Logs />}
            </ErrorBoundary>
          </div>
        </div>
      </div>
    </div>
    </div>
  );
}
