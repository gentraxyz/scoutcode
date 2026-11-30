// A Task: a sub-agent the user can watch. The agent asks first (title, model, prompt, all editable, only ScoutCode's
// models), then the card follows it live: each step as it goes, then its report.
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from '../i18n';
import { Markdown } from '../Transcript';
import { Icon, Spinner } from '../widgets';
import { answerTask, stopTask, type Card } from './store';

type TaskCardData = Extract<Card, { kind: 'task' }>;

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

function elapsed(from?: string, to?: string): string {
  if (!from) return '';
  const s = Math.max(0, Math.round(((to ? Date.parse(to) : Date.now()) - Date.parse(from)) / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
}

/** Re-renders every second while `on`, for the running clock. */
function useTick(on: boolean) {
  const [, set] = useState(0);
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => set((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [on]);
}

export function TaskCard({ agentId, msgId, card }: { agentId: string; msgId: number; card: TaskCardData }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const lock = useRef(false);
  const run = async (f: () => Promise<unknown>) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setErr(null);
    try {
      await f();
    } catch (e) {
      setErr(errText(e));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };

  if (card.answer === 'deny') {
    return (
      <div className="code-confirm cancelled">
        <Icon name="close" size={14} />
        <span>{t('Task.cancelled', { title: card.title })}</span>
      </div>
    );
  }
  if (!card.answer) return <TaskConfirm card={card} busy={busy} err={err} onAnswer={(choice, launch) => void run(() => answerTask(agentId, msgId, choice, launch))} />;
  return <TaskProgress card={card} busy={busy} err={err} onStop={() => void run(() => stopTask(agentId, msgId))} />;
}

function TaskConfirm({ card, busy, err, onAnswer }: { card: TaskCardData; busy: boolean; err: string | null; onAnswer: (choice: 'approve' | 'deny', launch: { title: string; model: string; prompt: string }) => void }) {
  const { t } = useTranslation();
  const models = card.models?.length ? card.models : [{ id: card.model, name: card.modelName ?? card.model }];
  const [title, setTitle] = useState(card.title);
  const [model, setModel] = useState(models.some((m) => m.id === card.model) ? card.model : models[0].id);
  const [prompt, setPrompt] = useState(card.prompt);
  const ready = !!title.trim() && !!prompt.trim() && !!model;
  return (
    <div className="agent-card kind-task">
      <div className="agent-card-head">
        <Icon name="layers" size={14} />
        <span>{t('Task.confirm_before')}</span>
      </div>
      <div className="code-confirm-fields">
        <label>
          {t('Task.title')}
          <input value={title} disabled={busy} maxLength={80} onChange={(e) => setTitle(e.target.value)} />
        </label>
        <label>
          {t('Task.model')}
          <select value={model} disabled={busy} onChange={(e) => setModel(e.target.value)}>
            {models.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
          </select>
        </label>
        <label>
          {t('Task.prompt')}
          <textarea value={prompt} disabled={busy} rows={5} onChange={(e) => setPrompt(e.target.value)} />
        </label>
        <p className="tiny dim">{t('Task.nothing_starts')}</p>
        <div className="code-confirm-actions">
          <button type="button" className="button primary" disabled={busy || !ready} onClick={() => onAnswer('approve', { title: title.trim(), model, prompt: prompt.trim() })}>
            {busy ? <Spinner /> : t('Task.start')}
          </button>
          <button type="button" className="button" disabled={busy} onClick={() => onAnswer('deny', { title: card.title, model: card.model, prompt: card.prompt })}>{t('CodeConfirm.cancel')}</button>
        </div>
        {err && <p className="tiny agent-err">{err}</p>}
      </div>
    </div>
  );
}

function TaskProgress({ card, busy, err, onStop }: { card: TaskCardData; busy: boolean; err: string | null; onStop: () => void }) {
  const { t } = useTranslation();
  const status = card.status ?? 'running';
  const running = status === 'running';
  const [open, setOpen] = useState(running);
  const wasRunning = useRef(running);
  useTick(running);
  // Folds itself away once it's done; the report stays a click away.
  useEffect(() => {
    if (wasRunning.current && !running) setOpen(false);
    wasRunning.current = running;
  }, [running]);
  const steps = card.steps ?? [];
  const stepsRef = useRef<HTMLOListElement>(null);
  useEffect(() => {
    const el = stepsRef.current;
    if (el && running) el.scrollTop = el.scrollHeight;
  }, [steps.length, running]);
  const label = { running: t('Task.running'), done: t('Task.done'), failed: t('Task.failed'), stopped: t('Task.stopped') }[status];
  return (
    <div className={`agent-card kind-task task-${status}`}>
      <button type="button" className="task-head" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span className="task-state">{running ? <Spinner /> : <Icon name={status === 'done' ? 'check' : status === 'failed' ? 'close' : 'stop'} size={13} />}</span>
        <span className="task-title">{card.title}</span>
        <span className="task-meta tiny">
          <span className="task-model">{card.modelName ?? card.model}</span>
          <span>{label}</span>
          <span>{elapsed(card.startedAt, card.endedAt)}</span>
        </span>
        <Icon name={open ? 'chevronUp' : 'chevronDown'} size={13} />
      </button>
      {open && (
        <div className="task-body">
          {steps.length > 0 ? (
            <ol className="task-steps" ref={stepsRef}>
              {steps.map((s, i) => <li key={i} className={running && i === steps.length - 1 ? 'now' : ''}>{s}</li>)}
            </ol>
          ) : (
            running && <p className="tiny dim">{t('Task.starting')}</p>
          )}
          {card.result && !running && (
            <div className="task-result">
              <Markdown text={card.result} />
            </div>
          )}
          <details className="task-prompt tiny">
            <summary>{t('Task.prompt')}</summary>
            <div>{card.prompt}</div>
          </details>
        </div>
      )}
      {running && (
        <div className="code-confirm-actions">
          <button type="button" className="button" disabled={busy} onClick={onStop}>
            <Icon name="stop" size={12} /> {t('Task.stop')}
          </button>
        </div>
      )}
      {err && <p className="tiny agent-err">{err}</p>}
    </div>
  );
}
