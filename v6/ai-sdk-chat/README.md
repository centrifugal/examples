# Chat with the Vercel AI SDK over Centrifugo

`useChat` from the [Vercel AI SDK](https://ai-sdk.dev) with responses streamed through Centrifugo:

- **Reload mid-response** – the response continues where it was, nothing is generated twice.
- **Every tab and device live** – the question and the response appear everywhere as they happen.
- **Join mid-response** – opening the conversation shows the response so far, then live.
- **Network drops** – missed chunks are recovered; after a long outage the conversation reloads and catches up.
- **Stop from any device** – cancels the model call on the backend, whichever backend instance runs it.
- **Regenerate** – the replaced response is swapped in every tab.

The model runs on the backend independently of browser connections: closing the tab doesn't stop the response.

## Run

Put a Centrifugo v6.10+ binary at `bin/centrifugo` (from [releases](https://github.com/centrifugal/centrifugo/releases)), then:

```sh
npm install
npm run dev     # Centrifugo + backend + web app on http://localhost:5173
```

A mock model streams a long response, so no API key is needed. Set `OPENAI_API_KEY` to use OpenAI. Ports: `CENTRIFUGO_PORT`, `BACKEND_PORT`, `WEB_PORT`. Centrifugo's admin UI is on the Centrifugo port, password `admin`.

## How it works

One channel per conversation, `chat:<id>`. The backend publishes run events into it: `run-start` with the user message, `chunks` – AI SDK UI message chunks, batched – `run-end`, and `cancel`.

- **Checkpoints.** While a response streams, the backend stores the response so far – chunks merged – with the stream position it covers. Channel history then only has to cover what happened since the last checkpoint, not the whole response, and a client joining mid-response gets the response so far at once.
- **`getState`.** The client loads the conversation and the checkpoint through the subscription's `getState` and subscribes from the returned position. When the server can't recover what the client missed, the SDK calls `getState` again.
- **Cancel across instances.** The backend publishes `cancel` into the channel; the process generating the response is subscribed to it and aborts the model call.
- **Idempotent publishing.** Every publish has an idempotency key, so retries never duplicate text.

Code:

| | |
|---|---|
| `src/react.ts` | `useStreamChat` – `useChat` over a Centrifugo channel |
| `src/client.ts` | the conversation session and the AI SDK `ChatTransport` |
| `src/server.ts` | `publishRun` – publishes a UI message stream, with checkpoints; cancel listener |
| `example/backend.ts` | the example backend: load, start, cancel, in-memory store |

## Tests

```sh
npm test                 # against a real Centrifugo, AI SDK Chat without a UI
npm run test:browser     # Chrome + the React hook, against npm run dev (WEB_URL=…)
npm run load -- 500 20 5 # 500 concurrent conversations, two tabs each
```

The tests cover reload mid-response, a second tab, joining with history holding fewer publications than a response has, a stale checkpoint with a long disconnect, stop from another tab, regenerate, and a dropped connection.

## Not covered

- A backend crashing mid-response leaves the response open: a production version needs a lease on the run.
- The example keeps conversations in memory.
- One response per conversation at a time.
