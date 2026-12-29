// Home, the page the app opens on: one prompt box, the Code chat's own box (folder, model, …). Sending starts a new Code
// agent and opens its chat. The agents are in the sidebar (agent/Agent.tsx).
import { useEffect, useRef, useState } from 'react';
import { act } from './api';
import { CodeSetupPrompt } from './CodeSetupPrompt';
import { Composer } from './Composer';
import { ErrorBoundary } from './ErrorBoundary';
import { useTranslation, type TranslationKey } from './i18n';
import { boxMove, core, ui, useCore, useView } from './store';
import './home.css';

export function HomePage() {
  return (
    <div className="main-body home-page">
      <div className="home-scroll">
        <div className="home-inner">
          <HomePrompt />
        </div>
      </div>
    </div>
  );
}

const GREETINGS: TranslationKey[] = [
  'Home.howdy', 'Home.greet_hey', 'Home.greet_hello', 'Home.greet_hi', 'Home.greet_hiya', 'Home.greet_ahoy',
  'Home.greet_greetings', 'Home.greet_back', 'Home.greet_good_to_see',
];

/** A greeting picked when Home opens: one of the everyday ones, or one for the time of day. */
function pickGreeting(): TranslationKey {
  const h = new Date().getHours();
  const timely: TranslationKey = h < 5 ? 'Home.greet_late' : h < 12 ? 'Home.greet_morning' : h < 18 ? 'Home.greet_afternoon' : 'Home.greet_evening';
  const pool = [...GREETINGS, timely, timely];
  return pool[Math.floor(Math.random() * pool.length)];
}

/** The heading and the box. */
function HomePrompt() {
  const { t } = useTranslation();
  const { username } = useView('cfg');
  const [greeting] = useState(pickGreeting);
  return (
    <section className="home-prompt">
      <div className="home-prompt-head">
        <GreetingLine greeting={t(greeting)} username={username} />
      </div>
      <div className="home-prompt-box">
        <CodePrompt />
      </div>
    </section>
  );
}

/** The name Home greets with, picked by clicking it. Only Home's greeting uses it: the account's username stays as is. */
const NAME_KEY = 'scout.displayName';

function readName(): string | null {
  try { return localStorage.getItem(NAME_KEY) || null; } catch { return null; }
}

/** "Howdy, name". Clicking the name turns it into a box: Enter or leaving it saves, Escape cancels, and an empty box
 *  goes back to the account's username. */
function GreetingLine({ greeting, username }: { greeting: string; username: string | null }) {
  const { t } = useTranslation();
  const [custom, setCustom] = useState(readName);
  const [draft, setDraft] = useState<string | null>(null);
  const name = custom ?? username;
  if (!name) return <p className="home-greeting">{greeting}</p>;
  const save = () => {
    if (draft === null) return;
    const next = draft.trim().slice(0, 40);
    const own = next && next !== username ? next : null;
    try { own ? localStorage.setItem(NAME_KEY, own) : localStorage.removeItem(NAME_KEY); } catch { /* not saved */ }
    setCustom(own);
    setDraft(null);
  };
  return (
    <p className="home-greeting">
      {greeting},{' '}
      {draft === null ? (
        <button type="button" className="home-name" title={t('Home.change_name')} onClick={() => setDraft(name)}>
          <em>{name}</em>
        </button>
      ) : (
        <input
          className="home-name-input"
          aria-label={t('Home.change_name')}
          autoFocus
          onFocus={(e) => e.currentTarget.select()}
          value={draft}
          maxLength={40}
          size={Math.max(draft.length, 3)}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={save}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur();
            else if (e.key === 'Escape') setDraft(null);
          }}
        />
      )}
    </p>
  );
}

/** The Code chat's own box, on a blank chat. Its first message starts a Code agent and opens its chat. */
function CodePrompt() {
  const { t } = useTranslation();
  // An app's chat (Freebuff) has no items either, but takes no messages from this box.
  const fresh = useCore((s) => s.items.length === 0 && !s.view.chat.app);
  /** Set once this box shows a blank chat: a chat that then gets its first message is the one the user just started. */
  const blank = useRef(false);
  useEffect(() => {
    // Whatever chat was open stays in the Code agent's list; this box always starts a new one.
    if (!fresh) act('newChat');
  }, []);
  useEffect(() => {
    if (fresh) blank.current = true;
    // The box glides down into the chat's box and the message rises out of it (`html.box-move` in styles.css).
    else if (blank.current) ui.transit({ page: 'chat' }, boxMove(core.get().items));
  }, [fresh]);
  return (
    <div className="home-code">
      <ErrorBoundary what={t('App.what_message_box')}><Composer /></ErrorBoundary>
      <CodeSetupPrompt />
    </div>
  );
}
