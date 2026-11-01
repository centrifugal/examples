// Starts Centrifugo, the example backend and the web app: npm run dev
import { spawn } from 'node:child_process';
import { openai } from '@ai-sdk/openai';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import { createBackend } from './backend.js';
import { createMockModel } from './mock-model.js';

const ports = {
  centrifugo: Number(process.env.CENTRIFUGO_PORT ?? 8000),
  backend: Number(process.env.BACKEND_PORT ?? 3001),
  web: Number(process.env.WEB_PORT ?? 5173),
};

const centrifugo = spawn(new URL('../bin/centrifugo', import.meta.url).pathname, ['-c', new URL('./centrifugo.json', import.meta.url).pathname], {
  stdio: 'inherit',
  env: { ...process.env, CENTRIFUGO_HTTP_SERVER_PORT: String(ports.centrifugo) },
});
process.on('exit', () => centrifugo.kill());
process.on('SIGINT', () => process.exit(0));

const model = process.env.OPENAI_API_KEY
  ? openai(process.env.OPENAI_MODEL ?? 'gpt-4.1-mini')
  : createMockModel({ words: 600, delayMs: 30 }).model;

await new Promise((r) => setTimeout(r, 500));
const backend = createBackend({
  centrifugoUrl: `http://localhost:${ports.centrifugo}`,
  apiKey: 'dev-api-key',
  tokenSecret: 'dev-secret-change-me',
  model,
  apiBatchMs: 5,
});
backend.server.listen(ports.backend);

const vite = await createServer({
  root: new URL('./web', import.meta.url).pathname,
  plugins: [react()],
  server: {
    port: ports.web,
    strictPort: true,
    proxy: { '/api': `http://localhost:${ports.backend}` },
  },
  // The browser connects to Centrifugo directly.
  define: { __CENTRIFUGO_PORT__: String(ports.centrifugo) },
});
await vite.listen();
console.log(`\n  chat: http://localhost:${ports.web}  (model: ${process.env.OPENAI_API_KEY ? 'openai' : 'mock'})\n  centrifugo admin: http://localhost:${ports.centrifugo}  (password: admin)\n`);
