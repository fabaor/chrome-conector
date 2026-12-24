'use strict';

const BRIDGE = 'http://127.0.0.1:8765';
const POLL_MS = 28_000;
const TEXT_LIMIT = 20_000;
const LIST_LIMIT = 150;

const ALARM_NAME = 'keep-alive';
const ALARM_MINUTES = 0.5; // ~30s; acorda o service worker se o Chrome o adormeceu

let pollGeneration = 0;
let abortCurrent = null;
let backoffMs = 800;
let pollingActive = false;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getState() {
  const data = await chrome.storage.local.get({ enabled: false, token: '' });
  return {
    enabled: Boolean(data.enabled),
    token: typeof data.token === 'string' ? data.token : '',
  };
}

async function setBadge(enabled) {
  if (enabled) {
    await chrome.action.setBadgeText({ text: 'ON' });
    await chrome.action.setBadgeBackgroundColor({ color: '#1a7f37' });
    try {
      await chrome.action.setBadgeTextColor({ color: '#ffffff' });
    } catch (_e) {
      // versões antigas do Chrome podem não ter setBadgeTextColor
    }
  } else {
    await chrome.action.setBadgeText({ text: '' });
  }
}

async function ensureAlarm(enabled) {
  if (enabled) {
    // Disparo único a cada ~30s, recriado no handler. Mais confiável que periodInMinutes
    // para acordar o service worker depois de ocioso, a tempo do timeout da ponte.
    await chrome.alarms.create(ALARM_NAME, { delayInMinutes: ALARM_MINUTES });
  } else {
    await chrome.alarms.clear(ALARM_NAME);
  }
}

function collectPage() {
  function cssEscape(value) {
    if (window.CSS && CSS.escape) return CSS.escape(String(value));
    return String(value).replace(/[^a-zA-Z0-9_-]/g, '\\$&');
  }

  function visible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    const st = window.getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) {
      return false;
    }
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function selectorFor(el) {
    if (!el || el.nodeType !== 1) return '';
    if (el.id) {
      const sel = `#${cssEscape(el.id)}`;
      try {
        if (document.querySelectorAll(sel).length === 1) return sel;
      } catch (_e) {
        // id incomum
      }
    }
    const name = el.getAttribute('name');
    if (name) {
      const sel = `${el.tagName.toLowerCase()}[name="${cssEscape(name)}"]`;
      try {
        if (document.querySelectorAll(sel).length === 1) return sel;
      } catch (_e) {
        // ignore
      }
    }
    const parts = [];
    let cur = el;
    let depth = 0;
    while (cur && cur.nodeType === 1 && depth < 8) {
      if (cur.id) {
        parts.unshift(`#${cssEscape(cur.id)}`);
        break;
      }
      let part = cur.tagName.toLowerCase();
      const parent = cur.parentElement;
      if (parent) {
        const siblings = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
        if (siblings.length > 1) {
          part += `:nth-of-type(${siblings.indexOf(cur) + 1})`;
        }
      }
      parts.unshift(part);
      if (cur.tagName === 'BODY' || cur.tagName === 'HTML') break;
      cur = parent;
      depth += 1;
    }
    return parts.join(' > ');
  }

  function labelFor(el) {
    if (el.id) {
      const lab = document.querySelector(`label[for="${cssEscape(el.id)}"]`);
      if (lab) return (lab.innerText || '').trim().slice(0, 200);
    }
    const parent = el.closest('label');
    if (parent) return (parent.innerText || '').trim().slice(0, 200);
    return (el.getAttribute('aria-label') || '').trim().slice(0, 200);
  }

  function visibleText() {
    const skip = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);
    const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const p = node.parentElement;
        if (!p || skip.has(p.tagName)) return NodeFilter.FILTER_REJECT;
        const st = window.getComputedStyle(p);
        if (st.display === 'none' || st.visibility === 'hidden') return NodeFilter.FILTER_REJECT;
        if (!String(node.textContent || '').trim()) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    const parts = [];
    let total = 0;
    let node;
    while ((node = walker.nextNode())) {
      const t = String(node.textContent || '').replace(/\s+/g, ' ').trim();
      if (!t) continue;
      parts.push(t);
      total += t.length + 1;
      if (total >= 20000) break;
    }
    return parts.join(' ').slice(0, 20000);
  }

  const links = [];
  const buttons = [];
  const fields = [];

  for (const a of document.querySelectorAll('a[href]')) {
    if (!visible(a)) continue;
    links.push({
      selector: selectorFor(a),
      text: (a.innerText || a.getAttribute('aria-label') || '').trim().slice(0, 200),
      href: a.href,
    });
    if (links.length >= 150) break;
  }

  const buttonSel = 'button, [role="button"], input[type="button"], input[type="submit"], input[type="reset"]';
  for (const el of document.querySelectorAll(buttonSel)) {
    if (!visible(el)) continue;
    const text = (el.innerText || el.value || el.getAttribute('aria-label') || '').trim().slice(0, 200);
    buttons.push({
      selector: selectorFor(el),
      text,
      type: (el.getAttribute('type') || el.tagName.toLowerCase()),
    });
    if (buttons.length >= 150) break;
  }

  for (const el of document.querySelectorAll('input, textarea, select, [contenteditable="true"]')) {
    if (!visible(el)) continue;
    const type = (el.getAttribute('type') || el.tagName.toLowerCase()).toLowerCase();
    if (type === 'hidden' || type === 'button' || type === 'submit' || type === 'reset') continue;
    fields.push({
      selector: selectorFor(el),
      name: el.getAttribute('name') || '',
      type,
      placeholder: el.getAttribute('placeholder') || '',
      label: labelFor(el),
    });
    if (fields.length >= 150) break;
  }

  return {
    title: document.title || '',
    url: location.href,
    text: visibleText(),
    links,
    buttons,
    fields,
  };
}

function clickInPage(selector) {
  const els = document.querySelectorAll(selector);
  if (!els.length) return { found: false, matched: 0 };
  const el = els[0];
  el.scrollIntoView({ block: 'center', inline: 'nearest' });
  if (typeof el.focus === 'function') el.focus();
  el.click();
  return { found: true, matched: els.length };
}

async function fillInPage(selector, value) {
  const els = document.querySelectorAll(selector);
  if (!els.length) return { found: false, matched: 0 };
  const el = els[0];
  const tag = el.tagName;
  const type = tag === 'INPUT' ? String(el.type || 'text').toLowerCase() : '';
  if (type === 'file') return { found: true, matched: els.length, refused: 'campo de arquivo: use a ação upload' };
  if (el.disabled) return { found: true, matched: els.length, refused: 'campo desabilitado' };
  if (el.readOnly) return { found: true, matched: els.length, refused: 'campo somente leitura' };
  el.scrollIntoView({ block: 'center', inline: 'nearest' });
  if (typeof el.focus === 'function') el.focus();
  const isContent = el.isContentEditable;
  if (isContent) {
    el.textContent = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  } else if (el.tagName === 'SELECT') {
    el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  } else {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) desc.set.call(el, value);
    else el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
  // Espera a página reagir (máscaras, filtros) e só então confere o que ficou no campo.
  await new Promise((resolve) => setTimeout(resolve, 60));
  const actual = isContent ? String(el.innerText || el.textContent || '') : String(el.value ?? '');
  const verified = isContent
    ? actual.replace(/\s+/g, ' ').trim() === String(value).replace(/\s+/g, ' ').trim()
    : actual === String(value);
  const secret = type === 'password';
  const out = { found: true, matched: els.length, verified, field: type || tag.toLowerCase() };
  if (secret) out.secret = true;
  else if (!verified) out.actual = actual.slice(0, 300);
  return out;
}

async function waitTabComplete(tabId, timeoutMs, opts) {
  const options = opts || {};
  const fromUrl = options.fromUrl;
  const needLoading = Boolean(options.needLoading);
  const start = Date.now();
  let seenLoading = !needLoading && !fromUrl;
  while (Date.now() - start < timeoutMs) {
    const tab = await chrome.tabs.get(tabId);
    if (tab.status === 'loading') seenLoading = true;
    const changed = fromUrl ? Boolean(tab.url && tab.url !== fromUrl) : true;
    if (changed && seenLoading && tab.status === 'complete') return tab;
    if (!needLoading && !fromUrl && tab.status === 'complete') return tab;
    await sleep(150);
  }
  return chrome.tabs.get(tabId);
}

async function inject(tabId, func, args) {
  const results = await guardDialog(tabId, chrome.scripting.executeScript({
    target: { tabId },
    func,
    args: args || [],
  }));
  if (!results || !results.length) throw new Error('a página não devolveu resultado');
  return results[0].result;
}

// Diálogos JavaScript (alert, confirm, prompt, beforeunload) travam a aba: scripts e eventos
// ficam esperando alguém responder. O conector percebe pelo depurador e avisa, sem responder.
const dialogs = new Map(); // tabId -> diálogo aberto
const attachedTabs = new Set();
const keptForDialog = new Set(); // abas com depurador mantido por causa de um diálogo aberto
const DIALOG_FIRST_CHECK_MS = 1500;
const DIALOG_RECHECK_MS = 4000;
const GUARD_MAX_MS = 50_000; // abaixo dos 60 s que a ponte espera; a extensão não pode ficar presa

chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source && source.tabId;
  if (!tabId) return;
  if (method === 'Page.javascriptDialogOpening') {
    const p = params || {};
    const info = { type: p.type || 'alert', message: String(p.message || '').slice(0, 500), url: p.url || '' };
    if (p.type === 'prompt') info.defaultPrompt = String(p.defaultPrompt || '').slice(0, 200);
    dialogs.set(tabId, info);
  } else if (method === 'Page.javascriptDialogClosed') {
    dialogs.delete(tabId);
    if (keptForDialog.has(tabId)) {
      keptForDialog.delete(tabId);
      attachedTabs.delete(tabId);
      chrome.debugger.detach({ tabId }).catch(() => {});
    }
  }
});
chrome.debugger.onDetach.addListener((source) => {
  if (source && source.tabId) {
    attachedTabs.delete(source.tabId);
    keptForDialog.delete(source.tabId);
    dialogs.delete(source.tabId);
  }
});
chrome.tabs.onRemoved.addListener((tabId) => {
  dialogs.delete(tabId);
  numberMaps.delete(tabId);
  chrome.storage.session.remove('marks_' + tabId).catch(() => {});
});

function dialogError(info) {
  if (info.unresponsive) {
    const err = new Error('a aba parou de responder, quase sempre por um diálogo (alert, confirm ou prompt) aberto pela página; o diálogo continua aberto');
    err.dialog = { type: 'desconhecido', unresponsive: true };
    return err;
  }
  const err = new Error(`a página abriu um diálogo (${info.type}) e está travada esperando resposta`);
  err.dialog = info;
  return err;
}

function timeout(promise, ms) {
  return Promise.race([
    Promise.resolve(promise).then((value) => ({ value }), (error) => ({ error })),
    sleep(ms).then(() => ({ timedOut: true })),
  ]);
}

// Liga o domínio Page sem esperar a resposta: com um diálogo aberto a página não responde,
// mas o Chrome avisa do diálogo pendente pelo evento Page.javascriptDialogOpening.
async function enablePage(tabId) {
  const r = await timeout(chrome.debugger.sendCommand({ tabId }, 'Page.enable', {}), 800);
  return !r.timedOut;
}

// Conecta o depurador só para olhar se há diálogo aberto.
// Devolve o diálogo, { unresponsive: true } se a aba não responde, ou null.
async function probeDialog(tabId, waitedMs) {
  if (attachedTabs.has(tabId)) {
    const seen = dialogs.get(tabId);
    if (seen) return seen;
    if ((waitedMs || 0) < DIALOG_FIRST_CHECK_MS) return null;
    const r = await timeout(chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', { expression: '1' }), 800);
    return r.timedOut ? { unresponsive: true } : null;
  }
  let attached = false;
  try {
    const a = await timeout(chrome.debugger.attach({ tabId }, '1.3'), 2000);
    if (a.timedOut || a.error) return null;
    attached = true;
    attachedTabs.add(tabId);
    const responsive = await enablePage(tabId);
    await sleep(200);
    const info = dialogs.get(tabId);
    if (info) return info;
    return responsive ? null : { unresponsive: true };
  } finally {
    if (attached) {
      attachedTabs.delete(tabId);
      await timeout(chrome.debugger.detach({ tabId }), 1000);
    }
  }
}

// Espera a promessa; se ela demorar, confere se um diálogo travou a aba.
async function guardDialog(tabId, promise) {
  const settled = Promise.resolve(promise).then((value) => ({ value }), (error) => ({ error }));
  const start = Date.now();
  // Com o depurador conectado, olhar o diálogo é barato (o evento já chegou); sem ele, custa conectar.
  const watched = () => attachedTabs.has(tabId);
  let wait = watched() ? 250 : DIALOG_FIRST_CHECK_MS;
  for (;;) {
    const r = await Promise.race([settled, sleep(wait).then(() => null)]);
    if (r) {
      if (r.error) throw r.error;
      return r.value;
    }
    const info = await probeDialog(tabId, Date.now() - start);
    if (info) throw dialogError(info);
    if (Date.now() - start > GUARD_MAX_MS) throw new Error('a página não respondeu a tempo');
    wait = watched() ? 400 : DIALOG_RECHECK_MS;
  }
}


function focusInPage(selector) {
  const els = document.querySelectorAll(selector);
  if (!els.length) return { found: false, matched: 0 };
  const el = els[0];
  el.scrollIntoView({ block: 'center', inline: 'nearest' });
  if (typeof el.focus === 'function') el.focus();
  el.click();
  return { found: true, matched: els.length };
}

function keyInfo(ch) {
  if (ch === ' ') return { key: ' ', code: 'Space', vk: 32 };
  if (ch === '\t') return { key: 'Tab', code: 'Tab', vk: 9 };
  if (/^[a-zA-Z]$/.test(ch)) {
    const up = ch.toUpperCase();
    return { key: ch, code: `Key${up}`, vk: up.charCodeAt(0) };
  }
  if (/^[0-9]$/.test(ch)) {
    return { key: ch, code: `Digit${ch}`, vk: ch.charCodeAt(0) };
  }
  return { key: ch, code: '', vk: ch.charCodeAt(0) };
}

async function debugSend(tabId, method, params) {
  const open = dialogs.get(tabId);
  if (open) throw dialogError(open);
  return guardDialog(tabId, chrome.debugger.sendCommand({ tabId }, method, params || {}));
}

async function dispatchKey(tabId, type, info, extra) {
  const params = {
    type,
    key: info.key,
    code: info.code || undefined,
    windowsVirtualKeyCode: info.vk,
    nativeVirtualKeyCode: info.vk,
    ...(extra || {}),
  };
  await debugSend(tabId, 'Input.dispatchKeyEvent', params);
}

function selectFocusedInput() {
  const el = document.activeElement;
  if (!el) return { kind: 'none', length: 0, selected: false };
  const tag = (el.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'textarea') {
    try {
      el.focus();
      if (typeof el.select === 'function') el.select();
      if (typeof el.setSelectionRange === 'function') {
        try { el.setSelectionRange(0, String(el.value || '').length); } catch (_e) { /* tipo que não seleciona */ }
      }
    } catch (_e) { /* ignore */ }
    const value = String(el.value || '');
    return { kind: tag, length: value.length, selected: true };
  }
  return { kind: tag || 'other', length: 0, selected: false };
}

function readFocusedInput() {
  const el = document.activeElement;
  if (!el) return { kind: 'none', length: 0 };
  const tag = (el.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'textarea') {
    const value = String(el.value || '');
    return { kind: tag, length: value.length };
  }
  return { kind: tag || 'other', length: 0 };
}

async function peekFocused(tabId, fn) {
  try {
    return await inject(tabId, fn, []);
  } catch (_e) {
    return null;
  }
}

async function backspaceOnce(tabId) {
  await dispatchKey(tabId, 'keyDown', { key: 'Backspace', code: 'Backspace', vk: 8 });
  await dispatchKey(tabId, 'keyUp', { key: 'Backspace', code: 'Backspace', vk: 8 });
}

async function clearWithKeyboard(tabId) {
  const info = await chrome.runtime.getPlatformInfo();
  const mac = info && info.os === 'mac';
  const mod = mac
    ? { key: 'Meta', code: 'MetaLeft', vk: 91, bit: 4 }
    : { key: 'Control', code: 'ControlLeft', vk: 17, bit: 2 };

  // selectAll como comando de edição do Chrome, com o atalho certo do SO
  await dispatchKey(tabId, 'keyDown', mod, { modifiers: mod.bit });
  await dispatchKey(tabId, 'keyDown', { key: 'a', code: 'KeyA', vk: 65 }, {
    modifiers: mod.bit,
    commands: ['selectAll'],
  });
  await dispatchKey(tabId, 'keyUp', { key: 'a', code: 'KeyA', vk: 65 }, {
    modifiers: mod.bit,
    commands: ['selectAll'],
  });
  await dispatchKey(tabId, 'keyUp', mod);
  await sleep(40);

  // Reforço: input/textarea respondem melhor a el.select() do que só ao atalho
  await peekFocused(tabId, selectFocusedInput);
  await sleep(20);

  await backspaceOnce(tabId);
  await sleep(80);

  const state = await peekFocused(tabId, readFocusedInput);
  if (state && (state.kind === 'input' || state.kind === 'textarea') && state.length > 0) {
    const n = Math.min(Number(state.length) || 0, 20_000);
    for (let i = 0; i < n; i++) {
      await backspaceOnce(tabId);
    }
    await sleep(20);
  }
}

async function dispatchText(tabId, text) {
  const s = String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (s.length > 20_000) throw new Error('texto grande demais (máx. 20000 caracteres)');
  for (const ch of s) {
    if (ch === '\n') {
      const enter = { key: 'Enter', code: 'Enter', vk: 13 };
      await dispatchKey(tabId, 'keyDown', enter, { text: '\r', unmodifiedText: '\r' });
      await dispatchKey(tabId, 'keyUp', enter);
      continue;
    }
    const info = keyInfo(ch);
    await dispatchKey(tabId, 'rawKeyDown', info);
    await debugSend(tabId, 'Input.insertText', { text: ch });
    await dispatchKey(tabId, 'keyUp', info);
  }
}

async function attachDebugger(tabId) {
  if (attachedTabs.has(tabId)) return;
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    if (/already attached|Attached to the target/i.test(msg)) {
      try { await chrome.debugger.detach({ tabId }); } catch (_e) { /* ignore */ }
      await chrome.debugger.attach({ tabId }, '1.3');
    } else {
      throw err;
    }
  }
  attachedTabs.add(tabId);
  await enablePage(tabId);
}

async function focusTab(tabId) {
  const tab = await chrome.tabs.get(tabId);
  let switched = false;
  if (!tab.active) {
    await chrome.tabs.update(tabId, { active: true });
    switched = true;
  }
  if (tab.windowId) {
    try {
      const win = await chrome.windows.get(tab.windowId);
      if (!win.focused) {
        await chrome.windows.update(tab.windowId, { focused: true });
        switched = true;
      }
    } catch (_e) {
      // sem permissão ou já focada
    }
  }
  tab.switched = switched;
  return tab;
}

// Espera a página pintar 2 quadros (em vez de um sleep fixo); se a página não pintar, segue após maxMs.
async function waitPainted(tabId, maxMs) {
  await Promise.race([
    inject(tabId, () => new Promise((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)));
      setTimeout(() => resolve(false), 150);
    })).catch(() => null),
    sleep(maxMs),
  ]);
}

// Mais rápido, capturas seguidas podem bater na cota do Chrome (MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND); espera e tenta de novo.
async function captureVisible(windowId, opts) {
  for (let i = 0; ; i += 1) {
    try {
      return await chrome.tabs.captureVisibleTab(windowId, opts);
    } catch (err) {
      if (i >= 4 || !/MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND/.test(String(err && err.message || err))) throw err;
      await sleep(300 + i * 200);
    }
  }
}

const STATE_TEXT_LIMIT = 2000;
const STATE_ACTIONS = new Set(['click', 'click_number', 'fill', 'select_option', 'batch']);

function stateInPage(limit) {
  const text = String((document.body && document.body.innerText) || '').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
  return { url: location.href, title: document.title || '', text: text.slice(0, limit), truncated: text.length > limit };
}

// includeState: true devolve url, título e o começo do texto visível na mesma resposta da ação.
async function withState(cmd, result) {
  if (cmd.includeState !== true || !result || !STATE_ACTIONS.has(cmd.action)) return result;
  let tabId = requireTabId(cmd);
  if (cmd.action === 'batch') {
    const rs = result.data && Array.isArray(result.data.results) ? result.data.results : [];
    for (const e of rs) {
      if (e.action === 'close_tab') continue;
      if (e.data && Number(e.data.tabId)) tabId = Number(e.data.tabId);
    }
    if (!tabId) {
      const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      tabId = active ? active.id : 0;
    }
  }
  if (!tabId) return result;
  let state;
  try {
    state = await inject(tabId, stateInPage, [STATE_TEXT_LIMIT]);
  } catch (err) {
    state = { error: 'não consegui ler o estado da página: ' + (err && err.message ? err.message : String(err)) };
  }
  if (result.data && typeof result.data === 'object' && !Array.isArray(result.data)) result.data = { ...result.data, state };
  else result.data = { result: result.data, state };
  return result;
}

// Se a ação abrir um diálogo, o depurador fica conectado até o diálogo fechar:
// só a sessão que viu o diálogo abrir consegue responder a ele depois (ação dialog).
async function withDebugger(tabId, fn, opts) {
  const readOnly = Boolean(opts && opts.readOnly);
  const owner = !attachedTabs.has(tabId);
  if (owner) {
    await attachDebugger(tabId);
    if (!readOnly) await sleep(120);
  }
  try {
    const value = await fn();
    if (owner) {
      if (!readOnly) await sleep(250); // diálogo aberto logo depois da ação (por exemplo, num setTimeout)
      if (dialogs.has(tabId)) throw dialogError(dialogs.get(tabId));
    }
    return value;
  } finally {
    if (owner) {
      if (dialogs.has(tabId) && attachedTabs.has(tabId)) {
        keptForDialog.add(tabId);
      } else if (attachedTabs.has(tabId)) {
        attachedTabs.delete(tabId);
        await timeout(chrome.debugger.detach({ tabId }), 1000);
      }
    }
  }
}

function requireTabId(cmd) {
  const tabId = Number(cmd.tabId);
  if (!tabId) return 0;
  return tabId;
}

function invalidTab(cmd) {
  return { id: cmd.id, ok: false, error: 'tabId inválido' };
}

function httpUrlOrError(url) {
  const u = String(url || '');
  if (!/^https?:\/\//i.test(u)) return { ok: false, error: 'URL deve começar com http:// ou https://' };
  return { ok: true, url: u };
}

function markModifier(out, name) {
  const n = String(name || '').toLowerCase().trim();
  if (n === 'alt' || n === 'option') out.alt = true;
  else if (n === 'ctrl' || n === 'control') out.ctrl = true;
  else if (n === 'meta' || n === 'cmd' || n === 'command' || n === 'win') { out.meta = true; out.cmd = true; }
  else if (n === 'shift') out.shift = true;
}

function normalizeModifiers(mod) {
  const out = { alt: false, ctrl: false, meta: false, cmd: false, shift: false };
  if (!mod) return out;
  if (typeof mod === 'string') {
    for (const part of mod.split(/[+,\s]+/)) markModifier(out, part);
  } else if (Array.isArray(mod)) {
    for (const part of mod) markModifier(out, part);
  } else if (typeof mod === 'object') {
    if (mod.alt || mod.option) out.alt = true;
    if (mod.ctrl || mod.control) out.ctrl = true;
    if (mod.meta || mod.cmd || mod.command || mod.win) { out.meta = true; out.cmd = true; }
    if (mod.shift) out.shift = true;
  }
  return out;
}

function modifierBits(flags) {
  let bits = 0;
  if (flags.alt) bits |= 1;
  if (flags.ctrl) bits |= 2;
  if (flags.meta || flags.cmd) bits |= 4;
  if (flags.shift) bits |= 8;
  return bits;
}

function modifierKeyInfo(flags) {
  const keys = [];
  if (flags.ctrl) keys.push({ key: 'Control', code: 'ControlLeft', vk: 17, bit: 2 });
  if (flags.alt) keys.push({ key: 'Alt', code: 'AltLeft', vk: 18, bit: 1 });
  if (flags.meta || flags.cmd) keys.push({ key: 'Meta', code: 'MetaLeft', vk: 91, bit: 4 });
  if (flags.shift) keys.push({ key: 'Shift', code: 'ShiftLeft', vk: 16, bit: 8 });
  return keys;
}

const NAMED_KEYS = {
  enter: { key: 'Enter', code: 'Enter', vk: 13 },
  return: { key: 'Enter', code: 'Enter', vk: 13 },
  tab: { key: 'Tab', code: 'Tab', vk: 9 },
  escape: { key: 'Escape', code: 'Escape', vk: 27 },
  esc: { key: 'Escape', code: 'Escape', vk: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  delete: { key: 'Delete', code: 'Delete', vk: 46 },
  del: { key: 'Delete', code: 'Delete', vk: 46 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  left: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  right: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  up: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  down: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  home: { key: 'Home', code: 'Home', vk: 36 },
  end: { key: 'End', code: 'End', vk: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', vk: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', vk: 34 },
  space: { key: ' ', code: 'Space', vk: 32 },
  spacebar: { key: ' ', code: 'Space', vk: 32 },
  slash: { key: '/', code: 'Slash', vk: 191 },
  '/': { key: '/', code: 'Slash', vk: 191 },
};

for (let i = 1; i <= 12; i += 1) {
  NAMED_KEYS[`f${i}`] = { key: `F${i}`, code: `F${i}`, vk: 111 + i };
}

const EDIT_COMMANDS = {
  a: 'selectAll',
  c: 'copy',
  v: 'paste',
  x: 'cut',
  z: 'undo',
  y: 'redo',
};

function resolveKey(rawKey, modifiers) {
  const flags = normalizeModifiers(modifiers);
  let token = String(rawKey == null ? '' : rawKey).trim();
  if (!token) return { error: 'key é obrigatório' };
  const pieces = token.split('+').map((p) => p.trim()).filter(Boolean);
  let main = token;
  if (pieces.length > 1) {
    main = pieces.pop();
    for (const p of pieces) markModifier(flags, p);
  }
  const lower = main.toLowerCase();
  let info = NAMED_KEYS[lower];
  if (!info) {
    if (main.length === 1) info = keyInfo(main);
    else return { error: `tecla não reconhecida: ${main}` };
  }
  const bits = modifierBits(flags);
  let commands;
  const letter = String(info.key || '').toLowerCase();
  if ((flags.meta || flags.cmd || flags.ctrl) && EDIT_COMMANDS[letter]) {
    commands = [EDIT_COMMANDS[letter]];
  }
  return { info, flags, bits, commands, name: info.key };
}

async function locateClickPoint(selector) {
  function waitPaint() {
    return new Promise((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(resolve));
    });
  }
  try {
    const el = document.querySelector(selector);
    if (el) {
      el.scrollIntoView({ block: 'center', inline: 'nearest' });
      await waitPaint();
      const r = el.getBoundingClientRect();
      return {
        found: true,
        x: Math.round(r.left + r.width / 2),
        y: Math.round(r.top + r.height / 2),
        width: r.width,
        height: r.height,
        inIframe: false,
      };
    }
  } catch (_e) { /* seletor inválido */ }
  const frames = document.querySelectorAll('iframe');
  for (const frame of frames) {
    try {
      const doc = frame.contentDocument;
      if (!doc) continue;
      const el = doc.querySelector(selector);
      if (!el) continue;
      frame.scrollIntoView({ block: 'center', inline: 'nearest' });
      el.scrollIntoView({ block: 'center', inline: 'nearest' });
      await waitPaint();
      const fr = frame.getBoundingClientRect();
      const r = el.getBoundingClientRect();
      return {
        found: true,
        x: Math.round(fr.left + frame.clientLeft + r.left + r.width / 2),
        y: Math.round(fr.top + frame.clientTop + r.top + r.height / 2),
        width: r.width,
        height: r.height,
        inIframe: true,
      };
    } catch (_e) {
      // iframe de outra origem
    }
  }
  return { found: false };
}

function viewportSize() {
  return { width: window.innerWidth, height: window.innerHeight, scrollX: window.scrollX, scrollY: window.scrollY };
}

function scrollByInPage(dx, dy) {
  window.scrollBy(dx, dy);
  return { scrollX: window.scrollX, scrollY: window.scrollY };
}

function scrollSelectorIntoView(selector) {
  const located = (function find() {
    try {
      const el = document.querySelector(selector);
      if (el) return el;
    } catch (_e) { /* ignore */ }
    return null;
  }());
  if (!located) return { found: false };
  located.scrollIntoView({ block: 'center', inline: 'nearest' });
  const r = located.getBoundingClientRect();
  return {
    found: true,
    x: Math.round(r.left + r.width / 2),
    y: Math.round(r.top + r.height / 2),
    top: r.top,
    inView: r.top >= 0 && r.bottom <= window.innerHeight && r.left >= 0 && r.right <= window.innerWidth,
  };
}

function getHtmlInPage(selector, limit) {
  let html = '';
  if (selector) {
    const el = document.querySelector(selector);
    if (!el) return { found: false, html: '', length: 0, truncated: false };
    html = el.outerHTML || '';
  } else {
    html = (document.documentElement && document.documentElement.outerHTML) || '';
  }
  const length = html.length;
  const truncated = length > limit;
  if (truncated) html = html.slice(0, limit);
  return { found: true, html, length, truncated };
}

function selectOptionInPage(selector, value) {
  const el = document.querySelector(selector);
  if (!el) return { found: false };
  if (String(el.tagName).toLowerCase() !== 'select') {
    return { found: true, selected: false, error: 'o elemento não é um <select>' };
  }
  const want = String(value);
  const options = Array.from(el.options || []);
  let opt = options.find((o) => o.value === want);
  if (!opt) opt = options.find((o) => String(o.textContent || '').trim() === want);
  if (!opt) return { found: true, selected: false, error: 'opção não encontrada' };
  el.value = opt.value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return { found: true, selected: true, value: el.value, text: String(opt.textContent || '').trim() };
}

function evalInPage(expression) {
  let value;
  try {
    value = (0, eval)(expression);
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
  const seen = new WeakSet();
  const raw = (function serialize(v, depth) {
    if (v === undefined) return { type: 'undefined', value: null };
    if (v === null) return { type: 'null', value: null };
    const t = typeof v;
    if (t === 'string' || t === 'number' || t === 'boolean') return { type: t, value: v };
    if (t === 'bigint') return { type: 'bigint', value: String(v) };
    if (t === 'function') return { type: 'function', value: `[Function ${v.name || 'anonymous'}]` };
    if (t === 'symbol') return { type: 'symbol', value: String(v) };
    if (depth > 6) return { type: 'object', value: '[MaxDepth]' };
    try {
      if (v && v.nodeType === 1) {
        const id = v.id ? `#${v.id}` : '';
        return { type: 'element', value: `[Element ${v.tagName}${id}]` };
      }
    } catch (_e) { /* ignore */ }
    if (t === 'object') {
      if (seen.has(v)) return { type: 'circular', value: '[Circular]' };
      try { seen.add(v); } catch (_e) { /* ignore */ }
      if (Array.isArray(v)) {
        return { type: 'array', value: v.slice(0, 100).map((item) => serialize(item, depth + 1)) };
      }
      const out = {};
      const keys = Object.keys(v).slice(0, 100);
      for (const k of keys) {
        try { out[k] = serialize(v[k], depth + 1); } catch (_e) { out[k] = { type: 'error', value: 'não serializável' }; }
      }
      return { type: 'object', value: out };
    }
    return { type: t, value: String(v) };
  }(value, 0));
  let json;
  try { json = JSON.stringify(raw); } catch (_e) { json = '{"type":"error","value":"não serializável"}'; }
  const truncated = json.length > 100000;
  if (truncated) json = json.slice(0, 100000);
  return { ok: true, result: truncated ? json : raw, truncated, length: json.length };
}

function mouseButtonName(button) {
  const b = String(button || 'left').toLowerCase();
  if (b === 'right' || b === '2') return 'right';
  if (b === 'middle' || b === 'aux' || b === '1') return 'middle';
  return 'left';
}

function mouseButtonsMask(button, down) {
  if (!down) return 0;
  if (button === 'right') return 2;
  if (button === 'middle') return 4;
  return 1;
}

async function dispatchMouse(tabId, type, x, y, opts) {
  const button = (opts && opts.button) || 'left';
  const params = {
    type,
    x,
    y,
    button,
    buttons: opts && opts.buttons !== undefined ? opts.buttons : 0,
    clickCount: (opts && opts.clickCount) || 1,
    modifiers: (opts && opts.modifiers) || 0,
    pointerType: 'mouse',
  };
  if (opts && opts.deltaX !== undefined) params.deltaX = opts.deltaX;
  if (opts && opts.deltaY !== undefined) params.deltaY = opts.deltaY;
  await debugSend(tabId, 'Input.dispatchMouseEvent', params);
}

async function resolvePoint(tabId, cmd, fromSelectorKey, xKey, yKey) {
  const selector = cmd[fromSelectorKey] || cmd.selector;
  if (selector) {
    const point = await inject(tabId, locateClickPoint, [String(selector)]);
    if (!point || !point.found) return { ok: false, error: 'elemento não encontrado' };
    return { ok: true, ...point };
  }
  if (cmd[xKey] === undefined || cmd[yKey] === undefined) {
    return { ok: false, error: 'informe selector ou x,y' };
  }
  return { ok: true, x: Number(cmd[xKey]), y: Number(cmd[yKey]), inIframe: false };
}

async function typeInTab(cmd) {
  const tabId = requireTabId(cmd);
  const text = String(cmd.text ?? '');
  const selector = cmd.selector ? String(cmd.selector) : '';
  const clear = Boolean(cmd.clear);
  if (!tabId) return invalidTab(cmd);

  await focusTab(tabId);
  await sleep(120);

  if (selector) {
    const found = await inject(tabId, focusInPage, [selector]);
    if (!found || !found.found) return { id: cmd.id, ok: false, error: 'elemento não encontrado' };
    await sleep(80);
  }

  return withDebugger(tabId, async () => {
    if (clear) await clearWithKeyboard(tabId);
    await dispatchText(tabId, text);
    await sleep(60);
    const data = { typed: text.length, cleared: clear };
    let check;
    if (text.includes('\t')) {
      check = { checked: false, reason: 'o texto tem Tab, o foco muda de campo' };
    } else {
      try {
        check = await inject(tabId, verifyTypedInPage, [selector, text, clear]);
      } catch (err) {
        if (err && err.dialog) throw err;
        check = { checked: false, reason: 'não deu para ler o campo depois de digitar' };
      }
    }
    Object.assign(data, check || { checked: false });
    if (data.checked && !data.verified) return { id: cmd.id, ok: false, error: 'o texto não entrou no campo', data };
    if (!data.checked) data.verified = null;
    return { id: cmd.id, ok: true, data };
  });
}

function verifyTypedInPage(selector, text, cleared) {
  let el = null;
  try { el = selector ? document.querySelector(selector) : document.activeElement; } catch (_e) { el = null; }
  if (!selector) {
    for (let depth = 0; el && depth < 20; depth += 1) {
      if (el.shadowRoot && el.shadowRoot.activeElement) { el = el.shadowRoot.activeElement; continue; }
      if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
        let inner = null;
        try { inner = el.contentDocument; } catch (_e) { inner = null; }
        if (inner && inner.activeElement && inner.activeElement !== inner.body) { el = inner.activeElement; continue; }
      }
      break;
    }
  }
  if (!el) return { checked: false, reason: 'campo não encontrado depois de digitar' };
  const tag = (el.tagName || '').toLowerCase();
  const type = tag === 'input' ? String(el.type || 'text').toLowerCase() : '';
  let actual;
  if (tag === 'input' || tag === 'textarea') actual = String(el.value ?? '');
  else if (el.isContentEditable) actual = String(el.innerText || el.textContent || '');
  else return { checked: false, reason: 'o foco não está num campo de texto' };
  const norm = (s) => String(s).replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ');
  let expected = norm(text);
  let got = norm(actual);
  if (tag === 'input') expected = expected.split('\n').join('');
  let verified;
  if (el.isContentEditable) {
    const squash = (s) => s.replace(/\s+/g, ' ').trim();
    verified = squash(got).includes(squash(expected));
  } else {
    verified = cleared ? got === expected : got.includes(expected);
  }
  const out = { checked: true, verified, field: type || tag };
  if (type === 'password') out.secret = true;
  else if (!verified) out.actual = got.slice(0, 300);
  return out;
}

async function mouseClickInTab(cmd) {
  const tabId = requireTabId(cmd);
  if (!tabId) return invalidTab(cmd);
  await focusTab(tabId);
  const button = mouseButtonName(cmd.button);
  const clickCount = Math.max(1, Math.min(Number(cmd.clickCount) || 1, 3));
  const bits = modifierBits(normalizeModifiers(cmd.modifiers));
  const point = await withDebugger(tabId, async () => {
    const located = await resolvePoint(tabId, cmd, 'selector', 'x', 'y');
    if (!located.ok) return located;
    await dispatchMouse(tabId, 'mouseMoved', located.x, located.y, { button, modifiers: bits, buttons: 0, clickCount: 1 });
    for (let n = 1; n <= clickCount; n += 1) {
      await dispatchMouse(tabId, 'mousePressed', located.x, located.y, {
        button, modifiers: bits, buttons: mouseButtonsMask(button, true), clickCount: n,
      });
      await dispatchMouse(tabId, 'mouseReleased', located.x, located.y, {
        button, modifiers: bits, buttons: 0, clickCount: n,
      });
    }
    return located;
  });
  if (!point.ok) return { id: cmd.id, ok: false, error: point.error };
  return {
    id: cmd.id,
    ok: true,
    data: { x: point.x, y: point.y, button, clickCount, inIframe: Boolean(point.inIframe) },
  };
}

async function mouseMoveInTab(cmd) {
  const tabId = requireTabId(cmd);
  if (!tabId) return invalidTab(cmd);
  await focusTab(tabId);
  const bits = modifierBits(normalizeModifiers(cmd.modifiers));
  const point = await withDebugger(tabId, async () => {
    const located = await resolvePoint(tabId, cmd, 'selector', 'x', 'y');
    if (!located.ok) return located;
    await dispatchMouse(tabId, 'mouseMoved', located.x, located.y, { modifiers: bits, buttons: 0 });
    return located;
  });
  if (!point.ok) return { id: cmd.id, ok: false, error: point.error };
  return { id: cmd.id, ok: true, data: { x: point.x, y: point.y } };
}

async function scrollInTab(cmd) {
  const tabId = requireTabId(cmd);
  if (!tabId) return invalidTab(cmd);
  await focusTab(tabId);
  const selector = cmd.selector ? String(cmd.selector) : '';
  const deltaX = Number(cmd.deltaX || 0);
  const deltaY = Number(cmd.deltaY || 0);
  let scrolledTo;
  if (selector) {
    scrolledTo = await inject(tabId, scrollSelectorIntoView, [selector]);
    if (!scrolledTo || !scrolledTo.found) return { id: cmd.id, ok: false, error: 'elemento não encontrado' };
  }
  if (deltaX || deltaY) {
    let x = cmd.x !== undefined ? Number(cmd.x) : 0;
    let y = cmd.y !== undefined ? Number(cmd.y) : 0;
    if (cmd.x === undefined || cmd.y === undefined) {
      const vp = await inject(tabId, viewportSize, []);
      if (cmd.x === undefined) x = Math.round((vp && vp.width ? vp.width : 800) / 2);
      if (cmd.y === undefined) y = Math.round((vp && vp.height ? vp.height : 600) / 2);
    }
    await withDebugger(tabId, async () => {
      await dispatchMouse(tabId, 'mouseWheel', x, y, { deltaX, deltaY, button: 'middle', buttons: 0 });
    });
  }
  return {
    id: cmd.id,
    ok: true,
    data: { selector: selector || undefined, deltaX, deltaY, scrolledTo },
  };
}

async function dragInTab(cmd) {
  const tabId = requireTabId(cmd);
  if (!tabId) return invalidTab(cmd);
  await focusTab(tabId);
  await sleep(80);
  const steps = Math.max(8, Math.min(24, Number(cmd.steps) || 12));
  const dragged = await withDebugger(tabId, async () => {
    const start = await resolvePoint(tabId, { selector: cmd.fromSelector, x: cmd.fromX, y: cmd.fromY }, 'fromSelector', 'x', 'y');
    const end = await resolvePoint(tabId, { selector: cmd.toSelector, x: cmd.toX, y: cmd.toY }, 'toSelector', 'x', 'y');
    if (!start.ok || !end.ok) return { start, end };
    await dispatchMouse(tabId, 'mouseMoved', start.x, start.y, { button: 'left', buttons: 0, clickCount: 1 });
    await dispatchMouse(tabId, 'mousePressed', start.x, start.y, { button: 'left', buttons: 1, clickCount: 1 });
    for (let i = 1; i <= steps; i += 1) {
      const x = start.x + ((end.x - start.x) * i) / steps;
      const y = start.y + ((end.y - start.y) * i) / steps;
      await dispatchMouse(tabId, 'mouseMoved', x, y, { button: 'left', buttons: 1, clickCount: 1 });
      await sleep(12);
    }
    await dispatchMouse(tabId, 'mouseReleased', end.x, end.y, { button: 'left', buttons: 0, clickCount: 1 });
    return { start, end };
  });
  if (!dragged.start || !dragged.start.ok) return { id: cmd.id, ok: false, error: (dragged.start && dragged.start.error) || 'origem do arrasto inválida (fromX/fromY ou fromSelector)' };
  if (!dragged.end || !dragged.end.ok) return { id: cmd.id, ok: false, error: (dragged.end && dragged.end.error) || 'destino do arrasto inválido (toX/toY ou toSelector)' };
  return { id: cmd.id, ok: true, data: { from: { x: dragged.start.x, y: dragged.start.y }, to: { x: dragged.end.x, y: dragged.end.y } } };
}

async function pressKeyInTab(cmd) {
  const tabId = requireTabId(cmd);
  if (!tabId) return invalidTab(cmd);
  const resolved = resolveKey(cmd.key, cmd.modifiers);
  if (resolved.error) return { id: cmd.id, ok: false, error: resolved.error };
  const commands = Array.isArray(cmd.commands) ? cmd.commands : resolved.commands;
  await focusTab(tabId);
  await sleep(60);
  await withDebugger(tabId, async () => {
    const mods = modifierKeyInfo(resolved.flags);
    for (const m of mods) {
      await dispatchKey(tabId, 'keyDown', m, { modifiers: resolved.bits });
    }
    const extra = { modifiers: resolved.bits };
    if (commands && commands.length) extra.commands = commands;
    if (resolved.name === 'Enter') {
      extra.text = '\r';
      extra.unmodifiedText = '\r';
    }
    await dispatchKey(tabId, 'keyDown', resolved.info, extra);
    const typing = resolved.info.key && resolved.info.key.length === 1 && !commands && !resolved.flags.alt && !resolved.flags.ctrl && !resolved.flags.meta && !resolved.flags.cmd;
    if (typing) {
      await debugSend(tabId, 'Input.insertText', { text: resolved.info.key });
    }
    await dispatchKey(tabId, 'keyUp', resolved.info, { modifiers: resolved.bits, commands });
    for (const m of mods.slice().reverse()) {
      await dispatchKey(tabId, 'keyUp', m);
    }
  });
  return {
    id: cmd.id,
    ok: true,
    data: { key: resolved.name, modifiers: resolved.flags, commands: commands || undefined },
  };
}

// ---------------------------------------------------------------------------
// Cliques numerados: print da aba com os elementos clicáveis numerados e clique pelo número.
// ---------------------------------------------------------------------------
const MARKS_OVERLAY_ID = '__skybridge_numbered_marks';
const MARKS_ATTR = 'data-skybridge-mark';
const MARKS_MAX = 150;
const numberMaps = new Map(); // tabId -> último mapa numerado (memória; cópia em storage.session)

// Roda na página. Com draw=true acha os elementos clicáveis visíveis e desenha os crachás;
// com draw=false só remove o overlay. Tudo com estilo inline e !important para a página não interferir.
function marksInPage(draw, overlayId, maxMarks, MARKS_ATTR) {
  const old = document.getElementById(overlayId);
  if (old) old.remove();
  if (!draw) return { removed: Boolean(old) };
  // Marca cada elemento numerado com um atributo, para o click_number reencontrar o elemento mesmo se a
  // faixa "está depurando" do depurador mudar a altura da página entre o print e o clique.
  const clearMarks = (root) => {
    for (const el of root.querySelectorAll('[' + MARKS_ATTR + ']')) el.removeAttribute(MARKS_ATTR);
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) clearMarks(el.shadowRoot);
      if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
        try { if (el.contentDocument) clearMarks(el.contentDocument); } catch (_e) { /* outra origem */ }
      }
    }
  };
  clearMarks(document);

  const vw = window.innerWidth;
  const vh = window.innerHeight;

  // Posição do viewport de um documento dentro do viewport principal (iframes aninhados da mesma origem).
  function frameOffset(doc) {
    let x = 0;
    let y = 0;
    let win = doc.defaultView;
    while (win && win !== window && win.frameElement) {
      const fr = win.frameElement;
      const r = fr.getBoundingClientRect();
      x += r.left + fr.clientLeft;
      y += r.top + fr.clientTop;
      win = fr.ownerDocument.defaultView;
    }
    return { x, y };
  }

  function isVisible(el) {
    if (el.checkVisibility && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    const st = getComputedStyle(el);
    return st.display !== 'none' && st.visibility !== 'hidden' && st.visibility !== 'collapse' && Number(st.opacity) !== 0;
  }

  function isDisabled(el) {
    return el.disabled === true || el.getAttribute('aria-disabled') === 'true' || Boolean(el.closest('fieldset[disabled]'));
  }

  const ROLES = ['button', 'link', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'option', 'checkbox', 'radio', 'switch'];
  function isCandidate(el, parentCursor) {
    const tag = el.tagName;
    if (tag === 'A' || tag === 'AREA') return el.hasAttribute('href') || ROLES.includes(el.getAttribute('role'));
    if (tag === 'BUTTON' || tag === 'SELECT' || tag === 'TEXTAREA' || tag === 'SUMMARY') return true;
    if (tag === 'INPUT') return String(el.type).toLowerCase() !== 'hidden';
    if (el.isContentEditable && !(el.parentElement && el.parentElement.isContentEditable)) return true;
    if (ROLES.includes(el.getAttribute('role'))) return true;
    if (el.hasAttribute('onclick')) return true;
    if (el.tabIndex >= 0 && !['HTML', 'BODY', 'IFRAME'].includes(tag)) return true;
    return getComputedStyle(el).cursor === 'pointer' && parentCursor !== 'pointer';
  }

  // Parte visível do elemento: dentro da tela e dos ancestrais (inclusive iframes) que cortam o conteúdo.
  function visibleRect(el, off) {
    const r = el.getBoundingClientRect();
    const box = { left: r.left + off.x, top: r.top + off.y, right: r.right + off.x, bottom: r.bottom + off.y };
    box.left = Math.max(box.left, 0);
    box.top = Math.max(box.top, 0);
    box.right = Math.min(box.right, vw);
    box.bottom = Math.min(box.bottom, vh);
    let node = el;
    while (node) {
      for (let p = node.parentElement || (node.getRootNode && node.getRootNode().host) || null; p; p = p.parentElement || (p.getRootNode && p.getRootNode().host) || null) {
        const st = getComputedStyle(p);
        const po = frameOffset(p.ownerDocument);
        if (st.overflowX !== 'visible') {
          const pr = p.getBoundingClientRect();
          box.left = Math.max(box.left, pr.left + p.clientLeft + po.x);
          box.right = Math.min(box.right, pr.left + p.clientLeft + p.clientWidth + po.x);
        }
        if (st.overflowY !== 'visible') {
          const pr = p.getBoundingClientRect();
          box.top = Math.max(box.top, pr.top + p.clientTop + po.y);
          box.bottom = Math.min(box.bottom, pr.top + p.clientTop + p.clientHeight + po.y);
        }
      }
      const win = node.ownerDocument.defaultView;
      node = win && win !== window ? win.frameElement : null;
    }
    return box;
  }

  const found = [];
  function consider(el) {
    const parent = el.parentElement || (el.getRootNode && el.getRootNode().host) || null;
    const parentCursor = parent ? getComputedStyle(parent).cursor : '';
    if (!isCandidate(el, parentCursor) || isDisabled(el) || !isVisible(el)) return;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return;
    const off = frameOffset(el.ownerDocument);
    const vis = visibleRect(el, off);
    if (vis.right - vis.left < 2 || vis.bottom - vis.top < 2) return;
    found.push({ el, off, vis });
  }
  function walk(root) {
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) walk(el.shadowRoot);
      if ((el.tagName === 'IFRAME' || el.tagName === 'FRAME')) {
        try { if (el.contentDocument) walk(el.contentDocument); } catch (_e) { /* iframe de outra origem */ }
        continue;
      }
      consider(el);
    }
  }
  walk(document);

  function containsDeep(a, b) {
    if (a === b) return true;
    if (a.contains(b)) return true;
    // atravessa shadow roots
    for (let n = b; n; n = n.parentNode || n.host) if (n === a) return true;
    return false;
  }

  // O ponto pertence ao elemento se o que está por cima é ele, um descendente, ou o rótulo ligado a ele.
  function hitAt(item, x, y) {
    const doc = item.el.ownerDocument;
    const lx = x - item.off.x;
    const ly = y - item.off.y;
    let top = doc.elementFromPoint(lx, ly);
    while (top && top.shadowRoot && top.shadowRoot.elementFromPoint(lx, ly) && top.shadowRoot.elementFromPoint(lx, ly) !== top) {
      top = top.shadowRoot.elementFromPoint(lx, ly);
    }
    if (!top) return false;
    if (containsDeep(item.el, top)) return true;
    if (item.el.tagName === 'LABEL' && item.el.control && containsDeep(item.el.control, top)) return true;
    const lab = top.closest && top.closest('label');
    return Boolean(lab && containsDeep(lab, item.el));
  }

  function clickPoint(item) {
    const v = item.vis;
    const at = (fx, fy) => ({ x: v.left + (v.right - v.left) * fx, y: v.top + (v.bottom - v.top) * fy });
    const c = at(0.5, 0.5);
    if (hitAt(item, c.x, c.y)) return c;
    for (const fy of [0.5, 0.25, 0.75, 0.1, 0.9]) {
      for (const fx of [0.5, 0.25, 0.75, 0.1, 0.9]) {
        const p = at(fx, fy);
        if (hitAt(item, p.x, p.y)) return p;
      }
    }
    return null; // coberto por outro elemento
  }

  const area = (b) => Math.max(0, b.right - b.left) * Math.max(0, b.bottom - b.top);
  const clickable = [];
  for (const item of found) {
    const p = clickPoint(item);
    if (p) clickable.push({ ...item, point: p });
  }

  // Duplicatas: elementos aninhados com o mesmo ponto de clique (ex.: <a><span>) ou quase o mesmo retângulo.
  // Fica o mais interno; entre os demais, o menor.
  const isAncestorOfOther = (a) => clickable.some((o) => o !== a && containsDeep(a.el, o.el));
  clickable.sort((a, b) => (Number(isAncestorOfOther(a)) - Number(isAncestorOfOther(b))) || (area(a.vis) - area(b.vis)));
  const kept = [];
  for (const item of clickable) {
    const dup = kept.some((k) => {
      const nested = containsDeep(k.el, item.el) || containsDeep(item.el, k.el);
      if (nested && Math.abs(k.point.x - item.point.x) <= 3 && Math.abs(k.point.y - item.point.y) <= 3) return true;
      const ix = Math.min(k.vis.right, item.vis.right) - Math.max(k.vis.left, item.vis.left);
      const iy = Math.min(k.vis.bottom, item.vis.bottom) - Math.max(k.vis.top, item.vis.top);
      const inter = Math.max(0, ix) * Math.max(0, iy);
      const union = area(k.vis) + area(item.vis) - inter;
      return union > 0 && inter / union > 0.85;
    });
    if (!dup) kept.push(item);
  }

  // Ordem de leitura: de cima para baixo, da esquerda para a direita (linhas com até 8 px de diferença).
  // Mesma linha quando os centros verticais estão perto (até 10 px ou metade da menor altura).
  const midY = (b) => (b.top + b.bottom) / 2;
  kept.sort((a, b) => (midY(a.vis) - midY(b.vis)) || (a.vis.left - b.vis.left));
  const rows = [];
  for (const item of kept) {
    const row = rows[rows.length - 1];
    const tol = row ? Math.max(10, Math.min(row.h, item.vis.bottom - item.vis.top) / 2) : 0;
    if (row && Math.abs(midY(item.vis) - row.mid) <= tol) row.items.push(item);
    else rows.push({ mid: midY(item.vis), h: item.vis.bottom - item.vis.top, items: [item] });
  }
  const ordered = rows.flatMap((row) => row.items.sort((a, b) => a.vis.left - b.vis.left)).slice(0, maxMarks);

  function roleOf(el) {
    const role = el.getAttribute('role');
    if (role) return role;
    const tag = el.tagName.toLowerCase();
    if (tag === 'a' || tag === 'area') return 'link';
    if (tag === 'button' || tag === 'summary') return 'button';
    if (tag === 'select') return 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'input') {
      const t = String(el.type).toLowerCase();
      if (t === 'checkbox' || t === 'radio') return t;
      if (t === 'button' || t === 'submit' || t === 'reset' || t === 'image') return 'button';
      if (t === 'range') return 'slider';
      return 'textbox';
    }
    if (el.isContentEditable) return 'textbox';
    return '';
  }

  function textOf(el) {
    const tag = el.tagName;
    const type = tag === 'INPUT' ? String(el.type).toLowerCase() : '';
    const label = el.labels && el.labels[0] ? el.labels[0].innerText : '';
    let t = el.getAttribute('aria-label') || '';
    if (!t && tag === 'INPUT') {
      if (type === 'password') t = el.placeholder || 'senha';
      else if (type === 'button' || type === 'submit' || type === 'reset') t = el.value;
      else t = el.placeholder || label || el.name || '';
    }
    if (!t && tag === 'TEXTAREA') t = el.placeholder || label || '';
    if (!t && tag === 'SELECT') t = (el.selectedOptions && el.selectedOptions[0] && el.selectedOptions[0].text) || label || '';
    if (!t) t = el.innerText || el.textContent || '';
    if (!t) t = el.getAttribute('title') || el.getAttribute('alt') || label || '';
    return String(t).replace(/\s+/g, ' ').trim().slice(0, 80);
  }

  const setStyle = (el, prop, value) => el.style.setProperty(prop, value, 'important');
  const overlay = document.createElement('div');
  overlay.id = overlayId;
  for (const [p, v] of [['position', 'fixed'], ['left', '0'], ['top', '0'], ['width', '0'], ['height', '0'],
    ['margin', '0'], ['padding', '0'], ['border', '0'], ['z-index', '2147483647'], ['pointer-events', 'none'],
    ['display', 'block'], ['visibility', 'visible'], ['opacity', '1'], ['transform', 'none']]) setStyle(overlay, p, v);

  const round = (n) => Math.round(n * 10) / 10;
  const drawn = ordered.map((item, i) => {
    const n = i + 1;
    const v = item.vis;
    const badge = document.createElement('div');
    badge.textContent = String(n);
    const styles = {
      position: 'fixed', 'box-sizing': 'border-box', 'pointer-events': 'none', background: '#ffd400', color: '#000',
      border: '1.5px solid #000', 'border-radius': '4px', 'box-shadow': '0 0 0 1.5px #fff',
      font: '700 ' + (n >= 100 ? 10 : 12) + 'px/1 -apple-system, Arial, sans-serif', padding: '2px 3px',
      'min-width': '16px', 'text-align': 'center', 'white-space': 'nowrap', margin: '0', 'letter-spacing': '0',
      'text-transform': 'none', visibility: 'visible', opacity: '1', display: 'block',
    };
    for (const p of Object.keys(styles)) setStyle(badge, p, styles[p]);
    overlay.appendChild(badge);
    item.el.setAttribute(MARKS_ATTR, String(n));
    return {
      badge,
      info: {
        number: n,
        tag: item.el.tagName.toLowerCase(),
        role: roleOf(item.el),
        text: textOf(item.el),
        cx: Math.round(item.point.x),
        cy: Math.round(item.point.y),
        rect: { x: round(v.left), y: round(v.top), width: round(v.right - v.left), height: round(v.bottom - v.top) },
      },
    };
  });
  document.documentElement.appendChild(overlay);
  // Crachá no canto superior esquerdo do elemento, um pouco para fora, sem sair da tela.
  for (const d of drawn) {
    const b = d.badge.getBoundingClientRect();
    const r = d.info.rect;
    const x = Math.max(1, Math.min(r.x - b.width * 0.6, vw - b.width - 2));
    const y = Math.max(1, Math.min(r.y - b.height * 0.6, vh - b.height - 2));
    setStyle(d.badge, 'left', Math.round(x) + 'px');
    setStyle(d.badge, 'top', Math.round(y) + 'px');
  }
  return {
    url: location.href,
    scrollX: window.scrollX,
    scrollY: window.scrollY,
    viewport: { width: vw, height: vh, dpr: window.devicePixelRatio },
    total: kept.length,
    elements: drawn.map((d) => d.info),
  };
}

async function saveNumberMap(tabId, map) {
  numberMaps.set(tabId, map);
  try { await chrome.storage.session.set({ ['marks_' + tabId]: map }); } catch (_e) { /* fica só na memória */ }
}

async function loadNumberMap(tabId) {
  if (numberMaps.has(tabId)) return numberMaps.get(tabId);
  try {
    const data = await chrome.storage.session.get('marks_' + tabId);
    return data['marks_' + tabId] || null;
  } catch (_e) {
    return null;
  }
}

async function numberedScreenshotTab(cmd) {
  const tabId = requireTabId(cmd);
  if (!tabId) return invalidTab(cmd);
  const tab = await focusTab(tabId);
  if (tab.switched) await sleep(200);
  let map;
  try {
    map = await inject(tabId, marksInPage, [true, MARKS_OVERLAY_ID, MARKS_MAX, MARKS_ATTR]);
    await waitPainted(tabId, 80); // tempo para o overlay ser pintado (2 quadros)
    const png = cmd.format === 'png';
    const quality = Math.max(1, Math.min(100, Number(cmd.quality) || 80));
    const dataUrl = await captureVisible(tab.windowId, png ? { format: 'png' } : { format: 'jpeg', quality });
    map.tabId = tabId;
    await saveNumberMap(tabId, map);
    return {
      id: cmd.id,
      ok: true,
      data: {
        dataUrl,
        mime: png ? 'image/png' : 'image/jpeg',
        tabId,
        count: map.elements.length,
        truncated: map.total > map.elements.length,
        viewport: map.viewport,
        elements: map.elements,
      },
    };
  } finally {
    try { await inject(tabId, marksInPage, [false, MARKS_OVERLAY_ID, MARKS_MAX, MARKS_ATTR]); } catch (_e) { /* aba fechou ou navegou */ }
  }
}

// Foco pelo número: acha o elemento marcado (inclusive em shadow root e iframe da mesma origem) e foca ele mesmo.
function focusMarkedInPage(number, attr, fx, fy) {
  const find = (root) => {
    const direct = root.querySelector('[' + attr + '="' + number + '"]');
    if (direct) return direct;
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) { const f = find(el.shadowRoot); if (f) return f; }
      if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
        try { if (el.contentDocument) { const f = find(el.contentDocument); if (f) return f; } } catch (_e) { /* outra origem */ }
      }
    }
    return null;
  };
  let target = find(document);
  let x = fx;
  let y = fy;
  if (!target) {
    // sem marca: desce pelo ponto, atravessando shadow roots e iframes da mesma origem
    let doc = document;
    let lx = fx;
    let ly = fy;
    for (let depth = 0; depth < 20; depth += 1) {
      let el = doc.elementFromPoint(lx, ly);
      while (el && el.shadowRoot && el.shadowRoot.elementFromPoint(lx, ly) && el.shadowRoot.elementFromPoint(lx, ly) !== el) {
        el = el.shadowRoot.elementFromPoint(lx, ly);
      }
      if (el && (el.tagName === 'IFRAME' || el.tagName === 'FRAME')) {
        let inner = null;
        try { inner = el.contentDocument; } catch (_e) { inner = null; }
        if (inner) {
          const r = el.getBoundingClientRect();
          lx -= r.left + el.clientLeft;
          ly -= r.top + el.clientTop;
          doc = inner;
          continue;
        }
      }
      target = el;
      break;
    }
  }
  if (!target) return { focused: false };
  for (let d = target; d; d = d.parentElement || (d.getRootNode && d.getRootNode().host) || null) {
    const focusable = d.tabIndex >= 0 || d.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON', 'A'].includes(d.tagName);
    if (focusable && typeof d.focus === 'function') {
      d.focus();
      const active = d.getRootNode().activeElement;
      return { focused: active === d };
    }
  }
  return { focused: false };
}

// Posição atual do elemento marcado com o número, no viewport principal. Null se não achar.
function locateMarkedInPage(number, attr) {
  // Deslocamento do viewport de um documento dentro do viewport principal (iframes aninhados da mesma origem).
  function frameOffsetOf(doc) {
    let x = 0;
    let y = 0;
    let win = doc.defaultView;
    while (win && win !== window && win.frameElement) {
      const fr = win.frameElement;
      const r = fr.getBoundingClientRect();
      x += r.left + fr.clientLeft;
      y += r.top + fr.clientTop;
      win = fr.ownerDocument.defaultView;
    }
    return { x, y };
  }

  const find = (root) => {
    const direct = root.querySelector('[' + attr + '="' + number + '"]');
    if (direct) return direct;
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) {
        const f = find(el.shadowRoot);
        if (f) return f;
      }
      if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
        try { if (el.contentDocument) { const f = find(el.contentDocument); if (f) return f; } } catch (_e) { /* outra origem */ }
      }
    }
    return null;
  };
  const el = find(document);
  if (!el) return null;
  let x = 0;
  let y = 0;
  let win = el.ownerDocument.defaultView;
  while (win && win !== window && win.frameElement) {
    const fr = win.frameElement;
    const r = fr.getBoundingClientRect();
    x += r.left + fr.clientLeft;
    y += r.top + fr.clientTop;
    win = fr.ownerDocument.defaultView;
  }
  const r = el.getBoundingClientRect();
  let left = Math.max(r.left + x, 0);
  let top = Math.max(r.top + y, 0);
  let right = Math.min(r.right + x, window.innerWidth);
  let bottom = Math.min(r.bottom + y, window.innerHeight);
  // desconta ancestrais que cortam o conteudo (rolagem interna), como no print numerado
  let node = el;
  while (node) {
    for (let p = node.parentElement || (node.getRootNode && node.getRootNode().host) || null; p; p = p.parentElement || (p.getRootNode && p.getRootNode().host) || null) {
      const st = p.ownerDocument.defaultView.getComputedStyle(p);
      const po = frameOffsetOf(p.ownerDocument);
      if (st.overflowX === 'visible' && st.overflowY === 'visible') continue;
      const pr = p.getBoundingClientRect();
      if (st.overflowX !== 'visible') {
        left = Math.max(left, pr.left + p.clientLeft + po.x);
        right = Math.min(right, pr.left + p.clientLeft + p.clientWidth + po.x);
      }
      if (st.overflowY !== 'visible') {
        top = Math.max(top, pr.top + p.clientTop + po.y);
        bottom = Math.min(bottom, pr.top + p.clientTop + p.clientHeight + po.y);
      }
    }
    const w = node.ownerDocument.defaultView;
    node = w && w !== window ? w.frameElement : null;
  }
  if (right - left < 1 || bottom - top < 1) return null;
  const doc = el.ownerDocument;
  const elTag = (el.tagName || '').toLowerCase();
  const elIsLeafBtn = elTag === 'button' || elTag === 'a' || el.getAttribute('role') === 'button';
  const hitAt = (px, py) => {
    let hit = doc.elementFromPoint(px - x, py - y);
    while (hit && hit.shadowRoot && hit.shadowRoot.elementFromPoint(px - x, py - y) && hit.shadowRoot.elementFromPoint(px - x, py - y) !== hit) {
      hit = hit.shadowRoot.elementFromPoint(px - x, py - y);
    }
    return hit;
  };
  const owns = (px, py, avoidChildBtn) => {
    const hit = hitAt(px, py);
    if (!hit) return false;
    let insideEl = false;
    for (let n = hit; n; n = n.parentNode || n.host) {
      if (n === el) { insideEl = true; break; }
      if (avoidChildBtn && !elIsLeafBtn && n.nodeType === 1) {
        const t = (n.tagName || '').toLowerCase();
        const role = n.getAttribute && n.getAttribute('role');
        if (t === 'button' || t === 'a' || role === 'button' || role === 'menuitem') return false;
      }
    }
    return insideEl || (!avoidChildBtn && el.contains(hit));
  };
  const cx = (left + right) / 2;
  const cy = (top + bottom) / 2;
  if (!elIsLeafBtn && !owns(cx, cy, true)) {
    for (const fy of [0.5, 0.35, 0.65]) {
      for (const fx of [0.25, 0.35, 0.15, 0.5, 0.65]) {
        const px = left + (right - left) * fx;
        const py = top + (bottom - top) * fy;
        if (owns(px, py, true)) return { x: Math.round(px), y: Math.round(py) };
      }
    }
  }
  if (!owns(cx, cy, false)) {
    for (const fy of [0.5, 0.25, 0.75]) {
      for (const fx of [0.5, 0.25, 0.75]) {
        const px = left + (right - left) * fx;
        const py = top + (bottom - top) * fy;
        if (owns(px, py, false)) return { x: Math.round(px), y: Math.round(py) };
      }
    }
  }
  return { x: Math.round(cx), y: Math.round(cy) };
}

async function clickNumberInTab(cmd) {
  const tabId = requireTabId(cmd);
  if (!tabId) return invalidTab(cmd);
  const number = Number(cmd.number);
  if (!Number.isInteger(number) || number < 1) return { id: cmd.id, ok: false, error: 'number é obrigatório (inteiro a partir de 1)' };
  const map = await loadNumberMap(tabId);
  if (!map) return { id: cmd.id, ok: false, error: 'ainda não há mapa numerado nesta aba; rode numbered_screenshot ou compact_map antes' };
  const item = map.elements.find((e) => e.number === number);
  if (!item) return { id: cmd.id, ok: false, error: 'número ' + number + ' não existe no último mapa numerado (1 a ' + map.elements.length + ')' };
  const now = await inject(tabId, () => ({ url: location.href, scrollX: window.scrollX, scrollY: window.scrollY }));
  if (now.url.split('#')[0] !== map.url.split('#')[0] || Math.abs(now.scrollX - map.scrollX) > 2 || Math.abs(now.scrollY - map.scrollY) > 2) {
    return { id: cmd.id, ok: false, error: 'a página mudou ou rolou desde o último mapa numerado; rode numbered_screenshot ou compact_map de novo' };
  }
  await focusTab(tabId);
  if (cmd.focus) {
    const r = await inject(tabId, focusMarkedInPage, [number, MARKS_ATTR, item.cx, item.cy]);
    const fx = r && r.x !== undefined ? r.x : item.cx;
    const fy = r && r.y !== undefined ? r.y : item.cy;
    return { id: cmd.id, ok: true, data: { number, x: fx, y: fy, focus: true, focused: Boolean(r && r.focused), text: item.text } };
  }
  const button = mouseButtonName(cmd.button);
  const clickCount = cmd.doubleClick ? 2 : 1;
  const bits = modifierBits(normalizeModifiers(cmd.modifiers));
  const point = await withDebugger(tabId, async () => {
    // Com o depurador conectado o Chrome mostra a faixa de depuração, que muda a altura da página.
    // Por isso a posição é lida agora, pelo atributo deixado no elemento, e não a do print.
    await sleep(150);
    const cur = await inject(tabId, locateMarkedInPage, [number, MARKS_ATTR]);
    const x = cur ? cur.x : item.cx;
    const y = cur ? cur.y : item.cy;
    await dispatchMouse(tabId, 'mouseMoved', x, y, { button, modifiers: bits, buttons: 0, clickCount: 1 });
    for (let n = 1; n <= clickCount; n += 1) {
      await dispatchMouse(tabId, 'mousePressed', x, y, { button, modifiers: bits, buttons: mouseButtonsMask(button, true), clickCount: n });
      await dispatchMouse(tabId, 'mouseReleased', x, y, { button, modifiers: bits, buttons: 0, clickCount: n });
    }
    return { x, y, relocated: Boolean(cur) };
  });
  return { id: cmd.id, ok: true, data: { number, x: point.x, y: point.y, button, clickCount, relocated: point.relocated, text: item.text } };
}

// ---------------------------------------------------------------------------
// Mapa compacto: os mesmos números do print numerado, só em texto (sem imagem).
// ---------------------------------------------------------------------------
// Roda na página depois de marksInPage, que deixou data-skybridge-mark="N" em cada elemento numerado.
// Lê os detalhes de cada elemento marcado. Nunca lê o valor de campo de senha.
function compactDetailsInPage(attr, summaryLimit) {
  const all = [];
  const scan = (root) => {
    for (const el of root.querySelectorAll('*')) {
      all.push(el);
      if (el.shadowRoot) scan(el.shadowRoot);
      if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
        try { if (el.contentDocument) scan(el.contentDocument); } catch (_e) { /* outra origem */ }
      }
    }
  };
  scan(document);
  const clean = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
  const visible = (el) => {
    if (el.checkVisibility && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    const r = el.getBoundingClientRect();
    return r.width >= 1 && r.height >= 1;
  };

  const details = {};
  const marked = new Set();
  for (const el of all) {
    const n = el.getAttribute && el.getAttribute(attr);
    if (!n) continue;
    marked.add(el);
    const tag = el.tagName.toLowerCase();
    const d = {};
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      const type = tag === 'input' ? String(el.type || 'text').toLowerCase() : tag;
      d.kind = tag === 'select' ? 'select' : tag === 'textarea' ? 'textarea' : 'input';
      if (tag === 'input') d.type = type;
      if (type === 'checkbox' || type === 'radio') {
        d.kind = type;
        d.checked = Boolean(el.checked);
      } else if (type === 'password') {
        d.value = '[oculto]';
      } else if (type === 'file') {
        d.value = el.files && el.files.length ? clean(Array.from(el.files).map((f) => f.name).join(', '), 60) : '';
      } else if (['button', 'submit', 'reset', 'image'].includes(type)) {
        d.kind = 'button';
      } else if (tag === 'select') {
        d.value = clean(el.selectedOptions && el.selectedOptions[0] ? el.selectedOptions[0].text : el.value, 60);
      } else {
        d.value = clean(el.value, 60);
      }
      if (el.placeholder) d.placeholder = clean(el.placeholder, 60);
      if (el.readOnly) d.readonly = true;
    } else if (el.isContentEditable) {
      d.kind = 'editavel';
      d.value = clean(el.innerText, 60);
    }
    if ((tag === 'a' || tag === 'area') && el.getAttribute('href')) {
      try {
        const u = new URL(el.href, location.href);
        d.href = u.origin === location.origin ? (u.pathname + u.search + u.hash) : u.href;
        d.href = clean(d.href, 80);
      } catch (_e) { d.href = clean(el.getAttribute('href'), 80); }
    }
    if (el.disabled === true || el.getAttribute('aria-disabled') === 'true') d.disabled = true;
    const root = el.getRootNode && el.getRootNode();
    if (root && root.host) d.shadow = true;
    if (el.ownerDocument !== document) d.iframe = true;
    const exp = el.getAttribute('aria-expanded');
    if (exp === 'true' || exp === 'false') d.expanded = exp === 'true';
    details[n] = d;
  }

  // Elementos clicáveis que existem na página mas não estão na tela agora (sem número: role e rode de novo).
  const ROLES = ['button', 'link', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'option', 'checkbox', 'radio', 'switch'];
  let offscreen = 0;
  for (const el of all) {
    if (marked.has(el)) continue;
    const tag = el.tagName;
    const cand = ((tag === 'A' || tag === 'AREA') && (el.hasAttribute('href') || ROLES.includes(el.getAttribute('role'))))
      || tag === 'BUTTON' || tag === 'SELECT' || tag === 'TEXTAREA' || tag === 'SUMMARY'
      || (tag === 'INPUT' && String(el.type).toLowerCase() !== 'hidden')
      || (el.isContentEditable && !(el.parentElement && el.parentElement.isContentEditable))
      || ROLES.includes(el.getAttribute('role'));
    if (!cand || !visible(el)) continue;
    const r = el.getBoundingClientRect();
    let x = r.left;
    let y = r.top;
    let win = el.ownerDocument.defaultView;
    let hiddenFrame = false;
    while (win && win !== window && win.frameElement) {
      const fr = win.frameElement;
      const frr = fr.getBoundingClientRect();
      if (frr.width < 1 || frr.height < 1) hiddenFrame = true;
      x += frr.left + fr.clientLeft;
      y += frr.top + fr.clientTop;
      win = fr.ownerDocument.defaultView;
    }
    if (hiddenFrame) continue;
    if (y + r.height <= 0 || x + r.width <= 0 || y >= window.innerHeight || x >= window.innerWidth) offscreen += 1;
  }

  // iframes de outra origem: o conteúdo não pode ser lido daqui, então só contamos (os visíveis na tela).
  let crossIframes = 0;
  for (const el of all) {
    if (el.tagName !== 'IFRAME' && el.tagName !== 'FRAME') continue;
    let cross = false;
    try { cross = !el.contentDocument; } catch (_e) { cross = true; }
    if (!cross || !visible(el)) continue;
    const r = el.getBoundingClientRect();
    let x = r.left;
    let y = r.top;
    let win = el.ownerDocument.defaultView;
    while (win && win !== window && win.frameElement) {
      const fr = win.frameElement;
      const frr = fr.getBoundingClientRect();
      x += frr.left + fr.clientLeft;
      y += frr.top + fr.clientTop;
      win = fr.ownerDocument.defaultView;
    }
    if (y + r.height > 0 && x + r.width > 0 && y < window.innerHeight && x < window.innerWidth) crossIframes += 1;
  }

  const headings = [];
  for (const h of all) {
    if (!/^H[1-3]$/.test(h.tagName) || !visible(h)) continue;
    const hr = h.getBoundingClientRect();
    if (h.ownerDocument === document && (hr.bottom <= 0 || hr.top >= window.innerHeight)) continue;
    const t = clean(h.innerText || h.textContent, 90);
    if (t && !headings.includes(t)) headings.push(t);
    if (headings.length >= 8) break;
  }
  const body = String((document.body && document.body.innerText) || '').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
  return {
    title: document.title || '',
    details,
    headings,
    crossIframes,
    summary: body.slice(0, summaryLimit),
    summaryTruncated: body.length > summaryLimit,
    offscreen,
    scrollY: Math.round(window.scrollY),
    pageHeight: Math.round(Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0)),
  };
}

const q = (s) => '"' + String(s == null ? '' : s).replace(/"/g, "'") + '"';

function compactLine(e) {
  const d = e;
  let kind = d.kind || '';
  if (!kind) {
    if (e.role === 'link' || e.tag === 'a' || e.tag === 'area') kind = 'link';
    else if (e.tag === 'select') kind = 'select';
    else if (e.tag === 'textarea') kind = 'textarea';
    else if (['checkbox', 'radio', 'combobox', 'switch', 'tab', 'menuitem', 'option', 'slider'].includes(e.role)) kind = e.role;
    else if (e.role === 'button' || e.tag === 'button' || e.tag === 'summary') kind = 'button';
    else kind = e.role || e.tag;
  }
  if (kind === 'input') kind = 'input[' + (d.type || 'text') + ']';
  let line = '[' + e.number + '] ' + kind;
  if (e.text) line += ' ' + q(e.text);
  if (d.placeholder && d.placeholder !== e.text) line += ' placeholder=' + q(d.placeholder);
  if (d.value !== undefined && d.value !== e.text) line += ' valor=' + q(d.value);
  if (d.checked !== undefined) line += d.checked ? ' marcado' : ' desmarcado';
  if (d.href && d.href !== e.text) line += ' (' + d.href + ')';
  if (d.disabled) line += ' desabilitado';
  if (d.readonly) line += ' somente-leitura';
  if (d.expanded !== undefined) line += d.expanded ? ' aberto' : ' fechado';
  if (e.shadow) line += ' [shadow]';
  if (e.iframe) line += ' [iframe]';
  return line;
}

async function compactMapTab(cmd) {
  let tabId = requireTabId(cmd);
  if (!tabId) {
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    tabId = active ? active.id : 0;
  }
  if (!tabId) return invalidTab(cmd);
  const tab = await focusTab(tabId);
  if (tab.switched) await sleep(200);
  const summaryLimit = Math.max(0, Math.min(cmd.summaryChars === undefined ? 300 : Number(cmd.summaryChars) || 0, 2000));
  const t0 = Date.now();
  let map;
  let extra;
  try {
    // Mesma função e mesmos argumentos do numbered_screenshot: mesmos elementos, mesma ordem, mesmos números.
    map = await inject(tabId, marksInPage, [true, MARKS_OVERLAY_ID, MARKS_MAX, MARKS_ATTR]);
  } finally {
    // Tira os crachás desenhados (não há print), mas mantém os atributos de número para o click_number.
    try { await inject(tabId, marksInPage, [false, MARKS_OVERLAY_ID, MARKS_MAX, MARKS_ATTR]); } catch (_e) { /* aba fechou ou navegou */ }
  }
  extra = await inject(tabId, compactDetailsInPage, [MARKS_ATTR, summaryLimit]);
  map.tabId = tabId;
  map.source = 'compact_map';
  await saveNumberMap(tabId, map);

  const elements = map.elements.map((e) => {
    const d = (extra.details && extra.details[String(e.number)]) || {};
    return { ...e, ...d };
  });
  const head = [
    'URL: ' + map.url,
    'Título: ' + extra.title,
    'Elementos: ' + elements.length + (map.total > elements.length ? ' (de ' + map.total + ' na tela; limite ' + MARKS_MAX + ')' : '')
      + (extra.offscreen ? ' | fora da tela: ' + extra.offscreen + ' (role e rode de novo)' : '')
      + (extra.crossIframes ? ' | iframes cross-origin: ' + extra.crossIframes + ' (conteúdo não listado)' : ''),
  ];
  if (extra.headings.length) head.push('Títulos: ' + extra.headings.join(' | '));
  if (summaryLimit > 0 && extra.summary) head.push('Texto: ' + extra.summary.replace(/\n/g, ' / ') + (extra.summaryTruncated ? ' …' : ''));
  const text = head.join('\n') + '\n' + elements.map(compactLine).join('\n');
  const ms = Date.now() - t0;
  const format = String(cmd.format || 'both').toLowerCase();
  const base = { tabId, url: map.url, title: extra.title, count: elements.length, truncated: map.total > elements.length, offscreen: extra.offscreen, crossOriginIframes: extra.crossIframes, viewport: map.viewport, ms };
  let data;
  if (format === 'text') data = { ...base, text };
  else if (format === 'json') data = { ...base, headings: extra.headings, summary: extra.summary, elements };
  else data = { ...base, headings: extra.headings, summary: extra.summary, text, elements };
  return { id: cmd.id, ok: true, data };
}

async function screenshotTab(cmd) {
  const tabId = requireTabId(cmd);
  if (!tabId) return invalidTab(cmd);
  const tab = await focusTab(tabId);
  if (tab.switched) await sleep(200);
  if (cmd.full) {
    const shot = await withDebugger(tabId, async () => {
      try {
        await debugSend(tabId, 'Page.enable', {});
      } catch (_e) { /* opcional */ }
      return debugSend(tabId, 'Page.captureScreenshot', {
        format: 'jpeg',
        quality: 80,
        captureBeyondViewport: true,
        fromSurface: true,
      });
    }, { readOnly: true });
    if (!shot || !shot.data) throw new Error('falha ao capturar a página inteira');
    return {
      id: cmd.id,
      ok: true,
      data: { dataUrl: `data:image/jpeg;base64,${shot.data}`, mime: 'image/jpeg', full: true },
    };
  }
  const dataUrl = await captureVisible(tab.windowId, { format: 'jpeg', quality: 80 });
  return { id: cmd.id, ok: true, data: { dataUrl, mime: 'image/jpeg', full: false } };
}

async function waitForSelectorInTab(cmd) {
  const tabId = requireTabId(cmd);
  if (!tabId) return invalidTab(cmd);
  const selector = String(cmd.selector || '');
  if (!selector) return { id: cmd.id, ok: false, error: 'selector é obrigatório' };
  const timeoutMs = Math.max(0, Math.min(Number(cmd.timeoutMs) || 10_000, 60_000));
  const start = Date.now();
  for (;;) {
    let found;
    try {
      found = await inject(tabId, (sel) => {
        try {
          return { valid: true, found: Boolean(document.querySelector(sel)) };
        } catch (_e) {
          return { valid: false };
        }
      }, [selector]);
    } catch (err) {
      // durante a troca de página a injeção pode falhar; tenta de novo até o tempo acabar
      if (Date.now() - start >= timeoutMs) throw err;
      found = null;
    }
    if (found && !found.valid) return { id: cmd.id, ok: false, error: 'selector inválido' };
    if (found && found.found) {
      return { id: cmd.id, ok: true, data: { selector, found: true, waited: Date.now() - start } };
    }
    if (Date.now() - start >= timeoutMs) {
      return { id: cmd.id, ok: false, error: `elemento não apareceu em ${timeoutMs} ms: ${selector}` };
    }
    await sleep(150);
  }
}

// Sem accept: só informa se há diálogo. accept true/false responde ao diálogo (só quando o pedido mandar).
async function dialogInTab(cmd) {
  const tabId = requireTabId(cmd);
  if (!tabId) return invalidTab(cmd);
  if (cmd.accept === undefined) {
    const info = await probeDialog(tabId);
    if (info && info.unresponsive) return { id: cmd.id, ok: true, data: { open: null, unresponsive: true } };
    return { id: cmd.id, ok: true, data: { open: Boolean(info), dialog: info || undefined } };
  }
  if (typeof cmd.accept !== 'boolean') return { id: cmd.id, ok: false, error: 'accept deve ser true ou false' };
  return withDebugger(tabId, async () => {
    await sleep(200);
    // Com o diálogo aberto antes de conectar, o Chrome não manda os detalhes; responder funciona mesmo assim.
    const info = dialogs.get(tabId) || { type: 'desconhecido' };
    const params = { accept: cmd.accept };
    if (cmd.promptText !== undefined) params.promptText = String(cmd.promptText);
    const r = await timeout(chrome.debugger.sendCommand({ tabId }, 'Page.handleJavaScriptDialog', params), 3000);
    if (r.timedOut) return { id: cmd.id, ok: false, error: 'o Chrome não respondeu ao fechar o diálogo' };
    if (r.error) {
      const msg = r.error.message || String(r.error);
      if (/no dialog/i.test(msg)) {
        const alive = await timeout(chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', { expression: '1' }), 800);
        if (alive.timedOut) {
          return {
            id: cmd.id,
            ok: false,
            error: 'a aba está travada, mas o diálogo abriu antes de o conector observar; o Chrome só deixa responder pela sessão que viu o diálogo abrir. Precisa fechar à mão',
          };
        }
        return { id: cmd.id, ok: false, error: 'não há diálogo aberto nesta aba' };
      }
      return { id: cmd.id, ok: false, error: msg };
    }
    dialogs.delete(tabId);
    return { id: cmd.id, ok: true, data: { handled: true, accepted: cmd.accept, dialog: info } };
  });
}

// Os arquivos chegam da ponte já lidos do disco (nome, tipo e conteúdo em base64).
async function uploadFilesInPage(selector, files) {
  const el = document.querySelector(selector);
  if (!el) return { found: false };
  if (el.tagName !== 'INPUT' || String(el.type).toLowerCase() !== 'file') {
    return { found: true, refused: 'o elemento não é um campo de arquivo (input type=file)' };
  }
  if (el.disabled) return { found: true, refused: 'campo de arquivo desabilitado' };
  if (files.length > 1 && !el.multiple) return { found: true, refused: 'o campo aceita só um arquivo' };
  const dt = new DataTransfer();
  for (const f of files) {
    const bin = atob(f.b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    dt.items.add(new File([bytes], f.name, { type: f.type || '', lastModified: f.lastModified || Date.now() }));
  }
  el.files = dt.files;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  const names = Array.from(el.files || []).map((f) => f.name);
  const sizes = Array.from(el.files || []).map((f) => f.size);
  const verified = names.length === files.length && files.every((f, i) => names[i] === f.name);
  return { found: true, verified, names, sizes };
}


async function uploadFileInTab(cmd) {
  const tabId = requireTabId(cmd);
  if (!tabId) return invalidTab(cmd);
  let files = [];
  if (Array.isArray(cmd.files)) files = cmd.files.map((f) => String(f || '').trim()).filter(Boolean);
  else if (typeof cmd.filePath === 'string' && cmd.filePath.trim()) files = [cmd.filePath.trim()];
  if (!files.length) return { id: cmd.id, ok: false, error: 'falta files ou filePath (caminho absoluto do arquivo)' };
  const selector = cmd.selector ? String(cmd.selector).trim() : 'input[type="file"]';
  const acceptPref = String(cmd.accept || '').trim().toLowerCase();

  await focusTab(tabId);
  await sleep(100);

  return withDebugger(tabId, async () => {
    await debugSend(tabId, 'DOM.enable', {});
    const doc = await debugSend(tabId, 'DOM.getDocument', { depth: -1, pierce: true });
    const rootId = doc && doc.root && doc.root.nodeId;
    if (!rootId) return { id: cmd.id, ok: false, error: 'não consegui ler o DOM da aba' };
    const q = await debugSend(tabId, 'DOM.querySelectorAll', { nodeId: rootId, selector });
    const ids = (q && Array.isArray(q.nodeIds)) ? q.nodeIds : [];
    if (!ids.length) return { id: cmd.id, ok: false, error: 'nenhum campo input[type="file"] encontrado na página (clique em Anexar antes se o site cria o campo sob demanda)' };

    const metas = [];
    for (const nodeId of ids) {
      let acceptAttr = '';
      try {
        const a = await debugSend(tabId, 'DOM.getAttributes', { nodeId });
        const arr = (a && a.attributes) || [];
        for (let i = 0; i + 1 < arr.length; i += 2) {
          if (String(arr[i]).toLowerCase() === 'accept') acceptAttr = String(arr[i + 1] || '').toLowerCase();
        }
      } catch (_e) { /* ignora */ }
      metas.push({ nodeId, accept: acceptAttr });
    }

    let chosen = null;
    if (acceptPref === 'image' || acceptPref === 'photo' || acceptPref === 'foto') {
      chosen = metas.find((m) => m.accept.includes('image')) || metas[metas.length - 1];
    } else if (acceptPref === 'document' || acceptPref === 'pdf' || acceptPref === 'doc') {
      chosen = metas.find((m) => !m.accept || m.accept === '*' || m.accept.includes('pdf') || m.accept.includes('application'))
        || metas.find((m) => !m.accept.includes('image'))
        || metas[metas.length - 1];
    } else {
      chosen = metas[metas.length - 1];
    }

    await debugSend(tabId, 'DOM.setFileInputFiles', { nodeId: chosen.nodeId, files });
    return {
      id: cmd.id,
      ok: true,
      data: { tabId, files, matchedInputs: metas.length, chosenAccept: chosen.accept || '*' },
    };
  });
}

async function uploadInTab(cmd) {
  const tabId = requireTabId(cmd);
  const selector = String(cmd.selector || '');
  if (!tabId || !selector) return { id: cmd.id, ok: false, error: 'tabId e selector são obrigatórios' };
  const files = Array.isArray(cmd.files) ? cmd.files : [];
  if (!files.length) return { id: cmd.id, ok: false, error: 'nenhum arquivo recebido da ponte' };
  const data = await withDebugger(tabId, () => inject(tabId, uploadFilesInPage, [selector, files]));
  if (!data || !data.found) return { id: cmd.id, ok: false, error: 'elemento não encontrado' };
  if (data.refused) return { id: cmd.id, ok: false, error: data.refused };
  if (!data.verified) return { id: cmd.id, ok: false, error: 'o arquivo não ficou no campo', data };
  return { id: cmd.id, ok: true, data };
}

// Estado do campo de senha sem ler o valor: só se está preenchido e se o Chrome marcou como preenchido automaticamente.
function passwordStateInPage(selector) {
  let el = null;
  try {
    el = selector
      ? document.querySelector(selector)
      : Array.from(document.querySelectorAll('input[type="password"]')).find((e) => e.offsetParent !== null);
  } catch (_e) { el = null; }
  if (!el) return { found: false };
  if (el.tagName !== 'INPUT' || String(el.type).toLowerCase() !== 'password') {
    return { found: true, refused: 'o elemento não é um campo de senha' };
  }
  function autofilled(e) {
    for (const sel of [':autofill', ':-webkit-autofill']) {
      try { if (e.matches(sel)) return true; } catch (_e) { /* seletor não suportado */ }
    }
    return false;
  }
  const out = { found: true, filled: el.value.length > 0, autofilled: autofilled(el) };
  const scope = el.form || document;
  const user = Array.from(scope.querySelectorAll('input')).find((e) => {
    const t = String(e.type || 'text').toLowerCase();
    return (t === 'text' || t === 'email' || t === 'tel') && e.offsetParent !== null;
  });
  if (user) out.usernameFilled = user.value.length > 0;
  if (!selector) {
    out.selector = el.id && document.querySelectorAll('#' + CSS.escape(el.id)).length === 1
      ? '#' + CSS.escape(el.id)
      : (el.name ? 'input[type="password"][name="' + CSS.escape(el.name) + '"]' : 'input[type="password"]');
  }
  return out;
}

// Senha salva no Chrome: a extensão não tem acesso ao gerenciador de senhas.
// Clica no campo como um usuário e, se o Chrome oferecer a senha salva, aceita a sugestão.
// Enter só é enviado quando o Chrome já mostra a prévia da sugestão no campo; sem prévia, nada é enviado.
async function passwordAutofillInTab(cmd) {
  const tabId = requireTabId(cmd);
  if (!tabId) return invalidTab(cmd);
  const tab = await chrome.tabs.get(tabId);
  if (!/^https?:\/\//i.test(tab.url || '')) return { id: cmd.id, ok: false, error: 'só funciona em páginas http ou https' };
  let selector = cmd.selector ? String(cmd.selector) : '';
  const first = await inject(tabId, passwordStateInPage, [selector]);
  if (!first || !first.found) return { id: cmd.id, ok: false, error: 'campo de senha não encontrado' };
  if (first.refused) return { id: cmd.id, ok: false, error: first.refused };
  if (!selector) selector = first.selector;
  const site = new URL(tab.url).origin;
  if (first.filled) {
    return { id: cmd.id, ok: true, data: { site, filled: true, alreadyFilled: true, autofilled: first.autofilled, usernameFilled: first.usernameFilled } };
  }

  await focusTab(tabId);
  await sleep(120);
  const point = await inject(tabId, locateClickPoint, [selector]);
  if (!point || !point.found) return { id: cmd.id, ok: false, error: 'campo de senha não encontrado' };

  return withDebugger(tabId, async () => {
    await dispatchMouse(tabId, 'mouseMoved', point.x, point.y, { button: 'none' });
    await dispatchMouse(tabId, 'mousePressed', point.x, point.y, { button: 'left', buttons: 1 });
    await dispatchMouse(tabId, 'mouseReleased', point.x, point.y, { button: 'left', buttons: 0 });
    await sleep(700);
    let state = await inject(tabId, passwordStateInPage, [selector]);
    if (state.filled) {
      return { id: cmd.id, ok: true, data: { site, filled: true, autofilled: state.autofilled, usernameFilled: state.usernameFilled, method: 'clique' } };
    }
    const down = { key: 'ArrowDown', code: 'ArrowDown', vk: 40 };
    await dispatchKey(tabId, 'rawKeyDown', down);
    await dispatchKey(tabId, 'keyUp', down);
    await sleep(400);
    state = await inject(tabId, passwordStateInPage, [selector]);
    if (!state.autofilled && !state.filled) {
      return {
        id: cmd.id,
        ok: false,
        error: 'o Chrome não ofereceu senha salva para este campo',
        data: { site, filled: false },
      };
    }
    if (!state.filled) {
      const enter = { key: 'Enter', code: 'Enter', vk: 13 };
      await dispatchKey(tabId, 'rawKeyDown', enter);
      await dispatchKey(tabId, 'keyUp', enter);
      await sleep(500);
      state = await inject(tabId, passwordStateInPage, [selector]);
    }
    if (!state.filled) {
      return { id: cmd.id, ok: false, error: 'a sugestão do Chrome apareceu, mas o campo não ficou preenchido', data: { site, filled: false } };
    }
    return { id: cmd.id, ok: true, data: { site, filled: true, autofilled: state.autofilled, usernameFilled: state.usernameFilled, method: 'sugestão do Chrome' } };
  });
}

const MAX_BATCH_STEPS = 50;
const MAX_BATCH_MS = 280_000; // abaixo dos 300 s que a ponte espera por um lote

// Executa vários passos em sequência, reaproveitando runCommand.
// Um passo sem tabId usa a aba do passo anterior (ou a aba aberta por open_url/navigate/switch_tab).
async function runBatch(cmd) {
  const steps = cmd.steps;
  if (!Array.isArray(steps) || !steps.length) {
    return { id: cmd.id, ok: false, error: 'steps deve ser uma lista com pelo menos um passo' };
  }
  if (steps.length > MAX_BATCH_STEPS) {
    return { id: cmd.id, ok: false, error: `no máximo ${MAX_BATCH_STEPS} passos por lote` };
  }
  const stopOnError = cmd.stopOnError !== false;
  let tabId = requireTabId(cmd) || 0;
  const results = [];
  let allOk = true;
  const batchStart = Date.now();
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    const t0 = Date.now();
    let r;
    if (!step || typeof step !== 'object' || typeof step.action !== 'string') {
      r = { ok: false, error: 'passo inválido: falta action' };
    } else if (step.action === 'batch') {
      r = { ok: false, error: 'batch dentro de batch não é permitido' };
    } else if (Date.now() - batchStart >= MAX_BATCH_MS) {
      r = { ok: false, error: 'tempo máximo do lote esgotado' };
    } else {
      const sub = { ...step, id: cmd.id };
      if (sub.tabId === undefined && tabId) sub.tabId = tabId;
      r = await runCommand(sub);
      if (step.action === 'close_tab') {
        if (r.ok && requireTabId(sub) === tabId) tabId = 0;
      } else if (r.ok && r.data && Number(r.data.tabId)) {
        tabId = Number(r.data.tabId);
      } else if (requireTabId(sub)) {
        tabId = requireTabId(sub);
      }
    }
    const entry = { step: i, action: step && step.action, ok: Boolean(r.ok), ms: Date.now() - t0 };
    if (r.data !== undefined) entry.data = r.data;
    if (!r.ok) entry.error = r.error || 'erro';
    results.push(entry);
    if (!r.ok) {
      allOk = false;
      if (stopOnError) break;
    }
  }
  return {
    id: cmd.id,
    ok: allOk,
    data: { results, stopped: results.length < steps.length },
    error: allOk ? undefined : 'um ou mais passos falharam',
  };
}


// ---------------------------------------------------------------------------
// Receitas ("ensinar fazendo"): grava o que você faz numa aba e repete depois.
// Os passos ficam em chrome.storage.session (o service worker pode dormir no meio da gravação).
// ---------------------------------------------------------------------------
const REC_KEY = 'skybridge_recording';
const REC_PILL_ID = '__skybridge_rec_pill';
let recChain = Promise.resolve(); // serializa mensagens da página para não perder a ordem

async function recLoad() {
  try {
    const d = await chrome.storage.session.get(REC_KEY);
    return d[REC_KEY] || null;
  } catch (_e) {
    return null;
  }
}

async function recSave(rec) {
  if (rec) await chrome.storage.session.set({ [REC_KEY]: rec });
  else await chrome.storage.session.remove(REC_KEY);
}

function recSerial(fn) {
  const p = recChain.then(fn, fn);
  recChain = p.catch(() => {});
  return p;
}

// Roda na página. mode: 'start' (instala gravador e pílula), 'show' (só garante a pílula),
// 'flush' (fecha o campo em edição), 'stop' (fecha, tira a pílula e desliga), 'hide' (só tira a pílula).
function recorderInPage(mode, name, pillId) {
  const W = window;
  let rec = W.__skybridgeRecorder;

  function cssEscape(value) {
    if (W.CSS && CSS.escape) return CSS.escape(String(value));
    return String(value).replace(/[^a-zA-Z0-9_-]/g, '\\$&');
  }

  function send(msg) {
    try { chrome.runtime.sendMessage({ skybridgeRec: true, ...msg }).catch(() => {}); } catch (_e) { /* extensão recarregada */ }
  }

  function deepTarget(e) {
    const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
    const t = path.length ? path[0] : e.target;
    return t && t.nodeType === 1 ? t : (t && t.parentElement) || null;
  }

  function inPill(e) {
    const path = typeof e.composedPath === 'function' ? e.composedPath() : [e.target];
    return path.some((n) => n && n.id === pillId);
  }

  function selectorFor(el) {
    if (el.id) {
      const sel = '#' + cssEscape(el.id);
      try { if (el.ownerDocument.querySelectorAll(sel).length === 1) return sel; } catch (_e) { /* id incomum */ }
    }
    const nm = el.getAttribute('name');
    if (nm) {
      const sel = el.tagName.toLowerCase() + '[name="' + cssEscape(nm) + '"]';
      try { if (el.ownerDocument.querySelectorAll(sel).length === 1) return sel; } catch (_e) { /* ignore */ }
    }
    const parts = [];
    let cur = el;
    let depth = 0;
    while (cur && cur.nodeType === 1 && depth < 8) {
      if (cur.id) { parts.unshift('#' + cssEscape(cur.id)); break; }
      let part = cur.tagName.toLowerCase();
      const parent = cur.parentElement;
      if (parent) {
        const sib = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
        if (sib.length > 1) part += ':nth-of-type(' + (sib.indexOf(cur) + 1) + ')';
      }
      parts.unshift(part);
      if (cur.tagName === 'BODY' || cur.tagName === 'HTML') break;
      cur = parent;
      depth += 1;
    }
    return parts.join(' > ');
  }

  function implicitRole(el) {
    const r = el.getAttribute('role');
    if (r) return r;
    const tag = el.tagName;
    const type = String(el.getAttribute('type') || '').toLowerCase();
    if (tag === 'A' && el.hasAttribute('href')) return 'link';
    if (tag === 'BUTTON' || tag === 'SUMMARY') return 'button';
    if (tag === 'SELECT') return 'combobox';
    if (tag === 'TEXTAREA') return 'textbox';
    if (tag === 'INPUT') {
      if (['button', 'submit', 'reset'].includes(type)) return 'button';
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      return 'textbox';
    }
    return '';
  }

  function textOf(el) {
    let t = '';
    if (el.tagName === 'INPUT') {
      const type = String(el.type || '').toLowerCase();
      if (['button', 'submit', 'reset'].includes(type)) t = el.value || '';
      else if (['checkbox', 'radio'].includes(type)) {
        const lab = el.closest('label') || (el.id && el.ownerDocument.querySelector('label[for="' + cssEscape(el.id) + '"]'));
        t = lab ? lab.innerText : '';
      }
    } else if (!el.isContentEditable && !['TEXTAREA', 'SELECT'].includes(el.tagName)) {
      t = el.innerText || '';
    }
    if (!t.trim()) t = el.getAttribute('aria-label') || el.getAttribute('title') || '';
    return t.replace(/\s+/g, ' ').trim().slice(0, 120);
  }

  function describe(el) {
    const d = { selector: selectorFor(el), tag: el.tagName.toLowerCase() };
    if (el.id) d.id = el.id;
    const nm = el.getAttribute('name');
    if (nm) d.name = nm;
    const aria = el.getAttribute('aria-label');
    if (aria) d.ariaLabel = aria;
    const ph = el.getAttribute('placeholder');
    if (ph) d.placeholder = ph;
    const role = implicitRole(el);
    if (role) d.role = role;
    const text = textOf(el);
    if (text) d.text = text;
    if (el.tagName === 'INPUT') d.type = String(el.type || 'text').toLowerCase();
    const r = el.getBoundingClientRect();
    d.x = Math.round(r.left + r.width / 2);
    d.y = Math.round(r.top + r.height / 2);
    return d;
  }

  const SKIP_INPUT = ['button', 'submit', 'reset', 'checkbox', 'radio', 'file', 'image', 'hidden', 'range', 'color'];

  function editable(el) {
    if (!el || el.nodeType !== 1) return null;
    if (el.tagName === 'TEXTAREA') return el;
    if (el.tagName === 'INPUT' && !SKIP_INPUT.includes(String(el.type || 'text').toLowerCase())) return el;
    if (el.isContentEditable) {
      let root = el;
      while (root.parentElement && root.parentElement.isContentEditable) root = root.parentElement;
      return root;
    }
    return null;
  }

  function valueOf(el) {
    return el.isContentEditable ? String(el.innerText || el.textContent || '') : String(el.value ?? '');
  }

  function makePill() {
    if (document.getElementById(pillId) || !document.documentElement) return;
    const host = document.createElement('div');
    host.id = pillId;
    host.style.cssText = 'all:initial!important;position:fixed!important;top:10px!important;right:10px!important;z-index:2147483647!important;';
    const root = host.attachShadow({ mode: 'open' });
    const box = document.createElement('div');
    box.style.cssText = 'font:12px/1.2 -apple-system,system-ui,sans-serif;background:#1f2328;color:#fff;border-radius:999px;padding:6px 8px 6px 12px;box-shadow:0 2px 8px rgba(0,0,0,.3);display:flex;gap:8px;align-items:center;white-space:nowrap;';
    const dot = document.createElement('span');
    dot.textContent = '●';
    dot.style.cssText = 'color:#ff4d4f;font-size:12px;';
    const label = document.createElement('span');
    label.textContent = 'Gravando: ' + name;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = 'Parar';
    btn.style.cssText = 'font:inherit;font-weight:600;background:#fff;color:#1f2328;border:0;border-radius:999px;padding:3px 9px;cursor:pointer;';
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      flush();
      btn.disabled = true;
      btn.textContent = 'Salvando…';
      send({ kind: 'pill_stop' });
    });
    box.append(dot, label, btn);
    root.append(box);
    (document.body || document.documentElement).appendChild(host);
  }

  function removePill() {
    const host = document.getElementById(pillId);
    if (host) host.remove();
  }

  // Campo em edição: só vira um passo "fill" quando o usuário sai dele, aperta Enter, clica fora ou para.
  let pending = null; // { el, initial }

  // Devolve o passo (em vez de mandar) quando quem fecha é o record_stop.
  function flush(collect) {
    if (!pending) return null;
    const { el, initial } = pending;
    pending = null;
    const v = valueOf(el);
    if (v === initial) return null;
    const isPassword = el.tagName === 'INPUT' && String(el.type || '').toLowerCase() === 'password';
    const step = { type: 'fill', target: describe(el), value: isPassword ? '{{senha}}' : v };
    if (isPassword) step.isPassword = true;
    if (collect) return step;
    send({ kind: 'step', step });
    return step;
  }

  function onFocusIn(e) {
    const el = editable(deepTarget(e));
    if (pending && pending.el !== el) flush();
    if (el && (!pending || pending.el !== el)) pending = { el, initial: valueOf(el) };
  }

  function onInput(e) {
    const el = editable(deepTarget(e));
    if (!el) return;
    if (pending && pending.el !== el) flush();
    if (!pending) pending = { el, initial: '' };
  }

  function onClick(e) {
    if (inPill(e)) return;
    let el = deepTarget(e);
    if (!el) return;
    const field = editable(el);
    if (pending && pending.el !== field) flush();
    const inter = el.closest('a,button,input,select,textarea,label,summary,[role],[onclick],[contenteditable="true"]');
    if (inter) el = inter;
    if (el.tagName === 'LABEL') {
      const ctl = el.control;
      if (ctl && ctl !== el) {
        // O clique no rótulo também dispara um clique no controle; grava só o do controle.
        return;
      }
    }
    if (e.detail === 0 && (el.tagName === 'BUTTON' || el.tagName === 'INPUT')
        && String(el.type || (el.tagName === 'BUTTON' ? 'submit' : '')).toLowerCase() === 'submit'
        && el.form) return; // clique gerado pelo Enter no formulário: o passo é o "press"
    if (el.tagName === 'SELECT') return; // a escolha vira um passo "select"
    if (editable(el) && !['checkbox', 'radio'].includes(String(el.type || '').toLowerCase())) return; // foco em campo: o passo é o fill
    send({ kind: 'step', step: { type: 'click', target: describe(el) } });
  }

  function onChange(e) {
    const el = deepTarget(e);
    if (!el || inPill(e)) return;
    if (el.tagName === 'SELECT') {
      const opt = el.options[el.selectedIndex];
      send({ kind: 'step', step: { type: 'select', target: describe(el), value: el.value, text: opt ? opt.text.trim() : '' } });
      return;
    }
    const f = editable(el);
    if (f && pending && pending.el === f) {
      // change dispara ao sair do campo ou apertar Enter; fecha aqui para ficar antes do Enter/clique seguinte.
      if (f.ownerDocument.activeElement !== f || e.__enter) flush();
    }
  }

  function onFocusOut(e) {
    const f = editable(deepTarget(e));
    if (f && pending && pending.el === f) flush();
  }

  function onKeyDown(e) {
    if (e.key !== 'Enter' || inPill(e)) return;
    const el = deepTarget(e);
    const f = editable(el);
    if (!f || f.tagName === 'TEXTAREA' || f.isContentEditable) return;
    flush();
    send({ kind: 'step', step: { type: 'press', key: 'Enter', target: describe(f) } });
  }

  function onPageHide() {
    flush();
  }

  function install() {
    document.addEventListener('focusin', onFocusIn, true);
    document.addEventListener('input', onInput, true);
    document.addEventListener('click', onClick, true);
    document.addEventListener('change', onChange, true);
    document.addEventListener('focusout', onFocusOut, true);
    document.addEventListener('keydown', onKeyDown, true);
    W.addEventListener('pagehide', onPageHide, true);
    const a = document.activeElement;
    const f = editable(a);
    if (f) pending = { el: f, initial: valueOf(f) };
  }

  function uninstall() {
    document.removeEventListener('focusin', onFocusIn, true);
    document.removeEventListener('input', onInput, true);
    document.removeEventListener('click', onClick, true);
    document.removeEventListener('change', onChange, true);
    document.removeEventListener('focusout', onFocusOut, true);
    document.removeEventListener('keydown', onKeyDown, true);
    W.removeEventListener('pagehide', onPageHide, true);
  }

  if (mode === 'stop' || mode === 'hide') {
    let last = null;
    if (rec) {
      if (mode === 'stop') last = flush(true);
      uninstall();
      W.__skybridgeRecorder = null;
    }
    removePill();
    return { stopped: true, pending: last };
  }
  if (!rec) {
    rec = { install };
    W.__skybridgeRecorder = rec;
    install();
  }
  makePill();
  return { installed: true };
}

async function recInject(tabId, mode, name) {
  try {
    const res = await chrome.scripting.executeScript({ target: { tabId }, func: recorderInPage, args: [mode, name || '', REC_PILL_ID] });
    return (res && res[0] && res[0].result) || {};
  } catch (_e) {
    return null; // página interna do Chrome, loja etc.
  }
}

async function recStart(cmd) {
  const name = String(cmd.name || '').trim();
  const cur = await recLoad();
  if (cur && cur.active) return { id: cmd.id, ok: false, error: 'já há uma gravação em andamento: ' + cur.name };
  let tab;
  const tabId = requireTabId(cmd);
  if (tabId) {
    try { tab = await chrome.tabs.get(tabId); } catch { return invalidTab(cmd); }
  } else {
    [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!tab) return { id: cmd.id, ok: false, error: 'nenhuma aba ativa' };
  }
  if (!/^https?:\/\//i.test(tab.url || '')) {
    return { id: cmd.id, ok: false, error: 'só dá para gravar em páginas http/https' };
  }
  const ok = await recInject(tab.id, 'start', name);
  if (!ok) return { id: cmd.id, ok: false, error: 'não consegui instalar o gravador nesta página' };
  await recSave({ active: true, name, tabId: tab.id, startUrl: tab.url || '', lastUrl: tab.url || '', steps: [] });
  return { id: cmd.id, ok: true, data: { recording: true, name, tabId: tab.id, startUrl: tab.url || '' } };
}

async function recFinish(save) {
  const rec = await recLoad();
  if (!rec || !rec.active) return null;
  const stopped = await recInject(rec.tabId, 'stop', rec.name); // devolve o último campo em edição e tira a pílula
  const fresh = (await recLoad()) || rec;
  if (stopped && stopped.pending) {
    const step = stopped.pending;
    const last = fresh.steps[fresh.steps.length - 1];
    if (last && last.type === 'fill' && last.target && step.target && last.target.selector === step.target.selector) fresh.steps[fresh.steps.length - 1] = step;
    else fresh.steps.push(step);
  }
  await recSave(null);
  const recipe = { name: fresh.name, startUrl: fresh.startUrl, steps: fresh.steps };
  if (save) {
    const { token } = await getState();
    const res = await fetch(BRIDGE + '/recipe', {
      method: 'POST',
      headers: { 'X-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify(recipe),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.ok) throw new Error(body.error || 'a ponte não salvou a receita');
  }
  return recipe;
}

async function recStop(cmd) {
  const recipe = await recSerial(() => recFinish(false));
  if (!recipe) return { id: cmd.id, ok: false, error: 'não há gravação em andamento' };
  return { id: cmd.id, ok: true, data: { name: recipe.name, stepsCount: recipe.steps.length, recipe } };
}

async function recStatus(cmd) {
  const rec = await recLoad();
  if (!rec || !rec.active) return { id: cmd.id, ok: true, data: { recording: false } };
  return { id: cmd.id, ok: true, data: { recording: true, name: rec.name, tabId: rec.tabId, stepsCount: rec.steps.length } };
}

async function recAddStep(step) {
  const rec = await recLoad();
  if (!rec || !rec.active) return;
  // Dois "fill" seguidos no mesmo campo viram um só (o último valor).
  const last = rec.steps[rec.steps.length - 1];
  if (step.type === 'fill' && last && last.type === 'fill' && last.target && step.target
      && last.target.selector === step.target.selector) {
    rec.steps[rec.steps.length - 1] = step;
  } else {
    rec.steps.push(step);
  }
  await recSave(rec);
}

async function recUrlChanged(tabId, url) {
  const rec = await recLoad();
  if (!rec || !rec.active || rec.tabId !== tabId || !url || url === rec.lastUrl) return;
  if (!/^https?:\/\//i.test(url)) return;
  rec.lastUrl = url;
  rec.steps.push({ type: 'navigate', url });
  await recSave(rec);
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.skybridgeRec) return;
  const tabId = sender && sender.tab && sender.tab.id;
  recSerial(async () => {
    const rec = await recLoad();
    if (!rec || !rec.active || rec.tabId !== tabId) return;
    if (msg.kind === 'step' && msg.step) await recAddStep(msg.step);
    if (msg.kind === 'pill_stop') await recFinish(true); // já estamos dentro da fila
  }).then(() => sendResponse({ ok: true }), () => sendResponse({ ok: false }));
  return true;
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url) recSerial(() => recUrlChanged(tabId, changeInfo.url)).catch(() => {});
  if (changeInfo.status === 'complete') {
    recSerial(async () => {
      const rec = await recLoad();
      if (!rec || !rec.active || rec.tabId !== tabId) return;
      await recUrlChanged(tabId, tab.url || '');
      await recInject(tabId, 'start', rec.name); // continua gravando na página nova
    }).catch(() => {});
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  recSerial(async () => {
    const rec = await recLoad();
    if (rec && rec.active && rec.tabId === tabId) await recSave(null);
  }).catch(() => {});
});

// Roda na página: acha o elemento de um passo gravado e executa a ação.
async function replayStepInPage(step, value) {
  function cssEscape(v) {
    if (window.CSS && CSS.escape) return CSS.escape(String(v));
    return String(v).replace(/[^a-zA-Z0-9_-]/g, '\\$&');
  }
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const t = step.target || {};

  function find() {
    if (t.id) {
      const el = document.getElementById(t.id);
      if (el) return { el, by: 'id' };
    }
    if (t.name) {
      const list = document.querySelectorAll('[name="' + cssEscape(t.name) + '"]');
      if (list.length === 1) return { el: list[0], by: 'name' };
    }
    for (const [key, attr] of [['ariaLabel', 'aria-label'], ['placeholder', 'placeholder']]) {
      if (t[key]) {
        const list = document.querySelectorAll('[' + attr + '="' + cssEscape(t[key]) + '"]');
        if (list.length === 1) return { el: list[0], by: key };
      }
    }
    if (t.selector) {
      try {
        const el = document.querySelector(t.selector);
        if (el && (!t.tag || el.tagName.toLowerCase() === t.tag)) return { el, by: 'selector' };
      } catch (_e) { /* seletor inválido */ }
    }
    if (t.text) {
      const want = norm(t.text);
      const pool = document.querySelectorAll('a,button,input,select,textarea,label,summary,[role],[onclick],[tabindex]');
      const matches = [];
      for (const el of pool) {
        let txt = el.tagName === 'INPUT' ? (el.value || el.getAttribute('aria-label') || '') : (el.innerText || el.getAttribute('aria-label') || '');
        if (el.tagName === 'INPUT' && ['checkbox', 'radio'].includes(String(el.type).toLowerCase())) {
          const lab = el.closest('label');
          txt = lab ? lab.innerText : txt;
        }
        if (norm(txt) !== want) continue;
        if (t.role) {
          const r = el.getAttribute('role') || '';
          const tag = el.tagName.toLowerCase();
          const implicit = tag === 'a' ? 'link' : (tag === 'button' || (tag === 'input' && ['button', 'submit', 'reset'].includes(String(el.type).toLowerCase()))) ? 'button'
            : (tag === 'input' && ['checkbox', 'radio'].includes(String(el.type).toLowerCase())) ? String(el.type).toLowerCase() : '';
          if (r !== t.role && implicit !== t.role) continue;
        }
        matches.push(el);
      }
      if (matches.length) return { el: matches[0], by: 'text' };
    }
    if (Number.isFinite(t.x) && Number.isFinite(t.y)) {
      const el = document.elementFromPoint(t.x, t.y);
      if (el && el !== document.body && el !== document.documentElement) return { el, by: 'coordenadas' };
    }
    return null;
  }

  const found = find();
  if (!found) return { found: false };
  const el = found.el;
  el.scrollIntoView({ block: 'center', inline: 'nearest' });

  if (step.type === 'click') {
    el.click();
    return { found: true, by: found.by };
  }

  if (step.type === 'fill') {
    if (el.disabled || el.readOnly) return { found: true, by: found.by, error: 'campo desabilitado ou somente leitura' };
    el.click(); // como o usuário, que clica no campo antes de digitar
    if (typeof el.focus === 'function') el.focus();
    if (el.isContentEditable) {
      el.textContent = value;
    } else {
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, 'value');
      if (desc && desc.set) desc.set.call(el, value);
      else el.value = value;
    }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 60));
    const actual = el.isContentEditable ? String(el.innerText || '') : String(el.value ?? '');
    const verified = actual === String(value) || (el.isContentEditable && norm(actual) === norm(value));
    return { found: true, by: found.by, verified, error: verified ? undefined : 'o texto não ficou no campo' };
  }

  if (step.type === 'select') {
    if (el.tagName !== 'SELECT') return { found: true, by: found.by, error: 'o elemento não é um select' };
    const opts = Array.from(el.options);
    const opt = opts.find((o) => o.value === value) || opts.find((o) => norm(o.text) === norm(step.text));
    if (!opt) return { found: true, by: found.by, error: 'opção não encontrada' };
    el.value = opt.value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { found: true, by: found.by, value: el.value };
  }

  if (step.type === 'press') {
    if (typeof el.focus === 'function') el.focus();
    const init = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
    const go = el.dispatchEvent(new KeyboardEvent('keydown', init));
    el.dispatchEvent(new KeyboardEvent('keypress', init));
    el.dispatchEvent(new KeyboardEvent('keyup', init));
    let submitted = false;
    if (go && el.form && typeof el.form.requestSubmit === 'function') {
      const fields = Array.from(el.form.elements).filter((f) => f.tagName === 'INPUT'
        && !['button', 'submit', 'reset', 'checkbox', 'radio', 'file', 'image', 'hidden'].includes(String(f.type).toLowerCase()));
      const hasSubmit = Boolean(el.form.querySelector('button:not([type="button"]):not([type="reset"]), input[type="submit"], input[type="image"]'));
      if (hasSubmit || fields.length === 1) {
        el.form.requestSubmit();
        submitted = true;
      }
    }
    return { found: true, by: found.by, submitted };
  }

  return { found: true, by: found.by, error: 'tipo de passo desconhecido: ' + step.type };
}

function substituteVars(value, vars, missing) {
  return String(value ?? '').replace(/\{\{\s*([a-zA-Z0-9_-]+)\s*\}\}/g, (m, key) => {
    if (vars && Object.prototype.hasOwnProperty.call(vars, key) && vars[key] !== undefined && vars[key] !== null) return String(vars[key]);
    if (!missing.includes(key)) missing.push(key);
    return m;
  });
}

async function recipeRun(cmd) {
  const recipe = cmd.recipe;
  if (!recipe || !Array.isArray(recipe.steps)) return { id: cmd.id, ok: false, error: 'receita inválida' };
  const vars = cmd.vars && typeof cmd.vars === 'object' ? cmd.vars : {};
  const missing = [];
  const steps = recipe.steps.map((s) => {
    const c = { ...s };
    if (c.value !== undefined) c.value = substituteVars(c.value, vars, missing);
    if (c.type === 'navigate') c.url = substituteVars(c.url, vars, missing);
    return c;
  });
  if (missing.length) {
    return { id: cmd.id, ok: false, error: 'faltam variáveis em vars: ' + missing.map((k) => '{{' + k + '}}').join(', ') };
  }
  let tab;
  const tabId = requireTabId(cmd);
  if (tabId) {
    try { tab = await chrome.tabs.get(tabId); } catch { return invalidTab(cmd); }
  } else {
    [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!tab) return { id: cmd.id, ok: false, error: 'nenhuma aba ativa' };
  }
  const delay = cmd.stepDelayMs === undefined ? 300 : Math.max(0, Math.min(Number(cmd.stepDelayMs) || 0, 10_000));
  const report = [];
  if (cmd.navigate === true && recipe.startUrl) {
    await chrome.tabs.update(tab.id, { url: recipe.startUrl });
    await waitTabComplete(tab.id, 15_000);
    report.push({ step: -1, type: 'navigate', url: recipe.startUrl, ok: true });
  }
  let allOk = true;
  for (let i = 0; i < steps.length; i += 1) {
    const s = steps[i];
    const entry = { step: i, type: s.type };
    if (s.target) entry.target = s.target.text || s.target.id || s.target.name || s.target.selector || '';
    try {
      if (s.type === 'navigate') {
        const before = await chrome.tabs.get(tab.id);
        if (before.url !== s.url) {
          await chrome.tabs.update(tab.id, { url: s.url });
          await waitTabComplete(tab.id, 15_000, { fromUrl: before.url, needLoading: true });
        }
        entry.url = s.url;
        entry.ok = true;
      } else {
        await waitTabComplete(tab.id, 10_000);
        const r = await withDebugger(tab.id, () => inject(tab.id, replayStepInPage, [s, s.value === undefined ? '' : s.value]));
        entry.ok = Boolean(r && r.found && !r.error);
        if (r && r.by) entry.by = r.by;
        if (!r || !r.found) entry.error = 'elemento não encontrado';
        else if (r.error) entry.error = r.error;
      }
    } catch (err) {
      entry.ok = false;
      entry.error = err && err.message ? err.message : String(err);
    }
    report.push(entry);
    if (!entry.ok) {
      allOk = false;
      break;
    }
    if (delay && i < steps.length - 1) await sleep(delay);
  }
  const after = await chrome.tabs.get(tab.id).catch(() => ({}));
  return {
    id: cmd.id,
    ok: allOk,
    data: { name: recipe.name, tabId: tab.id, url: after.url || '', stepsCount: steps.length, done: report.filter((r) => r.ok && r.step >= 0).length, report },
    error: allOk ? undefined : 'a receita parou num passo que falhou',
  };
}

async function runCommand(cmd) {
  const action = cmd.action;
  try {
    if (action === 'list_tabs') {
      const tabs = await chrome.tabs.query({});
      return {
        id: cmd.id,
        ok: true,
        data: tabs.map((t) => ({
          tabId: t.id,
          windowId: t.windowId,
          title: t.title || '',
          url: t.url || '',
          active: Boolean(t.active),
        })),
      };
    }

    if (action === 'open_url') {
      const checked = httpUrlOrError(cmd.url);
      if (!checked.ok) return { id: cmd.id, ok: false, error: checked.error };
      const tab = await chrome.tabs.create({ url: checked.url });
      const ready = await waitTabComplete(tab.id, 15_000);
      return {
        id: cmd.id,
        ok: true,
        data: { tabId: ready.id, windowId: ready.windowId, url: ready.url || checked.url, title: ready.title || '' },
      };
    }

    if (action === 'read_page') {
      const tabId = requireTabId(cmd);
      if (!tabId) return invalidTab(cmd);
      await waitTabComplete(tabId, 8_000);
      const data = await inject(tabId, collectPage, [TEXT_LIMIT, LIST_LIMIT]);
      return { id: cmd.id, ok: true, data };
    }

    if (action === 'click') {
      const tabId = requireTabId(cmd);
      const selector = String(cmd.selector || '');
      if (!tabId || !selector) return { id: cmd.id, ok: false, error: 'tabId e selector são obrigatórios' };
      const data = await withDebugger(tabId, () => inject(tabId, clickInPage, [selector]));
      if (!data || !data.found) return { id: cmd.id, ok: false, error: 'elemento não encontrado' };
      return { id: cmd.id, ok: true, data };
    }

    if (action === 'fill') {
      const tabId = requireTabId(cmd);
      const selector = String(cmd.selector || '');
      if (!tabId || !selector) return { id: cmd.id, ok: false, error: 'tabId e selector são obrigatórios' };
      const data = await withDebugger(tabId, () => inject(tabId, fillInPage, [selector, String(cmd.value ?? '')]));
      if (!data || !data.found) return { id: cmd.id, ok: false, error: 'elemento não encontrado' };
      if (data.refused) return { id: cmd.id, ok: false, error: data.refused, data };
      if (!data.verified) return { id: cmd.id, ok: false, error: 'o texto não ficou no campo', data };
      return { id: cmd.id, ok: true, data };
    }

    if (action === 'screenshot') {
      return await screenshotTab(cmd);
    }

    if (action === 'numbered_screenshot') {
      return await numberedScreenshotTab(cmd);
    }

    if (action === 'compact_map' || action === 'mapa_compacto') {
      return await compactMapTab(cmd);
    }

    if (action === 'click_number') {
      return await clickNumberInTab(cmd);
    }

    if (action === 'record_start') return await recStart(cmd);
    if (action === 'record_stop') return await recStop(cmd);
    if (action === 'record_status') return await recStatus(cmd);
    if (action === 'recipe_run') return await recipeRun(cmd);

    if (action === 'wait') {
      const ms = Math.max(0, Math.min(Number(cmd.ms) || 0, 30_000));
      await sleep(ms);
      return { id: cmd.id, ok: true, data: { waited: ms } };
    }

    if (action === 'type') {
      return await typeInTab(cmd);
    }

    if (action === 'mouse_click') {
      return await mouseClickInTab(cmd);
    }

    if (action === 'mouse_move') {
      return await mouseMoveInTab(cmd);
    }

    if (action === 'scroll') {
      return await scrollInTab(cmd);
    }

    if (action === 'drag') {
      return await dragInTab(cmd);
    }

    if (action === 'press_key') {
      return await pressKeyInTab(cmd);
    }

    if (action === 'switch_tab' || action === 'activate_tab') {
      const tabId = requireTabId(cmd);
      if (!tabId) return invalidTab(cmd);
      const tab = await focusTab(tabId);
      return {
        id: cmd.id,
        ok: true,
        data: { tabId: tab.id, windowId: tab.windowId, url: tab.url || '', title: tab.title || '' },
      };
    }

    if (action === 'close_tab') {
      const tabId = requireTabId(cmd);
      if (!tabId) return invalidTab(cmd);
      await chrome.tabs.remove(tabId);
      return { id: cmd.id, ok: true, data: { tabId, closed: true } };
    }

    if (action === 'navigate') {
      const tabId = requireTabId(cmd);
      if (!tabId) return invalidTab(cmd);
      const checked = httpUrlOrError(cmd.url);
      if (!checked.ok) return { id: cmd.id, ok: false, error: checked.error };
      const before = await chrome.tabs.get(tabId);
      await chrome.tabs.update(tabId, { url: checked.url });
      const ready = await waitTabComplete(tabId, 15_000, { fromUrl: before.url, needLoading: true });
      return {
        id: cmd.id,
        ok: true,
        data: { tabId: ready.id, url: ready.url || checked.url, title: ready.title || '' },
      };
    }

    if (action === 'back' || action === 'forward') {
      const tabId = requireTabId(cmd);
      if (!tabId) return invalidTab(cmd);
      const before = await chrome.tabs.get(tabId);
      const go = action === 'back'
        ? (chrome.tabs.goBack ? chrome.tabs.goBack(tabId) : Promise.resolve())
        : (chrome.tabs.goForward ? chrome.tabs.goForward(tabId) : Promise.resolve());
      try { await go; } catch (_e) { /* cai no history.* */ }
      await sleep(250);
      let mid = await chrome.tabs.get(tabId);
      if (!mid.url || mid.url === before.url) {
        await inject(tabId, (dir) => {
          if (dir === 'back') history.back();
          else history.forward();
          return location.href;
        }, [action]);
      }
      const ready = await waitTabComplete(tabId, 10_000, { fromUrl: before.url, needLoading: true });
      return { id: cmd.id, ok: true, data: { tabId, url: ready.url || '', title: ready.title || '' } };
    }

    if (action === 'reload') {
      const tabId = requireTabId(cmd);
      if (!tabId) return invalidTab(cmd);
      await chrome.tabs.reload(tabId);
      const ready = await waitTabComplete(tabId, 15_000, { needLoading: true });
      return { id: cmd.id, ok: true, data: { tabId, url: ready.url || '', title: ready.title || '' } };
    }

    if (action === 'get_html') {
      const tabId = requireTabId(cmd);
      if (!tabId) return invalidTab(cmd);
      const selector = cmd.selector ? String(cmd.selector) : '';
      const data = await inject(tabId, getHtmlInPage, [selector, 100000]);
      if (selector && (!data || !data.found)) return { id: cmd.id, ok: false, error: 'elemento não encontrado' };
      return { id: cmd.id, ok: true, data };
    }

    if (action === 'eval') {
      const tabId = requireTabId(cmd);
      if (!tabId) return invalidTab(cmd);
      const expression = String(cmd.expression ?? cmd.code ?? cmd.js ?? '');
      if (!expression) return { id: cmd.id, ok: false, error: 'expression é obrigatória' };
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        world: 'MAIN',
        func: evalInPage,
        args: [expression],
      });
      const data = results && results[0] && results[0].result;
      if (!data || !data.ok) {
        return { id: cmd.id, ok: false, error: (data && data.error) || 'eval não devolveu resultado' };
      }
      return { id: cmd.id, ok: true, data };
    }

    if (action === 'wait_for') {
      return await waitForSelectorInTab(cmd);
    }

    if (action === 'batch') {
      return await runBatch(cmd);
    }

    if (action === 'dialog') {
      return await dialogInTab(cmd);
    }

    if (action === 'upload') {
      return await uploadInTab(cmd);
    }

    if (action === 'upload_file') {
      return await uploadFileInTab(cmd);
    }

    if (action === 'password_autofill') {
      return await passwordAutofillInTab(cmd);
    }

    if (action === 'select_option') {
      const tabId = requireTabId(cmd);
      const selector = String(cmd.selector || '');
      if (!tabId || !selector) return { id: cmd.id, ok: false, error: 'tabId e selector são obrigatórios' };
      const value = cmd.value !== undefined ? cmd.value : cmd.option;
      const data = await withDebugger(tabId, () => inject(tabId, selectOptionInPage, [selector, value]));
      if (!data || !data.found) return { id: cmd.id, ok: false, error: 'elemento não encontrado' };
      if (!data.selected) return { id: cmd.id, ok: false, error: data.error || 'opção não encontrada' };
      return { id: cmd.id, ok: true, data };
    }

    return { id: cmd.id, ok: false, error: 'ação desconhecida' };
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    if (err && err.dialog) return { id: cmd.id, ok: false, error: message, data: { dialog: err.dialog } };
    return { id: cmd.id, ok: false, error: message };
  }
}

async function postResult(token, result) {
  const res = await fetch(`${BRIDGE}/result`, {
    method: 'POST',
    headers: {
      'X-Token': token,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(result),
  });
  if (!res.ok) throw new Error(`ponte recusou o resultado (${res.status})`);
}

async function fetchNext(token, signal) {
  const res = await fetch(`${BRIDGE}/next`, {
    headers: { 'X-Token': token },
    signal,
  });
  if (res.status === 204) return null;
  if (res.status === 401) throw new Error('token inválido');
  if (!res.ok) throw new Error(`ponte respondeu ${res.status}`);
  const text = await res.text();
  if (!text) return null;
  return JSON.parse(text);
}

async function runCommandWithState(cmd) {
  const result = await runCommand(cmd);
  try {
    return await withState(cmd, result);
  } catch (_e) {
    return result;
  }
}

async function pollLoop(generation) {
  while (generation === pollGeneration) {
    const { enabled, token } = await getState();
    if (!enabled) return;
    if (!token) {
      await sleep(1500);
      continue;
    }
    const controller = new AbortController();
    abortCurrent = controller;
    const timer = setTimeout(() => controller.abort(), POLL_MS);
    try {
      const cmd = await fetchNext(token, controller.signal);
      backoffMs = 800;
      if (generation !== pollGeneration) return;
      if (cmd && cmd.id && cmd.action) {
        const still = await getState();
        if (!still.enabled || generation !== pollGeneration) return;
        const result = await runCommandWithState(cmd);
        if (generation !== pollGeneration) return;
        await postResult(token, result);
      }
    } catch (err) {
      if (generation !== pollGeneration) return;
      const name = err && err.name;
      if (name !== 'AbortError') {
        await sleep(backoffMs);
        backoffMs = Math.min(backoffMs * 2, 5000);
      }
    } finally {
      clearTimeout(timer);
      if (abortCurrent === controller) abortCurrent = null;
    }
  }
}

function startPolling() {
  // Se o loop já está rodando neste worker, não aborte o long-poll
  // (o alarme deve só garantir que ele exista, não reiniciá-lo).
  if (pollingActive) return;
  const generation = ++pollGeneration;
  if (abortCurrent) {
    try { abortCurrent.abort(); } catch (_e) { /* ignore */ }
  }
  pollingActive = true;
  Promise.resolve(pollLoop(generation))
    .catch(() => {})
    .finally(() => {
      if (pollGeneration === generation) pollingActive = false;
    });
}

function stopPolling() {
  pollGeneration += 1;
  pollingActive = false;
  if (abortCurrent) {
    try { abortCurrent.abort(); } catch (_e) { /* ignore */ }
    abortCurrent = null;
  }
}

async function applyState() {
  const { enabled } = await getState();
  await setBadge(enabled);
  if (enabled) {
    await ensureAlarm(true);
    startPolling();
  } else {
    await ensureAlarm(false);
    stopPolling();
  }
}

chrome.runtime.onInstalled.addListener(applyState);
chrome.runtime.onStartup.addListener(applyState);
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) applyState();
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.enabled || changes.token) applyState();
});

applyState();
