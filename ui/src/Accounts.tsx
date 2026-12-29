// The sign-in pieces, which the first-run screen, the model menu and Settings all share.
import { useEffect, useRef, useState } from 'react';
import { act, invoke, openExternal, type AdditionalProvider, type CustomProvider } from './api';
import { t, useTranslation, type TranslationKey } from './i18n';
import { ErrorText } from './Offline';
import { core, useView } from './store';
import { CopyButton, Icon, IconButton, Link, Select, Spinner } from './widgets';
import scoutClassic from '../../assets/icon.png';

// The notes are keys: render them with t(), at render time (they're translated in the current language).
export const COPILOT_NOTE: TranslationKey = 'Accounts.copilot_note';
export const KIRO_NOTE: TranslationKey = 'Accounts.kiro_note';
export const ANTIGRAVITY_NOTE: TranslationKey = 'Accounts.antigravity_note';
export const VIBE_NOTE: TranslationKey = 'Accounts.vibe_note';
export const CODEBUDDY_NOTE: TranslationKey = 'Accounts.codebuddy_note';
export const MINIMAX_NOTE: TranslationKey = 'Accounts.minimax_note';
export const MUSE_NOTE: TranslationKey = 'Accounts.muse_note';
export const FREEBUFF_NOTE: TranslationKey = 'Accounts.freebuff_note';
export const CLAUDE_NOTE: TranslationKey = 'Accounts.claude_note';
export const CODEX_NOTE: TranslationKey = 'Accounts.codex_note';
export const OPENCODE_WARNING: TranslationKey = 'Accounts.opencode_warning';
export const OPENCODE_NOTE: TranslationKey = 'Accounts.opencode_note';
export const GROK_NOTE: TranslationKey = 'Accounts.grok_note';
export const HERMES_WARNING: TranslationKey = 'Accounts.hermes_warning';
export const HERMES_NOTE: TranslationKey = 'Accounts.hermes_note';
export const DEVIN_NOTE: TranslationKey = 'Accounts.devin_note';

/** A password field and a button under it. */
export function KeyField({ hint, button, onSave }: { hint: string; button: string; onSave: (key: string) => void }) {
  const [key, setKey] = useState('');
  const save = () => {
    if (key.trim()) {
      onSave(key.trim());
      setKey('');
    }
  };
  return (
    <div className="stack">
      <input className="input" type="password" placeholder={hint} value={key} onChange={(e) => setKey(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && save()} />
      <button type="button" className="button wide" disabled={!key.trim()} onClick={save}>{button}</button>
    </div>
  );
}

/** `compact` is for an optional sign-in, when the provider already works without one. */
export function BrowserEntry({ compact = false }: { compact?: boolean }) {
  const { t } = useTranslation();
  const login = useView('login');
  return (
    <div className="stack">
      <button type="button" className={compact ? 'button compact' : 'button primary wide tall'} disabled={login.busy} onClick={() => act('browserLogin')}>{t('Accounts.sign_in_browser')}</button>
      {login.busy && <div className="row"><Spinner /><span className="muted small">{t('Accounts.waiting_browser')}</span></div>}
      {login.busy && <BrowserHelp url={login.url} />}
      {login.error && <div className="red small">{login.error}</div>}
    </div>
  );
}

/** For a sign-in whose browser window may not have opened: the page to open or copy, or, when the CLI never said which
 * page it opened, where to look. The hint without a page waits a few seconds, since the browser is usually just slow. */
function BrowserHelp({ url }: { url?: string | null }) {
  const { t } = useTranslation();
  const [late, setLate] = useState(false);
  useEffect(() => {
    const id = setTimeout(() => setLate(true), 8000);
    return () => clearTimeout(id);
  }, []);
  if (!url) return late ? <div className="small dim">{t('Accounts.no_browser_hint')}</div> : null;
  return (
    <div className="stack">
      <div className="small dim">{t('Accounts.no_browser_link')}</div>
      <div className="row wrap">
        <button type="button" className="button primary compact" onClick={() => openExternal(url)}>{t('Accounts.open_sign_in_page')}</button>
        <CopyButton text={url} label={t('Accounts.copy_link')} className="compact" />
      </div>
    </div>
  );
}

export const GUEST_NOTE: TranslationKey = 'Accounts.guest_note';

/** Using ScoutCode's free models without an account. */
export function GuestEntry() {
  const { t } = useTranslation();
  return (
    <div className="stack">
      <button type="button" className="button wide" onClick={() => act('setGuest', { on: true })}>{t('Accounts.continue_without_account')}</button>
      <div className="tiny dim">{t(GUEST_NOTE)}</div>
    </div>
  );
}

export function NvidiaEntry() {
  const { t } = useTranslation();
  return (
    <div className="stack">
      <Link href="https://build.nvidia.com" className="small">{t('Accounts.make_key_nvidia')}</Link>
      <KeyField hint="nvapi-…" button={t('Accounts.save_nvidia_key')} onSave={(key) => act('saveNvidiaKey', { key })} />
    </div>
  );
}

/** Turning on OpenCode for its free models, or signing in for the rest. Either one downloads its CLI. */
export function OpencodeEntry() {
  const { t } = useTranslation();
  const login = useView('login');
  if (login.opencode) return <SignInEntry which="opencode" />;
  return (
    <div className="stack">
      <button type="button" className="button wide" onClick={() => act('setOpencode', { on: true, uninstall: false })}>{t('Accounts.use_opencode_free')}</button>
      <SignInEntry which="opencode" />
    </div>
  );
}

/** Signing in to Grok, or an API key instead. Either one downloads its CLI. */
export function GrokEntry() {
  const login = useView('login');
  if (login.grok) return <SignInEntry which="grok" />;
  return (
    <div className="stack">
      <SignInEntry which="grok" />
      <GrokKeyEntry />
    </div>
  );
}

export function GrokKeyEntry() {
  const { t } = useTranslation();
  return (
    <div className="stack">
      <div className="small dim">{t('Accounts.or_api_key')}</div>
      <Link href="https://console.x.ai" className="small">{t('Accounts.make_key_xai')}</Link>
      <KeyField hint="xai-…" button={t('Accounts.save_xai_key')} onSave={(key) => act('saveGrokKey', { key })} />
    </div>
  );
}

/** Signing in to Nous Portal, or an API key instead. */
export function HermesEntry() {
  const login = useView('login');
  if (login.hermes) return <SignInEntry which="hermes" />;
  return (
    <div className="stack">
      <SignInEntry which="hermes" />
      <HermesKeyEntry />
    </div>
  );
}

export function HermesKeyEntry() {
  const { t } = useTranslation();
  return (
    <div className="stack">
      <div className="small dim">{t('Accounts.or_api_key')}</div>
      <Link href="https://portal.nousresearch.com" className="small">{t('Accounts.make_key_nous')}</Link>
      <KeyField hint="sk-…" button={t('Accounts.save_nous_key')} onSave={(key) => act('saveHermesKey', { key })} />
    </div>
  );
}

const SIGN_INS: Record<SignInWhich, { name: string; button: TranslationKey }> = {
  copilot: { name: 'Copilot', button: 'Accounts.sign_in_github' },
  devin: { name: 'Devin', button: 'Accounts.sign_in_devin' },
  kiro: { name: 'Kiro', button: 'Accounts.sign_in_kiro' },
  antigravity: { name: 'Antigravity', button: 'Accounts.sign_in_google' },
  vibe: { name: 'Mistral Vibe', button: 'Accounts.sign_in_mistral' },
  codebuddy: { name: 'CodeBuddy', button: 'Accounts.sign_in_codebuddy' },
  minimax: { name: 'MiniMax Code', button: 'Accounts.sign_in_minimax' },
  muse: { name: 'Muse Code', button: 'Accounts.sign_in_muse' },
  codex: { name: 'Codex', button: 'Accounts.sign_in_chatgpt' },
  claude: { name: 'Claude Code', button: 'Accounts.sign_in_claude' },
  opencode: { name: 'OpenCode', button: 'Accounts.sign_in_opencode' },
  grok: { name: 'Grok Build', button: 'Accounts.sign_in_grok' },
  hermes: { name: 'Hermes', button: 'Accounts.sign_in_nous' },
};

export type SignInWhich = 'copilot' | 'devin' | 'kiro' | 'antigravity' | 'vibe' | 'codebuddy' | 'minimax' | 'muse' | 'codex' | 'claude' | 'opencode' | 'grok' | 'hermes';

export const isSignInWhich = (id: string): id is SignInWhich => id in SIGN_INS;
export const signInName = (which: SignInWhich) => SIGN_INS[which].name;

/** The sign-in button, or the code and the download's progress while it's going on. */
export function SignInEntry({ which, compact = false }: { which: SignInWhich; compact?: boolean }) {
  const { t } = useTranslation();
  const login = useView('login');
  const s = login[which];
  const error = login[`${which}Error`];
  const { name, button } = SIGN_INS[which];
  if (!s) {
    const found = login.found.includes(which);
    return (
      <div className="stack">
        {found && <button type="button" className={compact ? 'button compact primary' : 'button primary wide'} onClick={() => act('useFoundLogin', { which })}>{t('Accounts.use_pc_login')}</button>}
        <button type="button" className={compact ? 'button compact' : 'button wide'} onClick={() => act('signIn', { which })}>{t(button)}</button>
        {error && <div className="red small">{error}</div>}
      </div>
    );
  }
  const line = (which === 'opencode' || which === 'grok' || which === 'hermes' || which === 'muse') && s.code ? t('Accounts.approve_code')
    : which === 'hermes' ? t('Accounts.contacting_nous')
    : s.installed ? t('Accounts.name_installed', { name })
    : s.waiting ? t('Accounts.finish_browser_sign_in')
    : s.total > 0 ? t('Accounts.installing_pct', { name, pct: Math.floor((s.done * 100) / s.total) })
    : t('Accounts.installing', { name });
  return (
    <div className="stack">
      {s.code ? (
        <>
          <div className="sign-in-code">{s.code}</div>
          <div className="small dim">{t('Accounts.enter_code', { site: which === 'opencode' ? 'OpenCode' : which === 'grok' ? 'xAI' : which === 'hermes' ? 'Nous Portal' : which === 'muse' ? 'Meta' : 'GitHub' })}</div>
          {s.url && <BrowserHelp url={s.url} />}
        </>
      ) : <Spinner />}
      <div className="small muted">{line}</div>
      {!s.code && s.waiting && <BrowserHelp url={s.url} />}
      <button type="button" className="button" onClick={() => act('cancelSignIn', { which })}>{t('Accounts.cancel')}</button>
    </div>
  );
}

/** The model menu's setup for a provider: big squares to download its CLI (until it's there) and to log in. */
export function SetupSquares({ which }: { which: SignInWhich }) {
  const { t } = useTranslation();
  const login = useView('login');
  if (login[which]) return <SignInEntry which={which} />;
  const d = login.downloads[which];
  const error = login.downloadErrors[which] ?? login[`${which}Error`];
  const found = login.found.includes(which);
  // Using the PC's login downloads the CLI too.
  const download = which !== 'hermes' && !found && !login.installed.includes(which);
  return (
    <div className="stack">
      <div className="setup-squares">
        {d ? (
          <button type="button" className="button square" disabled>
            <span className="square-progress"><Spinner size={18} />{d.total > 0 ? `${Math.floor((d.done * 100) / d.total)}%` : ''}</span>
          </button>
        ) : download && <button type="button" className="button square" onClick={() => act('download', { which })}><Icon name="download" size={36} />{t('Accounts.download')}</button>}
        {found && <button type="button" className="button square primary" onClick={() => act('useFoundLogin', { which })}><Icon name="desktop" size={36} />{t('Accounts.use_pc_login')}</button>}
        <button type="button" className={found ? 'button square' : 'button square primary'} onClick={() => act('signIn', { which })}><Icon name="user" size={36} />{t('Accounts.login')}</button>
      </div>
      {error && <div className="red small">{error}</div>}
    </div>
  );
}

function AdditionalKey({ id }: { id: string }) {
  const { t } = useTranslation();
  const a = core.get().statics.additionalProviders.find((p) => p.id === id)!;
  if (a.accountHint) return <AccountKey a={a} />;
  return (
    <div className="stack">
      <Link href={a.keyUrl} className="small">{a.keyLink}</Link>
      <KeyField hint={a.keyHint} button={t('Accounts.save_key')} onSave={(key) => act('linkAdditional', { id, key })} />
    </div>
  );
}

/** The key of a provider that also needs the account it belongs to (Cloudflare Workers AI). Both are saved together. */
function AccountKey({ a }: { a: AdditionalProvider }) {
  const { t } = useTranslation();
  const [account, setAccount] = useState('');
  const [key, setKey] = useState('');
  const [error, setError] = useState<string | null>(null);
  const ready = !!account.trim() && !!key.trim();
  const save = () => {
    if (!ready) return;
    setError(null);
    invoke('act', { action: { type: 'linkAdditional', id: a.id, key: key.trim(), account: account.trim() } })
      .then(() => { setAccount(''); setKey(''); }, (e) => setError(String(e)));
  };
  const onEnter = (e: React.KeyboardEvent) => e.key === 'Enter' && save();
  return (
    <div className="stack">
      <Link href={a.keyUrl} className="small">{a.keyLink}</Link>
      <input className="input" placeholder={a.accountHint} value={account} spellCheck={false} onChange={(e) => setAccount(e.target.value)} onKeyDown={onEnter} />
      <input className="input" type="password" placeholder={a.keyHint} value={key} onChange={(e) => setKey(e.target.value)} onKeyDown={onEnter} />
      <button type="button" className="button wide" disabled={!ready} onClick={save}>{t('Accounts.save_key')}</button>
      {error && <div className="red small">{error}</div>}
    </div>
  );
}

/** The providers whose key note was closed, which is remembered on this PC. */
const KEY_NOTES_CLOSED = 'scout.keyNotesClosed';
function closedKeyNotes(): string[] {
  try {
    const list: unknown = JSON.parse(localStorage.getItem(KEY_NOTES_CLOSED) ?? '[]');
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * What a key adds to a provider that works without one (OVH Cloud: logging in for a key raises its limits). It's shown
 * until the user closes it, once, wherever it shows: the provider's page in the model menu and in Settings.
 */
export function KeyNote({ id }: { id: string }) {
  const { t } = useTranslation();
  const a = core.get().statics.additionalProviders.find((p) => p.id === id);
  const [closed, setClosed] = useState(() => closedKeyNotes().includes(id));
  if (!a?.keyNote || closed) return null;
  const close = () => {
    setClosed(true);
    try {
      localStorage.setItem(KEY_NOTES_CLOSED, JSON.stringify([...new Set([...closedKeyNotes(), id])]));
    } catch {
      // Closed for this run only.
    }
  };
  return (
    <div className="card-note menu-tip">
      <div className="row">
        <b className="strong grow small">{t('Accounts.key_note_title', { name: a.name })}</b>
        <IconButton icon="close" tip={t('ModelMenu.got_it')} size={22} onClick={close} />
      </div>
      <div className="small dim">{a.keyNote}</div>
      <Link href={a.keyUrl} className="small">{a.keyLink}</Link>
    </div>
  );
}

export { AdditionalKey };

/** Logos for the additional providers, and for the model menu's rail. */
const logos = import.meta.glob('../../assets/providers/*.svg', { eager: true, query: '?url', import: 'default' }) as Record<string, string>;
export function logo(id: string): string {
  const name = id === 'scout' ? 'scoutcode' : id;
  const own = logos[`../../assets/providers/${name}.svg`];
  if (own) return own;
  if (name === 'scoutcode') return scoutClassic;
  if (id === CUSTOM_NEW) return letterIcon('+');
  const custom = core.get()?.statics.additionalProviders.find((p) => p.id === id)?.custom;
  return custom ? custom.icon ?? letterIcon(custom.name) : '';
}

const letters = new Map<string, string>();
/** A custom provider without an icon: the first letter of its name on a colour picked from the name. */
export function letterIcon(name: string): string {
  const hit = letters.get(name);
  if (hit) return hit;
  const letter = (name.trim()[0] ?? '?').toUpperCase().replace(/[<>&"']/g, '?');
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) % 360;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="hsl(${h} 45% 42%)"/><text x="16" y="21.5" text-anchor="middle" font-family="Segoe UI, sans-serif" font-size="17" font-weight="600" fill="#fff">${letter}</text></svg>`;
  const url = `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
  letters.set(name, url);
  return url;
}

/** Whether an unlinked provider is Free or Paid. */
export function providerStatus(id: string): 'Free' | 'Paid' | 'Your own' {
  if (id === CUSTOM_NEW) return 'Your own';
  return ['claude', 'devin', 'grok', 'deepseek', 'muse', 'commandcode', 'inferenceport'].includes(id) ? 'Paid' : 'Free';
}

/** The text shown for a providerStatus() value (which is compared in English in the logic). */
export function statusLabel(status: ReturnType<typeof providerStatus>): string {
  return t(status === 'Paid' ? 'Accounts.status_paid' : status === 'Your own' ? 'Accounts.status_your_own' : 'Accounts.status_free');
}

/** Settings' entry for adding a provider of the user's own. */
export const CUSTOM_NEW = 'custom-new';

const PRESETS: { label: string; labelKey?: TranslationKey; name: string; kind: CustomProvider['kind']; url: string }[] = [
  { label: 'OpenAI', name: 'OpenAI', kind: 'openai', url: 'https://api.openai.com/v1' },
  { label: 'Anthropic', name: 'Anthropic', kind: 'anthropic', url: 'https://api.anthropic.com/v1' },
  { label: 'Other', labelKey: 'Accounts.preset_other', name: '', kind: 'openai', url: '' },
];

export const CUSTOM_NOTE: TranslationKey = 'Accounts.custom_note';

/** A picture the user chose, made small enough to keep with the settings. */
function shrinkImage(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(t('Accounts.file_unreadable')));
    reader.onload = () => {
      const data = String(reader.result);
      if (file.type === 'image/svg+xml') {
        if (data.length > 300_000) reject(new Error(t('Accounts.svg_too_big')));
        else resolve(data);
        return;
      }
      const img = new Image();
      img.onerror = () => reject(new Error(t('Accounts.not_a_picture')));
      img.onload = () => {
        const size = 64;
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d')!;
        const scale = Math.min(size / img.width, size / img.height);
        const w = img.width * scale;
        const h = img.height * scale;
        ctx.drawImage(img, (size - w) / 2, (size - h) / 2, w, h);
        resolve(canvas.toDataURL('image/png'));
      };
      img.src = data;
    };
    reader.readAsDataURL(file);
  });
}

/**
 * Adding a provider of the user's own, or changing one (`existing`). The icon is the site's favicon, found as the
 * address is typed, unless the user picks a picture or the plain letter.
 */
export function CustomProviderForm({ existing, onDone }: { existing?: CustomProvider; onDone?: () => void }) {
  const { t } = useTranslation();
  const [name, setName] = useState(existing?.name ?? '');
  const [kind, setKind] = useState<CustomProvider['kind']>(existing?.kind ?? 'openai');
  const [url, setUrl] = useState(existing?.url ?? '');
  const [key, setKey] = useState('');
  const [icon, setIcon] = useState<string | null>(existing?.icon ?? null);
  // 'site': follow the address's favicon; 'user': a picture they chose, or the letter, so it's left alone.
  const [iconFrom, setIconFrom] = useState<'site' | 'user'>(existing ? 'user' : 'site');
  const [looking, setLooking] = useState(false);
  const [iconNote, setIconNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const asked = useRef(0);

  const suggest = (address: string) => {
    const n = ++asked.current;
    if (!address.trim()) return;
    setLooking(true);
    setIconNote(null);
    invoke<string>('provider_icon', { address: address.trim() })
      .then((data) => { if (n === asked.current) { setIcon(data); setIconFrom('site'); } })
      .catch((e) => { if (n === asked.current) setIconNote(String(e)); })
      .finally(() => { if (n === asked.current) setLooking(false); });
  };
  // While the icon follows the site, it's looked up again once the address stops changing.
  useEffect(() => {
    if (iconFrom !== 'site' || !/^https?:\/\/[^/\s]+/i.test(url.trim())) return;
    const timer = window.setTimeout(() => suggest(url), 700);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, iconFrom]);

  const preset = (p: typeof PRESETS[number]) => {
    setKind(p.kind);
    setUrl(p.url);
    if (p.name || !name) setName(p.name);
    setIconFrom('site');
    if (!p.url) setIcon(null);
  };
  const choose = (f: File | undefined) => {
    if (!f) return;
    shrinkImage(f).then((data) => { setIcon(data); setIconFrom('user'); setIconNote(null); }, (e: Error) => setIconNote(e.message));
  };
  const save = () => {
    setSaving(true);
    setError(null);
    invoke('act', { action: { type: 'saveCustomProvider', id: existing?.id ?? null, name, kind, url, key: key.trim() || null, icon } })
      .then(() => {
        setKey('');
        if (!existing) { setName(''); setUrl(''); setIcon(null); setIconFrom('site'); }
        onDone?.();
      }, (e) => setError(String(e)))
      .finally(() => setSaving(false));
  };
  const shown = icon ?? letterIcon(name || '?');
  return (
    <div className="stack">
      {!existing && (
        <div className="row wrap">
          {PRESETS.map((p) => (
            <button key={p.label} type="button" className={`button compact ${p.url === url && p.kind === kind ? 'primary' : ''}`} onClick={() => preset(p)}>{p.labelKey ? t(p.labelKey) : p.label}</button>
          ))}
        </div>
      )}
      <input className="input" placeholder={t('Accounts.name_placeholder')} value={name} onChange={(e) => setName(e.target.value)} />
      <input className="input" placeholder={t('Accounts.address_placeholder')} value={url} onChange={(e) => setUrl(e.target.value)} spellCheck={false} />
      <label className="row small">
        <span className="dim">{t('Accounts.speaks')}</span>
        <Select className="input select compact grow" aria-label={t('Accounts.api_label')} value={kind} onChange={(e) => setKind(e.target.value as CustomProvider['kind'])}>
          <option value="openai">{t('Accounts.option_openai_api')}</option>
          <option value="anthropic">{t('Accounts.option_anthropic_api')}</option>
        </Select>
      </label>
      <input className="input" type="password" placeholder={existing ? t('Accounts.key_placeholder_keep') : t('Accounts.key_placeholder_optional')} value={key} onChange={(e) => setKey(e.target.value)} />
      <div className="row">
        <img className="custom-icon" src={shown} alt="" />
        <div className="grow min0 tiny dim">
          {looking ? t('Accounts.looking_icon') : iconNote ?? (iconFrom === 'site' && icon ? t('Accounts.site_icon') : icon ? t('Accounts.your_picture') : t('Accounts.first_letter'))}
        </div>
        <button type="button" className="button compact" disabled={!url.trim() || looking} title={t('Accounts.suggest_tip')} onClick={() => { setIconFrom('site'); suggest(url); }}>{t('Accounts.suggest')}</button>
        <button type="button" className="button compact" onClick={() => file.current?.click()}>{t('Accounts.choose')}</button>
        {icon && <button type="button" className="button compact" title={t('Accounts.letter_tip')} onClick={() => { setIcon(null); setIconFrom('user'); }}>{t('Accounts.letter')}</button>}
        <input ref={file} type="file" accept="image/png,image/jpeg,image/gif,image/webp,image/svg+xml,image/x-icon" hidden onChange={(e) => { choose(e.target.files?.[0]); e.target.value = ''; }} />
      </div>
      {error && <ErrorText text={error} />}
      <div className="row end">
        {onDone && existing && <button type="button" className="button" onClick={onDone}>{t('Accounts.cancel')}</button>}
        <button type="button" className="button primary" disabled={saving || !name.trim() || !url.trim()} onClick={save}>{saving ? t('Accounts.saving') : existing ? t('Accounts.save_changes') : t('Accounts.add_provider')}</button>
      </div>
    </div>
  );
}

/** A custom provider that's been added: what it is, and changing or removing it. */
export function CustomProviderDetails({ p, masked }: { p: CustomProvider; masked: string | null }) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState(false);
  if (editing) return <CustomProviderForm existing={p} onDone={() => setEditing(false)} />;
  return (
    <div className="stack">
      <div className="small dim">{p.kind === 'anthropic' ? t('Accounts.anthropic_api_at', { url: p.url }) : t('Accounts.openai_api_at', { url: p.url })}</div>
      <div className="small dim">{masked ? t('Accounts.key_masked', { masked }) : t('Accounts.no_key')}</div>
      <div className="row">
        <button type="button" className="button" onClick={() => setEditing(true)}>{t('Accounts.edit')}</button>
        <button type="button" className="button" onClick={() => act('unlinkAdditional', { id: p.id })}>{t('Accounts.remove')}</button>
      </div>
    </div>
  );
}

/** Shown where OpenRouter is linked: its models only run inside a custom agent. */
export const AGENT_ONLY_NOTE: TranslationKey = 'Accounts.agent_only_note';

/**
 * Linking one additional provider: what it is, then its key, or one button when it needs none. `keyFirst` puts the
 * key above the rest, for onboarding's setup cards, where a long note would push it out of sight.
 */
export function AdditionalEntry({ id, keyFirst = false }: { id: string; keyFirst?: boolean }) {
  const { t } = useTranslation();
  const a = core.get().statics.additionalProviders.find((p) => p.id === id);
  if (!a) return null;
  const note = <div className="small dim">{a.note}</div>;
  return (
    <>
      {!(keyFirst && a.needsKey) && note}
      {a.needsKey
        ? <AdditionalKey id={a.id} />
        : <button type="button" className="button wide" onClick={() => act('linkAdditional', { id: a.id, key: null })}>{t('Accounts.use_for_free', { name: a.name })}</button>}
      {keyFirst && a.needsKey && note}
      {!keyFirst && <KeyNote id={a.id} />}
    </>
  );
}
