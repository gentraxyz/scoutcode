// Verifying the account with this PC's TPM (gui/src/tpm.rs). An unverified account on a PC whose TPM hasn't verified
// any account yet is offered it once in a popup, and in Settings until it's done.
import { useEffect, useState, useSyncExternalStore } from 'react';
import { invoke } from './api';
import { useView } from './store';
import { Icon, Modal } from './widgets';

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

/** Whether this PC's TPM can verify the signed-in account, and how a check is going. */
export function useTpm() {
  const { hasKey } = useView('cfg');
  const { info } = useView('usage');
  const ver = info?.verification;
  const unverified = !!hasKey && !!info && !!ver && !ver.verified;
  const username = info?.username ?? '';
  useEffect(() => { if (unverified) ask(username); }, [unverified, username]);
  useSyncExternalStore(subscribe, () => `${status?.username}:${JSON.stringify(status?.value)}:${busy}:${error}:${dismissed()}`);
  const value = unverified && status?.username === username ? status.value : null;
  return { available: !!value && !value.used, busy, error, dismissed: dismissed(), unverifiedShare: ver?.unverifiedShare ?? 0.75 };
}

export function TpmPrompt() {
  const t = useTpm();
  const [open, setOpen] = useState(true);
  if (!open || !t.available || t.dismissed) return null;
  const close = () => { dismiss(); setOpen(false); };
  return (
    <Modal onClose={close} className="tpm-dialog">
      <div className="row" style={{ gap: 10, alignItems: 'center' }}>
        <Icon name="user" size={18} />
        <b className="strong big">Verify with this PC</b>
      </div>
      <p className="small dim">
        Your account gets {Math.round(t.unverifiedShare * 100)}% of the weekly desktop credit and free-model requests until it's verified.
        This PC's TPM (the security chip in it) hasn't verified an account yet, so it can verify yours in a few seconds, without linking
        another account.
      </p>
      <p className="small dim">
        Windows will ask to let Scout make changes: Scout needs administrator rights for a moment to use the TPM. It only proves the chip
        is real. Each PC can verify one account.
      </p>
      {t.error && <div className="small red">{t.error}</div>}
      <div className="row end">
        <button type="button" className="button" onClick={close} disabled={t.busy}>Not now</button>
        <button type="button" className="button primary" disabled={t.busy} onClick={verifyWithTpm}>{t.busy ? 'Verifying…' : 'Verify with this PC'}</button>
      </div>
    </Modal>
  );
}
