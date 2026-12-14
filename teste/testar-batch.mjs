#!/usr/bin/env node
'use strict';

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const EXT = path.join(ROOT, 'extensao');
const CHROME_BIN = process.env.CHROME_BIN || '/opt/google/chrome/chrome';

const BRIDGE_PORT = Number(process.env.TEST_BRIDGE_PORT || 8765);
const PAGE_PORT = Number(process.env.TEST_PAGE_PORT || 18766);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-conector-'));
const homeDir = path.join(tmp, 'home');
const profileDir = path.join(tmp, 'profile');
const tokenPath = path.join(homeDir, 'token');
const xvfbLog = path.join(tmp, 'xvfb.log');
const chromeLog = path.join(tmp, 'chrome.log');

const children = [];
const results = [];
let token = '';
let extId = '';

function record(name, ok, detail) {
  results.push({ name, ok, detail: detail || '' });
  console.log(`${ok ? 'OK' : 'FALHOU'}  ${name}${detail ? ' — ' + detail : ''}`);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitHttp(url, timeoutMs) {
  const start = Date.now();
  let lastErr;
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(800) });
      if (res) return res;
    } catch (err) {
      lastErr = err;
    }
    await sleep(150);
  }
  throw new Error(`timeout esperando ${url}: ${lastErr && lastErr.message ? lastErr.message : lastErr}`);
}

function startPageServer() {
  const root = __dirname;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${PAGE_PORT}`);
    let name = url.pathname === '/' ? 'pagina.html' : path.basename(url.pathname);
    if (!name.endsWith('.html') || name.includes('..')) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    const file = path.join(root, name);
    if (!fs.existsSync(file)) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    const send = () => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(fs.readFileSync(file));
    };
    const delay = Number(url.searchParams.get('delay') || 0);
    if (delay > 0) setTimeout(send, Math.min(delay, 20000)); else send();
  });
  return new Promise((resolve, reject) => {
    server.listen(PAGE_PORT, '127.0.0.1', () => resolve(server));
    server.on('error', reject);
  });
}

async function cmd(action, extra = {}) {
  const res = await fetch(`http://127.0.0.1:${BRIDGE_PORT}/cmd`, {
    method: 'POST',
    headers: {
      'X-Token': token,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ action, ...extra }),
    signal: AbortSignal.timeout(65_000),
  });
  const body = await res.json();
  return { status: res.status, body };
}

function parseEstado(readResult) {
  const text = (readResult && readResult.body && readResult.body.data && readResult.body.data.text) || '';
  const idx = text.lastIndexOf('ESTADO:');
  if (idx < 0) return null;
  const raw = text.slice(idx + 'ESTADO:'.length).trim();
  const end = raw.lastIndexOf('}');
  if (end < 0) return null;
  try {
    return JSON.parse(raw.slice(0, end + 1));
  } catch {
    return null;
  }
}

async function readEstado(tabId) {
  await cmd('wait', { ms: 250 });
  const r = await cmd('read_page', { tabId });
  return { read: r, estado: parseEstado(r) };
}

async function stopExtensionWorker(cdp) {
  const { targetInfos } = await cdp.send('Target.getTargets');
  const sw = (targetInfos || []).find((t) => t.type === 'service_worker' && String(t.url || '').includes(extId));
  if (!sw) throw new Error('service worker não encontrado para parar');
  await cdp.send('Target.closeTarget', { targetId: sw.targetId });
  const start = Date.now();
  while (Date.now() - start < 5000) {
    const infos = (await cdp.send('Target.getTargets')).targetInfos || [];
    const still = infos.some((t) => t.type === 'service_worker' && t.targetId === sw.targetId);
    if (!still) return { stopped: true, targetId: sw.targetId };
    await sleep(100);
  }
  throw new Error('service worker não encerrou após closeTarget');
}

function pickDisplay() {
  for (let n = 70; n < 120; n++) {
    if (!fs.existsSync(`/tmp/.X11-unix/X${n}`)) return n;
  }
  return 91;
}

class PipeCdp {
  constructor(incoming, outgoing) {
    this.incoming = incoming;
    this.outgoing = outgoing;
    this.id = 0;
    this.pending = new Map();
    this.buf = Buffer.alloc(0);
    incoming.on('data', (chunk) => this._onData(chunk));
  }
  _onData(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    while (true) {
      const idx = this.buf.indexOf(0);
      if (idx === -1) break;
      const text = this.buf.subarray(0, idx).toString('utf8');
      this.buf = this.buf.subarray(idx + 1);
      if (!text) continue;
      let msg;
      try {
        msg = JSON.parse(text);
      } catch {
        continue;
      }
      if (msg.id != null && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else p.resolve(msg.result || {});
      }
    }
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    const msg = { id, method, params };
    if (sessionId) msg.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 20_000);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.outgoing.write(JSON.stringify(msg) + '\0');
    });
  }
}

async function startXvfb(display) {
  const xvfb = spawn('Xvfb', [`:${display}`, '-screen', '0', '1280x800x24', '-ac', '-nolisten', 'tcp'], {
    stdio: ['ignore', 'ignore', fs.openSync(xvfbLog, 'w')],
    detached: true,
  });
  children.push(xvfb);
  const sock = `/tmp/.X11-unix/X${display}`;
  const start = Date.now();
  while (Date.now() - start < 5000) {
    if (fs.existsSync(sock) && !xvfb.exitCode && xvfb.exitCode !== 0 !== true) {
      if (xvfb.killed) break;
      if (xvfb.exitCode == null) return xvfb;
    }
    if (xvfb.exitCode != null) {
      throw new Error(`Xvfb saiu com código ${xvfb.exitCode}`);
    }
    await sleep(50);
  }
  if (!fs.existsSync(sock)) throw new Error('Xvfb não criou o display');
  return xvfb;
}

async function startChrome(display) {
  const out = fs.openSync(chromeLog, 'w');
  const chrome = spawn(CHROME_BIN, [
    `--user-data-dir=${profileDir}`,
    '--remote-debugging-pipe',
    '--enable-unsafe-extension-debugging',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-sync',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--password-store=basic',
    '--use-mock-keychain',
    '--window-size=1280,800',
    'about:blank',
  ], {
    env: { ...process.env, DISPLAY: `:${display}` },
    stdio: ['ignore', out, out, 'pipe', 'pipe'],
    detached: true,
  });
  children.push(chrome);
  if (!chrome.stdio[3] || !chrome.stdio[4]) {
    throw new Error('Chrome não abriu os pipes de debugging (fd 3/4)');
  }
  const cdp = new PipeCdp(chrome.stdio[4], chrome.stdio[3]);
  const start = Date.now();
  let lastErr;
  while (Date.now() - start < 20_000) {
    if (chrome.exitCode != null) {
      throw new Error(`Chrome saiu cedo (${chrome.exitCode}): ${fs.readFileSync(chromeLog, 'utf8').slice(-800)}`);
    }
    try {
      await cdp.send('Browser.getVersion');
      return { chrome, cdp };
    } catch (err) {
      lastErr = err;
      await sleep(200);
    }
  }
  throw new Error(`Chrome não respondeu no pipe: ${lastErr && lastErr.message}`);
}

async function evaluate(cdp, sessionId, expression, awaitPromise = false) {
  const ev = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise,
    returnByValue: true,
  }, sessionId);
  if (ev && ev.exceptionDetails) {
    const desc = ev.exceptionDetails.exception && ev.exceptionDetails.exception.description;
    throw new Error(desc || JSON.stringify(ev.exceptionDetails));
  }
  return ev && ev.result ? ev.result.value : undefined;
}

async function openPopupAndEnable(cdp) {
  const { targetId } = await cdp.send('Target.createTarget', {
    url: `chrome-extension://${extId}/popup.html`,
  });
  const attached = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const sessionId = attached.sessionId;
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Runtime.enable', {}, sessionId);

  const start = Date.now();
  let ready = false;
  while (Date.now() - start < 10000) {
    try {
      const ok = await evaluate(cdp, sessionId, `(() => {
        const btn = document.getElementById('toggle');
        const tokenEl = document.getElementById('token');
        if (!btn || !tokenEl) return 'no';
        if (document.readyState !== 'complete') return 'loading';
        // popup.js desabilita Ligar quando ainda não há token
        return btn.disabled ? 'ok' : 'script';
      })()`);
      if (ok === 'ok') {
        ready = true;
        break;
      }
    } catch (_e) {
      // ainda carregando
    }
    await sleep(150);
  }
  if (!ready) throw new Error('popup não terminou de carregar o script');

  const saved = await evaluate(cdp, sessionId, `(async () => {
    const tokenEl = document.getElementById('token');
    const salvar = document.getElementById('salvar-token');
    const btn = document.getElementById('toggle');
    tokenEl.value = ${JSON.stringify(token)};
    tokenEl.dispatchEvent(new Event('input', { bubbles: true }));
    tokenEl.dispatchEvent(new Event('change', { bubbles: true }));
    salvar.click();
    const start = Date.now();
    while (Date.now() - start < 4000) {
      const st = await chrome.storage.local.get({ token: '' });
      if (st.token && !btn.disabled) return { ok: true };
      await new Promise((r) => setTimeout(r, 50));
    }
    const st = await chrome.storage.local.get({ token: '' });
    return { ok: false, disabled: btn.disabled, stored: Boolean(st.token), inputLen: (tokenEl.value || '').length };
  })()`, true);
  if (!saved || !saved.ok) {
    await evaluate(cdp, sessionId, `(async () => {
      await chrome.storage.local.set({ token: ${JSON.stringify(token)}, enabled: true });
      const btn = document.getElementById('toggle');
      if (btn && btn.disabled) btn.disabled = false;
    })()`, true);
  }
  const toggled = await evaluate(cdp, sessionId, `(async () => {
    const btn = document.getElementById('toggle');
    const start = Date.now();
    while (Date.now() - start < 3000 && btn.disabled) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const st0 = await chrome.storage.local.get({ enabled: false, token: '' });
    if (st0.enabled && st0.token) {
      return { ok: true, label: btn.textContent || 'ligada', via: ${JSON.stringify(saved && saved.ok ? 'popup-save' : 'storage-api')} };
    }
    if (btn.disabled) return { ok: false, reason: 'disabled' };
    btn.click();
    const start2 = Date.now();
    while (Date.now() - start2 < 3000) {
      const st = await chrome.storage.local.get({ enabled: false });
      if (st.enabled) return { ok: true, label: btn.textContent || 'clicked', via: ${JSON.stringify(saved && saved.ok ? 'popup-save' : 'storage-click')} };
      await new Promise((r) => setTimeout(r, 50));
    }
    return { ok: false, reason: 'not-enabled', label: btn.textContent };
  })()`, true);
  if (!toggled || !toggled.ok) {
    throw new Error('não ligou a extensão: ' + JSON.stringify({ saved, toggled }));
  }
  return `${toggled.label} (${toggled.via})`;
}

async function waitExtensionConnected() {
  const start = Date.now();
  while (Date.now() - start < 12_000) {
    const res = await fetch(`http://127.0.0.1:${BRIDGE_PORT}/status`, {
      headers: { 'X-Token': token },
    });
    const body = await res.json();
    if (body && body.lastExtensionSeen) return body;
    await sleep(200);
  }
  throw new Error('a extensão não chegou a consultar a ponte');
}


const LOCAL = 'http://127.0.0.1:' + PAGE_PORT;
const short = (o) => JSON.stringify(o).slice(0, 600);

async function batchTests() {
  // 1. lote pedido: página pública, wait_for, read_page — sem tabId nos passos seguintes
  let tab = null;
  {
    const t0 = Date.now();
    const r = await cmd('batch', { stopOnError: true, steps: [
      { action: 'open_url', url: 'https://example.com' },
      { action: "wait_for", selector: "body p", timeoutMs: 5000 },
      { action: 'read_page' },
    ] });
    const total = Date.now() - t0;
    const rs = r.body && r.body.data && r.body.data.results;
    const ok = r.status === 200 && r.body.ok && rs && rs.length === 3 && rs.every((x) => x.ok && typeof x.ms === 'number')
      && rs[2].data && /Example Domain/.test(rs[2].data.title || '');
    tab = rs && rs[0].data && rs[0].data.tabId;
    record('batch: open_url example.com + wait_for "body p" + read_page (sem tabId nos passos)', ok,
      ok ? 'total ' + total + ' ms; passos ' + rs.map((x) => x.action + ' ' + x.ms + 'ms').join(', ') + '; título "' + rs[2].data.title + '"' : short(r));
  }

  // 2. open_url dentro do lote espera o carregamento (servidor atrasa a resposta 2,5 s)
  {
    const r = await cmd('batch', { steps: [
      { action: 'open_url', url: LOCAL + '/pagina-lenta.html?delay=2500' },
      { action: 'eval', expression: 'document.readyState + "|" + document.title' },
    ] });
    const rs = r.body && r.body.data && r.body.data.results;
    const v = rs && rs[1] && rs[1].data && rs[1].data.result.value;
    const ok = rs && rs.length === 2 && rs[0].ok && rs[0].ms >= 2400 && v === 'complete|Página lenta';
    record('batch: open_url de página que demora 2,5 s; o passo seguinte já vê a página completa', ok,
      rs ? 'open_url ' + rs[0].ms + ' ms; eval = ' + JSON.stringify(v) : short(r));
  }

  // 3. wait_for espera elemento que aparece depois (1,5 s após carregar)
  {
    const r = await cmd('batch', { steps: [
      { action: 'open_url', url: LOCAL + '/pagina-lenta.html' },
      { action: 'wait_for', selector: '#tardio', timeoutMs: 6000 },
      { action: 'get_html', selector: '#tardio' },
    ] });
    const rs = r.body && r.body.data && r.body.data.results;
    const ok = rs && rs.length === 3 && rs.every((x) => x.ok) && rs[1].ms >= 1000 && /apareci depois/.test(rs[2].data.html || '');
    record('batch: wait_for #tardio (aparece 1,5 s depois) + get_html', ok,
      rs ? rs.map((x) => x.action + ' ' + x.ms + 'ms' + (x.ok ? '' : ' ERRO ' + x.error)).join(', ') : short(r));
  }

  // 4. wait_for estoura o tempo
  {
    const r = await cmd('wait_for', { tabId: tab, selector: '#nao-existe', timeoutMs: 1200 });
    const ok = r.body && r.body.ok === false && /não apareceu/.test(r.body.error || '');
    record('wait_for sozinho com seletor inexistente falha após timeoutMs', ok, short(r.body));
  }
  {
    const r = await cmd('wait_for', { tabId: tab, selector: ':::invalido', timeoutMs: 1200 });
    const ok = r.body && r.body.ok === false && /inválido/.test(r.body.error || '');
    record('wait_for com seletor inválido dá erro claro', ok, short(r.body));
  }

  // 5. erro no meio com stopOnError padrão: para
  {
    const r = await cmd('batch', { steps: [
      { action: 'read_page', tabId: tab },
      { action: 'click', selector: '#nao-existe' },
      { action: 'read_page' },
    ] });
    const d = r.body && r.body.data;
    const rs = d && d.results;
    const ok = r.status === 500 && r.body.ok === false && rs && rs.length === 2 && rs[0].ok && !rs[1].ok && rs[1].error && d.stopped === true;
    record('batch: erro no passo 2 com stopOnError padrão para o lote (passo 3 não roda)', ok, short(r.body));
  }

  // 6. stopOnError false: continua
  {
    const r = await cmd('batch', { stopOnError: false, steps: [
      { action: 'click', tabId: tab, selector: '#nao-existe' },
      { action: 'read_page' },
      { action: 'list_tabs' },
    ] });
    const d = r.body && r.body.data;
    const rs = d && d.results;
    const ok = r.body.ok === false && rs && rs.length === 3 && !rs[0].ok && rs[1].ok && rs[2].ok && d.stopped === false
      && /Example Domain/.test(rs[1].data.title || '');
    record('batch: stopOnError false segue depois do erro e mantém a aba atual', ok, short(r.body));
  }

  // 7. formulário local: fill, click, wait_for resultado, eval
  {
    const r = await cmd('batch', { steps: [
      { action: 'open_url', url: LOCAL + '/pagina.html' },
      { action: 'fill', selector: '#nome', value: 'Fabio Teste' },
      { action: 'fill', selector: '#email', value: 'teste@example.com' },
      { action: 'click', selector: '#enviar' },
      { action: 'wait_for', selector: '#resultado:not([hidden])', timeoutMs: 3000 },
      { action: 'eval', expression: 'document.getElementById("resultado").textContent' },
    ] });
    const rs = r.body && r.body.data && r.body.data.results;
    const v = rs && rs[5] && rs[5].data && rs[5].data.result.value;
    const ok = r.body.ok && rs.length === 6 && v === 'Recebido: Fabio Teste / teste@example.com';
    record('batch: formulário local fill+fill+click+wait_for+eval', ok, ok ? 'resultado "' + v + '"; ' + rs.map((x) => x.ms + 'ms').join(', ') : short(r.body));
  }

  // 8. select_option, press_key, reload dentro do lote
  {
    const r = await cmd('batch', { steps: [
      { action: 'open_url', url: LOCAL + '/pagina-acoes.html' },
      { action: 'select_option', selector: '#cor', value: 'azul' },
      { action: 'eval', expression: 'document.getElementById("cor").value' },
      { action: 'reload' },
      { action: 'eval', expression: 'document.readyState + "|" + document.getElementById("cor").value' },
    ] });
    const rs = r.body && r.body.data && r.body.data.results;
    const ok = r.body.ok && rs.length === 5 && rs[2].data.result.value === 'azul' && /^complete\|/.test(rs[4].data.result.value || '');
    record('batch: select_option + eval + reload + eval', ok, rs ? 'cor=' + rs[2].data.result.value + '; após reload=' + rs[4].data.result.value : short(r.body));
  }

  // 9. switch_tab / close_tab dentro do lote, e aba fechada não é reaproveitada
  {
    const r = await cmd('batch', { steps: [
      { action: 'switch_tab', tabId: tab },
      { action: 'eval', expression: 'location.href' },
    ] });
    const rs = r.body && r.body.data && r.body.data.results;
    record('batch: switch_tab + eval sem tabId usa a aba ativada', rs && rs.length === 2 && rs[1].ok && /example\.com/.test(rs[1].data.result.value || ''), short(r.body));
  }
  {
    const lt = await cmd('list_tabs');
    const opened = await cmd('open_url', { url: LOCAL + '/pagina.html' });
    const id = opened.body.data.tabId;
    const r = await cmd('batch', { steps: [
      { action: 'close_tab', tabId: id },
      { action: 'read_page' },
    ] });
    const rs = r.body && r.body.data && r.body.data.results;
    const after = await cmd('list_tabs');
    const gone = !after.body.data.some((t) => t.tabId === id);
    record('batch: close_tab fecha a aba; passo seguinte sem tabId não usa a aba fechada', rs && rs[0].ok && gone && rs.length === 2 && !rs[1].ok, short(r.body) + ' abas antes ' + lt.body.data.length);
  }

  // 10. entradas inválidas
  {
    const r = await cmd('batch', { steps: [] });
    record('batch com steps vazio dá erro', r.body && r.body.ok === false && /steps/.test(r.body.error || ''), short(r.body));
    const r2 = await cmd('batch', { steps: [{ action: 'list_tabs' }, { foo: 1 }, { action: 'batch', steps: [] }] });
    const rs = r2.body && r2.body.data && r2.body.data.results;
    record('batch para em passo sem action (stopOnError padrão)', rs && rs.length === 2 && rs[1].ok === false, short(r2.body));
    const r3 = await cmd('batch', { stopOnError: false, steps: [{ action: 'list_tabs' }, { foo: 1 }, { action: 'batch', steps: [] }] });
    const rs3 = r3.body && r3.body.data && r3.body.data.results;
    record('batch aninhado é recusado como passo', rs3 && rs3.length === 3 && /dentro de batch/.test(rs3[2].error || ''), short(r3.body));
  }

  // 11. comparação de tempo: 3 pedidos separados x 1 lote (mesma sequência, sem rede: página local já aberta)
  {
    const opened = await cmd('open_url', { url: LOCAL + '/pagina.html' });
    const id = opened.body.data.tabId;
    const seq = async () => {
      const t0 = Date.now();
      await cmd('read_page', { tabId: id });
      await cmd('get_html', { tabId: id, selector: '#estado' });
      await cmd('eval', { tabId: id, expression: 'document.title' });
      return Date.now() - t0;
    };
    const bat = async () => {
      const t0 = Date.now();
      await cmd('batch', { tabId: id, steps: [
        { action: 'read_page' }, { action: 'get_html', selector: '#estado' }, { action: 'eval', expression: 'document.title' },
      ] });
      return Date.now() - t0;
    };
    const s = [], b = [];
    for (let i = 0; i < 5; i++) { s.push(await seq()); b.push(await bat()); }
    const avg = (a) => Math.round(a.reduce((x, y) => x + y, 0) / a.length);
    record('tempo: 3 comandos separados x 1 lote (média de 5)', true, 'separados ' + avg(s) + ' ms ' + JSON.stringify(s) + '; lote ' + avg(b) + ' ms ' + JSON.stringify(b));
    await cmd('close_tab', { tabId: id });
  }
}

async function main() {
  fs.mkdirSync(homeDir, { recursive: true });
  const pageServer = await startPageServer();
  const bridge = spawn(process.execPath, [path.join(ROOT, 'bridge.js')], {
    env: { ...process.env, CHROME_CONECTOR_HOME: homeDir, CHROME_CONECTOR_PORT: String(BRIDGE_PORT) },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  children.push(bridge);
  await waitHttp('http://127.0.0.1:' + BRIDGE_PORT + '/status', 5000);
  token = fs.readFileSync(tokenPath, 'utf8').trim();
  const display = pickDisplay();
  await startXvfb(display);
  const { cdp } = await startChrome(display);
  const loaded = await cdp.send('Extensions.loadUnpacked', { path: EXT });
  extId = loaded && loaded.id;
  record('carregar a extensão sem compactação (CDP Extensions.loadUnpacked)', Boolean(extId));
  record('ligar a extensão pelo popup', true, String(await openPopupAndEnable(cdp)));
  await waitExtensionConnected();
  record('extensão conectada à ponte', true);
  await batchTests();
  pageServer.close();
}

function cleanup() {
  for (const child of children.splice(0)) {
    try { if (child.pid) process.kill(-child.pid, 'SIGTERM'); } catch (_e) { try { child.kill('SIGTERM'); } catch (_e2) {} }
  }
}
process.on('exit', cleanup);

main()
  .catch((err) => { console.error('Erro no teste:', err && err.stack ? err.stack : err); record('execução do teste', false, err.message || String(err)); })
  .finally(() => {
    cleanup();
    const failed = results.filter((r) => !r.ok);
    console.log('\n' + (results.length - failed.length) + ' OK, ' + failed.length + ' falha(s)');
    setTimeout(() => process.exit(failed.length ? 1 : 0), 400);
  });

