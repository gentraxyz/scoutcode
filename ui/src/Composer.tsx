import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { act, fixed, invoke, num, usd, type Permission } from './api';
import { ModelChip } from './ModelMenu';
import { FreeLimits, meterText, PlanLimits, useFreeLimit, usePlanLimit, usedShare } from './Quota';
import { Markdown } from './Transcript';
import { ui, useCore, useUi, useView } from './store';
import { CodeBlock, Icon, IconButton, ImageTile, Popover, ShowDisplay, Spinner, TodoList } from './widgets';
import { WorkingOn } from './WorkingOn';
import { CODE_MAX_PROMPT_CHARS, lengthNote } from './limits';
import { useTranslation, type TranslationKey } from './i18n';

/** How far a ScoutCode model on Modal has got starting, from the status line api::modal_status_line writes, or null. */
const modalProgress = (status: string): number | null => {
  const m = /^Starting .+ on Modal… (\d+)%/.exec(status);
  return m ? Math.min(100, Number(m[1])) : null;
};

function ModalBar({ pct }: { pct: number }) {
  return (
    <span className="meter" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} style={{ width: 90, flex: 'none' }}>
      <span style={{ width: `${pct}%`, transition: 'width .6s ease' }} />
    </span>
  );
}

/** The task list, as a tab on top of the prompt box: one line with the task being worked on, opening to the whole list. */
function Todos() {
  const { t } = useTranslation();
  const todos = useView('todos');
  const { running } = useView('run');
  const [open, setOpen] = useState(false);
  const finished = (s: string) => s === 'completed' || s === 'cancelled';
  if (todos.length === 0 || (todos.every((t) => finished(t.status)) && !running)) return null;
  const done = todos.filter((t) => finished(t.status)).length;
  const current = todos.find((t) => t.status === 'in_progress') ?? todos.find((t) => !finished(t.status));
  return (
    <div className={`todo-tray ${open ? 'open' : ''}`}>
      <button type="button" className="todo-tray-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="todo-mark">{current?.status === 'in_progress' ? <Spinner size={10} /> : current ? <span className="todo-dot" /> : <Icon name="check" size={13} />}</span>
        <span className="small strong ellipsis grow">{open || !current ? t('Composer.tasks') : current.content}</span>
        <span className="tiny dim nowrap">{t('Composer.tasks_progress', { done, total: todos.length })}</span>
        <span className="meter"><span style={{ width: `${(done * 100) / todos.length}%` }} /></span>
        <Icon name={open ? 'chevronDown' : 'chevronUp'} size={13} />
      </button>
      {open && <div className="todo-tray-body"><TodoList todos={todos} /></div>}
    </div>
  );
}

/** Asks about one tool call. Both the running turn and a linked chatbot use it, with their own words. */
export function PermissionBody({ p, onAnswer, link }: { p: Permission; onAnswer: (answer: string, feedback?: string) => void; link?: boolean }) {
  const { t } = useTranslation();
  const [feedback, setFeedback] = useState('');
  const always = p.prefix ? t('Composer.always_allow_prefix', { prefix: p.prefix.replaceAll('`', '') }) : p.tool === 'bash' ? null : t(link ? 'Composer.allow_edits_linked' : 'Composer.allow_edits_session');
  return (
    <>
      {p.reason && <div className="red">{t('Composer.held_for_review', { reason: p.reason })}</div>}
      {/* Capped and scrolled, so a long command never pushes the buttons out of reach. */}
      <div className="card-scroll">{p.tool === 'bash' ? <CodeBlock code={p.label} /> : <div className="mono code-text">{p.label}</div>}</div>
      {p.preview && <div className="card-scroll"><ShowDisplay d={p.preview} /></div>}
      <div className="row wrap">
        <button type="button" className="button primary" onClick={() => onAnswer('allow')}>{t('Composer.allow')}</button>
        {always && <button type="button" className="button" onClick={() => onAnswer('always')}>{always}</button>}
        <input
          className="input feedback"
          placeholder={t(link ? 'Composer.feedback_chatbot' : 'Composer.feedback_scout')}
          value={feedback}
          onChange={(e) => setFeedback(e.target.value)}
          // In here Enter denies with what was typed, and Ctrl+Enter must not allow by accident.
          onKeyDown={(e) => {
            if (e.key !== 'Enter' || e.shiftKey || e.altKey) return;
            e.preventDefault();
            e.stopPropagation();
            e.nativeEvent.stopImmediatePropagation();
            if (!e.ctrlKey) onAnswer('deny', feedback.trim());
          }}
        />
        <button type="button" className="button ghost" onClick={() => onAnswer('deny', feedback.trim())}>{!link && feedback.trim() ? t('Composer.deny_and_send') : t('Composer.deny')}</button>
      </div>
    </>
  );
}

function PermissionCard() {
  const { t } = useTranslation();
  const p = useView('permission');
  const input = useUi((u) => u.input);
  // With text in the prompt, Ctrl+Enter sends it instead.
  useEffect(() => {
    if (!p || input.trim()) return;
    const key = (e: KeyboardEvent) => {
      // Not from the card's own "what to do instead" box, where Enter denies.
      if (e.ctrlKey && e.key === 'Enter' && !(e.target as Element | null)?.closest?.('.feedback')) {
        e.preventDefault();
        act('answerPermission', { answer: 'allow' });
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [p, input]);
  if (!p) return null;
  const verb = t(p.tool === 'bash' ? 'Composer.run_command_q' : p.tool === 'write_file' ? 'Composer.write_file_q' : p.tool === 'update_memory' ? 'Composer.update_memory_q' : p.tool.startsWith('mcp__') ? 'Composer.mcp_tool_q' : 'Composer.edit_q');
  return (
    <div className="card">
      <div className="card-head"><b className="strong">{verb}</b><span className="small dim">{t('Composer.ctrl_enter_allow')}</span></div>
      <PermissionBody p={p} onAnswer={(answer, feedback) => act('answerPermission', { answer, feedback })} />
    </div>
  );
}

/** A linked chatbot's call that needs the user's OK, when the chat it's in is the one on screen. Otherwise App shows it
 *  in a dialog, since it can come while Scout is on something else. */
export function useLinkPermissionInChat(): Permission | null {
  const { permission } = useView('link');
  const chatId = useView('chat').id;
  const onChat = useUi((u) => (u.page === 'chat' || u.page === 'mission') && !u.settings && !u.usageOpen && !u.seasonOpen);
  return permission?.chat && permission.chat === chatId && onChat ? permission : null;
}

function LinkPermissionCard() {
  const { t } = useTranslation();
  const p = useLinkPermissionInChat();
  if (!p) return null;
  return (
    <div className="card">
      <div className="card-head"><b className="strong">{t('App.chatbot_wants')}</b><span className="small dim">{p.tool === 'bash' ? t('App.run_command_q') : t('App.make_change_q')}</span></div>
      <PermissionBody p={p} link onAnswer={(answer, feedback) => act('answerLink', { answer, feedback })} />
    </div>
  );
}

function PlanCard() {
  const { t } = useTranslation();
  const plan = useView('plan');
  const [feedback, setFeedback] = useState('');
  if (plan === null) return null;
  return (
    <div className="card">
      <div className="card-head"><b className="strong">{t('Composer.plan_title')}</b><span className="small dim">{t('Composer.plan_review')}</span></div>
      <div className="card-scroll tall"><Markdown text={plan} /></div>
      <div className="row wrap">
        <button type="button" className="button primary" onClick={() => act('approvePlan', { mode: 'acceptEdits' })}>{t('Composer.approve')}</button>
        <button type="button" className="button" onClick={() => act('approvePlan', { mode: 'auto' })}>{t('Composer.approve_auto')}</button>
        <input className="input feedback" placeholder={t('Composer.what_to_change')} value={feedback} onChange={(e) => setFeedback(e.target.value)} />
        <button type="button" className="button ghost" onClick={() => { act('revisePlan', { feedback: feedback.trim() }); setFeedback(''); }}>{t('Composer.keep_planning')}</button>
      </div>
    </div>
  );
}

/** The questions from `ask_questions`: options to pick from, or a typed answer, for each question. */
function QuestionsCard() {
  const { t } = useTranslation();
  const questions = useView('questions');
  const [picks, setPicks] = useState<number[][]>([]);
  const [other, setOther] = useState<string[]>([]);
  useEffect(() => {
    setPicks((questions ?? []).map(() => []));
    setOther((questions ?? []).map(() => ''));
  }, [questions]);
  const answers = (questions ?? []).map((q, i) => {
    const parts = (picks[i] ?? []).map((j) => q.options[j]?.label).filter(Boolean);
    if (other[i]?.trim()) parts.push(other[i].trim());
    return parts.length ? parts.join(', ') : null;
  });
  const ready = answers.every((a) => a !== null);
  const send = () => ready && act('answerQuestions', { answers });
  useEffect(() => {
    if (!questions) return;
    const key = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.key === 'Enter' && ready) {
        e.preventDefault();
        send();
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  });
  if (!questions) return null;
  return (
    <div className="card">
      <div className="card-head"><b className="strong">{t(questions.length === 1 ? 'Composer.question_one' : 'Composer.question_many')}</b><span className="small dim">{t('Composer.pick_or_type')}</span></div>
      <div className="card-scroll tall stack-wide">
        {questions.map((q, i) => (
          <div key={i} className="stack">
            {q.header && <div className="section-label">{q.header}</div>}
            <div className="strong">{q.question}</div>
            <div className="row wrap">
              {q.options.map((o, j) => {
                const on = picks[i]?.includes(j);
                return (
                  <button key={j} type="button" className={`button ${on ? 'primary' : ''}`} title={o.description || undefined} onClick={() => setPicks(picks.map((p, k) => k !== i ? p : on ? p.filter((x) => x !== j) : q.multiSelect ? [...p, j] : [j]))}>{o.label}</button>
                );
              })}
            </div>
            <input className="input" placeholder={t('Composer.type_own_answer')} value={other[i] ?? ''} onChange={(e) => setOther(other.map((t, k) => (k === i ? e.target.value : t)))} />
          </div>
        ))}
      </div>
      <div className="row">
        <button type="button" className="button" disabled={!ready} onClick={send}>{t('Composer.send_answers')}</button>
        <button type="button" className="button ghost" onClick={() => act('answerQuestions', { answers: null })}>{t('Composer.skip')}</button>
      </div>
    </div>
  );
}

function QueueCard() {
  const { t } = useTranslation();
  const queue = useView('queue');
  const steering = useView('steering');
  const { running } = useView('run');
  if (queue.length === 0 && steering.length === 0) return null;
  return (
    <div className="panel queue">
      {steering.map((text, i) => <QueuedRow key={`s${i}`} text={text} files={0} status={t('Composer.sending_now')} />)}
      {queue.map((q, i) => (
        <QueuedRow key={i} text={q.text} files={q.files} status={t(running ? 'Composer.queued_running' : 'Composer.queued')}>
          <button type="button" className="text-button" title={running ? t('Composer.send_now_tip') : undefined} onClick={() => act('sendQueued', { at: i })}>{t(running ? 'Composer.steer' : 'Composer.send')}</button>
          <IconButton icon="close" size={24} tip={t('Composer.unqueue_tip')} onClick={async () => {
            const o = await invoke<{ text: string; files: string[] } | null>('unqueue', { at: i });
            // Back into the box, in case it was removed to be changed.
            if (o && !ui.get().input.trim()) ui.set({ input: o.text, attachments: o.files });
          }} />
        </QueuedRow>
      ))}
    </div>
  );
}

function QueuedRow({ text, files, status, children }: { text: string; files: number; status: string; children?: React.ReactNode }) {
  const { t } = useTranslation();
  const fileCount = t(files === 1 ? 'Composer.files_one' : 'Composer.files_many', { n: files });
  return (
    <div className="queued">
      <div className="grow min0">
        <div className="ellipsis">{text.split('\n')[0] || fileCount}</div>
        <div className="tiny dim">{status}{text && files ? ` · ${fileCount}` : ''}</div>
      </div>
      {children}
    </div>
  );
}

type Pick = { skill: boolean; name: string; about?: string };

/** What can follow a `/` in the box. Scout's core runs them; `arg` ones take text after the name. */
const COMMANDS: { name: string; about: TranslationKey; arg?: TranslationKey }[] = [
  { name: 'plan', about: 'Composer.cmd_plan', arg: 'Composer.cmd_plan_arg' },
  { name: 'compact', about: 'Composer.cmd_compact', arg: 'Composer.cmd_compact_arg' },
  { name: 'undo', about: 'Composer.cmd_undo' },
  { name: 'prune', about: 'Composer.cmd_prune' },
  { name: 'new', about: 'Composer.cmd_new' },
];

function currentWord(text: string, cursor: number) {
  let start = cursor;
  while (start > 0 && !/\s/.test(text[start - 1])) start -= 1;
  return text[start] === '@' && start < cursor ? { start, end: cursor, query: text.slice(start + 1, cursor) } : null;
}

const history: string[] = [];

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp)$/i;

/** An attached file: a preview square for an image, a chip with its name for anything else. */
function AttachedFile({ path, cwd, label, onRemove }: { path: string; cwd: string; label: string; onRemove: () => void }) {
  const [thumb, setThumb] = useState<string | null>(null);
  useEffect(() => {
    setThumb(null);
    if (!IMAGE_EXT.test(path)) return;
    let stale = false;
    invoke<string | null>('image_thumb', { cwd, path }).then((url) => { if (!stale) setThumb(url); }, () => {});
    return () => { stale = true; };
  }, [path, cwd]);
  const name = path.split(/[\\/]/).pop() ?? path;
  if (thumb) return <ImageTile src={thumb} name={name} removeLabel={label} onRemove={onRemove} />;
  return (
    <span className="file-chip" title={path}>
      <Icon name="file" size={13} /><span className="ellipsis">{name}</span>
      <button type="button" aria-label={label} onClick={onRemove}><Icon name="close" size={11} /></button>
    </span>
  );
}

/** `controls`: extra controls for the row under the prompt, beside the attach button (Home's Agents / Code switch). */
function InputBox({ controls }: { controls?: ReactNode }) {
  const { t } = useTranslation();
  const input = useUi((u) => u.input);
  const attachments = useUi((u) => u.attachments);
  const focusEpoch = useUi((u) => u.focusEpoch);
  const coreFocus = useView('focusEpoch');
  const { running, stopping, stopped } = useView('run');
  const chat = useView('chat');
  const box = useRef<HTMLTextAreaElement>(null);
  const historyPos = useRef<number | null>(null);
  const [mention, setMention] = useState<{ start: number; end: number; query: string } | null>(null);
  const closedAt = useRef<number | null>(null);
  const [picks, setPicks] = useState<Pick[]>([]);
  const [pick, setPick] = useState(0);
  // The / menu shows while the box holds just a command name, until Esc.
  const [slashClosed, setSlashClosed] = useState(false);
  const slashQuery = /^\/\S*$/.test(input) ? input.slice(1).toLowerCase() : null;
  const commands = slashQuery === null || slashClosed ? [] : COMMANDS.filter((c) => c.name.startsWith(slashQuery));
  useEffect(() => { if (slashQuery === null) setSlashClosed(false); setPick(0); }, [slashQuery]);

  // Not while someone is typing in the terminal or the editor.
  useEffect(() => {
    if (!document.activeElement?.closest('.dock')) box.current?.focus();
  }, [focusEpoch, coreFocus]);
  // Attached paths are relative to the folder.
  const cwd = useRef(chat.cwd);
  useEffect(() => {
    if (cwd.current !== chat.cwd) ui.set({ attachments: [] });
    cwd.current = chat.cwd;
  }, [chat.cwd]);
  // Like Agent's box: one round pill while the prompt fits on a line, with the buttons beside it. Once it wraps the
  // prompt takes its own row above the buttons, and stays there until the box is cleared, so it never flips back and
  // forth while typing.
  const [tall, setTall] = useState(false);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = 'auto';
    if (!input) { if (tall) setTall(false); }
    else if (!tall && (input.includes('\n') || el.scrollHeight > 36)) setTall(true);
    el.style.height = `${Math.min(el.scrollHeight, window.innerHeight * 0.4)}px`;
  }, [input, tall]);
  useEffect(() => {
    if (!mention) return setPicks([]);
    let stale = false;
    invoke<Pick[]>('mention_search', { cwd: chat.cwd, query: mention.query }).then((rows) => { if (!stale) { setPicks(rows); setPick(0); } });
    return () => { stale = true; };
  }, [mention?.query, mention !== null, chat.cwd]); // eslint-disable-line

  const updateMention = () => {
    const el = box.current!;
    const found = currentWord(el.value, el.selectionStart);
    if (!found) closedAt.current = null;
    setMention(found && closedAt.current !== found.start ? found : null);
  };

  const choose = (p: Pick) => {
    if (!mention) return;
    const insert = `@${p.name} `;
    const text = input.slice(0, mention.start) + insert + input.slice(mention.end);
    const at = mention.start + insert.length;
    ui.set({ input: text, attachments: !p.skill && !attachments.includes(p.name) ? [...attachments, p.name] : attachments });
    setMention(null);
    requestAnimationFrame(() => box.current?.setSelectionRange(at, at));
  };

  const chooseCommand = (c: (typeof COMMANDS)[number]) => {
    if (!c.arg) return void send(false, `/${c.name}`);
    const text = `/${c.name} `;
    ui.set({ input: text });
    requestAnimationFrame(() => box.current?.setSelectionRange(text.length, text.length));
  };

  const send = async (steer: boolean, typed = input) => {
    const text = typed.trim();
    if (!text && attachments.length === 0) return;
    if (text.length > CODE_MAX_PROMPT_CHARS) return;
    const taken = await invoke<boolean>('send', { text, files: attachments, steer });
    if (!taken) return;
    if (text && history[history.length - 1] !== text) history.push(text);
    historyPos.current = null;
    ui.set({ input: '', attachments: [] });
    setMention(null);
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (commands.length > 0) {
      if (e.key === 'ArrowDown') { e.preventDefault(); return setPick((pick + 1) % commands.length); }
      if (e.key === 'ArrowUp') { e.preventDefault(); return setPick((pick + commands.length - 1) % commands.length); }
      if ((e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.altKey) || (e.key === 'Tab' && !e.shiftKey)) { e.preventDefault(); return chooseCommand(commands[pick] ?? commands[0]); }
      if (e.key === 'Escape') { e.preventDefault(); return setSlashClosed(true); }
    }
    if (mention) {
      if (picks.length > 0) {
        if (e.key === 'ArrowDown') { e.preventDefault(); return setPick((pick + 1) % picks.length); }
        if (e.key === 'ArrowUp') { e.preventDefault(); return setPick((pick + picks.length - 1) % picks.length); }
        if ((e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.altKey) || (e.key === 'Tab' && !e.shiftKey)) { e.preventDefault(); return choose(picks[pick]); }
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        closedAt.current = mention.start;
        return setMention(null);
      }
    }
    // Enter sends (or queues while Scout works), Ctrl+Enter sends into the running turn, Shift+Enter makes a new line.
    if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
      // With an empty box, Ctrl+Enter is the card's shortcut.
      if (e.ctrlKey && !input.trim() && attachments.length === 0) return;
      e.preventDefault();
      return void send(e.ctrlKey);
    }
    // ↑/↓ walk history when the box is empty or unchanged.
    const atHistory = !input || (historyPos.current !== null && history[historyPos.current] === input);
    if (atHistory && history.length > 0 && !e.shiftKey && !e.ctrlKey) {
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        const p = historyPos.current === null ? history.length - 1 : Math.max(0, historyPos.current - 1);
        historyPos.current = p;
        ui.set({ input: history[p] });
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        const p = historyPos.current;
        if (p !== null && p + 1 < history.length) {
          historyPos.current = p + 1;
          ui.set({ input: history[p + 1] });
        } else {
          historyPos.current = null;
          ui.set({ input: '' });
        }
      }
    }
  };

  // A screenshot or copied image is attached as a file. Text (even with an image) pastes as usual.
  const onPaste = async (e: React.ClipboardEvent) => {
    const item = Array.from(e.clipboardData.items).find((i) => i.type.startsWith('image/'));
    if (!item || e.clipboardData.getData('text/plain')) return;
    const file = item.getAsFile();
    if (!file) return;
    e.preventDefault();
    const ext = { 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/bmp': 'bmp' }[file.type] ?? 'png';
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = '';
    for (const b of bytes) binary += String.fromCharCode(b);
    try {
      const path = await invoke<string>('paste_image', { data: btoa(binary), ext });
      const had = ui.get().attachments;
      ui.set({ attachments: [...had, path] });
    } catch {
      // The box keeps what was typed; the image just doesn't attach.
    }
  };

  const note = lengthNote(input.trim().length, CODE_MAX_PROMPT_CHARS);
  const ready = (!!input.trim() || attachments.length > 0) && !note?.over;
  return (
    <div className={`input-box ${running ? 'working' : ''} ${tall ? 'tall' : ''}`}>
      {attachments.length > 0 && (
        <div className="chips">
          {attachments.map((f) => (
            <AttachedFile key={f} path={f} cwd={chat.cwd} label={t('Composer.remove_file', { file: f })} onRemove={() => ui.set({ attachments: attachments.filter((a) => a !== f) })} />
          ))}
        </div>
      )}
      <textarea
        ref={box}
        className="prompt"
        rows={1}
        value={input}
        placeholder={t(running ? 'Composer.placeholder_working' : 'Composer.placeholder_ask')}
        onChange={(e) => { historyPos.current = null; ui.set({ input: e.target.value }); requestAnimationFrame(updateMention); }}
        onKeyDown={onKey}
        onPaste={onPaste}
        onClick={updateMention}
        onKeyUp={(e) => { if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End') updateMention(); }}
        onBlur={() => setTimeout(() => setMention(null), 150)}
      />
      {note && <div className={`tiny pad-x prompt-limit ${note.over ? 'red' : 'dim'}`} role={note.over ? 'alert' : undefined}>{note.text}</div>}
      {commands.length > 0 && (
        <div className="mention-menu">
          {commands.map((c, i) => (
            <button key={c.name} type="button" className={`mention-row ${i === pick ? 'selected' : ''}`} onMouseDown={(e) => { e.preventDefault(); chooseCommand(c); }}>
              <span className="strong mono">/{c.name}</span>
              {c.arg && <span className="small faint nowrap">{t(c.arg)}</span>}
              <span className="small dim ellipsis grow">{t(c.about)}</span>
            </button>
          ))}
          <div className="tiny faint pad-x">{t('Composer.picker_hint')}</div>
        </div>
      )}
      {mention && picks.length > 0 && (
        <div className="mention-menu">
          {picks.map((p, i) => (
            <button key={`${p.skill}${p.name}`} type="button" className={`mention-row ${i === pick ? 'selected' : ''}`} onMouseDown={(e) => { e.preventDefault(); choose(p); }}>
              <Icon name={p.skill ? 'chat' : 'file'} size={14} />
              <span className={`ellipsis ${p.skill ? 'strong' : ''}`}>{p.skill ? `@${p.name}` : p.name}</span>
              {p.about && <span className="small dim ellipsis grow">{p.about}</span>}
            </button>
          ))}
          <div className="tiny faint pad-x">{t('Composer.picker_hint')}</div>
        </div>
      )}
      <div className="row composer-controls">
        <button type="button" className="round attach" title={t('Composer.attach_tip')} aria-label={t('Composer.attach')} onClick={() => ui.set({ pickingFiles: true })}><Icon name="plus" /></button>
        {controls}
        <span className="composer-gap" />
        <ModelChip />
        <UsageRing />
        {(ready || !running) && (
          <button type="button" className={`round send ${ready ? 'ready' : ''}`} disabled={!ready} aria-label={t('Composer.send')} title={running ? t('Composer.queue_tip') : undefined} onClick={(e) => send(e.ctrlKey)}><Icon name="arrowUp" /></button>
        )}
        {running && <button type="button" className="round stop" aria-label={t('Composer.stop')} title={t(stopping ? 'Composer.stopping' : 'Composer.stop_tip')} onClick={() => act('stop')}><span className="stop-square" /></button>}
        {!running && stopped && <button type="button" className="round resume" aria-label={t('Composer.resume')} title={t('Composer.resume_tip')} onClick={() => act('resume')}><Icon name="play" /></button>}
      </div>
    </div>
  );
}

function UsageRing() {
  const { t } = useTranslation();
  const { totals, context } = useView('totals');
  const { autoCompactTokens } = useView('cfg');
  const started = useCore((s) => s.items.length > 0);
  // A plan with limits (Claude, Codex, Grok): how much of the window closest to running out is used. Otherwise the
  // share of the funds this session has spent, grey until the server reports a balance.
  const plan = usePlanLimit();
  // A free model's limits (ScoutCode's daily requests, and so on) show here too: the ring turns yellow once less than a tenth is left.
  const free = useFreeLimit();
  const b = typeof totals.balance === 'number' && Number.isFinite(totals.balance) ? totals.balance : undefined;
  const cost = num(totals.cost);
  const ctx = num(context);
  const frac = plan ? usedShare(plan.top) : free ? usedShare(free.top) : b !== undefined && b >= 0 && cost + b > 0 ? Math.min(1, cost / (cost + b)) : 0;
  const low = plan !== null && frac >= 0.9;
  const warn = !plan && free !== null && frac >= 0.9;
  const c = 2 * Math.PI * 6;
  const limit = Math.max(1, autoCompactTokens);
  if (!plan && !free && !started && b === undefined) return null;
  const rows: [string, string][] = [
    [t('Composer.row_cost'), `$${fixed(cost, 4)}`], [t('Composer.row_requests'), String(num(totals.requests))], [t('Composer.row_prompt_tokens'), t('Composer.prompt_tokens_value', { n: num(totals.promptTokens), cached: num(totals.cachedTokens) })],
    [t('Composer.row_completion_tokens'), String(num(totals.completionTokens))], [t('Composer.row_context'), t('Composer.context_value', { k: fixed(ctx / 1000, 1), pct: fixed(Math.min(100, (ctx / limit) * 100), 0) })],
  ];
  return (
    <Popover align="end" side="top" width={280} trigger={(_, toggle) => (
      <button type="button" className={`usage-ring ${warn ? 'warn' : ''}`} title={plan ? `${plan.top.label}: ${meterText(plan.top)}` : free ? `${free.top.label}: ${meterText(free.top)}` : t('Composer.usage_session')} aria-label={t('Composer.usage')} onClick={() => { if (plan || free) act('quotaRefresh'); toggle(); }}>
        <svg width={16} height={16} viewBox="0 0 16 16">
          <circle cx={8} cy={8} r={6} fill="none" strokeWidth={2.5} className="ring-track" />
          {frac > 0 && <circle cx={8} cy={8} r={6} fill="none" strokeWidth={2.5} className={`ring-fill ${low ? 'low' : warn ? 'warn' : ''}`} strokeDasharray={`${frac * c} ${c}`} transform="rotate(-90 8 8)" />}
        </svg>
      </button>
    )}>
      {(close) => (
        <div className="stack pad">
          {plan && <PlanLimits snapshots={plan.snapshots} />}
          {!plan && free && <FreeLimits snapshots={free.snapshots} close={close} />}
          {b !== undefined && <div className="stat-row wide-key"><span className="small dim">{t('Composer.balance')}</span><span className="small">{usd(b)}</span></div>}
          {started && <b className="strong">{t('Composer.usage_session')}</b>}
          {started && rows.map(([k, v]) => <div key={k} className="stat-row wide-key"><span className="small dim">{k}</span><span className="small">{v}</span></div>)}
        </div>
      )}
    </Popover>
  );
}

/** Permission modes from the most caution to the most freedom, top to bottom in the list. */
const SECURITY_ORDER = ['plan', 'acceptEdits', 'auto', 'yolo'];
/** Each mode's icon: Chat, Code, Auto, Accept All. */
const MODE_ICONS: Record<string, string> = { plan: 'chat', acceptEdits: 'code', auto: 'sparkle', yolo: 'bolt' };

function Footer() {
  const { t } = useTranslation();
  const { running, status, stopped } = useView('run');
  const permission = useView('permission');
  const plan = useView('plan');
  const questions = useView('questions');
  const typing = useUi((u) => !!u.input.trim() || u.attachments.length > 0);
  const waiting = permission || plan !== null || questions;
  return (
    <div className="footer">
      <WorkingOn disabled={running} />
      <ComposerSettings />
      {running ? (
        <>
          <Spinner size={11} />
          {modalProgress(status) != null && <ModalBar pct={modalProgress(status)!} />}
          <span className="tiny muted ellipsis">{status || t(waiting ? 'Composer.waiting_for_you' : 'Composer.working')}</span>
          <span className="tiny dim nowrap">{t(typing ? 'Composer.queue_hint' : 'Composer.stop_hint')}</span>
        </>
      ) : stopped ? (
        <span className="tiny dim ellipsis">{t('Composer.stopped')}</span>
      ) : status && <span className="tiny dim ellipsis">{status}</span>}
    </div>
  );
}

/** The permission mode: a chip with the mode's icon and name, opening a list of the modes to pick from. */
export function ComposerSettings() {
  const { t } = useTranslation();
  const mode = useView('mode');
  const { modes } = useCore((s) => s.statics);
  const rank = (id: string) => { const i = SECURITY_ORDER.indexOf(id); return i < 0 ? SECURITY_ORDER.length : i; };
  const list = [...modes].filter((m) => SECURITY_ORDER.includes(m.id)).sort((a, b) => rank(a.id) - rank(b.id));
  const cur = list.find((m) => m.id === mode);
  return (
    <Popover align="start" side="top" width={264} trigger={(open, toggle) => (
      <button type="button" className={`chip mode-chip ${mode === 'yolo' ? 'free' : ''} ${open ? 'open' : ''}`} title={t('Composer.permission_mode_tip')} onClick={toggle}>
        <Icon name={MODE_ICONS[mode] ?? 'shield'} size={14} />
        <span className="ellipsis">{cur?.label ?? mode}</span>
      </button>
    )}>
      {(close) => (
        <div className="menu mode-menu" role="menu" aria-label={t('Composer.permissions')}>
          {list.map((m) => (
            <button
              key={m.id}
              type="button"
              role="menuitemradio"
              aria-checked={m.id === mode}
              className={`menu-item mode-item ${m.id === mode ? 'selected' : ''} ${m.id === 'yolo' ? 'free' : ''}`}
              onClick={() => { if (m.id !== mode) act('setMode', { mode: m.id }); close(); }}
            >
              <Icon name={MODE_ICONS[m.id] ?? 'shield'} />
              <span className="grow mode-item-text">
                <span className="ellipsis">{m.label}</span>
                {m.about && <span className="tiny dim ellipsis">{m.about}</span>}
              </span>
              {m.id === mode && <Icon name="check" size={14} />}
            </button>
          ))}
        </div>
      )}
    </Popover>
  );
}

export function Composer({ controls }: { controls?: ReactNode } = {}) {
  return (
    <div className="composer">
      <div className="composer-column">
        <PermissionCard />
        <LinkPermissionCard />
        <PlanCard />
        <QuestionsCard />
        <QueueCard />
        <div className="prompt-stack">
          <Todos />
          <InputBox controls={controls} />
        </div>
        <Footer />
      </div>
    </div>
  );
}

