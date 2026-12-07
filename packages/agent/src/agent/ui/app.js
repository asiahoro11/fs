'use strict';
// Management page for the phone agent. Everything shown is built with createElement/textContent: file and folder names, labels and
// chat ids are written by people, and this page holds the sign-in token, so no data is ever parsed as markup here (a test enforces it).
(() => {
  const TOKEN_KEY = 'fs.token'; // the main web app keeps the session here; this page runs on the same origin
  const root = document.getElementById('app');
  let token = null;
  try { token = localStorage.getItem(TOKEN_KEY); } catch { /* storage blocked: nothing to sign in with */ }

  const state = { me: null, status: null, grants: [], chats: [], audit: [], pairing: null, mcp: null, pending: [], armed: null, picker: null, selected: null, form: { label: '', level: 'read', ttl: '30' } };

  // ------------------------------------------------------------------ tiny DOM helper (text only)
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
    toastTimer = setTimeout(() => t.remove(), bad ? 6000 : 3000);
  }

  async function api(method, path, body) {
    const res = await fetch(path, {
      method,
      headers: { authorization: 'Bearer ' + token, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (res.status === 401) { token = null; render(); throw new Error('請先登入'); }
    if (res.status === 204) return null;
    const json = await res.json().catch(() => null);
    if (!res.ok) throw new Error((json && json.error && json.error.message) || 'HTTP ' + res.status);
    return json;
  }
  const guard = (fn) => async (...a) => { try { await fn(...a); } catch (e) { toast(e.message || String(e), true); } };

  // ------------------------------------------------------------------ formatting
  const when = (ms) => new Date(ms).toLocaleString('zh-TW', { hour12: false });
  const CHANNELS = { telegram: 'Telegram', discord: 'Discord', line: 'LINE' };
  const LEVELS = {
    read: { name: '唯讀', help: '列出、搜尋、讀取文字檔。不能改任何東西。' },
    write: { name: '讀寫', help: '再加上：建立資料夾、存成文字檔（同名會新增版本，舊的保留）、搬移與改名。' },
    delete: { name: '可請求刪除', help: '再加上：請求移到垃圾桶。一定要你在聊天室按下確認按鈕才會執行，而且可從垃圾桶還原。' },
  };
  const ACTIONS = {
    list: '列出', search: '搜尋', read: '讀取檔案', mkdir: '建立資料夾', write: '存檔', move: '搬移／改名',
    'trash.request': '請求刪除', 'trash.confirm': '確認刪除', 'trash.cancel': '取消刪除', 'mcp.token.create': '建立外部 AI 金鑰', 'mcp.token.revoke': '撤銷外部 AI 金鑰',
    'grant.create': '建立授權', 'admin.channel.save': '更新聊天軟體設定', 'admin.channel.clear': '移除聊天軟體設定', 'grant.revoke': '撤銷授權', 'chat.pair': '綁定聊天室', 'chat.unpair': '解除聊天室',
  };
  const REFUSALS = { out_of_scope: '超出資料夾範圍', level_too_low: '授權等級不足', grant_invalid: '授權已失效', not_text: '不是文字檔', no_pending: '沒有待確認的項目', cannot_trash_grant_root: '不能刪除授權資料夾本身' };
  const outcome = (o) => (o === 'ok' ? chip('成功', 'ok') : chip('被拒絕：' + (REFUSALS[o.replace(/^refused: /, '')] || o.replace(/^refused: /, '')), 'bad'));
  const grantState = (g) => (g.revokedAt ? { text: '已撤銷', cls: 'bad', live: false } : g.expiresAt <= Date.now() ? { text: '已過期', cls: 'warn', live: false } : { text: '有效', cls: 'ok', live: true });

  // ------------------------------------------------------------------ data
  async function loadAll() {
    const [me, status, grants, chats, audit, pending] = await Promise.all([
      api('GET', '/api/me'), api('GET', '/api/agent/status'), api('GET', '/api/agent/grants'),
      api('GET', '/api/agent/chats'), api('GET', '/api/agent/audit?limit=100'), api('GET', '/api/agent/pending'),
    ]);
    Object.assign(state, { me: me.user, status, grants: grants.grants, chats: chats.chats, audit: audit.entries, pending: pending.pending });
  }
  const refreshGrants = async () => { state.grants = (await api('GET', '/api/agent/grants')).grants; };
  const refreshChats = async () => { state.chats = (await api('GET', '/api/agent/chats')).chats; };
  const refreshPending = async () => { state.pending = (await api('GET', '/api/agent/pending')).pending; };
  const refreshAudit = async () => { state.audit = (await api('GET', '/api/agent/audit?limit=100')).entries; };

  // ------------------------------------------------------------------ sections
  function statusSection() {
    const s = state.status;
    return h('section', { class: 'card' },
      h('h2', null, '機器人狀態'),
      h('div', { class: 'banner' },
        s.telegram ? chip('Telegram：已啟用', 'ok') : chip('Telegram：未設定'),
        s.discord ? chip('Discord：已啟用', 'ok') : chip('Discord：未設定'),
        s.line ? chip('LINE：已啟用', 'ok') : chip('LINE：未設定'),
        s.telegram || s.discord || s.line ? (s.voice ? chip('語音：已啟用', 'ok') : chip('語音：未啟用')) : null,
        s.model ? chip('模型：' + s.model + (s.effort ? '（' + s.effort + '）' : '')) : null),
      s.telegram || s.discord || s.line ? null : h('p', { class: 'muted' }, '伺服器還沒有設定任何聊天軟體，所以還不會有機器人在運作。管理員可到 ', h('a', { href: '/agent/admin' }, '系統設定'), ' 設定 Telegram、Discord 或 LINE。授權與配對碼仍可先建立。'));
  }

  function grantsSection() {
    const rows = state.grants.map((g) => {
      const st = grantState(g);
      const armed = state.armed === g.id;
      return h('tr', { class: st.live ? '' : 'dim' },
        h('td', null, g.label),
        h('td', null, chip(LEVELS[g.level].name)),
        h('td', { class: 'mono' }, g.folderPath || '（資料夾已不存在）'),
        h('td', null, chip(st.text, st.cls), h('div', { class: 'muted' }, (g.revokedAt ? '' : '到 ' + when(g.expiresAt)))),
        h('td', { class: 'actions' },
          st.live ? h('button', { onclick: guard(() => makePairing(g)) }, '配對碼') : null,
          st.live ? h('button', { onclick: guard(() => openMcp(g)) }, '外部 AI') : null,
          st.live ? h('button', { class: 'danger' + (armed ? ' armed' : ''), onclick: guard(() => revoke(g)) }, armed ? '確定撤銷？' : '撤銷') : null));
    });
    return h('section', { class: 'card', id: 'grants' },
      h('h2', null, '授權'),
      h('p', { class: 'muted' }, '一個授權 = 一個資料夾 + 一個權限等級 + 有效期限。機器人只看得到、動得到這個資料夾底下的東西。'),
      state.grants.length
        ? h('div', { class: 'table-wrap' }, h('table', null, h('thead', null, h('tr', null, ['名稱', '等級', '資料夾', '狀態', ''].map((t) => h('th', null, t)))), h('tbody', null, rows)))
        : h('p', { class: 'empty' }, '還沒有授權。在下方建立第一個。'),
      state.pairing ? pairingBox() : null,
      state.mcp ? mcpBox() : null);
  }

  function pairingBox() {
    const p = state.pairing;
    const left = Math.max(0, Math.round((p.expiresAt - Date.now()) / 1000));
    return h('div', { class: 'pair', id: 'pair' },
      h('div', null, '「' + p.label + '」的配對碼（只能用一次）'),
      h('div', { class: 'code' }, p.code),
      h('p', { id: 'pair-left' }, left > 0 ? '剩 ' + Math.floor(left / 60) + ' 分 ' + (left % 60) + ' 秒。' : '已過期，請重新產生。'),
      h('p', null, '在 Telegram 或 LINE 對你的機器人私訊：/pair ' + p.code),
      h('button', { onclick: guard(async () => { await navigator.clipboard.writeText('/pair ' + p.code); toast('已複製'); }) }, '複製指令'),
      h('button', { onclick: () => { state.pairing = null; renderSections(); } }, '關閉'));
  }

  // ---- outside AIs (MCP): keys for one grant
  const mcpUrl = () => location.origin + '/agent/mcp';
  const copyButton = (label, text) => h('button', { type: 'button', onclick: guard(async () => { await navigator.clipboard.writeText(text); toast('已複製'); }) }, label);
  function mcpBox() {
    const m = state.mcp;
    const url = mcpUrl();
    const fresh = m.fresh;
    const snippets = fresh ? [
      ['Claude Code', 'claude mcp add --transport http fs ' + url + ' --header "Authorization: Bearer ' + fresh + '"'],
      ['其他支援 HTTP 的 MCP 用戶端（JSON）', JSON.stringify({ mcpServers: { fs: { type: 'http', url, headers: { Authorization: 'Bearer ' + fresh } } } }, null, 2)],
      ['只支援本機程式的用戶端（例如 Claude Desktop，經 mcp-remote）', 'npx mcp-remote ' + url + ' --header "Authorization:Bearer ' + fresh + '"'],
    ] : [];
    return h('div', { class: 'pair', id: 'mcp' },
      h('div', null, '「' + m.label + '」的外部 AI 連線（MCP）'),
      h('p', null, '外部 AI 只能在這個授權的資料夾內、依授權的等級動作，每一步都記在操作紀錄；它不能自己確認刪除。網址：'),
      h('div', { class: 'mono' }, url),
      fresh ? h('div', null,
        h('p', null, '金鑰（只會顯示這一次，請現在複製）：'),
        h('div', { class: 'code key' }, fresh), copyButton('複製金鑰', fresh),
        snippets.map(([name, text]) => h('div', null, h('p', null, name + '：'), h('pre', { class: 'mono' }, text), copyButton('複製', text)))) : null,
      h('p', null, '金鑰：'),
      m.tokens.length
        ? h('ul', null, m.tokens.map((t) => h('li', null, t.label + ' · 建立 ' + when(t.createdAt) + (t.lastUsedAt ? ' · 最近使用 ' + when(t.lastUsedAt) : ' · 尚未使用') + (t.revokedAt ? ' · 已撤銷' : ' '),
          t.revokedAt ? null : h('button', { class: 'danger' + (state.armed === t.id ? ' armed' : ''), onclick: guard(() => revokeToken(t)) }, state.armed === t.id ? '確定撤銷？' : '撤銷'))))
        : h('p', { class: 'muted' }, '還沒有金鑰。'),
      h('form', { onsubmit: guard(async (e) => { e.preventDefault(); await makeToken(); }) },
        h('input', { type: 'text', id: 'mcp-label', maxlength: 60, placeholder: '金鑰名稱，例如：Claude Desktop', value: m.label2 || '', oninput: (e) => { m.label2 = e.target.value; } }),
        ' ', h('button', { type: 'submit' }, '建立金鑰')),
      h('button', { type: 'button', onclick: () => { state.mcp = null; renderSections(); } }, '關閉'));
  }
  async function openMcp(g) {
    const r = await api('GET', '/api/agent/grants/' + encodeURIComponent(g.id) + '/mcp-tokens');
    state.mcp = { grantId: g.id, label: g.label, tokens: r.tokens, fresh: null };
    renderSections();
    document.getElementById('mcp')?.scrollIntoView({ block: 'nearest' });
  }
  async function makeToken() {
    const m = state.mcp;
    const name = (m.label2 || '').trim();
    if (!name) throw new Error('請填寫金鑰名稱');
    const r = await api('POST', '/api/agent/grants/' + encodeURIComponent(m.grantId) + '/mcp-tokens', { label: name });
    m.fresh = r.token;
    m.label2 = '';
    m.tokens = (await api('GET', '/api/agent/grants/' + encodeURIComponent(m.grantId) + '/mcp-tokens')).tokens;
    await refreshAudit();
    renderSections();
  }
  async function revokeToken(t) {
    if (state.armed !== t.id) { state.armed = t.id; renderSections(); setTimeout(() => { if (state.armed === t.id) { state.armed = null; renderSections(); } }, 4000); return; }
    state.armed = null;
    await api('DELETE', '/api/agent/mcp-tokens/' + encodeURIComponent(t.id));
    state.mcp.fresh = null;
    state.mcp.tokens = (await api('GET', '/api/agent/grants/' + encodeURIComponent(state.mcp.grantId) + '/mcp-tokens')).tokens;
    await refreshAudit();
    renderSections();
    toast('已撤銷金鑰，使用它的 AI 立刻失去存取');
  }

  // ---- deletions an agent asked for: only the person here can say yes
  function pendingSection() {
    if (!state.pending.length) return null;
    return h('section', { class: 'card', id: 'pending' },
      h('h2', null, '等待你確認的刪除'),
      h('p', { class: 'muted' }, 'AI 要求刪除以下項目。只有你按「確認」才會執行（會移到垃圾桶，可還原）；不處理的話 5 分鐘後自動作廢。'),
      h('ul', null, state.pending.map((p) => h('li', null, h('strong', null, p.grantLabel), '：' + p.summary + ' ',
        h('button', { class: 'danger', onclick: guard(() => decide(p, 'confirm')) }, '確認'), ' ',
        h('button', { onclick: guard(() => decide(p, 'cancel')) }, '取消')))));
  }
  async function decide(p, what) {
    await api('POST', '/api/agent/pending/' + encodeURIComponent(p.id) + '/' + what);
    await Promise.all([refreshPending(), refreshAudit()]);
    renderSections();
    toast(what === 'confirm' ? '已移到垃圾桶' : '已取消');
  }

  function createSection() {
    const f = state.form;
    const picker = state.picker;
    return h('section', { class: 'card', id: 'create' },
      h('h2', null, '建立授權'),
      h('form', { class: 'grid', onsubmit: guard(async (e) => { e.preventDefault(); await createGrant(); }) },
        h('div', { class: 'field' }, h('label', { class: 'name', for: 'f-label' }, '名稱'),
          h('input', { type: 'text', id: 'f-label', maxlength: 60, placeholder: '例如：手機 Telegram', value: f.label, oninput: (e) => { f.label = e.target.value; } })),
        h('div', { class: 'field' }, h('div', { class: 'name' }, '權限等級'),
          h('div', { class: 'levels' }, Object.entries(LEVELS).map(([key, v]) =>
            h('label', { class: 'level' + (f.level === key ? ' selected' : '') },
              h('input', { type: 'radio', name: 'level', value: key, checked: f.level === key, onchange: () => { f.level = key; renderSections(); } }),
              h('span', null, h('strong', null, v.name), h('small', null, v.help)))))),
        h('div', { class: 'field' }, h('div', { class: 'name' }, '資料夾'),
          h('div', null, state.selected ? h('span', { class: 'mono' }, state.selected.path) : h('span', { class: 'muted' }, '尚未選擇'), ' ',
            h('button', { type: 'button', onclick: guard(openPicker) }, state.selected ? '更換…' : '選擇…')),
          picker ? pickerBox() : null),
        h('div', { class: 'field' }, h('label', { class: 'name', for: 'f-ttl' }, '有效期限'),
          h('select', { id: 'f-ttl', onchange: (e) => { f.ttl = e.target.value; } },
            [['1', '1 天'], ['7', '7 天'], ['30', '30 天'], ['90', '90 天'], ['180', '180 天（上限）']].map(([v, t]) => h('option', { value: v, selected: f.ttl === v }, t)))),
        h('div', null, h('button', { class: 'primary', type: 'submit' }, '建立授權'))));
  }

  function pickerBox() {
    const p = state.picker;
    return h('div', { class: 'picker' },
      h('div', { class: 'crumbs' }, p.stack.map((c, i) => [i ? '›' : null, h('button', { type: 'button', onclick: guard(() => goTo(i)) }, c.name)])),
      p.items.length
        ? h('ul', null, p.items.map((n) => h('li', null, h('button', { type: 'button', onclick: guard(() => enter(n)) }, '📁 ' + n.name))))
        : h('p', { class: 'empty' }, '這裡沒有子資料夾。'),
      h('button', { type: 'button', class: 'primary', onclick: () => { state.selected = { id: p.stack.at(-1).id, path: pathOf(p.stack) }; state.picker = null; renderSections(); } }, '選擇「' + p.stack.at(-1).name + '」'),
      ' ', h('button', { type: 'button', onclick: () => { state.picker = null; renderSections(); } }, '取消'));
  }
  const pathOf = (stack) => '/' + stack.slice(1).map((c) => c.name).join('/');

  function chatsSection() {
    return h('section', { class: 'card', id: 'chats' },
      h('h2', null, '已連結的聊天室'),
      h('p', { class: 'muted' }, '只有這裡列出的聊天室能使用機器人。一個授權同一時間只連結一個聊天室。'),
      state.chats.length
        ? h('div', { class: 'table-wrap' }, h('table', null, h('thead', null, h('tr', null, ['管道', '聊天室', '授權', '連結時間', ''].map((t) => h('th', null, t)))),
          h('tbody', null, state.chats.map((c) => h('tr', null,
            h('td', null, CHANNELS[c.channel] || c.channel), h('td', { class: 'mono' }, c.chatId), h('td', null, c.label), h('td', null, when(c.createdAt)),
            h('td', { class: 'actions' }, h('button', { class: 'danger', onclick: guard(() => unlink(c)) }, '解除')))))))
        : h('p', { class: 'empty' }, '還沒有聊天室連結。建立授權後，按「配對碼」，再到 Telegram 或 LINE 輸入。'));
  }

  function auditSection() {
    const label = (id) => (state.grants.find((g) => g.id === id) || {}).label || '';
    return h('section', { class: 'card', id: 'audit' },
      h('div', { class: 'banner' }, h('h2', null, '操作紀錄'), h('button', { onclick: guard(async () => { await refreshAudit(); renderSections(); toast('已更新'); }) }, '重新整理')),
      h('p', { class: 'muted' }, '機器人每一次動作（含被拒絕的）。只記名稱與結果，不記檔案內容。最近 100 筆。'),
      state.audit.length
        ? h('div', { class: 'table-wrap' }, h('table', null, h('thead', null, h('tr', null, ['時間', '授權', '動作', '說明', '結果'].map((t) => h('th', null, t)))),
          h('tbody', null, state.audit.map((e) => h('tr', null, h('td', null, when(e.at)), h('td', null, label(e.grantId)), h('td', null, ACTIONS[e.action] || e.action), h('td', { class: 'mono' }, e.detail || ''), h('td', null, outcome(e.outcome)))))))
        : h('p', { class: 'empty' }, '還沒有紀錄。'));
  }

  // ------------------------------------------------------------------ actions
  async function createGrant() {
    if (!state.form.label.trim()) throw new Error('請填寫名稱');
    if (!state.selected) throw new Error('請選擇資料夾');
    await api('POST', '/api/agent/grants', { label: state.form.label.trim(), level: state.form.level, nodeId: state.selected.id, ttlDays: Number(state.form.ttl) });
    state.form.label = '';
    state.selected = null;
    await Promise.all([refreshGrants(), refreshAudit()]);
    renderSections();
    toast('已建立授權。按「配對碼」把聊天室連起來。');
  }
  async function revoke(g) {
    if (state.armed !== g.id) { // two taps: the first only arms the button
      state.armed = g.id; renderSections();
      setTimeout(() => { if (state.armed === g.id) { state.armed = null; renderSections(); } }, 4000);
      return;
    }
    state.armed = null;
    await api('DELETE', '/api/agent/grants/' + encodeURIComponent(g.id));
    if (state.pairing && state.pairing.grantId === g.id) state.pairing = null;
    await Promise.all([refreshGrants(), refreshChats(), refreshAudit()]);
    renderSections();
    toast('已撤銷「' + g.label + '」');
  }
  async function makePairing(g) {
    const r = await api('POST', '/api/agent/grants/' + encodeURIComponent(g.id) + '/pairing');
    state.pairing = { grantId: g.id, label: g.label, code: r.code, expiresAt: r.expiresAt };
    renderSections();
    document.getElementById('pair')?.scrollIntoView({ block: 'nearest' });
  }
  async function unlink(c) {
    await api('DELETE', '/api/agent/chats/' + encodeURIComponent(c.channel) + '/' + encodeURIComponent(c.chatId));
    await Promise.all([refreshChats(), refreshAudit()]);
    renderSections();
    toast('已解除連結');
  }
  async function openPicker() {
    state.picker = { stack: [{ id: state.me.rootId, name: '我的檔案' }], items: [] };
    await loadPicker();
  }
  async function loadPicker() {
    const r = await api('GET', '/api/nodes/' + encodeURIComponent(state.picker.stack.at(-1).id) + '/children');
    state.picker.items = r.children.filter((n) => n.type === 'folder');
    renderSections();
  }
  async function enter(n) { state.picker.stack.push({ id: n.id, name: n.name }); await loadPicker(); }
  async function goTo(i) { state.picker.stack = state.picker.stack.slice(0, i + 1); await loadPicker(); }

  // ------------------------------------------------------------------ rendering
  function header() {
    return h('header', { class: 'top' }, h('h1', null, 'AI 助理管理'), h('a', { href: '/' }, '← 回到檔案'));
  }
  function renderSections() {
    const keep = document.activeElement && document.activeElement.id; // keep typing where it was
    const main = h('main', null, header(), statusSection(), pendingSection(), grantsSection(), createSection(), chatsSection(), auditSection());
    root.replaceChildren(main);
    if (keep) document.getElementById(keep)?.focus();
  }
  function render() {
    if (!token) {
      root.replaceChildren(h('main', null, header(),
        h('section', { class: 'card' }, h('h2', null, '請先登入'), h('p', null, '這個頁面使用主網站的登入狀態。請先到主網站登入，再回到這裡。'), h('p', null, h('a', { href: '/' }, '前往登入')))));
      return;
    }
    renderSections();
  }

  async function start() {
    if (!token) return render();
    try {
      await loadAll();
    } catch (e) {
      if (!token) return; // api() already showed the sign-in notice
      root.replaceChildren(h('main', null, header(), h('section', { class: 'card' }, h('h2', null, '載入失敗'), h('p', null, e.message))));
      return;
    }
    render();
    setInterval(async () => { // the pairing countdown, and new log lines / newly linked chats
      if (document.hidden || !token) return;
      const left = document.getElementById('pair-left');
      if (state.pairing && left) {
        const s = Math.max(0, Math.round((state.pairing.expiresAt - Date.now()) / 1000));
        left.textContent = s > 0 ? '剩 ' + Math.floor(s / 60) + ' 分 ' + (s % 60) + ' 秒。' : '已過期，請重新產生。';
      }
    }, 1000);
    setInterval(async () => { // a deletion an outside AI asked for should not wait long to be seen
      if (document.hidden || !token || state.picker || state.mcp) return;
      try { const before = state.pending.length; await refreshPending(); if (state.pending.length !== before && (!document.activeElement || document.activeElement === document.body)) renderSections(); } catch { /* next time */ }
    }, 8000);
    setInterval(async () => {
      if (document.hidden || !token || state.picker) return;
      try { await Promise.all([refreshChats(), refreshAudit()]); if (!document.activeElement || document.activeElement === document.body) renderSections(); } catch { /* next time */ }
    }, 30000);
  }
  start();
})();
