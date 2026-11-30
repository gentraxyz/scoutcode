import { useEffect } from 'react';
import { act, openExternal } from './api';
import { useView } from './store';
import { Icon } from './widgets';
import { useTranslation } from './i18n';

export function VerifyAlert() {
  const { t } = useTranslation();
  const { hasKey, baseUrl } = useView('cfg');
  const { info } = useView('usage');
  useEffect(() => { if (hasKey) act('usageRefresh'); }, [hasKey]);
  const ver = info?.verification;
  if (!hasKey || !ver || ver.verified) return null;
  const site = baseUrl.replace(/\/v1\/?$/, '');
  return (
    <div className="usage-alert verify-alert" role="alert">
      <Icon name="user" size={15} />
      <div className="grow min0">
        <div className="strong small">{t('VerifyAlert.title')}</div>
        <div className="tiny dim">{t('VerifyAlert.until', { pct: Math.round(ver.unverifiedShare * 100) })}</div>
      </div>
      <button type="button" className="button primary compact" onClick={() => openExternal(`${site}/account#verify`)}>{t('VerifyAlert.verify')}</button>
    </div>
  );
}
