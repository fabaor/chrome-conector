'use strict';

const toggle = document.getElementById('toggle');
const tokenInput = document.getElementById('token');
const saveBtn = document.getElementById('salvar-token');
const tokenMsg = document.getElementById('token-msg');
const statusEl = document.getElementById('status');

async function getState() {
  const data = await chrome.storage.local.get({ enabled: false, token: '' });
  return {
    enabled: Boolean(data.enabled),
    token: typeof data.token === 'string' ? data.token : '',
  };
}

async function ping(token) {
  if (!token) return { ok: false, reason: 'sem-token' };
  try {
    const res = await fetch('http://127.0.0.1:8765/status', {
      headers: { 'X-Token': token },
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return { ok: false, reason: 'erro' };
    const body = await res.json();
    if (body && body.auth) return { ok: true, reason: 'ok' };
    return { ok: false, reason: 'token-invalido' };
  } catch (_e) {
    return { ok: false, reason: 'offline' };
  }
}

function labelStatus(enabled, pingResult, hasToken) {
  const parts = [enabled ? 'Ligada' : 'Desligada'];
  if (!hasToken) parts.push('cole e salve o token da ponte');
  else if (pingResult.reason === 'ok') parts.push('ponte conectada');
  else if (pingResult.reason === 'token-invalido') parts.push('token não conferiu');
  else if (pingResult.reason === 'offline') parts.push('ponte não respondeu (rode node bridge.js)');
  else parts.push('ponte indisponível');
  return parts.join(' · ');
}

async function render() {
  const state = await getState();
  if (tokenInput.value !== state.token) tokenInput.value = state.token;
  toggle.disabled = !state.token;
  toggle.classList.toggle('on', state.enabled);
  toggle.classList.toggle('off', !state.enabled);
  toggle.setAttribute('aria-pressed', state.enabled ? 'true' : 'false');
  toggle.textContent = state.enabled ? 'Desligar' : 'Ligar';
  const p = await ping(state.token);
  statusEl.textContent = labelStatus(state.enabled, p, Boolean(state.token));
}

toggle.addEventListener('click', async () => {
  const state = await getState();
  if (!state.token) return;
  await chrome.storage.local.set({ enabled: !state.enabled });
  await render();
});

saveBtn.addEventListener('click', async () => {
  const token = tokenInput.value.trim();
  await chrome.storage.local.set({ token, enabled: token ? (await getState()).enabled : false });
  tokenMsg.hidden = false;
  tokenMsg.textContent = token ? 'Token salvo neste computador.' : 'Token apagado. A extensão foi desligada.';
  await render();
});

render();
