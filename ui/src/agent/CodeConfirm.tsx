// The confirmation a Code Agent waits on: folder, model and prompt, editable, and nothing starts until Approve.
import { useMemo, useRef, useState } from 'react';
import { act, invoke, type Model } from '../api';
import { allRows } from '../ModelMenu';
import { t, useTranslation } from '../i18n';
import { ui, useCore, useView } from '../store';
import { Icon } from '../widgets';
import { CodeAgentCard } from './CodeAgentCard';
import { answerCode, noteCodeChat, type Card } from './store';

export type ConfirmValue = { folder: string; key: string; provider: string; label: string; prompt: string };

const norm = (p: string) => p.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();

type Opt = { value: string; provider: string; key: string; name: string };

function modelOptions(models: Model[], routers: { id: string; name: string }[], initial: ConfirmValue): Opt[] {
  const rows: Opt[] = [
    ...routers.map((r) => ({ value: `router\n${r.id}`, provider: 'router', key: r.id, name: t('CodeConfirm.router_name', { name: r.name }) })),
    ...allRows(models).map((r) => ({ value: `${r.provider}\n${r.key}`, provider: r.provider, key: r.key, name: `${r.name} · ${r.provider}` })),
  ];
  if (initial.key && !rows.some((r) => r.provider === initial.provider && r.key === initial.key)) {
    rows.unshift({ value: `${initial.provider}\n${initial.key}`, provider: initial.provider, key: initial.key, name: initial.label || initial.key });
  }
  return rows;
}

/** A model an agent named in words ("gpt-5", "Claude Sonnet"), matched to a row: ScoutCode's first, as agents default to it. */
function namedOption(options: Opt[], name: string): Opt | undefined {
  const want = name.trim().toLowerCase();
  if (!want) return undefined;
  const hits = options.filter((o) => o.key.toLowerCase() === want || o.name.toLowerCase().startsWith(want) || o.key.toLowerCase().includes(want) || o.name.toLowerCase().includes(want));
  return hits.find((o) => o.provider === 'scoutcode') ?? hits[0];
}

/** Folder, model and prompt. `onCancel` is omitted once the card is already approved and only Start remains. */
export function CodeConfirmForm({
  initial,
  busy,
  error,
  approveLabel,
  onApprove,
  onCancel,
}: {
  initial: ConfirmValue;
  busy: boolean;
  error: string | null;
  approveLabel?: string;
  onApprove: (v: ConfirmValue) => void;
  onCancel?: () => void;
}) {
  const { t } = useTranslation();
  const approve = approveLabel ?? t('CodeConfirm.approve');
  const models = useCore((s) => s.models);
  const projects = useView('projects');
  const current = useView('model');
  const chat = useView('chat');
  const routers = useView('cfg').agentRouters;
  const seeded = useMemo<ConfirmValue>(() => {
    // A regular agent only names a model in words (no key): pick the row it means, or keep the current model.
    const named = initial.key ? undefined : namedOption(modelOptions(models, routers, { ...initial, key: '' }), initial.label);
    return {
      folder: initial.folder || chat.cwd || '',
      key: initial.key || named?.key || current.key,
      provider: initial.provider || named?.provider || current.provider,
      label: named?.name || (initial.key ? initial.label : '') || current.short,
      prompt: initial.prompt || '',
    };
  }, [initial.folder, initial.key, initial.provider, initial.label, initial.prompt, chat.cwd, current.key, current.provider, current.short, models, routers]);
  const [folder, setFolder] = useState(seeded.folder);
  const [prompt, setPrompt] = useState(seeded.prompt);
  const [picked, setPicked] = useState(`${seeded.provider}\n${seeded.key}`);
  const options = modelOptions(models, routers, seeded);
  const knownFolder = projects.some((p) => norm(p.path) === norm(folder));
  const [provider, key] = picked.split('\n');
  const ready = !!folder.trim() && !!prompt.trim() && !!provider && !!key;
  const submit = () => {
    const opt = options.find((o) => o.value === picked);
    if (!folder.trim() || !prompt.trim() || !provider || !key) return;
    onApprove({ folder: folder.trim(), key, provider, label: opt?.name ?? seeded.label, prompt: prompt.trim() });
  };
  return (
    <div className="code-confirm-fields">
      <label>
        {t('CodeConfirm.folder')}
        <select value={knownFolder ? folder : ''} onChange={(e) => e.target.value && setFolder(e.target.value)} disabled={busy}>
          <option value="">{knownFolder ? t('CodeConfirm.projects') : t('CodeConfirm.custom_path')}</option>
          {projects.map((p) => <option key={p.path} value={p.path}>{p.name}</option>)}
        </select>
        <input value={folder} spellCheck={false} disabled={busy} placeholder={t('CodeConfirm.folder_placeholder')} onChange={(e) => setFolder(e.target.value)} />
      </label>
      <label>
        {t('CodeConfirm.model')}
        <select value={options.some((o) => o.value === picked) ? picked : ''} disabled={busy} onChange={(e) => setPicked(e.target.value)}>
          {!options.some((o) => o.value === picked) && <option value="">{t('CodeConfirm.pick_model')}</option>}
          {options.map((o) => <option key={o.value} value={o.value}>{o.name}</option>)}
        </select>
      </label>
      <label>
        {t('CodeConfirm.prompt')}
        <textarea value={prompt} disabled={busy} rows={5} onChange={(e) => setPrompt(e.target.value)} />
      </label>
      <p className="tiny dim">{t('CodeConfirm.nothing_starts')}</p>
      <div className="code-confirm-actions">
        <button type="button" className="button primary" disabled={busy || !ready} onClick={submit}>{busy ? t('CodeConfirm.starting') : approve}</button>
        {onCancel && <button type="button" className="button" disabled={busy} onClick={onCancel}>{t('CodeConfirm.cancel')}</button>}
      </div>
      {error && <p className="tiny agent-err">{error}</p>}
    </div>
  );
}

const errText = (e: unknown) => (typeof e === 'string' ? e : e instanceof Error ? e.message : String(e));

function openChat(id: string) {
  act('openChat', { id });
  ui.set({ page: 'chat' });
}

/** A personal agent's card. Approve on this PC starts the Code Agent. Cancel starts nothing. */
export function CodeStartCard({ agentId, msgId, card }: { agentId: string; msgId: number; card: Extract<Card, { kind: 'code' }> }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const lock = useRef(false);
  const started = useRef<string | null>(null);
  const { t } = useTranslation();
  if (card.answer === 'deny') {
    return (
      <div className="code-confirm cancelled">
        <Icon name="close" size={14} />
        <span>{t('CodeConfirm.cancelled')}</span>
      </div>
    );
  }
  if (card.answer === 'approve' && card.chat) {
    return <CodeAgentCard chat={card.chat} title={card.prompt.split('\n')[0]} folder={card.folder} onOpen={() => openChat(card.chat!)} />;
  }
  const start = async (v: ConfirmValue) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setErr(null);
    try {
      const chat = started.current ?? await invoke<string>('code_launch', { folder: v.folder, key: v.key, provider: v.provider, prompt: v.prompt });
      started.current = chat;
      const launch = { folder: v.folder, model: v.label, prompt: v.prompt, key: v.key, provider: v.provider, chat };
      if (card.answer === 'approve') await noteCodeChat(agentId, msgId, launch);
      else {
        try {
          await answerCode(agentId, msgId, 'approve', launch);
        } catch (e) {
          // Approved on the website while this card was still open: attach this chat instead of starting another.
          if (!/already answered/i.test(errText(e))) throw e;
          await noteCodeChat(agentId, msgId, launch);
        }
      }
    } catch (e) {
      lock.current = false;
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const cancel = async () => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setErr(null);
    try {
      await answerCode(agentId, msgId, 'deny', { folder: card.folder, model: card.model, prompt: card.prompt });
    } catch (e) {
      lock.current = false;
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="agent-card kind-code">
      <div className="agent-card-head">
        <Icon name="code" size={14} />
        <span>{card.answer === 'approve' ? t('CodeConfirm.approved_start') : t('CodeConfirm.confirm_before')}</span>
      </div>
      <CodeConfirmForm
        initial={{ folder: card.folder, key: card.key ?? '', provider: card.provider ?? '', label: card.model, prompt: card.prompt }}
        busy={busy}
        error={err}
        approveLabel={card.answer === 'approve' ? t('CodeConfirm.start') : t('CodeConfirm.approve')}
        onApprove={(v) => void start(v)}
        onCancel={card.answer ? undefined : () => void cancel()}
      />
    </div>
  );
}
