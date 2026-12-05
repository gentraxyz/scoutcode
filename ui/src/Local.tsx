// Local models with llama.cpp. Most people only ever see QuickSetup: Scout picks the model that suits this PC, and one
// button installs llama.cpp, downloads it and moves the chat to it. Getting more models (Scout's list, or any GGUF on
// Hugging Face) is in the model menu and Settings; how llama.cpp runs is under Advanced in Settings.
import { useState } from 'react';
import { act, gb, invoke, type Fit, type HfFile, type HfRepo, type LocalSettings, type LocalView } from './api';
import { t, useTranslation, type TranslationKey } from './i18n';
import { useView } from './store';
import { Icon, Select, Spinner, Toggle } from './widgets';

export const LOCAL_NOTE = 'Local.note' as TranslationKey;

const CONTEXTS = [4096, 8192, 16384, 32768, 65536];
const THINKING: { tokens: number; name: TranslationKey }[] = [
  { tokens: 0, name: 'Local.think_none' as TranslationKey },
  { tokens: 512, name: 'Local.think_512' as TranslationKey },
  { tokens: 1024, name: 'Local.think_1024' as TranslationKey },
  { tokens: 4096, name: 'Local.think_4096' as TranslationKey },
  { tokens: -1, name: 'Local.think_unlimited' as TranslationKey },
];
const PRESETS: { id: LocalSettings['tools']; name: TranslationKey; about: TranslationKey }[] = [
  { id: 'none', name: 'Local.preset_none_name' as TranslationKey, about: 'Local.preset_none_about' as TranslationKey },
  { id: 'essential', name: 'Local.preset_essential_name' as TranslationKey, about: 'Local.preset_essential_about' as TranslationKey },
  { id: 'standard', name: 'Local.preset_standard_name' as TranslationKey, about: 'Local.preset_standard_about' as TranslationKey },
  { id: 'full', name: 'Local.preset_full_name' as TranslationKey, about: 'Local.preset_full_about' as TranslationKey },
];
const FIT_LABEL: Record<Fit, TranslationKey> = {
  good: 'Local.fit_good' as TranslationKey,
  slow: 'Local.fit_slow' as TranslationKey,
  big: 'Local.fit_big' as TranslationKey,
};
const FIT_ORDER: Record<Fit, number> = { good: 0, slow: 1, big: 2 };

function pct(done: number, total: number): string {
  return total ? `${Math.floor((done / total) * 100)}%` : gb(done);
}

function Row({ title, sub, children }: { title: string; sub?: string; children?: React.ReactNode }) {
  return (
    <div className="setting-row">
      <div className="grow min0"><div className="setting-title">{title}</div>{sub && <div className="small dim pre-wrap">{sub}</div>}</div>
      {children && <div className="row setting-control">{children}</div>}
    </div>
  );
}

function Bar({ done, total }: { done: number; total: number }) {
  return <div className="local-bar" role="progressbar" aria-valuenow={total ? Math.round((done / total) * 100) : 0} aria-valuemin={0} aria-valuemax={100}><i style={{ width: total ? `${(done / total) * 100}%` : '0%' }} /></div>;
}

function FitPill({ fit, best }: { fit: Fit; best?: boolean }) {
  const { t } = useTranslation();
  return <span className={`fit-pill ${best ? 'best' : fit}`}>{best ? t('Local.best_for_pc') : t(FIT_LABEL[fit])}</span>;
}

/** "this PC (NVIDIA GeForce RTX 3060, 12 GB)", or with no GPU, its memory. */
function thisPc(hw: LocalView['hardware']): string {
  if (hw.shared) return t('Local.pc_mac', { ram: hw.ramGb });
  if (hw.gpuGb > 0) return hw.gpuName ? t('Local.pc_gpu_named', { name: hw.gpuName, gb: hw.gpuGb }) : t('Local.pc_gpu', { gb: hw.gpuGb });
  return hw.ramGb ? t('Local.pc_no_gpu', { ram: hw.ramGb }) : t('Local.pc_plain');
}

function engineInstalled(local: LocalView): boolean {
  return local.backends.some((b) => b.id === local.backend && b.installed);
}

/** The size of llama.cpp's download when it isn't installed yet, else 0. */
function engineSize(local: LocalView): number {
  return engineInstalled(local) ? 0 : local.backends.find((b) => b.id === local.backend)?.size ?? 0;
}

/** Quick setup's progress: one bar over llama.cpp and the model. */
function SetupProgress({ s }: { s: NonNullable<LocalView['setup']> }) {
  const { t } = useTranslation();
  return (
    <div className="local-quick stack">
      <div className="row">
        <Spinner />
        <b className="strong grow ellipsis">{s.phase === 'engine' ? t('Local.progress_engine', { name: s.name }) : t('Local.progress_download', { name: s.name })}</b>
        <span className="small mono">{pct(s.done, s.total)}</span>
        <button type="button" className="button compact" onClick={() => act('localCancelSetup')}>{t('Local.pause')}</button>
      </div>
      <Bar done={s.done} total={s.total} />
      <div className="tiny dim">{t('Local.progress_detail', { done: gb(s.done), total: gb(s.total) })}</div>
    </div>
  );
}

/** The one-button setup: the model Scout picked for this PC, and Set up. */
function QuickSetup() {
  const { t } = useTranslation();
  const local = useView('local');
  const models = useView('cfg').local.models;
  const rec = local.curated.find((c) => c.id === local.recommended);
  if (local.setup) return <SetupProgress s={local.setup} />;
  if (!local.backends.length) return <p className="small red">{t('Local.no_build')}</p>;
  if (models.length > 0) {
    return (
      <div className="linked-line">
        <Icon name="check" size={16} />
        <div className="stack tight">
          <b className="strong">{models.length === 1 ? t('Local.one_ready', { name: models[0].name }) : t('Local.models_ready', { n: models.length })}</b>
          <span className="small dim">{t('Local.runs_here')}</span>
        </div>
      </div>
    );
  }
  if (!rec) {
    return <p className="small dim">{local.setupError ?? t('Local.no_memory')}</p>;
  }
  const size = rec.size + engineSize(local);
  return (
    <div className="local-quick stack">
      <div className="tiny dim">{t('Local.picked_for', { pc: thisPc(local.hardware) })}</div>
      <div className="row">
        <div className="grow min0 stack tight">
          <b className="strong big">{rec.name}</b>
          <span className="small dim">{rec.about}</span>
        </div>
      </div>
      <div className="row">
        <button type="button" className="button primary" onClick={() => act('localSetup', { model: null })}>
          {local.setupError ? t('Local.try_again') : t('Local.set_up')}
        </button>
        <span className="small dim">{t('Local.download_once', { size: gb(size) })}</span>
      </div>
      {local.setupError && <div className="small red">{local.setupError}</div>}
    </div>
  );
}

/** Scout's own models, best for this PC first. `viaSetup` moves the chat to the one picked, as onboarding wants. */
function ModelList({ viaSetup = false }: { viaSetup?: boolean }) {
  const { t } = useTranslation();
  const local = useView('local');
  const busy = !!local.setup && !engineInstalled(local);
  const list = local.curated
    .filter((c) => !c.have)
    .sort((a, b) => (a.id === local.recommended ? -1 : b.id === local.recommended ? 1 : FIT_ORDER[a.fit] - FIT_ORDER[b.fit] || a.size - b.size));
  if (!list.length) return <p className="small dim">{t('Local.all_have')}</p>;
  return (
    <>
      {list.map((c) => {
        const inSetup = local.setup?.model === c.id ? local.setup : null;
        const d = local.downloads[c.id] ?? inSetup;
        const err = local.downloadErrors[c.id];
        const get = () => (viaSetup ? act('localSetup', { model: c.id }) : act('localDownload', { id: c.id }));
        return (
          <div key={c.id} className={`stack${c.fit === 'big' ? ' local-dim' : ''}`}>
            <Row title={`${c.name} · ${gb(c.size)}`} sub={c.about}>
              <FitPill fit={c.fit} best={c.id === local.recommended} />
              {d ? (
                <button type="button" className="button square" onClick={() => (inSetup ? act('localCancelSetup') : act('localCancelDownload', { id: c.id }))}>
                  <span className="square-progress"><Spinner size={12} />{pct(d.done, d.total)}</span>
                  {t('Local.pause')}
                </button>
              ) : <button type="button" className="button square" disabled={busy} onClick={get}><Icon name="download" size={20} />{t('Local.download')}</button>}
            </Row>
            {err && <div className="small red">{err}</div>}
          </div>
        );
      })}
    </>
  );
}

/** The file to offer first: a Q4_K_M that fits, else the largest that runs well, else the smallest. */
function defaultFile(files: HfFile[]): string | null {
  const ok = files.filter((f) => !f.split);
  const good = ok.filter((f) => f.fit === 'good');
  return (good.find((f) => f.quant === 'Q4_K_M') ?? good[good.length - 1] ?? ok[0])?.path ?? null;
}

/** Any GGUF on Hugging Face, from a link or "owner/name". */
function HuggingFace() {
  const { t } = useTranslation();
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [repo, setRepo] = useState<HfRepo | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const find = () => {
    if (!input.trim() || loading) return;
    setLoading(true); setError(null); setRepo(null);
    invoke<HfRepo>('local_hf_files', { input })
      .then((r) => { setRepo(r); setPicked(r.file ?? defaultFile(r.files)); })
      .catch((e) => setError(String(e)))
      .finally(() => setLoading(false));
  };
  const file = repo?.files.find((f) => f.path === picked);
  return (
    <details className="local-more">
      <summary className="small">{t('Local.hf_summary')}</summary>
      <div className="stack">
        <div className="small dim">{t('Local.hf_paste')}</div>
        <div className="row">
          <input className="input grow" placeholder="huggingface.co/owner/model-GGUF" value={input} onChange={(e) => setInput(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && find()} />
          <button type="button" className="button" disabled={!input.trim() || loading} onClick={find}>{loading ? <Spinner size={12} /> : t('Local.find_files')}</button>
        </div>
        {error && <div className="small red">{error}</div>}
        {repo && (
          <>
            <div className="row">
              <Select className="input select grow" aria-label={t('Local.file_label')} value={picked ?? ''} onChange={(e) => setPicked(e.target.value)}>
                {repo.files.map((f) => (
                  <option key={f.path} value={f.path} disabled={f.split}>
                    {`${f.quant ?? f.path} · ${gb(f.size)} · ${f.split ? t('Local.split_unsupported') : t(FIT_LABEL[f.fit])}`}
                  </option>
                ))}
              </Select>
              <button type="button" className="button primary square" disabled={!file}
                onClick={() => file && act('localDownloadHf', { repo: repo.repo, path: file.path, sha256: file.sha256, size: file.size })}>
                <Icon name="download" size={20} />{t('Local.download')}
              </button>
            </div>
            {file && <div className="tiny dim mono ellipsis" title={file.path}>{repo.repo}/{file.path}</div>}
            <div className="tiny dim">{t('Local.hf_untried')}</div>
          </>
        )}
      </div>
    </details>
  );
}

/** The user's models, and downloads of models that aren't in Scout's list. */
function YourModels() {
  const { t } = useTranslation();
  const cfg = useView('cfg').local;
  const local = useView('local');
  const curated = new Set(local.curated.map((c) => c.id));
  const other = Object.entries(local.downloads).filter(([id]) => !curated.has(id));
  const otherErrors = Object.entries(local.downloadErrors).filter(([id]) => !curated.has(id));
  if (!cfg.models.length && !other.length && !otherErrors.length) return null;
  return (
    <>
      <div className="setting-title">{t('Local.your_models')}</div>
      {cfg.models.map((m) => (
        <Row key={m.id} title={m.name} sub={`${gb(m.size)} · ${m.path}`}>
          <button type="button" className="button" onClick={() => act('localRemove', { id: m.id })}>{t('Local.remove')}</button>
        </Row>
      ))}
      {other.map(([id, d]) => (
        <Row key={id} title={d.name} sub={t('Local.downloading_of', { done: gb(d.done), total: gb(d.total) })}>
          <button type="button" className="button square" onClick={() => act('localCancelDownload', { id })}>
            <span className="square-progress"><Spinner size={12} />{pct(d.done, d.total)}</span>
            {t('Local.pause')}
          </button>
        </Row>
      ))}
      {otherErrors.map(([id, e]) => <div key={id} className="small red">{e}</div>)}
    </>
  );
}

/** Scout's list, Hugging Face, and a file the user already has. `setup` shows quick setup's progress, where no
 *  QuickSetup card already does. */
function GetMore({ setup }: { setup: boolean }) {
  const { t } = useTranslation();
  const [error, setError] = useState<string | null>(null);
  const addFile = () => { setError(null); invoke('local_add_file').catch((e) => setError(String(e))); };
  const local = useView('local');
  return (
    <>
      <div className="setting-title">{t('Local.get_more')}</div>
      {setup && local.setup && <SetupProgress s={local.setup} />}
      {setup && local.setupError && !local.setup && <div className="small red">{local.setupError}</div>}
      <ModelList />
      <HuggingFace />
      <div className="row">
        <button type="button" className="button" onClick={addFile}>{t('Local.add_gguf')}</button>
        <span className="tiny dim">{t('Local.add_gguf_sub')}</span>
      </div>
      {error && <div className="small red">{error}</div>}
      <p className="tiny dim">{t('Local.downloads_note')}</p>
    </>
  );
}

/** Installing llama.cpp: the build for this PC's GPU. */
function Engine() {
  const { t } = useTranslation();
  const local = useView('local');
  const chosen = local.backends.find((b) => b.id === local.backend);
  const inst = local.installing;
  if (!local.backends.length) return <p className="small red">{t('Local.engine_no_build')}</p>;
  return (
    <>
      <Row title={t('Local.runs_on')} sub={chosen?.about}>
        <Select className="input select" value={local.backend ?? ''} disabled={!!inst || !!local.setup} onChange={(e) => act('setLocal', { patch: { backend: e.target.value } })}>
          {local.backends.map((b) => <option key={b.id} value={b.id}>{b.name}{b.installed ? '' : ` ${t('Local.option_download', { size: gb(b.size) })}`}</option>)}
        </Select>
      </Row>
      {inst ? (
        <div className="row">
          <Spinner />
          <span className="small grow">{t('Local.installing', { build: local.build, pct: pct(inst.done, inst.total) })}</span>
          <button type="button" className="button" onClick={() => act('localCancelInstall')}>{t('Local.cancel')}</button>
        </div>
      ) : chosen && !chosen.installed ? (
        <div><button type="button" className="button" disabled={!!local.setup} onClick={() => act('localInstall', { backend: chosen.id })}>{t('Local.install_engine', { size: gb(chosen.size) })}</button></div>
      ) : chosen && (
        <Row title="llama.cpp" sub={t('Local.build_installed', { build: local.build })}>
          <button type="button" className="button" onClick={() => act('localRemoveBackend', { backend: chosen.id })}>{t('Local.uninstall')}</button>
        </Row>
      )}
      {local.installError && <div className="small red">{local.installError}</div>}
    </>
  );
}

/** How llama.cpp runs the model: on the GPU, and with how much context. */
function Running() {
  const { t } = useTranslation();
  const cfg = useView('cfg').local;
  const { server } = useView('local');
  const auto = cfg.gpuLayers === null;
  // The model's layer count, once llama.cpp has said; until then a generous upper end.
  const max = server.offloaded?.[1] ?? 100;
  const name = cfg.models.find((m) => m.id === server.model)?.name ?? server.model;
  const status = server.state === 'ready' ? (server.cpuFaster ? t('Local.status_loaded_cpu', { name }) : server.offloaded ? t('Local.status_loaded_layers', { name, a: server.offloaded[0], b: server.offloaded[1] }) : t('Local.status_loaded', { name }))
    : server.state === 'loading' ? t('Local.status_loading', { name })
    : server.state === 'error' ? server.error ?? t('Local.status_stopped')
    : t('Local.status_not_running');
  return (
    <>
      <Row title={t('Local.status')} sub={status}>
        {server.state === 'loading' && <Spinner />}
        {(server.state === 'ready' || server.state === 'loading') && <button type="button" className="button" onClick={() => act('localUnload')}>{t('Local.unload')}</button>}
      </Row>
      <Row title={t('Local.gpu_offload')} sub={auto ? t('Local.gpu_auto_sub') : t('Local.gpu_manual_sub', { layers: cfg.gpuLayers ?? 0 })}>
        <span className="small dim">{t('Local.auto')}</span>
        <Toggle label={t('Local.auto_offload_label')} on={auto} onChange={(on) => act('setLocal', { patch: { gpuLayers: on ? null : Math.min(server.offloaded?.[0] ?? 20, max) } })} />
      </Row>
      {!auto && (
        <div className="row">
          <input type="range" className="grow" min={0} max={max} value={Math.min(cfg.gpuLayers ?? 0, max)} aria-label={t('Local.gpu_layers_label')}
            onChange={(e) => act('setLocal', { patch: { gpuLayers: Number(e.target.value) } })} />
          <span className="small mono">{cfg.gpuLayers}/{server.offloaded ? max : '?'}</span>
        </div>
      )}
      <Row title={t('Local.context_size')} sub={t('Local.context_sub')}>
        <Select className="input select" value={cfg.context} onChange={(e) => act('setLocal', { patch: { context: Number(e.target.value) } })}>
          {CONTEXTS.map((c) => <option key={c} value={c}>{c / 1024}K</option>)}
        </Select>
      </Row>
      <Row title={t('Local.thinking_limit')} sub={t('Local.thinking_sub')}>
        <Select className="input select" value={cfg.reasoningBudget} onChange={(e) => act('setLocal', { patch: { reasoningBudget: Number(e.target.value) } })}>
          {!THINKING.some((th) => th.tokens === cfg.reasoningBudget) && <option value={cfg.reasoningBudget}>{t('Local.tokens_custom', { n: cfg.reasoningBudget })}</option>}
          {THINKING.map((th) => <option key={th.tokens} value={th.tokens}>{t(th.name)}</option>)}
        </Select>
      </Row>
    </>
  );
}

/** What a local model is given: fewer tools and a shorter prompt keep small models on track. */
function SmallModels() {
  const { t } = useTranslation();
  const cfg = useView('cfg').local;
  const preset = PRESETS.find((p) => p.id === cfg.tools) ?? PRESETS[1];
  return (
    <>
      <Row title={t('Local.tools')} sub={t(preset.about)}>
        <Select className="input select" value={preset.id} onChange={(e) => act('setLocal', { patch: { tools: e.target.value } })}>
          {PRESETS.map((p) => <option key={p.id} value={p.id}>{t(p.name)}</option>)}
        </Select>
      </Row>
      <Row title={t('Local.single_call')} sub={t('Local.single_call_sub')}>
        <Toggle label={t('Local.single_call')} on={cfg.singleCall} onChange={(on) => act('setLocal', { patch: { singleCall: on } })} />
      </Row>
      <Row title={t('Local.short_prompt')} sub={t('Local.short_prompt_sub')}>
        <Toggle label={t('Local.short_prompt')} on={cfg.shortPrompt} onChange={(on) => act('setLocal', { patch: { shortPrompt: on } })} />
      </Row>
    </>
  );
}

/**
 * Local models, for onboarding, the model menu and Settings.
 * - onboarding: quick setup, with Scout's other models folded away.
 * - menu: quick setup until there's a model, then getting more.
 * - settings: the user's models, getting more, and llama.cpp's own settings under Advanced.
 */
export function LocalSetup({ mode }: { mode: 'onboarding' | 'menu' | 'settings' }) {
  const { t } = useTranslation();
  const cfg = useView('cfg').local;
  const local = useView('local');
  const have = cfg.models.length > 0;
  if (mode === 'onboarding' || (mode === 'menu' && !have)) {
    return (
      <div className="stack">
        <p className="small dim">{t(LOCAL_NOTE)}</p>
        <QuickSetup />
        {!have && (
          <details className="local-more">
            <summary className="small">{t('Local.choose_other')}</summary>
            <div className="stack"><ModelList viaSetup /></div>
          </details>
        )}
      </div>
    );
  }
  if (mode === 'menu') return <div className="stack"><GetMore setup /></div>;
  return (
    <div className="stack">
      <p className="small dim">{t(LOCAL_NOTE)}</p>
      {have ? <YourModels /> : <QuickSetup />}
      <GetMore setup={have} />
      <details className="local-more">
        <summary className="small">{t('Local.advanced')}</summary>
        <div className="stack">
          <div className="setting-title">llama.cpp</div>
          <Engine />
          {engineInstalled(local) && (
            <>
              <div className="setting-title">{t('Local.how_it_runs')}</div>
              <Running />
              <div className="setting-title">{t('Local.for_small')}</div>
              <SmallModels />
            </>
          )}
        </div>
      </details>
    </div>
  );
}

/** The provider row's status line. */
export function localStatus(cfg: LocalSettings, local: LocalView): string {
  if (local.setup) return t('Local.setting_up', { pct: pct(local.setup.done, local.setup.total) });
  if (cfg.models.length) return cfg.models.length === 1 ? t('Local.one_model') : t('Local.models_count', { n: cfg.models.length });
  return engineInstalled(local) ? t('Local.no_models') : t('Local.not_set_up');
}
