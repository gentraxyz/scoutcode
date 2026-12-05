// The first thing a new user sees: what Scout is for (coding on free models), over two drifting rows of the free
// models on offer, and Next.
import { useEffect, useMemo } from 'react';
import { useTranslation } from './i18n';
import { MakerIcon } from './ModelMenu';
import { SaturnScene } from './SaturnScene';
import { useCore } from './store';
import { Icon } from './widgets';

type Chip = { id: string; name: string; provider: string };

/** Shown until the model list has loaded: who makes the free models, not which ones. */
const FREE_MAKERS: Chip[] = [
  ['deepseek', 'DeepSeek'], ['qwen', 'Qwen'], ['moonshot', 'Moonshot AI'], ['z-ai', 'Z.ai'], ['minimax', 'MiniMax'],
  ['mistral', 'Mistral'], ['llama', 'Meta'], ['google', 'Google'], ['nvidia', 'NVIDIA'], ['openai', 'OpenAI'],
].map(([id, name]) => ({ id, name, provider: '' }));

/** At least this many chips in a row, so it's wider than the window before it repeats. */
const ROW_MIN = 8;

function Row({ chips, reverse }: { chips: Chip[]; reverse?: boolean }) {
  const filled: Chip[] = [];
  while (chips.length && filled.length < ROW_MIN) filled.push(...chips);
  return (
    <div className={`welcome-row${reverse ? ' reverse' : ''}`} style={{ animationDuration: `${filled.length * 5}s` }}>
      {[0, 1].map((copy) => filled.map((c, i) => (
        <span key={`${copy}-${i}`} className="welcome-chip">
          <MakerIcon id={c.id} name={c.name} provider={c.provider} size={15} />
          {c.name}
        </span>
      )))}
    </div>
  );
}

export function WelcomeIntro({ onStart }: { onStart: () => void }) {
  const { t } = useTranslation();
  const models = useCore((s) => s.models);

  const rows = useMemo(() => {
    const free = models.filter((m) => m.hosted && m.free && m.id !== 'auto').map((m) => ({ id: m.id, name: m.label, provider: 'scoutcode' }));
    const chips = free.length >= 4 ? free : FREE_MAKERS;
    const half = Math.ceil(chips.length / 2);
    return [chips.slice(0, half), chips.slice(half)];
  }, [models]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      onStart();
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [onStart]);

  return (
    <div className="welcome">
      <SaturnScene />
      <div className="welcome-hero">
        <span className="welcome-badge"><Icon name="gift" size={12} />{t('WelcomeIntro.free_badge')}</span>
        <h1 className="welcome-title">{t('WelcomeIntro.free_title')}</h1>
        <p className="welcome-tagline">{t('WelcomeIntro.free_tagline')}</p>
      </div>
      <div className="welcome-models" aria-hidden>
        <Row chips={rows[0]} />
        <Row chips={rows[1]} reverse />
      </div>
      <div className="welcome-actions">
        <button type="button" className="button primary tall welcome-start" onClick={onStart}>
          {t('btn_next')}<Icon name="arrowRight" size={14} />
        </button>
        <span className="tiny dim">{t('WelcomeIntro.free_note')}</span>
      </div>
    </div>
  );
}
