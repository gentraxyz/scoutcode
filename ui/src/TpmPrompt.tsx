// Verifying the account with this PC's TPM (gui/src/tpm.rs). An unverified account on a PC whose TPM hasn't verified
// any account yet is offered it once in a popup, and in Settings until it's done.
import { useEffect, useState, useSyncExternalStore } from 'react';
import { invoke } from './api';
import { useView } from './store';
import { Icon, Modal } from './widgets';
import { useTranslation } from './i18n';

const KEY = 'scout.tpmPrompt';
/** null: no TPM Scout can use (or not on Windows). */
type Status = { used: boolean; mine: boolean } | null;

const listeners = new Set<() => void>();
let status: { username: string; value: Status } | null = null;
let asking = false;
let busy = false;
let error: string | null = null;
const notify = () => listeners.forEach((f) => f());
const subscribe = (f: () => void) => { listeners.add(f); return () => listeners.delete(f); };

function dismissed(): boolean {
  try {
    return localStorage.getItem(KEY) === 'dismissed';
  } catch {
    return false;
  }
}

function dismiss() {
  try {
    localStorage.setItem(KEY, 'dismissed');
  } catch {
    /* blocked: it shows again next time */
  }
  notify();
}

function ask(username: string) {
  if (asking || status?.username === username) return;
  asking = true;
  invoke<Status>('tpm_status')
    .then((value) => { status = { username, value }; }, () => { status = { username, value: null }; })
    .finally(() => { asking = false; notify(); });
}

/** Has Windows ask for administrator rights once, then proves the TPM to the server. */
export function verifyWithTpm() {
  if (busy) return;
  busy = true;
  error = null;
  notify();
  invoke('tpm_verify')
    .then(() => { if (status) status = { ...status, value: { used: true, mine: true } }; }, (e) => { error = String(e); })
    .finally(() => { busy = false; notify(); });
}

/** Whether this PC's TPM can verify the signed-in account, and how a check is going. `probe` asks even after the
 * popup was dismissed (Settings > Account does, so the offer stays there); the popup itself doesn't, so "Not now"
 * means the TPM's hash stops going to the server at every launch. */
export function useTpm(probe = false) {
  const { hasKey } = useView('cfg');
  const { info } = useView('usage');
  const ver = info?.verification;
  const unverified = !!hasKey && !!info && !!ver && !ver.verified;
  const username = info?.username ?? '';
  useEffect(() => { if (unverified && (probe || !dismissed())) ask(username); }, [unverified, username, probe]);
  useSyncExternalStore(subscribe, () => `${status?.username}:${JSON.stringify(status?.value)}:${busy}:${error}:${dismissed()}`);
  const value = unverified && status?.username === username ? status.value : null;
  return { available: !!value && !value.used, busy, error, dismissed: dismissed(), unverifiedShare: ver?.unverifiedShare ?? 0.75 };
}

export function TpmPrompt() {
  const { t } = useTranslation();
  const tpm = useTpm();
  const [open, setOpen] = useState(true);
  if (!open || !tpm.available || tpm.dismissed) return null;
  const close = () => { dismiss(); setOpen(false); };
  return (
    <Modal onClose={close} className="tpm-dialog">
      <div className="row" style={{ gap: 10, alignItems: 'center' }}>
        <Icon name="user" size={18} />
        <b className="strong big">{t('TpmPrompt.verify')}</b>
      </div>
      <p className="small dim">
        {t('TpmPrompt.account_share', { pct: Math.round(tpm.unverifiedShare * 100) })}
      </p>
      <p className="small dim">
        {t('TpmPrompt.windows_ask')}
      </p>
      {tpm.error && <div className="small red">{tpm.error}</div>}
      <div className="row end">
        <button type="button" className="button" onClick={close} disabled={tpm.busy}>{t('TpmPrompt.not_now')}</button>
        <button type="button" className="button primary" disabled={tpm.busy} onClick={verifyWithTpm}>{tpm.busy ? t('TpmPrompt.verifying') : t('TpmPrompt.verify')}</button>
      </div>
    </Modal>
  );
}
