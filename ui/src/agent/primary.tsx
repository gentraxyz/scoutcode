// The primary agent: the one the user picked to stand for Scout, kept on the account (the site's agent prefs,
// `primaryAgent`). While signed in, its face is the app's icon: the window and taskbar button (logo.tsx) and Scout's
// shortcuts in the Start menu, on the desktop and pinned to the taskbar (src/shortcut_icon.rs). Signed out, or with
// none picked, Scout's logo is back. After signing in, an account with agents and no primary one is asked once.
import { useEffect, useState } from 'react';
import { invoke } from '../api';
import { setAgentIcon, dataUrl } from '../logo';
import { useView } from '../store';
import { useTranslation } from '../i18n';
import { Modal, Select, Spinner } from '../widgets';
import { avatarSvg, Avatar, AvatarStill, ICON_FACES } from './Avatar';
import { setPrefs, setPrimaryAgent, useAgents, type Agent, type IconFace } from './store';

/** The primary agent, once it's in the list. */
export function usePrimaryAgent(): Agent | null {
  return useAgents((s) => (s.prefs.primaryAgent && s.list?.find((a) => a.id === s.prefs.primaryAgent)) || null);
}

/** What the shortcuts were last asked to show, so they're only changed when it differs. undefined: nothing yet this run. */
let shortcuts: string | null | undefined;
/** One invoke at a time, in the order they were asked: a revert must never finish before the apply it follows. */
let chain: Promise<void> = Promise.resolve();

/** The picture as PNG bytes, `px` square. */
function png(svg: string, px: number): Promise<number[]> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = px;
      canvas.getContext('2d')!.drawImage(img, 0, 0, px, px);
      canvas.toBlob((b) => (b ? b.arrayBuffer().then((a) => resolve(Array.from(new Uint8Array(a))), reject) : reject(new Error('No PNG'))), 'image/png');
    };
    img.onerror = () => reject(new Error('The icon could not be drawn.'));
    img.src = dataUrl(svg);
  });
}

function setShortcuts(svg: string | null) {
  if (svg === shortcuts) return;
  shortcuts = svg;
  chain = chain.then(async () => {
    // A newer ask came while this one waited: skip it.
    if (svg !== shortcuts) return;
    try {
      await invoke('set_shortcut_icon', { png: svg ? await png(svg, 256) : null });
    } catch (e) {
      console.error('set_shortcut_icon', e);
    }
  });
}

/** Keeps the app's icons on the primary agent's face, or Scout's logo without one. */
export function usePrimaryIcon() {
  const { hasKey } = useView('cfg');
  const agent = usePrimaryAgent();
  const list = useAgents((s) => s.list);
  const face = useAgents((s) => s.prefs.iconFace ?? 'dot');
  const look = hasKey && agent ? `${agent.shape} ${agent.color}` : '';
  // Signed in, the shortcuts wait for the list (kept on this PC, so it's quick), so they don't flip to the logo meanwhile.
  const settled = !hasKey || list !== null;
  useEffect(() => {
    // Outside React's render: avatarSvg renders on its own.
    const t = setTimeout(() => {
      const svg = look ? avatarSvg(agent!.shape, agent!.color, face) : null;
      setAgentIcon(svg);
      if (settled) void setShortcuts(svg);
    });
    return () => clearTimeout(t);
  }, [look, face, settled]);
}

const askedKey = (username: string) => `scout.primaryAgentAsked.${username}`;
const asked = (username: string) => {
  try {
    return localStorage.getItem(askedKey(username)) === '1';
  } catch {
    return false;
  }
};

/** After signing in: asks which agent is the primary one, once per account on this PC. */
export function PrimaryPrompt() {
  const { t } = useTranslation();
  const { hasKey, username } = useView('cfg');
  const list = useAgents((s) => s.list);
  const synced = useAgents((s) => s.synced);
  const primary = useAgents((s) => s.prefs.primaryAgent ?? null);
  const [pick, setPick] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [closed, setClosed] = useState(false);
  if (closed || !hasKey || !username || !synced || !list?.length || primary || asked(username)) return null;
  const close = () => {
    try {
      localStorage.setItem(askedKey(username), '1');
    } catch {
      /* blocked: it asks again next time */
    }
    setClosed(true);
  };
  const chosen = pick ?? list[0].id;
  const save = async () => {
    setBusy(true);
    setErr(null);
    try {
      await setPrimaryAgent(chosen);
      close();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };
  return (
    <Modal onClose={close} className="primary-dialog">
      <b className="strong big">{t('Primary.pick_title')}</b>
      <p className="small dim">{t('Primary.prompt_body')}</p>
      <div className="primary-picks">
        {list.map((a) => (
          <button key={a.id} type="button" className={`primary-pick ${a.id === chosen ? 'on' : ''}`} onClick={() => setPick(a.id)}>
            <Avatar shape={a.shape} color={a.color} size={44} />
            <span className="ellipsis">{a.name}</span>
          </button>
        ))}
      </div>
      {err && <div className="small red">{err}</div>}
      <div className="row end">
        <button type="button" className="button" disabled={busy} onClick={close}>{t('Primary.keep_logo')}</button>
        <button type="button" className="button primary" disabled={busy} onClick={() => void save()}>{busy ? <Spinner /> : t('Primary.make_primary')}</button>
      </div>
    </Modal>
  );
}

/** Settings > Agents: which agent is the primary one. */
export function PrimarySetting() {
  const { t } = useTranslation();
  const list = useAgents((s) => s.list) ?? [];
  const primary = usePrimaryAgent();
  const savedFace = useAgents((s) => s.prefs.iconFace ?? 'dot');
  const face = ICON_FACES.some((f) => f.id === savedFace) ? savedFace : 'dot';
  const [err, setErr] = useState<string | null>(null);
  const choose = (id: string | null) => {
    setErr(null);
    setPrimaryAgent(id).catch((e) => setErr(e instanceof Error ? e.message : String(e)));
  };
  const chooseFace = (id: IconFace) => {
    setErr(null);
    setPrefs({ iconFace: id }).catch((e) => setErr(e instanceof Error ? e.message : String(e)));
  };
  return (
    <div className="agent-setting column">
      <div className="agent-setting">
        <div>
          <b>{t('Agent.primary_agent')}</b>
          <div className="tiny dim">{t('Primary.setting_about')}</div>
        </div>
        <div className="row">
          {primary && <Avatar shape={primary.shape} color={primary.color} size={26} />}
          <Select className="input select" value={primary?.id ?? ''} disabled={!list.length} onChange={(e) => choose(e.target.value || null)}>
            <option value="">{t('Primary.none')}</option>
            {list.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </Select>
        </div>
      </div>
      {primary && (
        <div className="agent-setting">
          <div>
            <b>{t('Primary.icon_face')}</b>
            <div className="tiny dim">{t('Primary.face_about', { name: primary.name })}</div>
          </div>
          <div className="row">
            <AvatarStill shape={primary.shape} color={primary.color} face={face} size={26} />
            <Select className="input select" value={face} onChange={(e) => chooseFace(e.target.value as IconFace)}>
              {ICON_FACES.map((f) => <option key={f.id} value={f.id}>{t(f.name)}</option>)}
            </Select>
          </div>
        </div>
      )}
      {err && <p className="tiny agent-err">{err}</p>}
    </div>
  );
}
