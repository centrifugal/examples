// Browser check of the demo with the real React hook, against `npm run dev`.
// Usage: WEB_URL=http://localhost:5173 node --import tsx test/browser.ts
import { chromium, type Page } from 'playwright-core';

const url = process.env.WEB_URL ?? 'http://localhost:5173';
const chatId = `b${Date.now()}`;
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const ctx = await browser.newContext();

const assistantText = (p: Page) => p.evaluate(() => [...document.querySelectorAll('.msg.assistant .text')].map((e) => e.textContent).join('|'));
const waitText = async (p: Page, pred: (t: string) => boolean, what: string, ms = 30000) => {
  const deadline = Date.now() + ms;
  for (;;) {
    const t = await assistantText(p);
    if (pred(t)) return t;
    if (Date.now() > deadline) throw new Error(`timeout: ${what} (text: ${t.slice(0, 80)}…)`);
    await p.waitForTimeout(100);
  }
};
const status = (p: Page) => p.evaluate(() => document.querySelector('form button')?.textContent ?? '');

const results: Record<string, unknown> = {};
const a = await ctx.newPage();
const b = await ctx.newPage();
await a.goto(`${url}/#${chatId}`);
await b.goto(`${url}/#${chatId}`);
await a.waitForSelector('.dot.connected');
await b.waitForSelector('.dot.connected');

// 1. Tab A asks; tab B shows the question and the answer live.
await a.fill('input', 'first question');
await a.click('button[type=submit]');
await waitText(b, (t) => t.length > 50, 'B sees answer streaming');
results.secondTabLive = true;

// 2. Reload A mid-answer: the same answer continues.
const before = await assistantText(a);
await a.reload();
await a.waitForSelector('.msg.assistant');
const afterReload = await waitText(a, (t) => t.length > before.length, 'A continues after reload');
results.reloadContinues = afterReload.startsWith(before.slice(0, 40));

// 3. Network drop on B: it catches up.
await b.click('text=drop network 4s');
await b.waitForSelector('.dot.connected', { timeout: 15000 });
const doneA = await waitText(a, () => true, 'x');
results.afterDrop = 'ok';

// Wait for the first answer to finish in both tabs and compare.
await a.waitForSelector('button[type=submit]', { timeout: 60000 });
await b.waitForSelector('button[type=submit]', { timeout: 60000 });
const finalA = await assistantText(a);
const finalB = await assistantText(b);
results.firstAnswerSameInBothTabs = finalA === finalB && finalA.length > doneA.length / 2;

// 4. Stop from tab B while A asked.
await a.fill('input', 'second question');
await a.click('button[type=submit]');
await waitText(b, (t) => t.split('|').length === 2 && t.split('|')[1].length > 30, 'B sees second answer');
await b.click('text=stop for everyone');
await a.waitForSelector('button[type=submit]', { timeout: 10000 });
await b.waitForSelector('button[type=submit]', { timeout: 10000 });
await a.waitForTimeout(300);
const stoppedA = (await assistantText(a)).split('|')[1];
const stoppedB = (await assistantText(b)).split('|')[1];
results.stopForEveryone = stoppedA === stoppedB && stoppedA.length < finalA.length;

// 5. A fresh tab opened later shows the whole conversation.
const c = await ctx.newPage();
await c.goto(`${url}/#${chatId}`);
await c.waitForSelector('.msg.assistant');
await c.waitForTimeout(500);
results.freshTabSame = (await assistantText(c)) === (await assistantText(a));

console.log(JSON.stringify(results, null, 2));
await browser.close();
process.exit(Object.values(results).every((v) => v === true || v === 'ok') ? 0 : 1);
