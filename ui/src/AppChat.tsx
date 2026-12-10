// Chats held by a coding agent's own terminal app (only Freebuff): the app shows in the middle of the window, where the
// transcript and message box go, and the user types to it by hand. Scout sends it nothing (Freebuff's terms forbid
// driving it). Each chat is saved like any other, so it's in the sidebar; the backend notes which of Freebuff's own
// conversations it holds (app_chat_sync in core.rs), so reopening the chat continues it with `--continue`.
//
// An app keeps running while another chat or Home is on screen, until its chat is deleted or Scout closes.
import { useEffect, useRef, useState } from 'react';
import { act } from './api';
import { TerminalSession } from './Dock';
import { useView, type CliApp } from './store';

/** One chat whose app has been started since Scout opened. */
type Started = { id: string; cwd: string; app: CliApp; term: number };

/** Past the panel's terminals (1, 2, …), so the ids never meet. */
let nextTerm = 2_000_000;

/** How often the backend checks which conversation a running app is on, and the chat's title. */
const SYNC_MS = 4000;

/** Every started app chat's terminal, the open one shown when `shown` (the chat page is up). */
export function AppChats({ shown }: { shown: boolean }) {
  const chat = useView('chat');
  const sessions = useView('sessions');
  const [started, setStarted] = useState<Started[]>([]);
  const { id, app, cwd } = chat;
  useEffect(() => {
    if (!id || !app) return;
    setStarted((s) => (s.some((x) => x.id === id) ? s : [...s, { id, cwd, app, term: nextTerm++ }]));
  }, [id, app, cwd]);
  // A deleted chat's app stops with it.
  useEffect(() => {
    setStarted((s) => {
      const kept = s.filter((x) => x.id === id || sessions.some((o) => o.id === x.id));
      return kept.length === s.length ? s : kept;
    });
  }, [sessions, id]);
  const active = shown && app ? id : null;
  if (started.length === 0) return null;
  return (
    <div className="chat app-chat" style={{ display: active ? undefined : 'none' }}>
      {started.map((s) => <AppTerminal key={s.id} chat={s} visible={s.id === active} resume={s.id === id ? chat.appChat ?? null : null} />)}
    </div>
  );
}

function AppTerminal({ chat, visible, resume }: { chat: Started; visible: boolean; resume: string | null }) {
  // When the app last started here: the conversation it writes to from then on is this chat's.
  const since = useRef(Date.now());
  useEffect(() => {
    const sync = () => act('appChatSync', { id: chat.id, since: since.current });
    const timer = window.setInterval(sync, SYNC_MS);
    return () => {
      clearInterval(timer);
      sync();
    };
  }, [chat.id]);
  return (
    <div className="terminal-tab" style={{ display: visible ? undefined : 'none' }}>
      <TerminalSession id={chat.term} cwd={chat.cwd} visible={visible} program={chat.app} resume={resume}
        onStart={() => { since.current = Date.now(); }} onFolder={() => {}} />
    </div>
  );
}
