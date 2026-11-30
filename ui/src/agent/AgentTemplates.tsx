// The New agent window's first step (ready-made templates, or a blank agent) and a Code Review agent's settings
// (GitHub, repositories, strictness). Shared by the desktop app's Agent home (Agent.tsx) and the website's
// (src/components/agent/AgentWeb.tsx), so it only uses plain elements and Avatar; each side passes what differs.
import { useEffect, useState } from 'react';
import { useTranslation } from '../i18n';
import { Avatar } from './Avatar';
import type { Shape } from './store';
import type { GithubView, ReviewChoices, Template, Trigger } from './templates';

/** The ready-made agents, and "Blank agent". */
export function TemplatePicker({ templates, onPick, onBlank, onCancel }: { templates: Template[]; onPick: (t: Template) => void; onBlank: () => void; onCancel: () => void }) {
  const { t } = useTranslation();
  return (
    <div className="agent-templates">
      <div>
        <h2>{t('AgentTemplates.new_agent')}</h2>
        <p className="tiny dim">{t('AgentTemplates.pick_intro')}</p>
      </div>
      <button type="button" className="agent-template-blank" onClick={onBlank}>
        <span className="agent-template-plus">+</span>
        <b>{t('AgentTemplates.blank_agent')}</b>
        <span className="tiny dim">{t('AgentTemplates.blank_about')}</span>
      </button>
      {!!templates.length && (
        <div className="agent-template-list">
          <span className="agent-template-list-head tiny dim">{t('AgentTemplates.templates')}</span>
          {templates.map((tpl) => (
            <button key={tpl.id} type="button" className="agent-template" onClick={() => onPick(tpl)}>
              <Avatar shape={tpl.shape as Shape} color={tpl.color} status="idle" size={28} />
              <span className="agent-template-text">
                <b>
                  {tpl.title}
                  {tpl.action && <span className="agent-template-badge">{t('AgentTemplates.action')}</span>}
                </b>
                <span className="tiny dim">{tpl.about}</span>
                {tpl.startsOn && <span className="tiny agent-template-starts">{t('AgentTemplates.starts_on', { what: tpl.startsOn.toLowerCase() })}</span>}
              </span>
              <span className="agent-template-go" aria-hidden="true">›</span>
            </button>
          ))}
        </div>
      )}
      <div className="agent-editor-actions">
        <span className="grow" />
        <button type="button" className="button" onClick={onCancel}>{t('AgentTemplates.cancel')}</button>
      </div>
    </div>
  );
}

/**
 * A Code Review agent's trigger settings and GitHub side. `agentId` is null while it's being made (nothing is reviewed
 * until it's created). `load` fetches the GitHub view; `openLink` sends the user to GitHub to link an account.
 */
export function ReviewSettings({ agentId, trigger, onChange, choices, load, openLink, unlink }: {
  agentId: string | null;
  trigger: Trigger;
  onChange: (t: Trigger) => void;
  choices: ReviewChoices;
  load: (agentId: string | null) => Promise<GithubView>;
  /** `install`: install the app on an account (or change its repositories), else sign in to link existing ones. */
  openLink: (install: boolean) => void;
  unlink: (installation: number) => Promise<unknown>;
}) {
  const { t } = useTranslation();
  const [gh, setGh] = useState<GithubView | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const refresh = async () => {
    setBusy(true);
    setErr(null);
    try {
      setGh(await load(agentId));
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    void refresh();
    // Back from GitHub in another window: look again.
    const again = () => document.visibilityState === 'visible' && void refresh();
    document.addEventListener('visibilitychange', again);
    return () => document.removeEventListener('visibilitychange', again);
  }, [agentId]);
  const set = (p: Partial<Trigger>) => onChange({ ...trigger, ...p });
  const picked = (id: number) => trigger.repos === 'all' || trigger.repos.includes(id);
  const toggleRepo = (id: number, on: boolean) => {
    const all = gh?.repos.map((r) => r.id) ?? [];
    const cur = trigger.repos === 'all' ? all : trigger.repos;
    const next = on ? [...new Set([...cur, id])] : cur.filter((r) => r !== id);
    set({ repos: next.length === all.length && all.length ? 'all' : next });
  };
  return (
    <div className="agent-review">
      <div className="agent-review-head">
        <b>{t('AgentTemplates.starts_on_own')}</b>
        <span className="tiny dim">{t('AgentTemplates.review_intro')}</span>
      </div>

      <div className="agent-field">
        <span>GitHub</span>
        {!gh ? (
          <span className="tiny dim">{err ?? (busy ? t('AgentTemplates.checking_github') : '')}</span>
        ) : !gh.configured ? (
          <span className="tiny dim">{t('AgentTemplates.not_set_up')}</span>
        ) : (
          <div className="agent-review-accounts">
            {gh.accounts.map((a) => (
              <span key={a.id} className="agent-review-account">
                {a.login}
                <button type="button" aria-label={t('AgentTemplates.unlink', { login: a.login })} title={t('AgentTemplates.unlink', { login: a.login })} onClick={() => void unlink(a.id).then(refresh)}>×</button>
              </span>
            ))}
            <button type="button" className="button" onClick={() => openLink(true)}>{gh.accounts.length ? t('AgentTemplates.add_account') : t('AgentTemplates.link_github')}</button>
            {!gh.accounts.length && <button type="button" className="button ghost" onClick={() => openLink(false)}>{t('AgentTemplates.already_installed')}</button>}
            <button type="button" className="button ghost" disabled={busy} onClick={() => void refresh()}>{busy ? t('AgentTemplates.checking') : t('AgentTemplates.refresh')}</button>
          </div>
        )}
        {gh?.errors.map((e) => <span key={e} className="tiny agent-err">{e}</span>)}
      </div>

      {!!gh?.repos.length && (
        <div className="agent-field">
          <span>Repositories</span>
          <label className="agent-check">
            <input type="checkbox" checked={trigger.repos === 'all'} onChange={(e) => set({ repos: (e.target as HTMLInputElement).checked ? 'all' : gh.repos.map((r) => r.id) })} />
            {t('AgentTemplates.all_repos')}
          </label>
          {trigger.repos !== 'all' && (
            <div className="agent-review-repos">
              {gh.repos.map((r) => (
                <label key={r.id} className="agent-check">
                  <input type="checkbox" checked={picked(r.id)} onChange={(e) => toggleRepo(r.id, (e.target as HTMLInputElement).checked)} />
                  {r.name}
                  {r.private && <span className="tiny dim"> · {t('AgentTemplates.private')}</span>}
                </label>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="agent-review-row">
        <label>
          <span>{t('AgentTemplates.strictness')}</span>
          <select value={trigger.strictness} onChange={(e) => set({ strictness: (e.target as HTMLSelectElement).value as Trigger['strictness'] })}>
            {choices.strictness.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </label>
        <label>
          <span>{t('AgentTemplates.reasoning')}</span>
          <select value={trigger.effort} onChange={(e) => set({ effort: (e.target as HTMLSelectElement).value as Trigger['effort'] })}>
            {choices.efforts.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </label>
      </div>
      <label className="agent-check">
        <input type="checkbox" checked={trigger.onPush} onChange={(e) => set({ onPush: (e.target as HTMLInputElement).checked })} />
        {t('AgentTemplates.review_again')}
      </label>

      {!!gh?.runs.length && (
        <div className="agent-field">
          <span>{t('AgentTemplates.latest_reviews')}</span>
          <div className="agent-review-runs">
            {gh.runs.slice(0, 6).map((r) => (
              <div key={r.id} className="agent-review-run tiny">
                <span className={`agent-review-dot ${r.status}`} />
                {r.url ? <a href={r.url} target="_blank" rel="noreferrer">{r.repo}#{r.pr}</a> : <span>{r.repo}#{r.pr}</span>}
                <span className="dim grow">{r.status === 'failed' ? r.error ?? t('AgentTemplates.failed') : r.status === 'done' ? t(r.comments === 1 ? 'AgentTemplates.comment_one' : 'AgentTemplates.comment_many', { n: r.comments }) : r.status === 'running' ? t('AgentTemplates.reviewing') : t('AgentTemplates.queued')}</span>
              </div>
            ))}
          </div>
        </div>
      )}
      <p className="tiny dim">{t('AgentTemplates.ask_a')} <code>@scout review</code> {t('AgentTemplates.ask_b')}</p>
    </div>
  );
}
