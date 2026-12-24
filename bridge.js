#!/usr/bin/env node
'use strict';

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const HOST = '127.0.0.1';
const PORT = Number(process.env.CHROME_CONECTOR_PORT || 8765);
const HOME = process.env.CHROME_CONECTOR_HOME || path.join(os.homedir(), '.chrome-conector');
const TOKEN_PATH = path.join(HOME, 'token');
const CMD_TIMEOUT_MS = 60_000;
const BATCH_TIMEOUT_MS = 300_000; // um lote soma vários passos; a ponte espera mais por ele
const POLL_TIMEOUT_MS = 25_000;
const MAX_BODY = 15 * 1024 * 1024;
const VERSION = '0.5.0';
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // soma dos arquivos de um comando
const MIME = {
  '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.heic': 'image/heic', '.txt': 'text/plain',
  '.csv': 'text/csv', '.json': 'application/json', '.xml': 'application/xml', '.zip': 'application/zip',
  '.doc': 'application/msword', '.xls': 'application/vnd.ms-excel',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.mp4': 'video/mp4', '.mov': 'video/quicktime',
};

// upload: a ponte lê os arquivos do disco do Mac e manda o conteúdo para a extensão.
function loadUploadFiles(step, budget) {
  const list = step.paths !== undefined ? step.paths : (step.path !== undefined ? [step.path] : []);
  if (!Array.isArray(list) || !list.length) throw new Error('upload precisa de path ou paths');
  const files = [];
  for (const raw of list) {
    const p = String(raw || '').replace(/^~(?=\/)/, os.homedir());
    if (!path.isAbsolute(p)) throw new Error(`caminho precisa ser absoluto: ${raw}`);
    let st;
    try { st = fs.statSync(p); } catch { throw new Error(`arquivo não encontrado: ${raw}`); }
    if (!st.isFile()) throw new Error(`não é um arquivo: ${raw}`);
    budget.bytes += st.size;
    if (budget.bytes > MAX_UPLOAD_BYTES) throw new Error('arquivos grandes demais (máx. 10 MB por comando)');
    files.push({
      name: path.basename(p),
      type: MIME[path.extname(p).toLowerCase()] || '',
      lastModified: Math.round(st.mtimeMs),
      b64: fs.readFileSync(p).toString('base64'),
    });
  }
  return files;
}

function loadOrCreateToken() {
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
  fs.chmodSync(HOME, 0o700);
  if (fs.existsSync(TOKEN_PATH)) {
    const existing = fs.readFileSync(TOKEN_PATH, 'utf8').trim();
    if (existing) {
      fs.chmodSync(TOKEN_PATH, 0o600);
      return existing;
    }
  }
  const token = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(TOKEN_PATH, token, { encoding: 'utf8', mode: 0o600 });
  fs.chmodSync(TOKEN_PATH, 0o600);
  return token;
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ba.length !== bb.length) {
    const dummy = Buffer.alloc(32);
    crypto.timingSafeEqual(dummy, dummy);
    return false;
  }
  return crypto.timingSafeEqual(ba, bb);
}

function isExtensionOrigin(origin) {
  return typeof origin === 'string' && origin.startsWith('chrome-extension://');
}

function setCors(req, res) {
  const origin = req.headers.origin || '';
  if (isExtensionOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Headers', 'X-Token, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Max-Age', '600');
    res.setHeader('Vary', 'Origin');
    return true;
  }
  return false;
}

function sendJson(res, status, body, extraHeaders) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(data),
    ...(extraHeaders || {}),
  });
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('corpo grande demais'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}


// Receitas ("ensinar fazendo"): um arquivo JSON por receita em ~/.chrome-conector/receitas/.
const RECIPES_DIR = path.join(HOME, 'receitas');
const SLUG_RE = /^[a-z0-9_-]{1,80}$/;

function recipeSlug(name) {
  const slug = String(name ?? '').trim();
  return SLUG_RE.test(slug) ? slug : null;
}

function recipePath(name) {
  const slug = recipeSlug(name);
  if (!slug) throw new Error('nome de receita inválido: use só letras minúsculas, números, - e _');
  return path.join(RECIPES_DIR, slug + '.json');
}

// Última defesa: campo de senha nunca fica gravado com o valor real.
function scrubPasswords(steps) {
  return (Array.isArray(steps) ? steps : []).map((st) => {
    if (st && typeof st === 'object' && (st.isPassword || (st.target && st.target.type === 'password'))) {
      return { ...st, value: '{{senha}}', isPassword: true };
    }
    return st;
  });
}

function saveRecipe(recipe) {
  const file = recipePath(recipe && recipe.name);
  const slug = path.basename(file, '.json');
  const steps = scrubPasswords(recipe.steps);
  const out = {
    name: slug,
    startUrl: String(recipe.startUrl || ''),
    updatedAt: new Date().toISOString(),
    steps,
  };
  fs.mkdirSync(RECIPES_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(out, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  return { name: slug, path: file, stepsCount: steps.length };
}

function readRecipe(name) {
  const file = recipePath(name);
  if (!fs.existsSync(file)) throw new Error('receita não encontrada: ' + recipeSlug(name));
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function handleRecipeDisk(action, body) {
  if (action === 'recipe_list') {
    let files = [];
    try { files = fs.readdirSync(RECIPES_DIR).filter((f) => f.endsWith('.json')); } catch { files = []; }
    const recipes = [];
    for (const f of files.sort()) {
      const slug = f.slice(0, -5);
      if (!recipeSlug(slug)) continue;
      try {
        const r = JSON.parse(fs.readFileSync(path.join(RECIPES_DIR, f), 'utf8'));
        recipes.push({
          name: slug,
          stepsCount: Array.isArray(r.steps) ? r.steps.length : 0,
          startUrl: r.startUrl || '',
          updatedAt: r.updatedAt || '',
        });
      } catch { /* arquivo estragado: ignora */ }
    }
    return { recipes };
  }
  if (action === 'recipe_get') {
    return readRecipe(body.name);
  }
  // recipe_delete
  const file = recipePath(body.name);
  if (!fs.existsSync(file)) throw new Error('receita não encontrada: ' + recipeSlug(body.name));
  fs.unlinkSync(file);
  return { name: recipeSlug(body.name), deleted: true };
}

// A pílula "Parar" da página encerra a gravação sem comando pendente; a extensão manda a receita por aqui.
async function handleRecipeSave(req, res) {
  if (!authorized(req)) {
    sendJson(res, 401, { ok: false, error: 'token inválido' });
    return;
  }
  let body;
  try {
    body = JSON.parse(await readBody(req) || '{}');
  } catch {
    sendJson(res, 400, { ok: false, error: 'JSON inválido' });
    return;
  }
  try {
    sendJson(res, 200, { ok: true, ...saveRecipe(body) });
  } catch (err) {
    sendJson(res, 400, { ok: false, error: err.message });
  }
}


// ---------------------------------------------------------------------------
// Ilha Dinâmica e botão de pânico único do mac-conector (~/.mac-conector).
// Tudo aqui é opcional: se a Ilha não existir ou falhar, o chrome-conector segue igual.
// ---------------------------------------------------------------------------
const net = require('net');
const MAC_DIR = path.join(os.homedir(), '.mac-conector');
const PANIC_PATH = path.join(MAC_DIR, 'panic');
const ILHA_SOCK = path.join(MAC_DIR, 'ilha.sock');
const ILHA_LOG_DIR = path.join(MAC_DIR, 'logs');
const ILHA_TIMEOUT_MS = 50;
const PANIC_ERROR = 'Pausado pelo botão de pânico no Mac. Use retomar na Ilha ou ⌘⇧. para continuar.';

function isPanicked() {
  try { return fs.existsSync(PANIC_PATH); } catch (_e) { return false; }
}

function cleanText(s, max) {
  const t = String(s == null ? '' : s).replace(/[\r\n]+/g, ' ').trim();
  return t.length > max ? t.slice(0, max) + '…' : t;
}

function botName(body) {
  const b = body && typeof body.bot === 'string' ? body.bot.trim() : '';
  return cleanText(b || process.env.MAC_CONECTOR_BOT || 'Chrome', 40) || 'Chrome';
}

// Descrição curta e segura: nunca inclui texto digitado, valores, URLs, seletores ou código.
function describeAction(body) {
  const a = body && body.action;
  const n = body && Number.isInteger(Number(body.number)) ? '[' + Number(body.number) + ']' : '';
  switch (a) {
    case 'list_tabs': return 'Chrome · Listando abas';
    case 'open_url': return 'Chrome · Abrindo aba';
    case 'switch_tab': case 'activate_tab': return 'Chrome · Trocando de aba';
    case 'close_tab': return 'Chrome · Fechando aba';
    case 'navigate': return 'Chrome · Abrindo endereço';
    case 'back': return 'Chrome · Voltando página';
    case 'forward': return 'Chrome · Avançando página';
    case 'reload': return 'Chrome · Recarregando página';
    case 'read_page': return 'Chrome · Lendo página';
    case 'get_html': return 'Chrome · Lendo HTML';
    case 'compact_map': case 'mapa_compacto': return 'Chrome · Lendo mapa compacto';
    case 'numbered_screenshot': return 'Chrome · Tirando print numerado';
    case 'screenshot': return 'Chrome · Tirando print';
    case 'click': case 'mouse_click': return 'Chrome · Clicando';
    case 'click_number': return 'Chrome · Clicando em ' + (n || 'um número');
    case 'fill': return 'Chrome · Preenchendo campo';
    case 'type': return 'Chrome · Digitando';
    case 'select_option': return 'Chrome · Escolhendo opção';
    case 'press_key': return 'Chrome · Tecla';
    case 'mouse_move': return 'Chrome · Movendo o mouse';
    case 'scroll': return 'Chrome · Rolando página';
    case 'drag': return 'Chrome · Arrastando';
    case 'wait': case 'wait_for': return 'Chrome · Esperando';
    case 'eval': return 'Chrome · Executando JavaScript';
    case 'upload': case 'upload_file': return 'Chrome · Escolhendo arquivo';
    case 'dialog': return 'Chrome · Diálogo da página';
    case 'password_autofill': return 'Chrome · Senha salva do Chrome';
    case 'batch': {
      const k = Array.isArray(body.steps) ? body.steps.length : 0;
      return 'Chrome · Executando lote (' + k + (k === 1 ? ' ação)' : ' ações)');
    }
    case 'record_start': return 'Chrome · Gravando receita';
    case 'record_stop': return 'Chrome · Parando gravação';
    case 'record_status': return 'Chrome · Estado da gravação';
    case 'recipe_run': return 'Chrome · Executando receita';
    case 'recipe_list': case 'recipe_get': return 'Chrome · Lendo receitas';
    case 'recipe_delete': return 'Chrome · Apagando receita';
    default: return 'Chrome · Ação';
  }
}

function ilhaTimestamp() {
  const d = new Date();
  const off = -d.getTimezoneOffset();
  const p = (x) => String(x).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + 'T' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds())
    + (off >= 0 ? '+' : '-') + p(Math.floor(Math.abs(off) / 60)) + ':' + p(Math.abs(off) % 60);
}

// Mesmo formato do mac-ilha: chaves em ordem alfabética, uma linha JSON por evento.
function appendIlhaLog(bot, action, status) {
  try {
    fs.mkdirSync(ILHA_LOG_DIR, { recursive: true, mode: 0o700 });
    const d = new Date();
    const p = (x) => String(x).padStart(2, '0');
    const file = path.join(ILHA_LOG_DIR, d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + '.jsonl');
    const line = JSON.stringify({ action: cleanText(action, 120), bot: cleanText(bot, 40), status, timestamp: ilhaTimestamp() }) + '\n';
    if (!fs.existsSync(file)) fs.writeFileSync(file, '', { mode: 0o600 });
    fs.appendFileSync(file, line);
  } catch (_e) { /* log é opcional */ }
}

// Manda uma linha JSON ao socket da Ilha e espera a resposta, no máximo ILHA_TIMEOUT_MS. Nunca rejeita.
function ilhaSend(req) {
  return new Promise((resolve) => {
    let done = false;
    let sock;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { if (sock) sock.destroy(); } catch (_e) { /* ignora */ }
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), ILHA_TIMEOUT_MS);
    try {
      sock = net.connect(ILHA_SOCK);
      sock.on('connect', () => { try { sock.write(JSON.stringify(req) + '\n'); } catch (_e) { finish(false); } });
      sock.on('data', () => finish(true));
      sock.on('end', () => finish(true));
      sock.on('error', () => finish(false));
    } catch (_e) {
      finish(false);
    }
  });
}

// status: running (mostra na Ilha), ok / error (só log), blocked (mostra/loga bloqueio).
async function notifyIlha(bot, action, status) {
  try {
    if (status === 'running' || status === 'blocked') {
      const ttl = status === 'blocked' ? 5 : 8;
      if (await ilhaSend({ cmd: 'show', bot, action, status, ttl })) return;
      appendIlhaLog(bot, action, isPanicked() ? 'blocked' : status);
      return;
    }
    if (await ilhaSend({ cmd: 'log', bot, action, status })) return;
    appendIlhaLog(bot, action, status);
  } catch (_e) { /* nunca quebra o comando */ }
}

const token = loadOrCreateToken();

/** @type {null | { id: string, message: object, sent: boolean, resolve: Function, reject: Function, timer: NodeJS.Timeout }} */
let current = null;
/** @type {{ res: http.ServerResponse, timer: NodeJS.Timeout }[]} */
const waiters = [];
let lastExtensionSeen = null;

function authorized(req) {
  return safeEqual(req.headers['x-token'], token);
}

function dropWaiter(waiter, status) {
  const i = waiters.indexOf(waiter);
  if (i >= 0) waiters.splice(i, 1);
  clearTimeout(waiter.timer);
  if (waiter.res.writableEnded) return;
  if (status === 204) {
    waiter.res.writeHead(204, { 'Cache-Control': 'no-store' });
    waiter.res.end();
  }
}

function flushCommand() {
  if (!current || current.sent) return;
  if (current.panicCheck && isPanicked()) {
    const pending = current;
    current = null;
    clearTimeout(pending.timer);
    pending.resolve({ panicBlocked: true });
    return;
  }
  const waiter = waiters.shift();
  if (!waiter) return;
  clearTimeout(waiter.timer);
  lastExtensionSeen = Date.now();
  current.sent = true;
  if (waiter.res.writableEnded) {
    current.sent = false;
    flushCommand();
    return;
  }
  sendJson(waiter.res, 200, current.message);
}

function handleNext(req, res) {
  if (!authorized(req)) {
    sendJson(res, 401, { ok: false, error: 'token inválido' });
    return;
  }
  lastExtensionSeen = Date.now();
  const waiter = { res, timer: null };
  waiter.timer = setTimeout(() => dropWaiter(waiter, 204), POLL_TIMEOUT_MS);
  waiters.push(waiter);
  req.on('close', () => {
    if (!res.writableEnded) dropWaiter(waiter);
  });
  flushCommand();
}

async function handleResult(req, res) {
  if (!authorized(req)) {
    sendJson(res, 401, { ok: false, error: 'token inválido' });
    return;
  }
  lastExtensionSeen = Date.now();
  let body;
  try {
    body = JSON.parse(await readBody(req) || '{}');
  } catch {
    sendJson(res, 400, { ok: false, error: 'JSON inválido' });
    return;
  }
  if (!current || !body || body.id !== current.id) {
    sendJson(res, 409, { ok: false, error: 'nenhum comando pendente com esse id' });
    return;
  }
  const pending = current;
  current = null;
  clearTimeout(pending.timer);
  pending.resolve({
    id: pending.id,
    ok: Boolean(body.ok),
    data: body.data,
    error: body.error || undefined,
  });
  sendJson(res, 200, { ok: true });
}

async function handleCmd(req, res) {
  if (!authorized(req)) {
    sendJson(res, 401, { ok: false, error: 'token inválido' });
    return;
  }
  if (current) {
    sendJson(res, 409, { ok: false, error: 'já há um comando em andamento' });
    return;
  }
  let body;
  try {
    body = JSON.parse(await readBody(req) || '{}');
  } catch {
    sendJson(res, 400, { ok: false, error: 'JSON inválido' });
    return;
  }
  const action = body && body.action;
  const bot = botName(body);
  const label = describeAction(body);
  if (isPanicked()) {
    await notifyIlha(bot, label, 'blocked');
    sendJson(res, 423, { id: null, ok: false, panic: true, error: PANIC_ERROR });
    return;
  }
  // Receitas: estas ações são só de disco e a ponte responde sozinha.
  if (['recipe_list', 'recipe_get', 'recipe_delete'].includes(action)) {
    try {
      const data = handleRecipeDisk(action, body);
      await notifyIlha(bot, label, 'ok');
      sendJson(res, 200, { id: null, ok: true, data });
    } catch (err) {
      await notifyIlha(bot, label, 'error');
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }
  if (action === 'recipe_run') {
    try {
      body.recipe = readRecipe(body.name);
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
      return;
    }
  }
  if (action === 'record_start' && !recipeSlug(body.name)) {
    sendJson(res, 400, { ok: false, error: 'nome de receita inválido: use só letras minúsculas, números, - e _' });
    return;
  }

  const allowed = [
    'list_tabs', 'open_url', 'read_page', 'click', 'fill', 'screenshot', 'wait', 'type',
    'mouse_click', 'mouse_move', 'scroll', 'drag', 'press_key',
    'switch_tab', 'activate_tab', 'close_tab', 'navigate', 'back', 'forward', 'reload',
    'get_html', 'eval', 'select_option', 'wait_for', 'batch',
    'upload', 'upload_file', 'dialog', 'password_autofill', 'numbered_screenshot', 'click_number', 'compact_map', 'mapa_compacto',
    'record_start', 'record_stop', 'record_status', 'recipe_run',
  ];
  if (!allowed.includes(action)) {
    sendJson(res, 400, { ok: false, error: 'ação inválida' });
    return;
  }
  await notifyIlha(bot, label, 'running');
  const id = crypto.randomUUID();
  const message = { id, action };
  const pass = [
    'url', 'tabId', 'selector', 'value', 'ms', 'text', 'clear',
    'x', 'y', 'fromX', 'fromY', 'toX', 'toY', 'fromSelector', 'toSelector',
    'button', 'clickCount', 'modifiers', 'deltaX', 'deltaY', 'key',
    'expression', 'code', 'js', 'full', 'option', 'commands', 'steps',
    'timeoutMs', 'stopOnError', 'accept', 'promptText', 'number', 'doubleClick', 'focus',
    'name', 'navigate', 'vars', 'stepDelayMs', 'recipe', 'files', 'filePath',
    'includeState', 'format', 'quality', 'summaryChars',
  ];
  for (const key of pass) {
    if (body[key] !== undefined) message[key] = body[key];
  }
  try {
    const budget = { bytes: 0 };
    if (action === 'upload') message.files = loadUploadFiles(body, budget);
    if (action === 'batch' && Array.isArray(message.steps)) {
      message.steps = message.steps.map((step) => {
        if (!step || typeof step !== 'object') return step;
        const clean = { ...step };
        delete clean.files;
        if (clean.action === 'upload') clean.files = loadUploadFiles(clean, budget);
        return clean;
      });
    }
  } catch (err) {
    await notifyIlha(bot, label, 'error');
    sendJson(res, 400, { ok: false, error: err.message });
    return;
  }

  const result = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (current && current.id === id) current = null;
      resolve(null);
    }, (action === 'batch' || action === 'recipe_run') ? BATCH_TIMEOUT_MS : CMD_TIMEOUT_MS);
    current = { id, message, sent: false, resolve, reject, timer, panicCheck: true };
    flushCommand();
  });

  // record_stop: a extensão devolve a receita e a ponte grava o arquivo.
  if (result.ok && action === 'record_stop' && result.data && result.data.recipe) {
    try {
      const saved = saveRecipe(result.data.recipe);
      result.data = { ...saved, steps: result.data.recipe.steps };
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message });
      return;
    }
  }

  if (result && result.panicBlocked) {
    await notifyIlha(bot, label, 'blocked');
    sendJson(res, 423, { id: null, ok: false, panic: true, error: PANIC_ERROR });
    return;
  }
  if (!result) {
    await notifyIlha(bot, label, 'error');
    sendJson(res, 504, { ok: false, error: 'tempo esgotado esperando a extensão (está ligada?)' });
    return;
  }
  await notifyIlha(bot, label, result.ok ? 'ok' : 'error');
  sendJson(res, result.ok ? 200 : 500, result);
}

function handleStatus(req, res) {
  if (!authorized(req)) {
    sendJson(res, 200, { ok: true, auth: false });
    return;
  }
  sendJson(res, 200, {
    ok: true,
    auth: true,
    version: VERSION,
    listen: `http://${HOST}:${PORT}`,
    busy: Boolean(current),
    lastExtensionSeen,
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const origin = req.headers.origin;
    if (origin && !isExtensionOrigin(origin) && origin !== 'null') {
      // Pedidos de páginas web comuns não recebem CORS.
      if (req.method === 'OPTIONS') {
        res.writeHead(403);
        res.end();
        return;
      }
    } else {
      setCors(req, res);
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);
    const route = `${req.method} ${url.pathname}`;

    if (route === 'GET /next') return handleNext(req, res);
    if (route === 'POST /result') return await handleResult(req, res);
    if (route === 'POST /cmd') return await handleCmd(req, res);
    if (route === 'POST /recipe') return await handleRecipeSave(req, res);
    if (route === 'GET /status') return handleStatus(req, res);
    if (route === 'GET /') {
      sendJson(res, 200, { ok: true, name: 'chrome-conector', version: VERSION });
      return;
    }
    sendJson(res, 404, { ok: false, error: 'não encontrado' });
  } catch (err) {
    if (!res.writableEnded) {
      sendJson(res, 500, { ok: false, error: 'erro interno' });
    }
    console.error('erro', err && err.message ? err.message : err);
  }
});

server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE') {
    console.error(`A porta ${PORT} já está em uso. Encerre o outro processo ou use CHROME_CONECTOR_PORT.`);
    process.exit(1);
  }
  console.error(err);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log('Chrome Conector — ponte local');
  console.log(`Escutando só em http://${HOST}:${PORT}`);
  console.log(`Token salvo em ${TOKEN_PATH}`);
  console.log('');
  console.log('Cole este token no popup da extensão:');
  console.log(token);
  console.log('');
  console.log('Encerrar: Ctrl+C');
});
