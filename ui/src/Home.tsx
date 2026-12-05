// Home, the page the app opens on: one prompt box, the Code chat's own box (folder, model, …). Sending starts a new Code
// agent and opens its chat. The agents are in the sidebar (agent/Agent.tsx).
import { useEffect, useRef, useState } from 'react';
import { act } from './api';
import { CodeSetupPrompt } from './CodeSetupPrompt';
import { Composer } from './Composer';
import { ErrorBoundary } from './ErrorBoundary';
import { useTranslation, type TranslationKey } from './i18n';
import { ui, useCore, useView } from './store';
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
        <p className="home-greeting">{t(greeting)}{username && <>, <em>{username}</em></>}</p>
      </div>
      <div className="home-prompt-box">
        <CodePrompt />
      </div>
    </section>
  );
}

/** The Code chat's own box, on a blank chat. Its first message starts a Code agent and opens its chat. */
function CodePrompt() {
  const { t } = useTranslation();
  const fresh = useCore((s) => s.items.length === 0);
  /** Set once this box shows a blank chat: a chat that then gets its first message is the one the user just started. */
  const blank = useRef(false);
  useEffect(() => {
    // Whatever chat was open stays in the Code agent's list; this box always starts a new one.
    if (!fresh) act('newChat');
  }, []);
  useEffect(() => {
    if (fresh) blank.current = true;
    else if (blank.current) ui.set({ page: 'chat' });
  }, [fresh]);
  return (
    <div className="home-code">
      <ErrorBoundary what={t('App.what_message_box')}><Composer /></ErrorBoundary>
      <CodeSetupPrompt />
    </div>
  );
}
