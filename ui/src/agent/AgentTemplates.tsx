// The New agent window's first step (ready-made templates, or a blank agent) and a Code Review agent's settings
// (GitHub, repositories, strictness). Shared by the desktop app's Agent home (Agent.tsx) and the website's
// (src/components/agent/AgentWeb.tsx), so it only uses plain elements and Avatar; each side passes what differs.
import { useEffect, useState } from 'react';
import { Avatar } from './Avatar';
import type { Shape } from './store';
import type { GithubView, ReviewChoices, Template, Trigger } from './templates';

/** The ready-made agents, and "Blank agent". */
export function TemplatePicker({ templates, onPick, onBlank, onCancel }: { templates: Template[]; onPick: (t: Template) => void; onBlank: () => void; onCancel: () => void }) {
  return (
    <div className="agent-templates">
      <div>
        <h2>New agent</h2>
        <p className="tiny dim">Start from a template that’s already set up, or make your own.</p>
      </div>
      <div className="agent-template-grid">
        {templates.map((t) => (
          <button key={t.id} type="button" className="agent-template" onClick={() => onPick(t)}>
            <Avatar shape={t.shape as Shape} color={t.color} status="idle" size={40} />
            <span className="agent-template-text">
              <b>
                {t.title}
                {t.action && <span className="agent-template-badge">Action</span>}
              </b>
              <span className="tiny dim">{t.about}</span>
              {t.startsOn && <span className="tiny agent-template-starts">Starts on its own: {t.startsOn.toLowerCase()}</span>}
            </span>
          </button>
        ))}
        <button type="button" className="agent-template blank" onClick={onBlank}>
          <span className="agent-template-plus">+</span>
          <span className="agent-template-text">
            <b>Blank agent</b>
            <span className="tiny dim">Pick its name, look and instructions yourself.</span>
          </span>
        </button>
      </div>
      <div className="agent-editor-actions">
        <span className="grow" />
        <button type="button" className="button" onClick={onCancel}>Cancel</button>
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
        <b>Starts on its own</b>
        <span className="tiny dim">When a pull request opens on a repository it watches, it reviews it, posts the review on GitHub and tells you here.</span>
      </div>

      <div className="agent-field">
        <span>GitHub</span>
        {!gh ? (
          <span className="tiny dim">{err ?? (busy ? 'Checking GitHub…' : '')}</span>
        ) : !gh.configured ? (
          <span className="tiny dim">The GitHub app isn’t set up on this server.</span>
        ) : (
          <div className="agent-review-accounts">
            {gh.accounts.map((a) => (
              <span key={a.id} className="agent-review-account">
                {a.login}
                <button type="button" aria-label={`Unlink ${a.login}`} title={`Unlink ${a.login}`} onClick={() => void unlink(a.id).then(refresh)}>×</button>
              </span>
            ))}
            <button type="button" className="button" onClick={() => openLink(true)}>{gh.accounts.length ? 'Add account or repositories' : 'Link GitHub'}</button>
            {!gh.accounts.length && <button type="button" className="button ghost" onClick={() => openLink(false)}>Already installed</button>}
            <button type="button" className="button ghost" disabled={busy} onClick={() => void refresh()}>{busy ? 'Checking…' : 'Refresh'}</button>
          </div>
        )}
        {gh?.errors.map((e) => <span key={e} className="tiny agent-err">{e}</span>)}
      </div>

      {!!gh?.repos.length && (
        <div className="agent-field">
          <span>Repositories</span>
          <label className="agent-check">
            <input type="checkbox" checked={trigger.repos === 'all'} onChange={(e) => set({ repos: (e.target as HTMLInputElement).checked ? 'all' : gh.repos.map((r) => r.id) })} />
            All of them, and new ones as they’re added
          </label>
          {trigger.repos !== 'all' && (
            <div className="agent-review-repos">
              {gh.repos.map((r) => (
                <label key={r.id} className="agent-check">
                  <input type="checkbox" checked={picked(r.id)} onChange={(e) => toggleRepo(r.id, (e.target as HTMLInputElement).checked)} />
                  {r.name}
                  {r.private && <span className="tiny dim"> · private</span>}
                </label>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="agent-review-row">
        <label>
          <span>Strictness</span>
          <select value={trigger.strictness} onChange={(e) => set({ strictness: (e.target as HTMLSelectElement).value as Trigger['strictness'] })}>
            {choices.strictness.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </label>
        <label>
          <span>Reasoning</span>
          <select value={trigger.effort} onChange={(e) => set({ effort: (e.target as HTMLSelectElement).value as Trigger['effort'] })}>
            {choices.efforts.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </label>
      </div>
      <label className="agent-check">
        <input type="checkbox" checked={trigger.onPush} onChange={(e) => set({ onPush: (e.target as HTMLInputElement).checked })} />
        Review again when new commits are pushed
      </label>

      {!!gh?.runs.length && (
        <div className="agent-field">
          <span>Latest reviews</span>
          <div className="agent-review-runs">
            {gh.runs.slice(0, 6).map((r) => (
              <div key={r.id} className="agent-review-run tiny">
                <span className={`agent-review-dot ${r.status}`} />
                {r.url ? <a href={r.url} target="_blank" rel="noreferrer">{r.repo}#{r.pr}</a> : <span>{r.repo}#{r.pr}</span>}
                <span className="dim grow">{r.status === 'failed' ? r.error ?? 'Failed' : r.status === 'done' ? `${r.comments} comment${r.comments === 1 ? '' : 's'}` : r.status === 'running' ? 'Reviewing…' : 'Queued'}</span>
              </div>
            ))}
          </div>
        </div>
      )}
      <p className="tiny dim">You can also ask it in the chat (“review PR 12 on my-repo”), or comment <code>@scout review</code> on a pull request. Reviews are paid from your Scout credit.</p>
    </div>
  );
}
