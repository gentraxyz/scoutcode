// A Code Agent an agent started, as a card in its chat: what it's doing, where, and how it's going. Pressing it opens
// the Code Agent's full chat. While it works, a purple light sweeps around its border with a soft glow, and three small
// squares pulse by "working"; waiting on you, the border is a still blue; done or failed, it's a plain card.
import { useTranslation, type TranslationKey } from '../i18n';
import { useView } from '../store';
import { Icon } from '../widgets';
import './agent.css';

type State = 'starting' | 'working' | 'asking' | 'done' | 'error';

const LABEL: Record<State, TranslationKey> = {
  starting: 'CodeAgentCard.state_starting',
  working: 'CodeAgentCard.state_working',
  asking: 'CodeAgentCard.state_asking',
  done: 'CodeAgentCard.state_done',
  error: 'CodeAgentCard.state_error',
};

const base = (path: string) => path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path;

export function CodeAgentCard({ chat, title, folder, onOpen }: { chat: string; title: string; folder?: string; onOpen: () => void }) {
  const { t } = useTranslation();
  const s = useView('sessions').find((x) => x.id === chat);
  const state: State = !s ? 'starting' : s.waiting ? 'asking' : s.running ? 'working' : s.errored ? 'error' : 'done';
  const where = s?.cwd || folder;
  const busy = state === 'working' || state === 'starting';
  return (
    <button type="button" className={`ca-card ${state}`} onClick={onOpen} title={t('CodeAgentCard.open_tip')}>
      <span className="ca-icon" aria-hidden="true">
        <Icon name={state === 'done' ? 'check' : state === 'error' ? 'close' : 'code'} size={14} />
      </span>
      <span className="ca-text">
        <span className="ca-title">{s?.title || title || t('CodeAgentCard.default_title')}</span>
        <span className="ca-meta">
          <span className="ca-state">{t(LABEL[state])}</span>
          {busy && <span className="ca-pips" aria-hidden="true"><i /><i /><i /></span>}
          {where && <span className="ca-where">{base(where)}</span>}
        </span>
      </span>
      <span className="ca-go" aria-hidden="true"><Icon name="chevronRight" size={13} /></span>
    </button>
  );
}
