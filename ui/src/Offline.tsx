import { useSyncExternalStore } from 'react';
import { Icon } from './widgets';
import { useTranslation } from './i18n';

// What a lost connection looks like in errors from Rust (ureq/Windows), the CLIs (Node, Go) and the webview.
const NET_ERROR = /no such host is known|os error (11001|11002|11004|10050|10051|10065)|dns error|failed to lookup address|getaddrinfo|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|name or service not known|nodename nor servname|temporary failure in name resolution|network is unreachable|no route to host|ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED/i;

export const isNetworkError = (text: string | null | undefined): boolean => !!text && NET_ERROR.test(text);

const subscribe = (on: () => void) => {
  window.addEventListener('online', on);
  window.addEventListener('offline', on);
  return () => {
    window.removeEventListener('online', on);
    window.removeEventListener('offline', on);
  };
};

export const useOnline = (): boolean => useSyncExternalStore(subscribe, () => navigator.onLine);

/** An error line, or the "no internet" one with the original error under it when the error is a lost connection. */
export function ErrorText({ text, className = 'small red' }: { text: string; className?: string }) {
  const { t } = useTranslation();
  if (!isNetworkError(text)) return <div className={className}>{text}</div>;
  return (
    <div className="net-error" role="alert">
      <Icon name="wifiOff" size={16} />
      <div className="min0">
        <div className="small strong">{t('Offline.no_connection')}</div>
        <div className="tiny dim">{t('Offline.check')}</div>
        <div className="tiny faint net-error-detail">{text}</div>
      </div>
    </div>
  );
}

/** A corner card while the PC has no network. */
export function OfflineAlert() {
  const { t } = useTranslation();
  if (useOnline()) return null;
  return (
    <div className="usage-alert offline-alert" role="status">
      <Icon name="wifiOff" size={16} />
      <div className="grow min0">
        <div className="strong small">{t('Offline.title')}</div>
        <div className="tiny dim">{t('Offline.body')}</div>
      </div>
    </div>
  );
}
