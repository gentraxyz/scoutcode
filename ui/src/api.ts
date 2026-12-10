// The shapes `src/core.rs` and `src/bridge.rs` send, and how to call them.
import { invoke } from '@tauri-apps/api/core';
import type { CliApp } from './store';

export type DiffRow = { kind: 'add' | 'del' | 'same'; text: string; no: number | null } | null;
export type DiffLines = { rows: DiffRow[]; more: number };
export type Todo = { content: string; status: string };
export type Display =
  | { type: 'text'; text: string }
  | { type: 'diff'; path: string; created: boolean; add: number; del: number; lines: DiffLines }
  | { type: 'diffs'; diffs: Display[] }
  | { type: 'todos'; todos: Todo[] }
  | { type: 'agent'; steps: AgentStep[]; answer: string };
/** One thing a sub-agent did: a tool call (`tool` set) or what it said between calls (`text`). */
export type AgentStep = { tool: string; label: string; text: string; summary: string | null; isError: boolean; done: boolean };

export type ToolResult = { isError: boolean; summary: string | null; display: Display };
export type Item =
  | { id: number; kind: 'user'; text: string; files: string[] }
  | { id: number; kind: 'assistant'; text: string; reasoning: string; model?: string | null; provider?: string | null; tps?: number | null }
  | { id: number; kind: 'tool'; name: string; label: string; progress: string; result: ToolResult | null; steps?: AgentStep[] }
  | { id: number; kind: 'notice' | 'error' | 'outOfCredit'; text: string }
  | { id: number; kind: 'agentSuggest'; text: string; key: string; provider: string };

/** A model in the picker: its list key and where it runs. */
export type ModelRef = { key: string; provider: string };
/** Explore: read-only research on free models. `models` empty is its default (Qwen 3.8 27B, then free models). */
export type Explore = { on: boolean; models: (ModelRef & { model: string })[] };
/** Code Review's agent, per chat: its reviews, newest first. */
export type ReviewFinding = { id: number; severity: 'critical' | 'high' | 'medium' | 'low'; file: string; line: number | null; title: string; detail: string; fix: string; status: 'open' | 'sent' | 'dismissed' };
export type Review = { id: number; finished: number | null; state: 'running' | 'done' | 'failed' | 'stopped'; label: string; model: string; steps: { tool: string; label: string; done: boolean; failed: boolean }[]; findings: ReviewFinding[]; verdict: string; error: string | null; tokens: number };
export type ReviewView = { chat: string; running: boolean; reviews: Review[] };
/** Turns explore on or off, keeping or replacing its models. */
export const setExplore = (on: boolean, models: ModelRef[]) => act('setExplore', { on, models: models.map(({ key, provider }) => ({ key, provider })) });
/** The models to try, in order, when the chosen one fails. */

/** One step in the Agent Router. */
export type AgentRouteStep = { key: string; provider: string; intelligence: 1 | 2 | 3; retryRateLimit: boolean };
/** The Agent Router: an ordered list of provider/model steps, optionally routed by Jev prompt difficulty. */
export type AgentRouter = {
  id: string; name: string; useJev: boolean; steps: AgentRouteStep[]; lastProvider: string | null;
  /** The maker icon picked (makers.ts), "none" once taken off, missing to suggest one from its name and models. */
  icon?: string | null;
};
/**
 * A model on the Home tab, set by admins: listed once and run on its providers in order, moving on as each fails.
 * `steps` are the ones a turn tries here; `options` every provider it could use, in the default order (`works`: linked
 * and serving it; `default`: on unless the user turns it off, false for API-key providers); `order` the user's own
 * order, or null for the default.
 */
export type HomeModel = {
  id: string;
  name: string;
  description: string | null;
  /** The maker icon admins picked (makers.ts), "none" when they took it off, null to suggest one from `name` and `routeModels`. */
  icon: string | null;
  /** The ids its providers know it by, as admins set them. */
  routeModels: string[];
  steps: ModelRef[];
  options: (ModelRef & { works: boolean; default: boolean })[];
  order: ModelRef[] | null;
};

export type Model = {
  id: string; label: string; description: string | null; context: number | null; tools: boolean | null; vision: boolean | null; cost: string | null;
  providers: string[]; routesTo: string[]; available: boolean | null; openrouterId: string | null; nvidiaId: string | null; opencodeId: string | null; kiloId: string | null; kiloFree: boolean;
  kiloTier: number | null; copilotId: string | null; devinId: string | null; kiroId: string | null; antigravityId: string | null; vibeId: string | null; codebuddyId: string | null; minimaxId: string | null; museId: string | null; codexId: string | null; claudeId: string | null; grokId: string | null; hermesId: string | null; additional: [string, string] | null; hosted: boolean; free: boolean;
  tier: number | null; openrouterTier: number | null;
  /** Free on OpenRouter, for a model ScoutCode serves too; `free` is ScoutCode's own price then. */
  openrouterFree: boolean;
  /** The Intelligence Index an admin set on the server (1–3); null when the app guesses it from the name. */
  intelligence: number | null;
  /** An admin marked it uncensored: it needs an account that agreed to the uncensored model terms. */
  uncensored: boolean;
};

/** What a model marked uncensored needs, from the server: an account, and agreeing to these terms (paragraphs, may hold links). */
export type UncensoredTerms = { version: string; text: string[]; signedIn: boolean; accepted: boolean };

export type Permission = { tool: string; label: string; preview: Display | null; prefix: string | null; reason: string | null; /** For a linked chatbot's call, the saved chat it's in. */ chat?: string | null };
export type Question = { question: string; header: string; multiSelect: boolean; options: { label: string; description: string }[] };
export type SignIn = { code: string | null; url: string | null; done: number; total: number; installed: boolean; waiting: boolean };
export type Plan = { limit: number; left: number };
export type ManagedUser = {
  username: string; mode: string; limits: { monthly: number | null } | null; cliMonthly: number; cliLimit: number | null;
  balance: number; banked: number; spentThisMonth: number; harnessSpentThisMonth: number;
};
export type DailyReward = {
  streak: number; canClaim: boolean; nextDay: number; amount: number; claimedToday: number | null; resetsAt: string;
};
export type ReferralEntry = {
  username: string; createdAt: string; rewardedAt: string | null; payout: number;
};
export type Referrals = {
  code: string; partner: boolean; bonus: number; credit: number; receivedCredit: number; expiryDays: number; earned: number;
  referredBy: string | null; canRedeem?: boolean | null; referred: ReferralEntry[];
};
export const DISCORD_INVITE_URL = 'https://discord.gg/qJ8kjUntMV';

export type DiscordLink = {
  linked: boolean;
  reward?: number | null;
  discordTag?: string | null;
  linkedAt?: string | null;
  code?: string | null;
  expiresAt?: string | null;
  discordUrl?: string | null;
};
export type UsageInfo = {
  username: string; admin: boolean; resetsAt: string; money: Plan | null; cli: Plan | null; balance: number;
  /** The week's desktop credit: when it resets, and its 5-hour window (resetsAt null when none is running). Missing from older servers. */
  cliResetsAt: string | null; cliWindow: (Plan & { resetsAt: string | null }) | null;
  bankedMoney: { amount: number; expiresAt: string }[]; bankedResets: { expiresAt: string }[];
  dailyReward?: DailyReward | null; referrals?: Referrals | null; discordLink?: DiscordLink | null;
  /** Scout Points and the Scout Season. Missing from older servers. */
  season?: SeasonInfo | null;
  /** Unverified accounts get `unverifiedShare` of the desktop credit and free requests until they link Discord, Google or GitHub, or verify with the PC's TPM (TpmPrompt.tsx). Missing from older servers. */
  verification?: { verified: boolean; share: number; unverifiedShare: number; minAgeDays: number } | null;
  /** Every season, for admins. */
  seasons?: AdminSeasons | null;
  users: ManagedUser[];
};
export type PointSource = 'daily' | 'firstPrompt' | 'dailyPrompt' | 'referral' | 'referred' | 'discord';
export type SeasonReward = { kind: 'balance'; amount: number } | { kind: 'scoutpass'; days: number };
export type SeasonTier = { points: number; free: SeasonReward | null; pass: SeasonReward | null };
export type SeasonTierState = SeasonTier & { unlocked: boolean; claimed: boolean; claimedPass: boolean };
/** Where the account stands on Scout Points and the season running now. */
export type SeasonInfo = {
  points: number; total: number; scoutPass: boolean; scoutPassForever: boolean; scoutPassUntil: string | null; claimable: number;
  season: { id: string; name: string; startsAt: string; endsAt: string; tier: number; nextPoints: number | null; tiers: SeasonTierState[] } | null;
  next: { name: string; startsAt: string } | null;
  earn: { id: PointSource; label: string; points: number }[];
  recent: { at: string; source: string; label: string; points: number; note?: string }[];
};
export type AdminSeason = { id: string; name: string; startsAt: string; endsAt: string; tiers: SeasonTier[]; points: Record<PointSource, number>; players: number };
export type AdminSeasons = { sources: { id: PointSource; label: string; points: number }[]; currentId: string | null; list: AdminSeason[] };
/** One of a provider's limits, as it last said: what's left of how much, and when it resets (ms since 1970). */
export type QuotaMeter = { label: string; left: number | null; limit: number | null; unit: 'requests' | 'tokens' | 'credits' | 'USD' | '%'; resetsAt: number | null; note: string | null };
/** What a provider (or one of its keys) last said about its limits, heard at `at` (ms since 1970). */
export type QuotaSnapshot = { provider: string; account: string | null; tier: string | null; meters: QuotaMeter[]; at: number };
/** A file a linked chatbot changed, with the lines added and removed. */
export type LinkEdit = { path: string; added: number; removed: number; created: boolean };
/** One tool call a linked chatbot made, finished at `at` (ms since 1970). */
export type LinkCall = { tool: string; label: string; ok: boolean; at: number; edits: LinkEdit[] };

export type McpServer = {
  name: string; summary: string; disabled: boolean; state: 'off' | 'approval' | 'connecting' | 'ready' | 'signIn' | 'signingIn' | 'failed'; error: string | null; tools: string[]; signedIn: boolean;
  form: { remote: boolean; command: string; args: string; env: string; url: string; headers: string };
};
/** An app Scout sets up itself in Settings > MCP servers (mcp_presets.rs). */
export type McpIntegration = {
  id: 'roblox' | 'blender' | 'obsidian' | 'meshy' | 'figma' | 'sfxmint' | 'supabase'; name: string;
  /** It can run on this OS. */
  supported: boolean;
  /** The app is installed, new enough. */
  found: boolean;
  /** Blender: its version, or why there's no usable one. Obsidian: the vault's name. */
  detail: string | null;
  /** Its server is in mcp.json as Scout set it up. */
  setUp: boolean;
};
export type UpdateStatus =
  | { state: 'idle' | 'checking' | 'upToDate' }
  | { state: 'available' | 'ready'; version: string; summary: string; changelog: string }
  | { state: 'downloading'; version: string; got: number; total: number }
  | { state: 'failed'; error: string };

/** Experimental games: where they show, and whether they open and close with Scout's work. */
export type Games = { on: boolean; place: 'float' | 'panel'; openOnRun: boolean; pos: [number, number] | null };

/** Experimental music player: whether it's on, where its floating card sits, and its volume. */
export type Music = { on: boolean; pos: [number, number] | null; volume: number };

export type MusicTrack = {
  id: string;
  title: string;
  artist: string;
  kind: 'mp3' | 'sc';
  file: string | null;
  /** SoundCloud page the entry came from. */
  url: string | null;
  /** SoundCloud player source, e.g. https://api.soundcloud.com/tracks/293. */
  embed: string | null;
  thumbnail: string | null;
  duration: number | null;
};

/** Local models with llama.cpp: how llama-server runs them, and what small models are given. */
export type LocalSettings = {
  backend: string | null; gpuLayers: number | null; context: number; tools: 'none' | 'essential' | 'standard' | 'full';
  singleCall: boolean; shortPrompt: boolean; reasoningBudget: number; models: { id: string; name: string; path: string; size: number }[];
};
export type Progress = { done: number; total: number };
/** How well a model would run on this PC: all on the GPU (or small enough for the CPU), partly in its memory, or not at all. */
export type Fit = 'good' | 'slow' | 'big';
/** A GGUF file in a Hugging Face repo, from `local_hf_files`. */
export type HfFile = { path: string; size: number; sha256: string; quant: string | null; split: boolean; fit: Fit };
export type HfRepo = { repo: string; file: string | null; files: HfFile[] };
/** What `local::view` says: the llama.cpp builds, downloads and the running server. */
export type LocalView = {
  build: string; backend: string | null;
  backends: { id: string; name: string; about: string; size: number; installed: boolean }[];
  installing: (Progress & { backend: string }) | null; installError: string | null;
  hardware: { ramGb: number; gpuGb: number; gpuName: string | null; shared: boolean };
  /** The curated model quick setup picks for this PC. */
  recommended: string | null;
  freeDisk: number | null;
  curated: { id: string; name: string; about: string; size: number; fit: Fit; have: boolean }[];
  downloads: Record<string, Progress & { name: string }>; downloadErrors: Record<string, string>;
  setup: (Progress & { model: string; name: string; phase: 'engine' | 'model' }) | null; setupError: string | null;
  server: { state: 'stopped' | 'loading' | 'ready' | 'error'; model: string | null; error: string | null; offloaded: [number, number] | null; cpuFaster: boolean };
};

/** "2.7 GB". */
export function gb(bytes: number): string {
  return `${(bytes / 1e9).toFixed(1)} GB`;
}

/** Folder, model and prompt on a Code Agent confirmation. `state` is pending until Approve or Cancel. */
export type CodeLaunch = { folder: string; key: string; provider: string; label: string; prompt: string; state: 'pending' | 'approved' | 'cancelled' | string };
/** One message in the Code agent's chat. "started" is a Code Agent it started: `chat` is its id. "confirm" is one waiting for Approve. */
export type CodeAgentMsg = { id: number; role: 'user' | 'agent' | 'started' | 'confirm' | 'notice' | 'error'; text: string; chat?: string; at: number; launch?: CodeLaunch };

export type View = {
  cfg: {
    loginNeeded: boolean; hasKey: boolean; guest: boolean; username: string | null; baseUrl: string; openrouterKeys: { name: string; masked: string }[];
    nvidiaKey: string | null; kiloKey: string | null; kilo: boolean; copilot: boolean; copilotUser: string | null; devin: boolean; kiro: boolean; antigravity: boolean; vibe: boolean; codebuddy: boolean; minimax: boolean; muse: boolean; codex: boolean; claude: boolean; opencode: boolean; opencodeSignedIn: boolean; grokSignedIn: boolean; grokKey: string | null; hermesSignedIn: boolean; hermesKey: string | null;
    additional: { id: string; masked: string | null }[]; customProviders: CustomProvider[]; agentAccounts: Record<AccountProvider, AgentAccounts>; notifyFlash: boolean | null; notifyToast: boolean | null; notifyAgents: boolean; discordPresence: boolean; discordProject: boolean; autoUpdate: boolean; usageAnalytics: boolean; autoCompactTokens: number; agentRouters: AgentRouter[]; explore: Explore; games: Games; music: Music; local: LocalSettings;
  };
  local: LocalView;
  review: ReviewView;
  mode: string;
  /** On a Home model, or a ScoutCode model on Home routing, `via` is the provider the running turn is on. */
  model: { id: string; provider: string; key: string; short: string; via?: string | null };
  home: HomeModel[];
  /** The level the user picked; `effortNow` is what it comes to on the chosen model (null: it takes none, or is left to its default), out of `effortLevels` (a CLI names its own). */
  effort: string;
  effortLevels: { value: string; name: string }[];
  effortNow: string | null;
  starred: string[];
  modelsLoading: number;
  additionalErrors: string[];
  kiroModelsError: string | null;
  antigravityModelsError: string | null;
  vibeModelsError: string | null;
  codebuddyModelsError: string | null;
  minimaxModelsError: string | null;
  museModelsError: string | null;
  codexModelsError: string | null;
  claudeModelsError: string | null;
  opencodeModelsError: string | null;
  grokModelsError: string | null;
  hermesModelsError: string | null;
  run: { running: boolean; stopping: boolean; stopped: boolean; status: string; anyRunning: boolean;
    /** A request waiting to be sent again: why, when the wait ends (ms since the epoch), how long it is in seconds, and which try of how many. */
    retry?: { message: string; until: number; wait: number; attempt: number; max: number } | null };
  todos: Todo[];
  totals: { totals: { promptTokens: number; completionTokens: number; cost: number; requests: number; balance?: number; cachedTokens: number }; context: number };
  permission: Permission | null;
  plan: string | null;
  questions: Question[] | null;
  queue: { text: string; files: number }[];
  steering: string[];
  sessions: { id: string; cwd: string; title: string; ago: string; updated?: number; running: boolean; waiting: boolean; unread: boolean; errored: boolean;
    /** What it's doing right now (while it works), its model, to-dos done/total, its latest words, and whether the Code agent started it. */
    status?: string; model?: string | null; todos?: [number, number] | null; preview?: string | null; byCode?: boolean; temp?: boolean;
    /** Held by a coding agent's own terminal app (AppChat.tsx). */
    app?: CliApp | null }[];
  projects: { name: string; path: string }[];
  chat: { id: string | null; cwd: string; project: string; title: string; epoch: number; git?: boolean; inWorktree?: boolean; worktree?: boolean; temp?: boolean;
    /** A chat held by a coding agent's own terminal app, and that app's own conversation in it (AppChat.tsx). */
    app?: CliApp | null; appChat?: string | null };
  /** The Code agent at the top of the Agents list (gui/src/code_agent.rs): its chat, kept on this PC. */
  codeAgent: { messages: CodeAgentMsg[]; busy: boolean; status: string; started: string[] };
  filesEpoch: number;
  focusEpoch: number;
  login: {
    busy: boolean; url: string | null; error: string | null; kiloCheck: { ok: boolean; message: string } | null;
    copilot: SignIn | null; copilotError: string | null; devin: SignIn | null; devinError: string | null; kiro: SignIn | null; kiroError: string | null; antigravity: SignIn | null; antigravityError: string | null; vibe: SignIn | null; vibeError: string | null; codebuddy: SignIn | null; codebuddyError: string | null; minimax: SignIn | null; minimaxError: string | null; muse: SignIn | null; museError: string | null; codex: SignIn | null; codexError: string | null; claude: SignIn | null; claudeError: string | null; opencode: SignIn | null; opencodeError: string | null; grok: SignIn | null; grokError: string | null; hermes: SignIn | null; hermesError: string | null;
    /** Providers whose CLI is downloaded, and the ones downloading on their own (not signing in). */
    installed: string[]; downloads: Record<string, { done: number; total: number }>; downloadErrors: Record<string, string>;
    /** Providers Scout isn't signed in to that have a login of their own elsewhere on this PC (`useFoundLogin` uses it). */
    found: string[];
  };
  skills: { name: string; about: string; source: string | null; dir: string }[];
  link: {
    on: boolean; online: boolean; cwd: string; status: string; mode: string | null; wanted: boolean; since: number | null; running: string | null;
    log: LinkCall[]; edits: LinkEdit[]; chatbots: { name: string; seen: number | null }[]; permission: Permission | null;
  };
  scoutMote: { on: boolean; running: boolean; status: string; online: boolean; name: string };
  usage: { info: UsageInfo | null; busy: boolean; message: [boolean, string] | null };
  quotas: QuotaSnapshot[];
  updater: { enabled: boolean; version: string; commit: string; status: UpdateStatus };
  /** The releases since the version that ran before this one, newest first. Empty unless the app was just updated. */
  whatsNew: { version: string; summary: string; changelog: string }[];
  mcp: { error: string | null; servers: McpServer[] };
  /** Null until ScoutCode's model list has loaded. */
  uncensored: UncensoredTerms | null;
};

/** The providers signed in to on this PC that can have several accounts. */
export type AccountProvider = 'codex' | 'claude' | 'grok' | 'opencode' | 'copilot';
/** Their accounts on this PC: each its own sign-in, the one `active` runs. Names are emails, once known. */
export type AgentAccounts = { active: string; list: { id: string; name: string | null }[] };

/** What to call account `i` in a list of them. */
export function accountLabel(a: { name: string | null }, i: number): string {
  return a.name ?? `Account ${i + 1}`;
}

/** A provider the user added: any server that speaks OpenAI's or Anthropic's API. */
export type CustomProvider = { id: string; name: string; kind: 'openai' | 'anthropic'; url: string; icon: string | null };

export type AdditionalProvider = {
  id: string; name: string; needsKey: boolean; note: string; keyUrl: string; keyLink: string; keyHint: string;
  /** What it needs besides the key, as that field's hint: Cloudflare's account ID. Empty for the rest. */
  accountHint: string;
  /** What a key adds to a provider that works without one, shown once until it's closed. Empty for the rest. */
  keyNote: string;
  /** Only on the user's own providers. */
  custom?: CustomProvider;
};

export type Statics = {
  modes: { id: string; label: string; about: string }[];
  efforts: string[];
  /** The built-in additional providers, then the user's own (from `cfg.customProviders`, merged in by the store). */
  additionalProviders: AdditionalProvider[];
  kiloWarning: string;
  plans: { copilot: string; devin: string; kiro: string; antigravity: string; vibe: string; codebuddy: string; minimax: string; muse: string; codex: string; claude: string; opencode: string; grok: string; hermes: string };
  languages: [string, string][];
  exe: string;
};

export type Snapshot = Statics & { view: View; models: Model[]; items: Item[] };

/** Asks the core to do something. What comes of it arrives as a `view` event. */
export function act(type: string, args: Record<string, unknown> = {}): void {
  invoke('act', { action: { type, ...args } }).catch((e) => console.error(type, e));
}

/** Opens a web page in the browser. */
export function openExternal(url: string): void {
  invoke('open_url', { url }).catch((e) => console.error(e));
}

export { invoke };

/** `n`, or `fallback` when it isn't a finite number (a server of another version may leave a field out). */
export const num = (n: unknown, fallback = 0): number => (typeof n === 'number' && Number.isFinite(n) ? n : fallback);

/** `n.toFixed(digits)` that never throws, whatever `n` turns out to be. */
export const fixed = (n: unknown, digits: number): string => num(n).toFixed(digits);

/** "$0.50", "$12.00", "$0.0015". Anything that isn't a number reads as $0.00 rather than crashing the page. */
export function usd(v: number | null | undefined): string {
  const n = num(v);
  const cents = n.toFixed(2);
  return Math.abs(Number(cents) - n) < 1e-9 ? `$${cents}` : `$${money(n)}`;
}

/** Share of a usage limit already used, as a whole percent from 0 to 100 (at least 1 once anything is used). */
export function usedPct(left: number | null | undefined, limit: number | null | undefined): number {
  const l = num(limit);
  if (!(l > 0)) return 0;
  const used = Math.max(0, Math.min(1, 1 - num(left) / l));
  return used === 0 ? 0 : Math.min(100, Math.max(1, Math.round(used * 100)));
}

/** Up to four decimals, without trailing zeros. */
export function money(v: number | null | undefined): string {
  return num(v).toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
}

/** A USD amount as typed ("1.5", "$2"), or null when it isn't one. */
export function parseUsd(s: string): number | null {
  const t = s.trim().replace(/^\$+/, '');
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** 131072 → "131K", 1048576 → "1M". */
export function tokens(v: number | null | undefined): string {
  const n = num(v);
  if (n >= 1_000_000) return `${Math.round((n / 1_000_000) * 10) / 10}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}K`;
  return String(n);
}

export function shortDate(day: string | null | undefined): string {
  if (typeof day !== 'string' || !day) return '';
  const [, m, d] = day.split('-').map(Number);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return m && d ? `${months[m - 1]} ${d}` : day;
}

/** The folder a chat in `dir` is listed under: the repository for one of Scout's worktrees
 *  (`<repo>/.scout/worktrees/<name>`), else `dir` itself. */
export function projectDir(dir: string): string {
  const m = /^(.*?)[\/]\.scout[\/]worktrees[\/][^\/]+[\/]*$/i.exec(dir);
  return m ? m[1] : dir;
}

/** Why Scout can't restart to update right now, or null when it can. */
export function restartBlocker(running: boolean, dirty: boolean): string | null {
  if (running) return 'Scout is working. You can restart when it finishes.';
  if (dirty) return 'Save the file open in the editor first.';
  return null;
}
