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
chrome.tabs.onRemoved.addListener((tabId) => dialogs.delete(tabId));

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
  await chrome.tabs.update(tabId, { active: true });
  if (tab.windowId) {
    try {
      await chrome.windows.update(tab.windowId, { focused: true });
    } catch (_e) {
      // sem permissão ou já focada
    }
  }
  return tab;
}

// Se a ação abrir um diálogo, o depurador fica conectado até o diálogo fechar:
// só a sessão que viu o diálogo abrir consegue responder a ele depois (ação dialog).
async function withDebugger(tabId, fn) {
  const owner = !attachedTabs.has(tabId);
  if (owner) {
    await attachDebugger(tabId);
    await sleep(120);
  }
  try {
    const value = await fn();
    if (owner) {
      await sleep(250); // diálogo aberto logo depois da ação (por exemplo, num setTimeout)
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

async function screenshotTab(cmd) {
  const tabId = requireTabId(cmd);
  if (!tabId) return invalidTab(cmd);
  const tab = await focusTab(tabId);
  await sleep(200);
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
    });
    if (!shot || !shot.data) throw new Error('falha ao capturar a página inteira');
    return {
      id: cmd.id,
      ok: true,
      data: { dataUrl: `data:image/jpeg;base64,${shot.data}`, mime: 'image/jpeg', full: true },
    };
  }
  const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 80 });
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
        const result = await runCommand(cmd);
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
