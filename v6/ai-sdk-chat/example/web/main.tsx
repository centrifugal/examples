import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Centrifuge } from 'centrifuge';
import { useStreamChat } from '../../src/react.js';
import type { ChatBackend } from '../../src/client.js';
import './style.css';

const call = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
};

const backend: ChatBackend = {
  load: (chatId) => call('GET', `/api/chats/${chatId}`),
  startRun: async (chatId, run) => void (await call('POST', `/api/chats/${chatId}/runs`, run)),
  cancelRun: async (chatId, runId) => void (await call('POST', `/api/chats/${chatId}/runs/${runId}/cancel`, {})),
  getSubscriptionToken: async (chatId) => (await call('POST', `/api/chats/${chatId}/subscription-token`, {})).token,
};

declare const __CENTRIFUGO_PORT__: number;

const centrifuge = new Centrifuge(`ws://${location.hostname}:${__CENTRIFUGO_PORT__}/connection/websocket`, {
  getToken: async () => (await call('GET', '/api/token')).token,
});
centrifuge.connect();

function useHashChatId() {
  const read = () => location.hash.slice(1) || newChatId();
  const [id, setId] = useState(read);
  useEffect(() => {
    if (!location.hash) location.hash = id;
    const on = () => setId(read());
    addEventListener('hashchange', on);
    return () => removeEventListener('hashchange', on);
  }, []);
  return id;
}
const newChatId = () => Math.random().toString(36).slice(2, 10);

function useConnectionState() {
  const [state, setState] = useState(centrifuge.state);
  useEffect(() => {
    const on = () => setState(centrifuge.state);
    centrifuge.on('state', on);
    return () => void centrifuge.removeListener('state', on);
  }, []);
  return state;
}

function App() {
  const chatId = useHashChatId();
  const conn = useConnectionState();
  const { messages, sendMessage, status, stop, loading, error } = useStreamChat({ centrifuge, backend, chatId });
  const [input, setInput] = useState('');
  const busy = status === 'submitted' || status === 'streaming';

  const dropNetwork = () => {
    centrifuge.disconnect();
    setTimeout(() => centrifuge.connect(), 4000);
  };

  return (
    <div className="app">
      <header>
        <strong>AI SDK chat over Centrifugo</strong>
        <span className={`dot ${conn}`} title={conn} /> {conn}
        <span className="spacer" />
        <a href={`#${chatId}`} target="_blank" rel="noreferrer">
          open this chat in another tab
        </a>
        <button onClick={dropNetwork} disabled={conn !== 'connected'}>
          drop network 4s
        </button>
        <button onClick={() => (location.hash = newChatId())}>new chat</button>
      </header>
      <main>
        {loading && <p className="muted">loading…</p>}
        {messages.map((m) => (
          <div key={m.id} className={`msg ${m.role}`}>
            <div className="role">{m.role}</div>
            <div className="text">{m.parts.map((p) => (p.type === 'text' ? p.text : '')).join('')}</div>
          </div>
        ))}
        {busy && <p className="muted">{status}…</p>}
        {error && <p className="error">{error.message}</p>}
      </main>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!input.trim() || busy) return;
          void sendMessage({ text: input });
          setInput('');
        }}
      >
        <input value={input} onChange={(e) => setInput(e.target.value)} placeholder="Ask something, then reload the page mid-answer" />
        {busy ? (
          <button type="button" onClick={() => void stop()}>
            stop for everyone
          </button>
        ) : (
          <button type="submit">send</button>
        )}
      </form>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
