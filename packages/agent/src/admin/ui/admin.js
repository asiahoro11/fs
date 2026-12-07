'use strict';
// Administrator settings: the chat apps (Telegram, Discord, LINE) and the AI. Built with createElement/textContent only (a test enforces it): this page
// holds the sign-in token. It never receives a stored password or token, only "set / not set", so every form starts empty on purpose.
(() => {
  const TOKEN_KEY = 'fs.token';
  const root = document.getElementById('app');
  let token = null;
  try { token = localStorage.getItem(TOKEN_KEY); } catch { /* storage blocked */ }
  const state = { data: null, agent: null, armed: null };

  function h(tag, attrs, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') n.className = v;
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
      else if (k === 'value') n.value = v;
      else n.setAttribute(k, v === true ? '' : String(v));
    }
    for (const kid of kids.flat(Infinity)) if (kid !== null && kid !== undefined && kid !== false) n.append(kid instanceof Node ? kid : String(kid));
    return n;
  }
  const chip = (text, kind) => h('span', { class: 'chip' + (kind ? ' ' + kind : '') }, text);
  let toastTimer;
  function toast(text, bad) {
    document.querySelector('.toast')?.remove();
    const t = h('div', { class: 'toast' + (bad ? ' bad' : ''), role: 'status' }, text);
    document.body.append(t);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.remove(), bad ? 7000 : 3500);
  }
  async function api(method, path, body) {
    const res = await fetch(path, {
      method,
      headers: { authorization: 'Bearer ' + token, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (res.status === 401) { token = null; render(); throw new Error('請先登入'); }
    const json = await res.json().catch(() => null);
    if (!res.ok) throw new Error((json && json.error && json.error.message) || 'HTTP ' + res.status);
    return json;
  }
  const guard = (fn) => async (...a) => { try { await fn(...a); } catch (e) { toast(e.message || String(e), true); } };

  const SOURCES = { file: '來自設定檔', env: '來自伺服器環境變數', none: '' };
  const status = (s, yes, no) => (s.configured ? chip(yes + (SOURCES[s.source] ? '（' + SOURCES[s.source] + '）' : ''), 'ok') : chip(no, 'warn'));

  // ------------------------------------------------------------------ form pieces
  const input = (id, type, attrs) => h('input', { id, type, autocomplete: type === 'password' ? 'new-password' : 'off', autocapitalize: 'off', spellcheck: 'false', ...attrs });
  const field = (label, control, hint) => h('div', { class: 'field' }, h('label', { class: 'name', for: control.id }, label), control, hint ? h('div', { class: 'hint muted' }, hint) : null);
  const val = (id) => document.getElementById(id).value.trim();
  const clear = (...ids) => ids.forEach((id) => { document.getElementById(id).value = ''; });

  async function refresh() {
    const [data, agent] = await Promise.all([api('GET', '/api/agent/admin/settings'), api('GET', '/api/agent/status')]);
    state.data = data;
    state.agent = agent;
  }
  const apply = (data) => { state.data = data; render(); };
  const armedButton = (key, label, action) =>
    h('button', { type: 'button', class: 'danger' + (state.armed === key ? ' armed' : ''), onclick: guard(async () => {
      if (state.armed !== key) { state.armed = key; render(); return; }
      state.armed = null;
      await action();
    }) }, state.armed === key ? '確定？再按一次' : label);

  // ------------------------------------------------------------------ chat apps and AI
  const live = (on) => (on ? chip('運作中', 'ok') : chip('未運作'));
  function channelCard(name, title, help, fields, extra) {
    const s = state.data.channels[name];
    const ids = fields.map((f) => f.id);
    return h('section', { class: 'card' },
      h('h2', null, title),
      h('div', { class: 'banner' }, status(s, '已設定', '未設定'), state.agent ? live(state.agent[name]) : null),
      h('p', { class: 'muted' }, help),
      h('form', { class: 'grid', onsubmit: guard(async (e) => {
        e.preventDefault();
        const body = {};
        for (const f of fields) if (document.getElementById(f.id).value.trim()) body[f.key] = document.getElementById(f.id).value.trim();
        const data = await api('PUT', '/api/agent/admin/channels/' + name, body);
        clear(...ids.filter((id) => document.getElementById(id).type === 'password'));
        toast('已儲存並重新啟動' + (data.bot ? '，連線到：' + data.bot : ''));
        state.agent = await api('GET', '/api/agent/status');
        apply(data);
      }) },
        fields.map((f) => field(f.label, input(f.id, f.type || 'password', f.attrs || { required: true }), f.hint)),
        extra || null,
        h('div', { class: 'row' }, h('button', { class: 'primary', type: 'submit' }, '儲存並啟用'),
          s.source === 'file' ? armedButton(name + '-clear', '移除', guard(async () => { state.agent = null; apply(await api('DELETE', '/api/agent/admin/channels/' + name)); state.agent = await api('GET', '/api/agent/status'); render(); toast('已移除'); })) : null)));
  }
  function channelsTab() {
    const d = state.data;
    return h('div', null,
      d.agentError ? h('section', { class: 'card' }, h('p', { class: 'chip bad' }, 'AI 助理沒有啟動：' + d.agentError)) : null,
      h('section', { class: 'card' }, h('h2', null, '怎麼用'),
        h('p', { class: 'muted' }, '設定好任一個聊天軟體後，到 ', h('a', { href: '/agent' }, 'AI 助理管理'), ' 建立授權並產生配對碼，然後在聊天室私訊機器人：Telegram／LINE 輸入 /pair 配對碼；Discord 輸入 !pair 配對碼。群組與伺服器頻道一律忽略。儲存後會立刻重新啟動，不必重開伺服器。')),
      channelCard('telegram', 'Telegram', '向 @BotFather 建立機器人取得 token。長輪詢，不需要對外開放。', [{ id: 'tg-token', key: 'token', label: 'Bot token', hint: '儲存前會先向 Telegram 驗證。' }]),
      channelCard('discord', 'Discord', '到 Discord Developer Portal 建立 Application → Bot，取得 token。只處理私訊（DM）；不需要開啟任何 Privileged Intent。邀請機器人後，在與它的私訊中輸入 !pair 配對碼。', [{ id: 'dc-token', key: 'token', label: 'Bot token', hint: '儲存前會先向 Discord 驗證。' }]),
      channelCard('line', 'LINE', '需要公開的 HTTPS 網址，Webhook 路徑是 /agent/line/webhook（網域換成你的）。', [
        { id: 'line-secret', key: 'channelSecret', label: 'Channel secret' },
        { id: 'line-access', key: 'accessToken', label: 'Channel access token（long-lived）', hint: '儲存前會用這個 token 向 LINE 驗證。' }]),
      channelCard('ai', 'AI（Claude）', '聊天軟體背後處理指令的模型。留空的欄位不會更動；金鑰留空時使用伺服器上原有的設定（環境變數或 ant auth login）。', [
        { id: 'ai-key', key: 'apiKey', label: 'Anthropic API 金鑰（選填）', attrs: {}, hint: '儲存後不會再顯示。' },
        { id: 'ai-model', key: 'model', label: '模型（選填）', type: 'text', attrs: { placeholder: state.data.defaults.model }, hint: '預設 ' + state.data.defaults.model + '；想省錢可用 claude-sonnet-5-5。' },
        { id: 'ai-effort', key: 'effort', label: '推理強度（選填）', type: 'text', attrs: { placeholder: state.data.defaults.effort }, hint: 'low／medium／high／xhigh／max，預設 ' + state.data.defaults.effort + '。' }]));
  }

  // ------------------------------------------------------------------ page
  const header = () => h('header', { class: 'top' }, h('h1', null, 'AI 助理連線設定'), h('div', { class: 'banner' }, h('a', { href: '/agent' }, 'AI 助理管理'), h('a', { href: '/admin' }, '郵件與其他設定'), h('a', { href: '/' }, '回到檔案')));
  function render() {
    if (!token) {
      root.replaceChildren(h('main', null, header(), h('section', { class: 'card' }, h('h2', null, '請先登入'), h('p', null, '這個頁面使用主網站的登入狀態。請先到主網站以管理員登入，再回到這裡。'), h('p', null, h('a', { href: '/' }, '前往登入')))));
      return;
    }
    root.replaceChildren(h('main', null, header(), channelsTab()));
  }
  (async () => {
    if (!token) return render();
    try { await refresh(); } catch (e) {
      if (!token) return;
      root.replaceChildren(h('main', null, header(), h('section', { class: 'card' }, h('h2', null, '無法載入'), h('p', null, e.message), h('p', { class: 'muted' }, '這個頁面只有管理員可以使用。'))));
      return;
    }
    render();
  })();
})();
