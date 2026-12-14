#!/usr/bin/env node
// Testa só a ponte (bridge.js), com uma extensão falsa que responde /next e /result.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.TEST_BRIDGE_PORT || 18765);
const BASE = 'http://127.0.0.1:' + PORT;
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-ponte-'));
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { ok ? pass++ : fail++; console.log((ok ? 'OK' : 'FALHOU') + '  ' + name + (detail ? ' — ' + detail : '')); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const bridge = spawn(process.execPath, [path.join(ROOT, 'bridge.js')], {
  env: { ...process.env, CHROME_CONECTOR_HOME: home, CHROME_CONECTOR_PORT: String(PORT) },
  stdio: ['ignore', 'ignore', 'ignore'],
});
try {
  for (let i = 0; i < 50; i++) { try { await fetch(BASE + '/status'); break; } catch { await sleep(100); } }
  const token = fs.readFileSync(path.join(home, 'token'), 'utf8').trim();
  const H = { 'X-Token': token, 'Content-Type': 'application/json' };
  const post = async (route, body, headers = H) => {
    const res = await fetch(BASE + route, { method: 'POST', headers, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };

  const st = await (await fetch(BASE + '/status', { headers: H })).json();
  check('status mostra a versão da ponte', Boolean(st.version), 'version ' + st.version);

  let r = await post('/cmd', { action: 'batch', steps: [{ action: 'list_tabs' }] }, { 'Content-Type': 'application/json' });
  check('batch sem token é recusado', r.status === 401, 'status ' + r.status);

  r = await post('/cmd', { action: 'nao_existe' });
  check('ação desconhecida continua recusada', r.status === 400, 'status ' + r.status);

  // extensão falsa
  const received = [];
  let fakeRunning = true;
  const fake = (async () => {
    while (fakeRunning) {
      const res = await fetch(BASE + '/next', { headers: H });
      if (res.status !== 200) continue;
      const msg = await res.json();
      received.push(msg);
      await post('/result', { id: msg.id, ok: true, data: { results: [{ step: 0, action: 'list_tabs', ok: true, ms: 1 }] } });
    }
  })();

  const batch = { action: 'batch', stopOnError: false, tabId: 7, steps: [
    { action: 'open_url', url: 'https://example.com' },
    { action: 'wait_for', selector: 'h1', timeoutMs: 5000 },
    { action: 'read_page' },
  ] };
  r = await post('/cmd', batch);
  check('batch é aceito e a resposta da extensão volta', r.status === 200 && r.body.ok && Array.isArray(r.body.data.results), 'status ' + r.status);
  const m = received[0] || {};
  check('a ponte repassa steps, stopOnError e tabId', JSON.stringify(m.steps) === JSON.stringify(batch.steps) && m.stopOnError === false && m.tabId === 7 && m.action === 'batch', JSON.stringify({ action: m.action, stopOnError: m.stopOnError, tabId: m.tabId, n: m.steps && m.steps.length }));

  r = await post('/cmd', { action: 'wait_for', tabId: 7, selector: '#x', timeoutMs: 1234 });
  const m2 = received[1] || {};
  check('wait_for sozinho é aceito e repassa selector e timeoutMs', r.status === 200 && m2.action === 'wait_for' && m2.selector === '#x' && m2.timeoutMs === 1234);

  r = await post('/cmd', { action: 'list_tabs' });
  check('ações antigas continuam funcionando', r.status === 200 && received[2] && received[2].action === 'list_tabs');

  fakeRunning = false;
  bridge.kill('SIGTERM');
} finally {
  bridge.kill('SIGKILL');
  fs.rmSync(home, { recursive: true, force: true });
}
console.log('\n' + pass + ' OK, ' + fail + ' falha(s)');
process.exit(fail ? 1 : 0);
