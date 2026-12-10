import { useEffect, useState } from 'react';
import { act, invoke, type ModelRef, type Review, type ReviewFinding } from './api';
import { logo } from './Accounts';
import { ModelPicker, useModelName } from './ModelMenu';
import { useCore, useView } from './store';
import { fileTarget, openFileAt, toolIcon } from './Transcript';
import { Icon, IconButton, SectionLabel, Select, Spinner, Toggle } from './widgets';
import { t, useTranslation, type TranslationKey } from './i18n';
import { ErrorText } from './Offline';

type Scope = 'uncommitted' | 'branch' | 'lastCommit' | 'paths';
type Strictness = 'serious' | 'balanced' | 'thorough';
type FocusId = 'bugs' | 'security' | 'performance' | 'tests' | 'readability';
type ReviewSettings = {
  scope: Scope;
  base: string;
  paths: string;
  focus: Record<FocusId, boolean>;
  strictness: Strictness;
  /** Null for the free models explore uses. */
  reviewer: ModelRef | null;
  extra: string;
};

const FOCUS: [FocusId, string, string][] = [
  ['bugs', 'Bugs and correctness', 'logic errors, edge cases, broken error handling, race conditions'],
  ['security', 'Security', 'injection, secrets, unsafe input handling, permissions'],
  ['performance', 'Performance', 'needless work, slow loops, extra requests, memory'],
  ['tests', 'Tests', 'changed behaviour without tests, tests that can’t fail'],
  ['readability', 'Readability', 'naming, dead code, duplication, simpler ways to write it'],
];

const SCOPES: [Scope, TranslationKey][] = [
  ['uncommitted', 'ReviewTab.scope_uncommitted'],
  ['branch', 'ReviewTab.scope_branch'],
  ['lastCommit', 'ReviewTab.scope_last_commit'],
  ['paths', 'ReviewTab.scope_paths'],
];

const STRICTNESS: [Strictness, TranslationKey, TranslationKey][] = [
  ['serious', 'ReviewTab.strict_serious', 'ReviewTab.strict_serious_detail'],
  ['balanced', 'ReviewTab.strict_balanced', 'ReviewTab.strict_balanced_detail'],
  ['thorough', 'ReviewTab.strict_thorough', 'ReviewTab.strict_thorough_detail'],
];

/** Display text for FOCUS, in the interface language. FOCUS itself stays English, since reviewTask sends it to the model. */
const FOCUS_KEYS: Record<FocusId, [TranslationKey, TranslationKey]> = {
  bugs: ['ReviewTab.focus_bugs', 'ReviewTab.focus_bugs_detail'],
  security: ['ReviewTab.focus_security', 'ReviewTab.focus_security_detail'],
  performance: ['ReviewTab.focus_performance', 'ReviewTab.focus_performance_detail'],
  tests: ['ReviewTab.focus_tests', 'ReviewTab.focus_tests_detail'],
  readability: ['ReviewTab.focus_readability', 'ReviewTab.focus_readability_detail'],
};

const DEFAULTS: ReviewSettings = {
  scope: 'uncommitted',
  base: 'main',
  paths: '',
  focus: { bugs: true, security: true, performance: false, tests: false, readability: false },
  strictness: 'balanced',
  reviewer: null,
  extra: '',
};

/** Providers the review agent can call itself. Claude Code, Codex and the other apps run their own agent. */
const RUNS_HERE = new Set(['scoutcode', 'openrouter', 'nvidia', 'kilo', 'local']);
const SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;

/** Each chat keeps its own settings; a chat without any starts from the last ones used anywhere. */
const LAST = 'scout:codeReview';

function read(key: string): ReviewSettings | null {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? 'null');
    if (saved && typeof saved === 'object') return { ...DEFAULTS, ...saved, focus: { ...DEFAULTS.focus, ...(saved.focus ?? {}) } };
  } catch {}
  return null;
}
const load = (chat: string) => read(`${LAST}:${chat}`) ?? { ...(read(LAST) ?? DEFAULTS), extra: '', paths: '' };
function save(chat: string, s: ReviewSettings) {
  try {
    localStorage.setItem(`${LAST}:${chat}`, JSON.stringify(s));
    localStorage.setItem(LAST, JSON.stringify(s));
  } catch {}
}

function scopeLabel(s: ReviewSettings): string {
  if (s.scope === 'branch') return t('ReviewTab.branch_vs', { base: s.base.trim() || 'main' });
  if (s.scope === 'paths') return s.paths.split(/[\n,]+/).map((p) => p.trim()).filter(Boolean).join(', ');
  return t(SCOPES.find(([id]) => id === s.scope)![1]);
}

/** What the review agent is asked to do. */
function reviewTask(s: ReviewSettings): string {
  const base = s.base.trim() || 'main';
  const what = {
    uncommitted: 'the uncommitted changes in this project (staged, unstaged and new untracked files). Start with `git status` and `git diff HEAD`, and read new files in full.',
    branch: `the changes on the current branch against \`${base}\`. Start with \`git diff ${base}...HEAD\` and \`git log --oneline ${base}..HEAD\`.`,
    lastCommit: 'the last commit. Start with `git show HEAD`.',
    paths: `these files and folders as they are now: ${s.paths.split(/[\n,]+/).map((p) => p.trim()).filter(Boolean).map((p) => `\`${p}\``).join(', ')}.`,
  }[s.scope];
  const focus = FOCUS.filter(([id]) => s.focus[id]).map(([, title, detail]) => `- ${title}: ${detail}`);
  const strict = {
    serious: 'Report only issues you are confident cause real failures, security holes or data loss. Leave out style and minor points.',
    balanced: 'Report real problems and clear improvements worth making. Leave out nitpicks.',
    thorough: 'Report everything you notice, including small points; rate uncertain ones low and say you are unsure in the detail.',
  }[s.strictness];
  const lines = [`Review ${what}`, '', `Look for:\n${focus.join('\n')}`, '', strict];
  if (s.extra.trim()) lines.push('', `From the user: ${s.extra.trim()}`);
  return lines.join('\n');
}

/** The message that hands findings to the chat's agent to fix. */
function fixMessage(findings: ReviewFinding[], model: string): string {
  const one = (f: ReviewFinding) => [`**[${f.severity}] ${f.title}** at \`${f.file}${f.line ? `:${f.line}` : ''}\``, f.detail, f.fix && `Suggested fix: ${f.fix}`].filter(Boolean).join('\n');
  const head = findings.length === 1 ? `A code review${model ? ` by ${model}` : ''} found this problem. Check it's real, then fix it. If it isn't, say why.` : `A code review${model ? ` by ${model}` : ''} found these ${findings.length} problems. Check each is real, then fix them. Say which you fixed and which you didn't, and why.`;
  return `${head}\n\n${findings.map(one).join('\n\n')}`;
}

function Choice<T extends string>({ value, options, onChange }: { value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return (
    <div className="review-choices">
      {options.map(([id, label]) => (
        <button key={id} type="button" className={`review-choice ${value === id ? 'selected' : ''}`} onClick={() => onChange(id)}>{label}</button>
      ))}
    </div>
  );
}

function Setup({ s, set, onRun, error }: { s: ReviewSettings; set: (p: Partial<ReviewSettings>) => void; onRun: () => void; error: string }) {
  const { t } = useTranslation();
  const { additionalProviders } = useCore((st) => st.statics);
  const strictNow = STRICTNESS.find(([id]) => id === s.strictness);
  const reviewerName = useModelName(s.reviewer);
  const [skipped, setSkipped] = useState(false);
  const pick = (key: string, provider: string) => {
    const ok = RUNS_HERE.has(provider) || additionalProviders.some((a) => a.id === provider);
    setSkipped(!ok);
    if (ok) set({ reviewer: { key, provider } });
  };
  const ready = Object.values(s.focus).some(Boolean) && (s.scope !== 'paths' || !!s.paths.trim());
  return (
    <div className="stack review-setup">
      <SectionLabel>{t('ReviewTab.what_to_review')}</SectionLabel>
      <Choice value={s.scope} options={SCOPES.map(([id, k]): [Scope, string] => [id, t(k)])} onChange={(scope) => set({ scope })} />
      {s.scope === 'branch' && (
        <label className="review-field"><span className="small dim">{t('ReviewTab.base_branch')}</span>
          <input className="input" value={s.base} placeholder="main" onChange={(e) => set({ base: e.target.value })} />
        </label>
      )}
      {s.scope === 'paths' && (
        <label className="review-field"><span className="small dim">{t('ReviewTab.files_hint')}</span>
          <textarea className="input" rows={3} value={s.paths} placeholder={'src/api.ts\nsrc/lib/'} onChange={(e) => set({ paths: e.target.value })} />
        </label>
      )}

      <SectionLabel>{t('ReviewTab.reviewer')}</SectionLabel>
      <div className="review-reviewer">
        <div className="row tight grow min0 setting-title">
          {s.reviewer && logo(s.reviewer.provider) && <img className="logo row-logo" src={logo(s.reviewer.provider)} width={13} height={13} alt="" />}
          <span className="ellipsis">{s.reviewer ? reviewerName : t('ReviewTab.free_models')}</span>
        </div>
        <div className="row tight">
          {s.reviewer && <button type="button" className="button ghost compact" onClick={() => set({ reviewer: null })}>{t('ReviewTab.use_free')}</button>}
          <ModelPicker label={t(s.reviewer ? 'ReviewTab.change' : 'ReviewTab.pick_model')} onPick={pick} />
        </div>
      </div>
      <div className="tiny dim">{t(skipped ? 'ReviewTab.skipped_note' : 'ReviewTab.reviewer_note')}</div>

      <SectionLabel>{t('ReviewTab.look_for')}</SectionLabel>
      <div className="stack">
        {FOCUS.map(([id]) => {
          const title = t(FOCUS_KEYS[id][0]);
          const detail = t(FOCUS_KEYS[id][1]);
          return (
            <div key={id} className="review-row">
              <div className="grow min0"><div className="setting-title">{title}</div><div className="tiny dim">{detail}</div></div>
              <Toggle label={title} on={s.focus[id]} onChange={(on) => set({ focus: { ...s.focus, [id]: on } })} />
            </div>
          );
        })}
      </div>

      <SectionLabel>{t('ReviewTab.how_strict')}</SectionLabel>
      <Choice value={s.strictness} options={STRICTNESS.map(([id, k]): [Strictness, string] => [id, t(k)])} onChange={(strictness) => set({ strictness })} />
      {strictNow && <div className="tiny dim">{t(strictNow[2])}</div>}

      <label className="review-field"><span className="small dim">{t('ReviewTab.extra_label')}</span>
        <textarea className="input" rows={2} value={s.extra} placeholder={t('ReviewTab.extra_placeholder')} onChange={(e) => set({ extra: e.target.value })} />
      </label>

      {error && <ErrorText text={error} />}
      <div className="row review-actions">
        <button type="button" className="button ghost" onClick={() => set({ ...DEFAULTS, reviewer: s.reviewer })}>{t('ReviewTab.reset')}</button>
        <span className="grow" />
        <button type="button" className="button primary" disabled={!ready} onClick={onRun}><Icon name="shield" size={14} />{t('ReviewTab.run_review')}</button>
      </div>
    </div>
  );
}

function FindingCard({ f, review, cwd }: { f: ReviewFinding; review: Review; cwd: string }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(f.severity === 'critical' || f.severity === 'high');
  const where = `${f.file}${f.line ? `:${f.line}` : ''}`;
  const target = fileTarget(where, cwd);
  const mark = (status: ReviewFinding['status']) => act('reviewFinding', { review: review.id, finding: f.id, status });
  const fix = async () => {
    const taken = await invoke<boolean>('send', { text: fixMessage([f], review.model), files: [], steer: false });
    if (taken) mark('sent');
  };
  return (
    <div className={`review-finding sev-${f.severity} ${f.status !== 'open' ? 'settled' : ''}`}>
      <div className="review-finding-head" onClick={() => setOpen(!open)}>
        <span className={`review-sev sev-${f.severity}`}>{f.severity}</span>
        <span className="grow min0 review-finding-title">{f.title}</span>
        {f.status === 'sent' && <span className="tiny dim">{t('ReviewTab.sent')}</span>}
        {f.status === 'dismissed' && <span className="tiny dim">{t('ReviewTab.dismissed')}</span>}
        <Icon name={open ? 'chevronUp' : 'chevronDown'} size={12} />
      </div>
      <button type="button" className="link file-link review-where" onClick={() => target && openFileAt(target)} title={t('ReviewTab.open_tip', { where })}>{where}</button>
      {open && (
        <>
          {f.detail && <div className="small review-detail">{f.detail}</div>}
          {f.fix && <div className="small review-fix"><b>{t('ReviewTab.fix_label')}</b> {f.fix}</div>}
          <div className="row tight review-finding-actions">
            {f.status === 'open' ? (
              <>
                <button type="button" className="button compact" onClick={fix} title={t('ReviewTab.fix_tip')}><Icon name="arrowRight" size={12} />{t('ReviewTab.fix_in_chat')}</button>
                <button type="button" className="button ghost compact" onClick={() => mark('dismissed')}>{t('ReviewTab.dismiss')}</button>
              </>
            ) : (
              <button type="button" className="button ghost compact" onClick={() => mark('open')}>{t('ReviewTab.reopen')}</button>
            )}
          </div>
        </>
      )}
    </div>
  );
}

function ReviewResult({ review, cwd, running }: { review: Review; cwd: string; running: boolean }) {
  const { t } = useTranslation();
  const isRunning = review.state === 'running';
  const open = review.findings.filter((f) => f.status === 'open');
  const sorted = [...review.findings].sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity) || Number(a.status !== 'open') - Number(b.status !== 'open'));
  const counts = SEVERITIES.map((sev) => [sev, review.findings.filter((f) => f.severity === sev).length] as const).filter(([, n]) => n > 0);
  const lastSteps = review.steps.slice(-4);
  const sendAll = async () => {
    const taken = await invoke<boolean>('send', { text: fixMessage(open, review.model), files: [], steer: false });
    if (taken) open.forEach((f) => act('reviewFinding', { review: review.id, finding: f.id, status: 'sent' }));
  };
  return (
    <div className="stack review-result">
      <div className="review-result-head">
        <div className="grow min0">
          <div className="setting-title ellipsis">{review.label}</div>
          <div className="tiny dim">{review.model || t('ReviewTab.starting')}{review.steps.length ? ` · ${t(review.steps.length === 1 ? 'ReviewTab.step_one' : 'ReviewTab.step_many', { n: review.steps.length })}` : ''}{review.tokens ? ` · ${t('ReviewTab.k_tokens', { n: Math.round(review.tokens / 1000) })}` : ''}</div>
        </div>
        {isRunning
          ? <button type="button" className="button ghost compact" onClick={() => act('reviewStop')}>{t('ReviewTab.stop')}</button>
          : <IconButton icon="close" tip={t('ReviewTab.remove_tip')} size={24} onClick={() => act('reviewRemove', { review: review.id })} />}
      </div>

      {isRunning && (
        <div className="review-steps">
          <div className="row tight small"><Spinner />{t('ReviewTab.reviewing')}{review.findings.length ? t('ReviewTab.found_so_far', { n: review.findings.length }) : '…'}</div>
          {lastSteps.map((s, i) => (
            <div key={review.steps.length - lastSteps.length + i} className={`tiny dim ellipsis review-step ${s.failed ? 'red' : ''}`}>{s.failed ? <Icon name="close" size={11} /> : s.done ? <Icon name={toolIcon(s.tool)} size={11} /> : '…'} {s.tool} {s.label}</div>
          ))}
        </div>
      )}
      {review.state === 'failed' && <div className="small red">{t('ReviewTab.stopped_error', { error: String(review.error ?? '') })}</div>}
      {review.state === 'stopped' && <div className="small dim">{t('ReviewTab.stopped_before')}</div>}
      {review.verdict && <div className="small review-verdict">{review.verdict}</div>}

      {counts.length > 0 && (
        <div className="row tight review-counts">
          {counts.map(([sev, n]) => <span key={sev} className={`review-sev sev-${sev}`}>{n} {sev}</span>)}
          <span className="grow" />
          {open.length > 0 && !isRunning && <button type="button" className="button compact" onClick={sendAll} title={t(running ? 'ReviewTab.queued_for_finish' : 'ReviewTab.send_all_tip')}><Icon name="arrowRight" size={12} />{t('ReviewTab.fix_n_in_chat', { n: open.length })}</button>}
        </div>
      )}
      {review.state === 'done' && review.findings.length === 0 && <div className="small dim">{t('ReviewTab.no_problems')}</div>}
      {sorted.map((f) => <FindingCard key={f.id} f={f} review={review} cwd={cwd} />)}
    </div>
  );
}

/** Code Review, a tab in the chat's side panel. A separate review agent looks over the code, and its findings stay here. */
export function ReviewTab() {
  const { t } = useTranslation();
  const chat = useView('chat');
  const { running: chatRunning } = useView('run');
  const view = useView('review');
  const chatId = view?.chat ?? chat.id ?? '';
  const [s, setS] = useState<ReviewSettings>(() => load(chatId));
  const [error, setError] = useState('');
  const reviews = view?.reviews ?? [];
  const [picked, setPicked] = useState<number | null>(null);
  const [setupOpen, setSetupOpen] = useState(reviews.length === 0);
  useEffect(() => {
    setS(load(chatId));
    setPicked(null);
    setError('');
    setSetupOpen((view?.reviews ?? []).length === 0);
  }, [chatId]); // eslint-disable-line react-hooks/exhaustive-deps
  const set = (patch: Partial<ReviewSettings>) => setS((prev) => { const next = { ...prev, ...patch }; save(chatId, next); return next; });
  const shown = reviews.find((r) => r.id === picked) ?? reviews[0];

  const run = async () => {
    setError('');
    try {
      await invoke('act', { action: { type: 'reviewStart', label: scopeLabel(s), task: reviewTask(s), models: s.reviewer ? [s.reviewer] : [] } });
      setSetupOpen(false);
      setPicked(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className="review-tab">
      <div className="review-inner stack">
        <div className="row tight">
          <p className="small dim grow">{t('ReviewTab.intro_a')} <b>{chat.project}</b> {t('ReviewTab.intro_b')}</p>
        </div>

        {reviews.length > 0 && (
          <button type="button" className="review-toggle row tight" onClick={() => setSetupOpen(!setupOpen)}>
            <Icon name={setupOpen ? 'chevronDown' : 'chevronRight'} size={12} /><span className="grow small">{t('ReviewTab.new_review')}</span>
          </button>
        )}
        {(setupOpen || reviews.length === 0) && !view?.running && <Setup s={s} set={set} onRun={run} error={error} />}
        {view?.running && setupOpen && <div className="small dim">{t('ReviewTab.review_running')}</div>}

        {shown && (
          <>
            {reviews.length > 1 && (
              <div className="row tight review-history">
                <Select className="input select grow" value={shown.id} onChange={(e) => setPicked(Number(e.target.value))}>
                  {reviews.map((r) => <option key={r.id} value={r.id}>{new Date(r.id).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })} · {r.label} · {t('ReviewTab.found', { n: r.findings.length })}</option>)}
                </Select>
                <button type="button" className="button ghost compact" disabled={view?.running} onClick={() => act('reviewRemove', {})}>{t('ReviewTab.clear_all')}</button>
              </div>
            )}
            <ReviewResult review={shown} cwd={chat.cwd} running={chatRunning} />
          </>
        )}
      </div>
    </div>
  );
}
