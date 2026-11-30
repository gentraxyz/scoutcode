// The Scout Season: Scout Points and the season's tiers, a popup like Usage. Admins set the seasons here too.
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { act, num, shortDate, usd, type AdminSeason, type AdminSeasons, type PointSource, type SeasonInfo, type SeasonReward, type SeasonTier, type SeasonTierState } from './api';
import { ui, useUi, useView } from './store';
import { ErrorBoundary } from './ErrorBoundary';
import { Icon, IconButton, Select, Spinner } from './widgets';
import { t, useTranslation } from './i18n';
import './season.css';

const DAY = 86_400_000;
const day = (iso: string | null | undefined) => (iso ? shortDate(iso.slice(0, 10)) : '');
const points = (n: number) => t(num(n) === 1 ? 'Season.points_one' : 'Season.points_many', { n: num(n).toLocaleString() });

export const rewardText = (r: SeasonReward): string => (r.kind === 'balance'
  ? t('Season.reward_balance', { amount: usd(r.amount) })
  : t(r.days === 1 ? 'Season.days_of_pass_one' : 'Season.days_of_pass_many', { n: r.days }));

function daysLeft(endsAt: string): string {
  const d = Math.ceil((Date.parse(endsAt) - Date.now()) / DAY);
  return d <= 1 ? t('Season.ends_today') : t('Season.days_left', { n: d });
}

/** One reward on a tier: what it is, and claiming it. */
function Reward({ reward, track, tier, at, pass, busy }: { reward: SeasonReward | null; track: 'free' | 'pass'; tier: SeasonTierState; at: number; pass: boolean; busy: boolean }) {
  const { t } = useTranslation();
  if (!reward) return <div className={`season-reward none ${track}`}><span className="tiny faint">{t('Season.no_reward')}</span></div>;
  const claimed = track === 'free' ? tier.claimed : tier.claimedPass;
  const locked = !tier.unlocked || (track === 'pass' && !pass);
  const balance = reward.kind === 'balance';
  return (
    <div className={`season-reward ${track} ${claimed ? 'claimed' : locked ? 'locked' : 'ready'}`} title={rewardText(reward)}>
      <span className="season-reward-icon"><Icon name={balance ? 'credit' : 'star'} size={14} /></span>
      <span className="season-reward-value">{balance ? usd(reward.amount) : t(reward.days === 1 ? 'Season.days_one' : 'Season.days_many', { n: reward.days })}</span>
      <span className="season-reward-kind">{balance ? t('Season.balance') : 'ScoutPass'}</span>
      <span className="season-reward-state">
        {claimed ? (
          <span className="row green"><Icon name="check" size={12} />{t('Season.claimed')}</span>
        ) : locked ? (
          <span className="row faint"><Icon name="lock" size={11} />{tier.unlocked ? 'ScoutPass' : t('Season.locked')}</span>
        ) : (
          <button type="button" className="button season-claim" disabled={busy} onClick={() => act('usageChange', { body: { action: 'season-claim', tier: at, track }, said: t('Season.said_claimed_tier', { reward: rewardText(reward), tier: at + 1 }) })}>
            {t('Season.claim')}
          </button>
        )}
      </span>
    </div>
  );
}

/** The season's tiers left to right, scrolled to where the user is. The mouse wheel scrolls it sideways. */
function Track({ s, frac, pass, busy }: { s: NonNullable<SeasonInfo['season']>; frac: number; pass: boolean; busy: boolean }) {
  const { t } = useTranslation();
  const strip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const box = strip.current;
    const el = box?.querySelector<HTMLElement>('.season-tier.current') ?? box?.querySelector<HTMLElement>('.season-tier:last-child');
    if (box && el) box.scrollLeft = el.offsetLeft - box.clientWidth / 2 + el.clientWidth / 2;
  }, [s.id]);
  useEffect(() => {
    const box = strip.current;
    if (!box) return;
    // Sideways only while there's further to go, so the page still scrolls past the ends.
    const wheel = (e: WheelEvent) => {
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
      const max = box.scrollWidth - box.clientWidth;
      if ((e.deltaY < 0 && box.scrollLeft <= 0) || (e.deltaY > 0 && box.scrollLeft >= max - 1)) return;
      e.preventDefault();
      box.scrollLeft += e.deltaY;
    };
    box.addEventListener('wheel', wheel, { passive: false });
    return () => box.removeEventListener('wheel', wheel);
  }, []);
  const current = s.tiers.findIndex((x) => !x.unlocked);
  return (
    <div className="season-track-wrap">
      <div className="season-track-labels">
        <span className="season-track-label"><Icon name="gift" size={13} />{t('Season.free')}</span>
        <span className="season-track-label pass"><Icon name="star" size={13} />ScoutPass</span>
      </div>
      <div className="season-track" ref={strip}>
        {s.tiers.map((tier, i) => (
          <div key={i} className={`season-tier ${tier.unlocked ? 'unlocked' : ''} ${i === current ? 'current' : ''}`}>
            <div className="season-tier-head">
              <span className="season-tier-line" style={{ '--f': tier.unlocked ? 1 : i === current ? frac : 0 } as CSSProperties}><span /></span>
              <span className="season-tier-num">{i + 1}</span>
              <span className="tiny dim">{t('Season.pts', { n: num(tier.points).toLocaleString() })}</span>
            </div>
            <Reward reward={tier.free} track="free" tier={tier} at={i} pass={pass} busy={busy} />
            <Reward reward={tier.pass} track="pass" tier={tier} at={i} pass={pass} busy={busy} />
          </div>
        ))}
      </div>
    </div>
  );
}

function PassStatus({ info }: { info: SeasonInfo }) {
  const { t } = useTranslation();
  if (info.scoutPassForever) return <span className="season-chip pass"><Icon name="star" size={12} />ScoutPass</span>;
  if (info.scoutPass) return <span className="season-chip pass"><Icon name="star" size={12} />{t('Season.pass_until', { date: day(info.scoutPassUntil) })}</span>;
  return (
    <span className="row min0 season-nopass">
      <span className="season-chip"><Icon name="lock" size={11} />{t('Season.no_pass')}</span>
      <span className="tiny dim ellipsis">{t('Season.gold_note')}</span>
    </span>
  );
}

function Stat({ value, label }: { value: ReactNode; label: string }) {
  return <div className="season-stat"><b>{value}</b><span className="tiny dim">{label}</span></div>;
}

function SeasonBody() {
  const { t } = useTranslation();
  const { hasKey } = useView('cfg');
  const { info: usage, busy, message } = useView('usage');
  useEffect(() => { if (hasKey) act('usageRefresh'); }, [hasKey]);
  if (!hasKey) return <p className="muted">{t('Season.sign_in')}</p>;
  if (!usage) return busy ? <Spinner size={16} /> : null;
  const info = usage.season;
  if (!info) return <p className="muted">{t('Season.no_server_support')}</p>;
  const s = info.season;
  const prev = s && s.tier > 0 ? s.tiers[s.tier - 1].points : 0;
  const frac = !s ? 0 : s.nextPoints === null ? 1 : Math.max(0, Math.min(1, (info.points - prev) / Math.max(1, s.nextPoints - prev)));
  return (
    <div className="stack season">
      {s ? (
        <section className="season-hero">
          <div className="season-hero-head">
            <div className="min0">
              <div className="season-eyebrow">{t('Season.eyebrow', { start: day(s.startsAt), end: day(s.endsAt) })}</div>
              <h2 className="season-name ellipsis">{s.name}</h2>
            </div>
            <span className="season-chip"><Icon name="clock" size={12} />{daysLeft(s.endsAt)}</span>
          </div>
          <div className="season-stats">
            <Stat value={<>{s.tier}<span className="season-stat-of"> / {s.tiers.length}</span></>} label={t('Season.tier')} />
            <Stat value={num(info.points).toLocaleString()} label={t('Season.season_points')} />
            <Stat value={num(info.total).toLocaleString()} label={t('Season.all_time_points')} />
          </div>
          <div className="season-progress">
            <div className="season-bar" style={{ '--f': frac } as CSSProperties}><span /></div>
            <div className="season-between tiny">
              <span className="dim">{s.nextPoints === null ? t('Season.all_unlocked', { n: s.tiers.length }) : t('Season.tier_n', { n: s.tier })}</span>
              {s.nextPoints !== null && <span className="muted"><b className="strong">{points(s.nextPoints - info.points)}</b> {t('Season.to_tier', { n: s.tier + 1 })}</span>}
            </div>
          </div>
          <div className="season-hero-foot">
            <PassStatus info={info} />
            {info.claimable > 0 && (
              <button type="button" className="button season-claim-all" disabled={busy} onClick={() => act('usageChange', { body: { action: 'season-claim' }, said: t(info.claimable === 1 ? 'Season.said_claimed_one' : 'Season.said_claimed_many', { n: info.claimable }) })}>
                <Icon name="gift" size={14} />{info.claimable === 1 ? t('Season.claim_reward') : t('Season.claim_all', { n: info.claimable })}
              </button>
            )}
          </div>
        </section>
      ) : (
        <section className="season-hero">
          <div className="season-eyebrow">{t('Season.title')}</div>
          <h2 className="season-name">{t('Season.none_now')}</h2>
          <p className="small dim season-hero-note">
            {info.next ? t('Season.next_starts', { name: info.next.name, date: day(info.next.startsAt) }) : t('Season.next_unannounced')}
            {t('Season.points_until', { points: points(info.total) })}
          </p>
        </section>
      )}
      {message && <div className={`season-message small ${message[0] ? 'ok' : 'bad'}`}>{message[1]}</div>}

      {s && (
        <section className="season-section">
          <div className="season-section-head">
            <h3>{t('Season.rewards')}</h3>
            <span className="tiny dim">{t('Season.rewards_note')}</span>
          </div>
          <Track s={s} frac={frac} pass={info.scoutPass} busy={busy} />
        </section>
      )}

      <section className="season-section">
        <div className="season-section-head"><h3>{t('Season.earn')}</h3></div>
        <div className="season-earn">
          {info.earn.map((e) => (
            <div key={e.id} className="season-earn-item">
              <span className="grow small">{e.label}</span>
              <b className="season-plus">+{num(e.points).toLocaleString()}</b>
            </div>
          ))}
        </div>
      </section>

      {info.recent.length > 0 && (
        <section className="season-section">
          <div className="season-section-head"><h3>{t('Season.recent')}</h3></div>
          <div className="season-list">
            {info.recent.map((r, i) => (
              <div key={i} className="season-list-row">
                <span className="grow small ellipsis">{r.label}{r.note ? <span className="dim"> · {r.note}</span> : null}</span>
                <span className="tiny dim season-date">{day(r.at)}</span>
                <b className={`season-plus ${r.points < 0 ? 'minus' : ''}`}>{r.points < 0 ? '' : '+'}{num(r.points).toLocaleString()}</b>
              </div>
            ))}
          </div>
        </section>
      )}
      {usage.admin && usage.seasons && <ErrorBoundary what={t('Season.admin_what')}><SeasonAdmin seasons={usage.seasons} busy={busy} /></ErrorBoundary>}
    </div>
  );
}

// ---------- admins: setting seasons ----------

type DraftReward = { kind: 'none' | 'balance' | 'scoutpass'; value: string };
type DraftTier = { points: string; free: DraftReward; pass: DraftReward };
type Draft = { id?: string; name: string; startsAt: string; endsAt: string; tiers: DraftTier[]; points: Record<string, string> };

const NONE: DraftReward = { kind: 'none', value: '' };
const toDraftReward = (r: SeasonReward | null): DraftReward => (!r ? NONE : r.kind === 'balance' ? { kind: 'balance', value: String(r.amount) } : { kind: 'scoutpass', value: String(r.days) });
const fromDraftReward = (r: DraftReward): SeasonReward | null => (r.kind === 'none' ? null : r.kind === 'balance' ? { kind: 'balance', amount: Number(r.value) } : { kind: 'scoutpass', days: Number(r.value) });
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** A season to start from: 20 tiers 40 points apart, balance on the way and ScoutPass at tiers 10 and 20. */
function starterTiers(count = 20, step = 40): DraftTier[] {
  return Array.from({ length: count }, (_, i) => {
    const n = i + 1;
    const free: DraftReward = n % 10 === 0 ? { kind: 'scoutpass', value: n === count ? '7' : '3' } : n % 2 ? { kind: 'balance', value: '0.1' } : NONE;
    return { points: String(step * n), free, pass: { kind: 'balance', value: n === count ? '1' : '0.2' } };
  });
}

function draftOf(s: AdminSeason | null, all: AdminSeasons): Draft {
  const points = Object.fromEntries(all.sources.map((p) => [p.id, String(s?.points[p.id] ?? p.points)]));
  if (s) return { id: s.id, name: s.name, startsAt: s.startsAt.slice(0, 10), endsAt: s.endsAt.slice(0, 10), tiers: s.tiers.map((x: SeasonTier) => ({ points: String(x.points), free: toDraftReward(x.free), pass: toDraftReward(x.pass) })), points };
  // A new season starts when the last one ends, or today.
  const start = Math.max(Date.parse(isoDay(Date.now())), ...all.list.map((x) => Date.parse(x.endsAt)));
  return { name: t('Season.default_name', { n: all.list.length + 1 }), startsAt: isoDay(start), endsAt: isoDay(start + 30 * DAY), tiers: starterTiers(), points };
}

function RewardEdit({ value, onChange }: { value: DraftReward; onChange: (r: DraftReward) => void }) {
  const { t } = useTranslation();
  return (
    <div className="row season-reward-edit">
      <Select className="input select" value={value.kind} onChange={(e) => onChange({ kind: e.target.value as DraftReward['kind'], value: '' })}>
        <option value="none">{t('Season.nothing')}</option>
        <option value="balance">{t('Season.balance')}</option>
        <option value="scoutpass">ScoutPass</option>
      </Select>
      {value.kind !== 'none' && <input className="input field-70" placeholder={value.kind === 'balance' ? 'USD' : t('Season.days_ph')} value={value.value} onChange={(e) => onChange({ ...value, value: e.target.value })} />}
    </div>
  );
}

function SeasonEditor({ draft, setDraft, sources, busy, onDone }: { draft: Draft; setDraft: (d: Draft) => void; sources: AdminSeasons['sources']; busy: boolean; onDone: () => void }) {
  const { t } = useTranslation();
  const [count, setCount] = useState(String(draft.tiers.length));
  const [step, setStep] = useState('40');
  const [error, setError] = useState<string | null>(null);
  const tier = (i: number, patch: Partial<DraftTier>) => setDraft({ ...draft, tiers: draft.tiers.map((x, j) => (j === i ? { ...x, ...patch } : x)) });
  const remake = (rewards: boolean) => {
    const n = Number(count);
    const p = Number(step);
    if (!Number.isInteger(n) || n < 1 || n > 200 || !Number.isInteger(p) || p < 1) return setError(t('Season.tiers_error'));
    setError(null);
    const starter = starterTiers(n, p);
    setDraft({ ...draft, tiers: starter.map((x, i) => (rewards ? x : { ...x, free: draft.tiers[i]?.free ?? NONE, pass: draft.tiers[i]?.pass ?? NONE })) });
  };
  const save = () => {
    const season = {
      id: draft.id,
      name: draft.name,
      startsAt: draft.startsAt,
      endsAt: draft.endsAt,
      tiers: draft.tiers.map((x) => ({ points: Number(x.points), free: fromDraftReward(x.free), pass: fromDraftReward(x.pass) })),
      points: Object.fromEntries(Object.entries(draft.points).map(([k, v]) => [k, Number(v)])),
    };
    act('usageChange', { body: { action: 'season-save', season }, said: t('Season.said_saved', { name: draft.name }) });
    onDone();
  };
  return (
    <div className="season-editor">
      <div className="season-editor-title">{draft.id ? t('Season.editing', { name: draft.name }) : t('Season.new_season')}</div>

      <div className="season-fields">
        <label className="season-field grow"><span>{t('Season.name')}</span><input className="input" placeholder={t('Season.name')} value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} /></label>
        <label className="season-field"><span>{t('Season.starts')}</span><input className="input" type="date" value={draft.startsAt} onChange={(e) => setDraft({ ...draft, startsAt: e.target.value })} /></label>
        <label className="season-field"><span>{t('Season.ends')}</span><input className="input" type="date" value={draft.endsAt} onChange={(e) => setDraft({ ...draft, endsAt: e.target.value })} /></label>
      </div>
      <div className="tiny dim">{t('Season.utc_note')}</div>

      <div className="season-editor-group">
        <div className="season-editor-label">{t('Season.points_per_action')}</div>
        <div className="season-points-edit">
          {sources.map((p) => (
            <label key={p.id} className="season-points-row small">
              <span className="grow ellipsis">{p.label}</span>
              <input className="input field-70" value={draft.points[p.id] ?? ''} onChange={(e) => setDraft({ ...draft, points: { ...draft.points, [p.id as PointSource]: e.target.value } })} />
            </label>
          ))}
        </div>
      </div>

      <div className="season-editor-group">
        <div className="season-between">
          <div className="season-editor-label">{t('Season.tiers_count', { n: draft.tiers.length })}</div>
          <div className="row wrap season-generate">
            <input className="input field-70" placeholder={t('Season.tiers_ph')} value={count} onChange={(e) => setCount(e.target.value)} />
            <span className="small dim">{t('Season.tiers_unit')}</span>
            <input className="input field-70" placeholder={t('Season.points_label')} value={step} onChange={(e) => setStep(e.target.value)} />
            <span className="small dim">{t('Season.points_apart')}</span>
            <button type="button" className="button compact" onClick={() => remake(false)}>{t('Season.space_out')}</button>
            <button type="button" className="button compact" onClick={() => remake(true)}>{t('Season.starter_rewards')}</button>
          </div>
        </div>
        {error && <div className="small red">{error}</div>}
        <div className="season-edit-tiers">
          <div className="season-edit-tier head tiny dim"><span>{t('Season.col_num')}</span><span>{t('Season.points_label')}</span><span>{t('Season.col_free')}</span><span>{t('Season.col_pass')}</span><span /></div>
          {draft.tiers.map((x, i) => (
            <div key={i} className="season-edit-tier">
              <span className="tiny dim">{i + 1}</span>
              <input className="input" value={x.points} onChange={(e) => tier(i, { points: e.target.value })} />
              <RewardEdit value={x.free} onChange={(free) => tier(i, { free })} />
              <RewardEdit value={x.pass} onChange={(pass) => tier(i, { pass })} />
              <IconButton icon="trash" tip={t('Season.remove_tier')} size={26} onClick={() => setDraft({ ...draft, tiers: draft.tiers.filter((_, j) => j !== i) })} />
            </div>
          ))}
        </div>
      </div>

      <div className="row season-editor-foot">
        <button type="button" className="button compact" onClick={() => {
          const last = Number(draft.tiers[draft.tiers.length - 1]?.points) || 0;
          setDraft({ ...draft, tiers: [...draft.tiers, { points: String(last + (Number(step) || 40)), free: NONE, pass: NONE }] });
        }}><Icon name="plus" size={13} />{t('Season.add_tier')}</button>
        <span className="grow" />
        <button type="button" className="button ghost" onClick={onDone}>{t('Season.cancel')}</button>
        <button type="button" className="button primary" disabled={busy} onClick={save}>{t('Season.save_season')}</button>
      </div>
    </div>
  );
}

function SeasonAdmin({ seasons, busy }: { seasons: AdminSeasons; busy: boolean }) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [user, setUser] = useState('');
  const [give, setGive] = useState('');
  const now = Date.now();
  const givePoints = () => {
    const n = Number(give);
    if (!user.trim() || !Number.isInteger(n) || n === 0) return;
    act('usageChange', { body: { action: 'season-give-points', username: user.trim(), points: n }, said: n > 0 ? t('Season.said_gave', { n: Math.abs(n), user: user.trim() }) : t('Season.said_took', { n: Math.abs(n), user: user.trim() }) });
    setGive('');
  };
  return (
    <fieldset className="admin season-admin" disabled={busy}>
      <div className="season-section-head">
        <h3>{t('Season.admin_title')}</h3>
        {!draft && <button type="button" className="button compact" onClick={() => setDraft(draftOf(null, seasons))}><Icon name="plus" size={13} />{t('Season.new_season')}</button>}
      </div>
      <div className="tiny dim">{t('Season.admin_note')}</div>
      <div className="season-list">
        {seasons.list.map((s) => {
          const running = s.id === seasons.currentId;
          const upcoming = !running && Date.parse(s.startsAt) > now;
          const label = running ? t('Season.running') : upcoming ? t('Season.upcoming') : t('Season.ended');
          return (
            <div key={s.id} className="season-list-row">
              <div className="grow min0">
                <div className="row small strong"><span className="ellipsis">{s.name}</span><span className={`badge ${running ? '' : upcoming ? 'paid' : 'warn'}`}>{label}</span></div>
                <div className="tiny dim">{t('Season.row_meta', {
                  start: day(s.startsAt),
                  end: day(s.endsAt),
                  tiers: s.tiers.length,
                  points: num(s.tiers[s.tiers.length - 1]?.points).toLocaleString(),
                  players: s.players === 1 ? t('Season.player_one', { n: s.players }) : t('Season.player_many', { n: s.players }),
                })}</div>
              </div>
              <button type="button" className="button compact" onClick={() => { setDraft(draftOf(s, seasons)); setConfirm(null); }}>{t('Season.edit')}</button>
              <button type="button" className={`button compact ${confirm === s.id ? 'danger' : 'ghost'}`} onClick={() => {
                if (confirm !== s.id) return setConfirm(s.id);
                setConfirm(null);
                act('usageChange', { body: { action: 'season-delete', id: s.id }, said: t('Season.said_deleted', { name: s.name }) });
              }}>{confirm === s.id ? t('Season.confirm_delete') : t('Season.delete')}</button>
            </div>
          );
        })}
        {!seasons.list.length && <div className="season-list-row small dim">{t('Season.no_seasons')}</div>}
      </div>
      {draft && <SeasonEditor key={draft.id ?? 'new'} draft={draft} setDraft={setDraft} sources={seasons.sources} busy={busy} onDone={() => setDraft(null)} />}
      <div className="season-editor-group">
        <div className="season-editor-label">{t('Season.give_points')} <span className="dim">{t('Season.negative_takes')}</span></div>
        <div className="row wrap">
          <input className="input field-180" placeholder={t('Season.username')} value={user} onChange={(e) => setUser(e.target.value)} />
          <input className="input field-70" placeholder={t('Season.points_label')} value={give} onChange={(e) => setGive(e.target.value)} />
          <button type="button" className="button" onClick={givePoints}>{t('Season.give')}</button>
        </div>
      </div>
    </fieldset>
  );
}

/** The Scout Season: a popup in the middle of the window, like Usage. Closed with its X, Esc, or a click outside it. */
export function SeasonPopup() {
  const { t } = useTranslation();
  const open = useUi((u) => u.seasonOpen);
  const close = () => ui.set({ seasonOpen: false });
  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || document.querySelector('.modal-back:not(.season-backdrop)')) return;
      e.preventDefault();
      close();
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [open]); // eslint-disable-line
  if (!open) return null;
  return (
    <div className="modal-back season-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) close(); }}>
      <div className="modal settings settings-modal usage-modal season-modal" role="dialog" aria-modal aria-label={t('Season.title')}>
        <header className="settings-bar">
          <Icon name="star" size={15} />
          <b className="chat-title">{t('Season.title')}</b>
          <span className="grow" />
          <span className="tiny dim usage-exit-hint">{t('Season.press')} <kbd>Esc</kbd> {t('Season.close_hint')}</span>
          <button type="button" className="settings-close" onClick={close} title={t('Season.close')} aria-label={t('Season.close_aria')}><Icon name="close" size={14} /></button>
        </header>
        <div className="settings-scroll">
          <div className="settings-page">
            <ErrorBoundary what={t('Season.the_season')}><SeasonBody /></ErrorBoundary>
          </div>
        </div>
      </div>
    </div>
  );
}
