// The primary agent: the one the user picked to stand for Scout, kept on the account (the site's agent prefs,
// `primaryAgent`). It shows as a star in the agent list.
import { useState } from 'react';
import { useTranslation } from '../i18n';
import { Select } from '../widgets';
import { Avatar } from './Avatar';
import { setPrimaryAgent, useAgents, type Agent } from './store';

/** The primary agent, once it's in the list. */
export function usePrimaryAgent(): Agent | null {
  return useAgents((s) => (s.prefs.primaryAgent && s.list?.find((a) => a.id === s.prefs.primaryAgent)) || null);
}

/** Settings > Agents: which agent is the primary one. */
export function PrimarySetting() {
  const { t } = useTranslation();
  const list = useAgents((s) => s.list) ?? [];
  const primary = usePrimaryAgent();
  const [err, setErr] = useState<string | null>(null);
  const choose = (id: string | null) => {
    setErr(null);
    setPrimaryAgent(id).catch((e) => setErr(e instanceof Error ? e.message : String(e)));
  };
  return (
    <div className="agent-setting column">
      <div className="agent-setting">
        <b>{t('Agent.primary_agent')}</b>
        <div className="row">
          {primary && <Avatar shape={primary.shape} color={primary.color} size={26} />}
          <Select className="input select" value={primary?.id ?? ''} disabled={!list.length} onChange={(e) => choose(e.target.value || null)}>
            <option value="">{t('Local.preset_none_name')}</option>
            {list.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </Select>
        </div>
      </div>
      {err && <p className="tiny agent-err">{err}</p>}
    </div>
  );
}
