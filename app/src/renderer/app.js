// PGet 介面主程式（不用框架，直接操作 DOM）
import { hydrateIcons, iconSpan } from './icons.js';

const api = window.pget;
const $ = (sel) => document.querySelector(sel);

const state = {
  dict: {},
  locale: 'zh-TW',
  settings: {},
  engines: { aria2: { found: false }, ytdlp: { found: false }, ffmpeg: { found: false } },
  tasks: [],
  speed: 0,
  filter: 'all',
  version: '',
  platform: '',
  homepage: 'https://pget.pg72.tw',
  extensions: {},
  serverPort: 0,
  update: null,
  afterAll: 'none',
  view: 'tasks',
  stats: null,
};

// ---------- i18n ----------

function t(key, vars) {
  let s = state.dict[key] ?? key;
  if (vars) s = s.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
  return s;
}

function applyI18n() {
  document.documentElement.lang = state.locale;
  for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n);
  for (const el of document.querySelectorAll('[data-i18n-placeholder]')) el.placeholder = t(el.dataset.i18nPlaceholder);
  for (const el of document.querySelectorAll('[data-i18n-title]')) el.title = t(el.dataset.i18nTitle);
  fillQualitySelect($('#setQuality'), null, state.settings.videoQuality);
  renderTasks(true);
  renderSettings();
  renderEngines();
  renderUpdate();
  renderStats();
}

// ---------- 格式化 ----------

function fmtBytes(n) {
  if (!n || n < 0) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  const v = n / 1024 ** i;
  return `${v.toFixed(i === 0 ? 0 : v < 10 ? 2 : 1)} ${u[i]}`;
}
const fmtSpeed = (n) => `${fmtBytes(n)}/s`;
function fmtEta(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return '—';
  sec = Math.round(sec);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const pad = (x) => String(x).padStart(2, '0');
  if (h > 99) return '∞';
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}
// 人看得懂的時間長度，例如「3 小時 12 分」
function fmtDuration(ms) {
  const sec = Math.max(0, Math.round((ms || 0) / 1000));
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (d) return t('dur.dh', { d, h });
  if (h) return t('dur.hm', { h, m });
  if (m) return t('dur.ms', { m, s });
  return t('dur.s', { s });
}
function fmtDate(ms) {
  if (!ms) return t('settings.never');
  return new Date(ms).toLocaleString(state.locale);
}

// ---------- 主題 ----------

const mq = window.matchMedia('(prefers-color-scheme: dark)');
function applyTheme() {
  const pref = state.settings.theme || 'system';
  const dark = pref === 'dark' || (pref === 'system' && mq.matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
}
mq.addEventListener('change', applyTheme);

// ---------- 提示 ----------

function toast(msg, isError = false) {
  const el = document.createElement('div');
  el.className = `toast${isError ? ' error' : ''}`;
  el.textContent = msg;
  $('#toasts').appendChild(el);
  setTimeout(() => el.remove(), isError ? 6000 : 3000);
}

// ---------- 任務清單 ----------

const FILTERS = {
  all: () => true,
  downloading: (x) => ['active', 'queued', 'paused'].includes(x.status),
  completed: (x) => x.status === 'completed',
  failed: (x) => x.status === 'error',
};
const KIND_ICON = { http: 'link', video: 'video', torrent: 'magnet', 'torrent-file': 'file', magnet: 'magnet' };
const rows = new Map(); // id → { el, refs }
const RANK = { active: 0, queued: 1, paused: 2, error: 3, completed: 4 };
const DRAG_TYPE = 'application/x-pget-task';
let dragId = null;

// 排隊中的任務（依順序）
const queuedTasks = () => state.tasks.filter((x) => x.status === 'queued').sort((a, b) => (a.order ?? a.createdAt) - (b.order ?? b.createdAt));

function setupRowDrag(el, id) {
  el.addEventListener('dragstart', (e) => {
    dragId = id;
    e.dataTransfer.setData(DRAG_TYPE, id);
    e.dataTransfer.effectAllowed = 'move';
    el.classList.add('dragging');
  });
  el.addEventListener('dragend', () => {
    dragId = null;
    el.classList.remove('dragging');
  });
  const after = (e) => e.clientY > el.getBoundingClientRect().top + el.offsetHeight / 2;
  el.addEventListener('dragover', (e) => {
    if (!dragId || dragId === id || el.dataset.status !== 'queued') return;
    e.preventDefault();
    e.stopPropagation();
    const below = after(e);
    el.classList.toggle('drop-after', below);
    el.classList.toggle('drop-before', !below);
  });
  el.addEventListener('dragleave', () => el.classList.remove('drop-before', 'drop-after'));
  el.addEventListener('drop', (e) => {
    if (!dragId || el.dataset.status !== 'queued') return;
    e.preventDefault();
    e.stopPropagation();
    el.classList.remove('drop-before', 'drop-after');
    let before = id;
    if (after(e)) {
      const list = queuedTasks().filter((x) => x.id !== dragId);
      before = list[list.findIndex((x) => x.id === id) + 1]?.id || '';
    }
    api.tasks.reorder(dragId, before);
    dragId = null;
  });
}

function makeRow(task) {
  const el = document.createElement('div');
  el.className = 'task';
  el.setAttribute('role', 'listitem');
  const iconBox = document.createElement('div');
  iconBox.className = 'task-icon';
  const body = document.createElement('div');
  body.className = 'task-body';
  const name = document.createElement('div');
  name.className = 'task-name';
  const bar = document.createElement('div');
  bar.className = 'progress';
  const fill = document.createElement('div');
  bar.appendChild(fill);
  const meta = document.createElement('div');
  meta.className = 'task-meta';
  body.append(name, bar, meta);
  const actions = document.createElement('div');
  actions.className = 'task-actions';
  el.append(iconBox, body, actions);
  const refs = { iconBox, name, bar, fill, meta, actions, kind: null, actionsKey: '' };
  setupRowDrag(el, task.id);
  rows.set(task.id, { el, refs });
  return rows.get(task.id);
}

function actionButton(iconName, titleKey, onClick) {
  const b = document.createElement('button');
  b.className = 'icon-btn';
  b.title = t(titleKey);
  b.setAttribute('aria-label', t(titleKey));
  b.appendChild(iconSpan(iconName));
  b.addEventListener('click', onClick);
  return b;
}

function span(text, cls) {
  const s = document.createElement('span');
  if (cls) s.className = cls;
  s.textContent = text;
  return s;
}

function updateRow(row, task, force) {
  const { el, refs } = row;
  el.dataset.status = task.status;
  el.draggable = task.status === 'queued';
  if (refs.kind !== task.kind || force) {
    refs.kind = task.kind;
    refs.iconBox.replaceChildren(iconSpan(KIND_ICON[task.kind] || 'link'));
  }
  if (refs.name.textContent !== task.name) {
    refs.name.textContent = task.name;
    refs.name.title = task.url || task.name;
  }

  const pct = task.totalLength > 0 ? Math.min(100, (task.completedLength / task.totalLength) * 100) : (task.status === 'completed' ? 100 : 0);
  refs.fill.style.width = `${pct.toFixed(1)}%`;
  refs.bar.classList.toggle('indeterminate', task.status === 'active' && !task.totalLength);

  // 資訊列
  const parts = [span(t(`status.${task.status}`), `badge ${task.status}`)];
  if (task.totalLength > 0) {
    parts.push(span(task.status === 'completed' ? fmtBytes(task.totalLength)
      : t('task.progress', { done: fmtBytes(task.completedLength), total: fmtBytes(task.totalLength), pct: pct.toFixed(1) })));
  } else if (task.completedLength > 0) {
    parts.push(span(fmtBytes(task.completedLength)));
  } else if (task.status !== 'completed') {
    parts.push(span(t('task.unknownSize')));
  }
  if (task.status === 'active') {
    parts.push(span(`↓ ${fmtSpeed(task.downloadSpeed)}`));
    const eta = task.downloadSpeed > 0 && task.totalLength ? (task.totalLength - task.completedLength) / task.downloadSpeed : NaN;
    parts.push(span(t('task.eta', { eta: fmtEta(eta) })));
    parts.push(span(t('task.connections', { n: task.connectionsNow || 0, max: task.connections })));
  }
  if (task.fallbackNote && task.status !== 'completed') parts.push(span(t('task.fallback', { n: task.fallbackNote }), 'note'));
  if (task.moving) parts.push(span(t('task.moving'), 'note'));
  else if (task.moveError) {
    const e = span(t('task.moveError', { msg: task.moveError }), 'err');
    e.title = task.moveError;
    parts.push(e);
  } else if (task.status === 'completed' && task.dest === null) parts.push(span(t('task.awaitingDest'), 'note'));
  if (task.status === 'error' && task.error) {
    const e = span(task.error, 'err');
    e.title = task.error;
    parts.push(e);
  }
  refs.meta.replaceChildren(...parts);

  // 動作按鈕（狀態變了才重建，避免滑鼠移上去時閃爍）
  const movable = 'dest' in task && !task.moving;
  const key = `${task.status}|${movable}|${force ? Math.random() : ''}`;
  if (refs.actionsKey !== key) {
    refs.actionsKey = key;
    const btns = [];
    const id = task.id;
    if (task.status === 'queued') btns.push(actionButton('bolt', 'action.startNow', () => api.tasks.startNow(id)));
    if (task.status === 'active' || task.status === 'queued') btns.push(actionButton('pause', 'action.pause', () => api.tasks.pause(id)));
    if (task.status === 'paused') btns.push(actionButton('play', 'action.resume', () => api.tasks.resume(id)));
    if (task.status === 'error') btns.push(actionButton('retry', 'action.retry', () => api.tasks.retry(id)));
    if (task.kind === 'http' && task.status !== 'completed') btns.push(actionButton('link', 'action.updateUrl', () => askUrl(task)));
    if (movable) btns.push(actionButton('move', 'action.moveTo', () => api.tasks.moveTo(id)));
    else if (task.status === 'completed') btns.push(actionButton('open', 'action.openFile', () => openResult(api.tasks.openFile(id))));
    btns.push(actionButton('folder', 'action.openFolder', () => openResult(api.tasks.openFolder(id))));
    btns.push(actionButton('trash', 'action.remove', () => askRemove(task)));
    refs.actions.replaceChildren(...btns);
  }
}

async function openResult(p) {
  const r = await p;
  if (r && !r.ok) toast(r.error || t('error.fileMissing'), true);
}

function renderTasks(force = false) {
  const list = $('#taskList');
  const visible = state.tasks.filter(FILTERS[state.filter]).sort((a, b) => (RANK[a.status] ?? 9) - (RANK[b.status] ?? 9)
    || (a.status === 'queued' ? (a.order ?? a.createdAt) - (b.order ?? b.createdAt) : b.createdAt - a.createdAt));
  const keep = new Set(visible.map((x) => x.id));
  for (const [id, row] of rows) {
    if (!keep.has(id)) {
      row.el.remove();
      rows.delete(id);
    }
  }
  let prev = null;
  for (const task of visible) {
    const row = rows.get(task.id) || makeRow(task);
    updateRow(row, task, force);
    const want = prev ? prev.nextSibling : list.firstChild;
    if (want !== row.el) list.insertBefore(row.el, want);
    prev = row.el;
  }
  $('#emptyState').classList.toggle('hidden', visible.length > 0);
  list.classList.toggle('hidden', visible.length === 0);

  for (const [k, fn] of Object.entries(FILTERS)) {
    const n = state.tasks.filter(fn).length;
    const c = document.querySelector(`[data-count="${k}"]`);
    if (c) c.textContent = n ? String(n) : '';
  }
  $('#totalSpeed').textContent = fmtSpeed(state.speed);
}

// ---------- 引擎狀態 ----------

function renderEngines() {
  const e = state.engines;
  const missing = [];
  if (!e.aria2?.found) missing.push(t('engine.missingAria2'));
  if (!e.ytdlp?.found) missing.push(t('engine.missingYtdlp'));
  const banner = $('#engineBanner');
  if (missing.length || e.aria2Error) {
    banner.classList.remove('hidden');
    const lines = [...missing];
    if (e.aria2Error) lines.push(t('engine.aria2Error', { msg: e.aria2Error }));
    $('#engineBannerText').textContent = lines.join(' ');
  } else banner.classList.add('hidden');

  const ul = $('#engineList');
  ul.replaceChildren();
  const items = [
    ['aria2c', e.aria2, e.aria2?.found ? t('engine.maxConn', { n: e.aria2.maxConnections }) : ''],
    ['yt-dlp', e.ytdlp, ''],
    ['ffmpeg', e.ffmpeg, e.ffmpeg?.found ? '' : t('engine.ffmpegOptional')],
  ];
  for (const [name, info, extra] of items) {
    const li = document.createElement('li');
    const dot = document.createElement('span');
    dot.className = `dot${info?.found ? ' ok' : ''}`;
    const grow = document.createElement('div');
    grow.className = 'grow';
    const title = document.createElement('div');
    title.textContent = `${name} — ${info?.found ? t(info.source === 'system' ? 'engine.system' : 'engine.bundled') : t('engine.notFound')}`;
    grow.appendChild(title);
    if (info?.path) {
      const p = document.createElement('div');
      p.className = 'path';
      p.textContent = info.path;
      p.title = info.path;
      grow.appendChild(p);
    }
    if (extra) grow.appendChild(span(extra, 'hint'));
    li.append(dot, grow);
    ul.appendChild(li);
  }
  const max = e.maxConnections || 128;
  $('#setConn').max = String(max);
  $('#addConn').max = String(max);
  $('#connHint').textContent = e.aria2?.found && max < 128 ? t('settings.stockAria2Note', { n: max }) : t('settings.connectionsHint');
}

// ---------- 更新 ----------

function updateText(u) {
  if (u.stage === 'ready') return t('update.ready', { version: u.latest });
  if (u.stage === 'downloading') return t('update.downloading', { version: u.latest, pct: u.percent || 0 });
  return t('update.available', { version: u.latest });
}

function renderUpdate() {
  const u = state.update;
  // 下載好的更新一定顯示（就算之前按掉了下載中的提示）
  const dismissed = u && u.stage !== 'ready' && sessionStorage.getItem(`dismiss-${u.latest}`);
  const show = Boolean(u && u.available && !dismissed);
  $('#updateBanner').classList.toggle('hidden', !show);
  if (!show) return;
  $('#updateText').textContent = updateText(u);
  $('#updateRestart').classList.toggle('hidden', u.stage !== 'ready');
  // 自動更新不需要去 GitHub 下載；手動模式（免安裝版、.deb 等）才顯示「前往下載」
  $('#updateView').classList.toggle('hidden', u.mode === 'auto');
}

// ---------- 統計 ----------

const KINDS = ['http', 'video', 'torrent', 'magnet'];

async function loadStats() {
  try {
    state.stats = await api.stats.get();
  } catch (err) {
    console.error(err);
  }
  renderStats();
}

function shortDay(date) {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(state.locale, { month: 'numeric', day: 'numeric' });
}

function hbar(label, value, frac, title) {
  const li = document.createElement('li');
  const name = span(label, 'hb-label');
  name.title = title || label;
  const track = document.createElement('div');
  track.className = 'hb-track';
  const fill = document.createElement('div');
  fill.className = 'hb-fill';
  fill.style.width = `${Math.max(frac > 0 ? 2 : 0, Math.min(100, frac * 100)).toFixed(1)}%`;
  track.appendChild(fill);
  li.append(name, track, span(value, 'hb-value'));
  return li;
}

function renderDaily(daily) {
  const chart = $('#stDaily');
  const tip = $('#stTip');
  tip.classList.add('hidden');
  const max = Math.max(0, ...daily.map((d) => d.bytes));
  const total = daily.reduce((a, d) => a + d.bytes, 0);
  chart.setAttribute('aria-label', t('stats.dailyAria', { size: fmtBytes(total), n: daily.reduce((a, d) => a + d.count, 0) }));
  const maxLabel = document.createElement('div');
  maxLabel.className = 'chart-max';
  maxLabel.textContent = max ? fmtBytes(max) : '';
  chart.replaceChildren(maxLabel);
  daily.forEach((d, i) => {
    const col = document.createElement('div');
    col.className = 'bar-col';
    const bar = document.createElement('div');
    bar.className = 'bar';
    bar.style.height = d.bytes > 0 && max > 0 ? `max(3px, ${((d.bytes / max) * 100).toFixed(2)}%)` : '0';
    col.appendChild(bar);
    col.addEventListener('mouseenter', () => {
      tip.textContent = `${shortDay(d.date)} · ${fmtBytes(d.bytes)} · ${t('stats.filesN', { n: d.count })}`;
      tip.classList.remove('hidden');
      const cr = chart.getBoundingClientRect();
      const pr = chart.parentElement.getBoundingClientRect();
      const x = cr.left - pr.left + ((i + 0.5) / daily.length) * cr.width;
      const half = tip.offsetWidth / 2 + 8;
      tip.style.left = `${Math.min(pr.width - half, Math.max(half, x))}px`;
      tip.style.top = `${cr.top - pr.top - 6}px`;
      col.classList.add('hover');
    });
    col.addEventListener('mouseleave', () => {
      tip.classList.add('hidden');
      col.classList.remove('hover');
    });
    chart.appendChild(col);
  });
  const picks = [0, Math.floor((daily.length - 1) / 2), daily.length - 1];
  $('#stDailyAxis').replaceChildren(...picks.map((i, k) => span(k === 2 ? t('stats.today') : shortDay(daily[i].date))));
}

function renderStats() {
  const st = state.stats;
  if (!st) return;
  const empty = !st.count;
  $('#statsBody').classList.toggle('hidden', empty);
  $('#statsEmpty').classList.toggle('hidden', !empty);
  $('#btnClearStats').disabled = empty;
  if (empty) return;
  $('#stFiles').textContent = st.count.toLocaleString(state.locale);
  $('#stSince').textContent = st.since ? t('stats.since', { date: new Date(st.since).toLocaleDateString(state.locale) }) : '';
  $('#stSize').textContent = fmtBytes(st.bytes);
  $('#stTime').textContent = t('stats.spent', { time: fmtDuration(st.ms) });
  $('#stSaved').textContent = st.savedCount ? fmtDuration(st.saved) : '—';
  $('#stSavedSub').textContent = st.savedCount ? t('stats.savedSub', { n: st.savedCount }) : t('stats.savedNone');
  $('#stSpeed').textContent = st.avgSpeed > 0 ? fmtSpeed(st.avgSpeed) : '—';

  renderDaily(st.daily);

  $('#stKinds').replaceChildren(...KINDS.map((k) => {
    const v = st.byKind[k] || { count: 0, bytes: 0 };
    return hbar(t(`stats.kind.${k}`), `${t('stats.filesN', { n: v.count })} · ${fmtBytes(v.bytes)}`, st.count ? v.count / st.count : 0);
  }));

  const sites = $('#stSites');
  if (!st.topDomains.length) {
    const li = document.createElement('li');
    li.className = 'empty-row';
    li.appendChild(span(t('stats.noSites'), 'muted'));
    sites.replaceChildren(li);
  } else {
    const top = st.topDomains[0].count;
    sites.replaceChildren(...st.topDomains.map((d) => hbar(d.domain, `${t('stats.filesN', { n: d.count })} · ${fmtBytes(d.bytes)}`, d.count / top)));
  }
}

function setupStats() {
  $('#btnClearStats').addEventListener('click', () => $('#clearStatsDialog').showModal());
  $('#clearStatsCancel').addEventListener('click', () => $('#clearStatsDialog').close());
  $('#clearStatsDialog').querySelector('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('#clearStatsDialog').close();
    state.stats = await api.stats.clear();
    renderStats();
  });
}

function renderPairHint() {
  const show = !state.settings.pairedClients?.length && !localStorage.getItem('dismiss-pair');
  $('#pairBanner').classList.toggle('hidden', !show);
}

// ---------- 設定頁 ----------

function renderSettings() {
  const s = state.settings;
  if (!s || !('connections' in s)) return;
  $('#setDir').value = s.downloadDir;
  $('#setDir').title = s.downloadDir;
  $('#setAsk').checked = s.askLocation;
  $('#tempDirRow').classList.toggle('hidden', !s.askLocation);
  $('#setTempDir').value = s.tempDir || t('settings.tempDirDefault');
  $('#setTempDir').title = $('#setTempDir').value;
  $('#setCategorize').checked = s.categorize;
  $('#setSubs').checked = s.videoSubs;
  $('#setSchedOn').checked = s.scheduleOn;
  $('#schedRow').classList.toggle('hidden', !s.scheduleOn);
  $('#setSchedStart').value = s.scheduleStart;
  $('#setSchedEnd').value = s.scheduleEnd;
  $('#setAltOn').checked = s.altSpeedOn;
  $('#altRow').classList.toggle('hidden', !s.altSpeedOn);
  $('#altLimitRow').classList.toggle('hidden', !s.altSpeedOn);
  $('#setAltStart').value = s.altSpeedStart;
  $('#setAltEnd').value = s.altSpeedEnd;
  $('#setAltLimit').value = String(s.altSpeedLimit);
  $('#setConn').value = String(s.connections);
  $('#setConnOut').textContent = String(Math.min(s.connections, state.engines.maxConnections || 128));
  $('#setConcurrent').value = String(s.maxConcurrent);
  $('#setSpeed').value = String(s.speedLimit);
  $('#setQuality').value = s.videoQuality;
  $('#setLang').value = s.language;
  $('#setLogin').checked = s.startAtLogin;
  $('#setTray').checked = s.minimizeToTray;
  $('#setNotify').checked = s.notifyOnComplete;
  $('#setFocus').checked = s.focusOnAdd;
  $('#setUpdates').checked = s.checkUpdates;
  $('#hideDockRow').classList.toggle('hidden', state.platform !== 'darwin');
  $('#setHideDock').checked = Boolean(s.hideDock);
  for (const b of document.querySelectorAll('#setTheme button')) b.classList.toggle('on', b.dataset.value === s.theme);
  $('#loginHint').classList.toggle('hidden', state.platform !== 'linux');
  $('#setLogin').disabled = state.platform === 'linux';
  $('#aboutVersion').textContent = `v${state.version}`;
  $('#serverInfo').textContent = state.serverPort ? t('settings.serverPort', { port: state.serverPort }) : t('settings.serverOff');

  renderPairHint();
  const ul = $('#clientList');
  ul.replaceChildren();
  if (!s.pairedClients?.length) {
    const li = document.createElement('li');
    li.appendChild(span(t('settings.noPaired'), 'muted'));
    ul.appendChild(li);
  }
  for (const c of s.pairedClients || []) {
    const li = document.createElement('li');
    const grow = document.createElement('div');
    grow.className = 'grow';
    const name = document.createElement('div');
    name.className = 'name';
    name.textContent = c.client;
    grow.append(name, span(t('settings.pairedMeta', { created: fmtDate(c.createdAt), used: fmtDate(c.lastUsed) }), 'hint'));
    const btn = document.createElement('button');
    btn.className = 'btn small';
    btn.textContent = t('settings.revoke');
    btn.addEventListener('click', async () => {
      state.settings = await api.revokeClient(c.id);
      renderSettings();
    });
    li.append(grow, btn);
    ul.appendChild(li);
  }
}

async function saveSetting(patch) {
  state.settings = await api.setSettings(patch);
  applyTheme();
  renderSettings();
}

function fillQualitySelect(sel, probed, value) {
  const opts = [['best', t('add.qualityBest')]];
  if (probed?.qualities?.length) {
    for (const q of probed.qualities) {
      opts.push([String(q.height), `${q.height}p${q.fps > 30 ? q.fps : ''}${q.size ? ` · ~${fmtBytes(q.size)}` : ''}`]);
    }
  } else {
    for (const h of [2160, 1440, 1080, 720, 480, 360]) opts.push([String(h), t('add.qualityUpTo', { h })]);
  }
  opts.push(['audio', t('add.qualityAudio')]);
  const cur = value ?? sel.value;
  sel.replaceChildren(...opts.map(([v, label]) => {
    const o = document.createElement('option');
    o.value = v;
    o.textContent = label;
    return o;
  }));
  sel.value = opts.some(([v]) => v === cur) ? cur : 'best';
}

function setupSettings() {
  $('#setDirBrowse').addEventListener('click', async (e) => {
    e.preventDefault();
    const dir = await api.pickFolder(state.settings.downloadDir);
    if (dir) saveSetting({ downloadDir: dir });
  });
  $('#setAsk').addEventListener('change', (e) => saveSetting({ askLocation: e.target.checked }));
  $('#setTempDirBrowse').addEventListener('click', async (e) => {
    e.preventDefault();
    const dir = await api.pickFolder(state.settings.tempDir || state.settings.downloadDir);
    if (dir) saveSetting({ tempDir: dir });
  });
  $('#setCategorize').addEventListener('change', (e) => saveSetting({ categorize: e.target.checked }));
  $('#setSubs').addEventListener('change', (e) => saveSetting({ videoSubs: e.target.checked }));
  $('#setSchedOn').addEventListener('change', (e) => saveSetting({ scheduleOn: e.target.checked }));
  $('#setAltOn').addEventListener('change', (e) => saveSetting({ altSpeedOn: e.target.checked }));
  for (const [sel, key] of [['#setSchedStart', 'scheduleStart'], ['#setSchedEnd', 'scheduleEnd'], ['#setAltStart', 'altSpeedStart'], ['#setAltEnd', 'altSpeedEnd']]) {
    $(sel).addEventListener('change', (e) => e.target.value && saveSetting({ [key]: e.target.value }));
  }
  $('#setAltLimit').addEventListener('change', (e) => saveSetting({ altSpeedLimit: Number(e.target.value) }));
  const conn = $('#setConn');
  conn.addEventListener('input', () => { $('#setConnOut').textContent = conn.value; });
  conn.addEventListener('change', () => saveSetting({ connections: Number(conn.value) }));
  $('#setConcurrent').addEventListener('change', (e) => saveSetting({ maxConcurrent: Number(e.target.value) }));
  $('#setSpeed').addEventListener('change', (e) => saveSetting({ speedLimit: Number(e.target.value) }));
  $('#setQuality').addEventListener('change', (e) => saveSetting({ videoQuality: e.target.value }));
  $('#setLang').addEventListener('change', (e) => saveSetting({ language: e.target.value }));
  $('#setLogin').addEventListener('change', (e) => saveSetting({ startAtLogin: e.target.checked }));
  $('#setTray').addEventListener('change', (e) => saveSetting({ minimizeToTray: e.target.checked }));
  $('#setNotify').addEventListener('change', (e) => saveSetting({ notifyOnComplete: e.target.checked }));
  $('#setFocus').addEventListener('change', (e) => saveSetting({ focusOnAdd: e.target.checked }));
  $('#setUpdates').addEventListener('change', (e) => saveSetting({ checkUpdates: e.target.checked }));
  $('#setHideDock').addEventListener('change', (e) => saveSetting({ hideDock: e.target.checked }));
  for (const b of document.querySelectorAll('#setTheme button')) {
    b.addEventListener('click', () => saveSetting({ theme: b.dataset.value }));
  }
  $('#btnCheckNow').addEventListener('click', async () => {
    const out = $('#updateStatus');
    out.textContent = t('settings.checking');
    const r = await api.checkUpdate();
    if (!r || r.error) out.textContent = t('settings.updateError', { msg: r?.error || '' });
    else if (r.available) {
      out.textContent = updateText(r);
      state.update = r;
      sessionStorage.removeItem(`dismiss-${r.latest}`);
      renderUpdate();
    } else out.textContent = t('settings.upToDate', { version: state.version });
  });
  $('#linkHome').addEventListener('click', () => api.openExternal(state.homepage));
  $('#linkRepo').addEventListener('click', () => api.openExternal('https://github.com/PGpenguin72/pget'));
}

// ---------- 導覽 ----------

function showView(name) {
  state.view = name;
  $('#viewTasks').classList.toggle('hidden', name !== 'tasks');
  $('#viewSettings').classList.toggle('hidden', name !== 'settings');
  $('#viewStats').classList.toggle('hidden', name !== 'stats');
  $('#openSettings').classList.toggle('active', name === 'settings');
  $('#openStats').classList.toggle('active', name === 'stats');
  if (name === 'stats') loadStats();
  for (const b of document.querySelectorAll('#nav .nav-item')) {
    b.classList.toggle('active', name === 'tasks' && b.dataset.filter === state.filter);
  }
}

function setupNav() {
  for (const b of document.querySelectorAll('#nav .nav-item')) {
    b.addEventListener('click', () => {
      state.filter = b.dataset.filter;
      showView('tasks');
      renderTasks();
    });
  }
  $('#openSettings').addEventListener('click', () => showView('settings'));
  $('#openStats').addEventListener('click', () => showView('stats'));
  $('#btnBack').addEventListener('click', () => showView('tasks'));
  $('#btnPauseAll').addEventListener('click', () => api.tasks.pauseAll());
  $('#btnResumeAll').addEventListener('click', () => api.tasks.resumeAll());
  $('#btnClear').addEventListener('click', () => api.tasks.clearCompleted());
  $('#afterAll').value = state.afterAll;
  $('#afterAll').addEventListener('change', async (e) => { state.afterAll = await api.setAfterAll(e.target.value); });
  $('#updateView').addEventListener('click', () => state.update?.url && api.openExternal(state.update.url));
  for (const b of document.querySelectorAll('[data-store]')) {
    b.addEventListener('click', () => api.openExternal(state.extensions[b.dataset.store]));
  }
  $('#pairClose').addEventListener('click', () => {
    localStorage.setItem('dismiss-pair', '1');
    renderPairHint();
  });
  $('#updateRestart').addEventListener('click', async () => {
    $('#updateRestart').disabled = true;
    const ok = await api.installUpdate().catch(() => false);
    if (!ok) $('#updateRestart').disabled = false;
  });
  $('#updateClose').addEventListener('click', () => {
    if (state.update) sessionStorage.setItem(`dismiss-${state.update.latest}`, '1');
    renderUpdate();
  });
}

// ---------- 新增下載 ----------

const add = { torrents: [], probed: null, probeUrl: '', dirTouched: false };
const VIDEO_RE = /^(https?:\/\/)?([\w-]+\.)*(youtube\.com|youtu\.be|bilibili\.com|b23\.tv|vimeo\.com|dailymotion\.com|twitch\.tv|twitter\.com|x\.com|tiktok\.com|instagram\.com|facebook\.com|fb\.watch|nicovideo\.jp|nico\.ms|soundcloud\.com|reddit\.com|streamable\.com|bandcamp\.com|rumble\.com)\//i;

function parseUrls(text) {
  return text.split(/[\r\n]+|\s(?=(?:https?|ftp|magnet):)/i).map((s) => s.trim()).filter(Boolean);
}

// 批次網址：img[001-120].jpg、part[a-f].rar 展開成多個（最多 500 個）
const BATCH_MAX = 500;
const BATCH_RE = /\[(\d+)-(\d+)\]|\[([a-z])-([a-z])\]/i;
function expandBatch(url, out = []) {
  const m = /^magnet:/i.test(url) ? null : url.match(BATCH_RE);
  if (!m) {
    out.push(url);
    return out;
  }
  const head = url.slice(0, m.index);
  const tail = url.slice(m.index + m[0].length);
  if (m[1] !== undefined) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    const width = m[1].length === m[2].length && m[1].startsWith('0') ? m[1].length : 0;
    for (let i = a; (a <= b ? i <= b : i >= b) && out.length < BATCH_MAX; i += a <= b ? 1 : -1) {
      expandBatch(head + String(i).padStart(width, '0') + tail, out);
    }
  } else {
    const [a, b] = [m[3].charCodeAt(0), m[4].charCodeAt(0)];
    for (let i = a; (a <= b ? i <= b : i >= b) && out.length < BATCH_MAX; i += a <= b ? 1 : -1) {
      expandBatch(head + String.fromCharCode(i) + tail, out);
    }
  }
  return out;
}
const expandAll = (urls) => urls.flatMap((u) => expandBatch(u)).slice(0, BATCH_MAX);

function renderTorrentChips() {
  const box = $('#addTorrents');
  box.replaceChildren(...add.torrents.map((p, i) => {
    const c = document.createElement('span');
    c.className = 'chip';
    c.title = p;
    const name = document.createElement('span');
    name.textContent = p.split(/[\\/]/).pop();
    const x = document.createElement('button');
    x.type = 'button';
    x.appendChild(iconSpan('x'));
    x.addEventListener('click', () => { add.torrents.splice(i, 1); renderTorrentChips(); });
    c.append(iconSpan('file'), name, x);
    return c;
  }));
}

function refreshVideoBox() {
  const urls = parseUrls($('#addUrls').value);
  const vids = urls.filter((u) => VIDEO_RE.test(u));
  $('#videoBox').classList.toggle('hidden', vids.length === 0);
  if (vids[0] !== add.probeUrl) {
    add.probed = null;
    add.probeUrl = vids[0] || '';
    $('#videoTitle').textContent = vids.length > 1 ? t('add.videoMany', { n: vids.length }) : t('add.videoDetected');
    fillQualitySelect($('#addQuality'), null, state.settings.videoQuality);
    $('#playlistRow').classList.add('hidden');
    $('#addPlaylist').checked = false;
  }
  $('#btnProbe').classList.toggle('hidden', vids.length !== 1);
  const all = expandAll(urls);
  const batch = all.length > urls.length;
  $('#batchHint').classList.toggle('hidden', !batch);
  if (batch) $('#batchHint').textContent = t('add.batch', { n: all.length });
  // 檔名、雜湊值只在單一網址時有意義
  const single = all.length + add.torrents.length === 1;
  $('#addName').disabled = !single;
  $('#addHash').disabled = !single || vids.length > 0 || /^magnet:/i.test(all[0] || '');
}

function openAdd({ urls = [], torrents = [] } = {}) {
  const dlg = $('#addDialog');
  $('#addUrls').value = urls.join('\n');
  add.torrents = [...torrents];
  add.probeUrl = null;
  $('#addDir').value = state.settings.downloadDir || '';
  $('#addConn').value = String(Math.min(state.settings.connections, state.engines.maxConnections || 128));
  $('#addSpeed').value = '0';
  $('#addName').value = '';
  $('#addHash').value = '';
  $('#addSubs').checked = Boolean(state.settings.videoSubs);
  add.dirTouched = false;
  $('#addError').classList.add('hidden');
  renderTorrentChips();
  refreshVideoBox();
  if (!dlg.open) dlg.showModal();
  $('#addUrls').focus();
}

function setupAdd() {
  $('#btnAdd').addEventListener('click', () => openAdd());
  const pickTorrents = async () => {
    const files = await api.pickTorrent();
    if (!files.length) return;
    if ($('#addDialog').open) {
      add.torrents.push(...files);
      renderTorrentChips();
      refreshVideoBox();
    } else openAdd({ torrents: files });
  };
  $('#btnTorrent').addEventListener('click', pickTorrents);
  $('#addPickTorrent').addEventListener('click', pickTorrents);
  $('#addUrls').addEventListener('input', refreshVideoBox);
  $('#addCancel').addEventListener('click', () => $('#addDialog').close());
  $('#addDirBrowse').addEventListener('click', async () => {
    const d = await api.pickFolder($('#addDir').value);
    if (d) {
      $('#addDir').value = d;
      add.dirTouched = true;
    }
  });
  $('#addDir').addEventListener('input', () => { add.dirTouched = true; });
  $('#btnProbe').addEventListener('click', async () => {
    const btn = $('#btnProbe');
    const url = add.probeUrl;
    btn.disabled = true;
    btn.textContent = t('add.probing');
    try {
      const info = await api.probeVideo({ url });
      if (url !== add.probeUrl) return;
      add.probed = info;
      $('#videoTitle').textContent = info.title;
      $('#videoTitle').title = info.title;
      fillQualitySelect($('#addQuality'), info, $('#addQuality').value);
      const n = info.playlist?.entries.length || 0;
      $('#playlistRow').classList.toggle('hidden', !n);
      $('#playlistText').textContent = t('add.playlist', { n });
    } catch (err) {
      toast(t('add.probeFailed', { msg: cleanErr(err) }), true);
    } finally {
      btn.disabled = false;
      btn.textContent = t('add.probe');
    }
  });

  $('#addForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    let urls = expandAll(parseUrls($('#addUrls').value));
    if (!urls.length && !add.torrents.length) {
      showAddError(t('add.nothing'));
      return;
    }
    const common = {
      dir: $('#addDir').value.trim(),
      connections: Number($('#addConn').value) || state.settings.connections,
      speedLimit: Number($('#addSpeed').value) || 0,
      quality: $('#addQuality').value,
      subs: $('#addSubs').checked,
      autoDir: !add.dirTouched,
    };
    const single = urls.length + add.torrents.length === 1;
    const filename = single ? $('#addName').value.trim() : '';
    const checksum = single && !$('#addHash').disabled ? $('#addHash').value.trim() : '';
    // 整個播放清單：把那個網址換成清單裡的每一部
    const list = add.probed?.playlist;
    const playlist = list && $('#addPlaylist').checked && !$('#playlistRow').classList.contains('hidden') ? list.entries : null;
    if (playlist) urls = urls.filter((u) => u !== add.probeUrl);
    const reqs = [
      ...urls.map((url) => ({ ...common, url, filename: playlist ? '' : filename, checksum })),
      ...(playlist || []).map((e) => ({ ...common, url: e.url, kind: 'video' })),
      ...add.torrents.map((torrentPath) => ({ ...common, torrentPath })),
    ];
    const res = await api.tasks.add(reqs);
    if (res.errors.length) {
      showAddError(res.errors.map((x) => `${x.url}: ${x.error}`).join('\n'));
      if (!res.ids.length) return;
    } else {
      $('#addDialog').close();
    }
    if (res.ids.length) toast(t('toast.added', { n: res.ids.length }));
    state.filter = 'all';
    showView('tasks');
  });
}

function showAddError(msg) {
  const el = $('#addError');
  el.textContent = msg;
  el.classList.remove('hidden');
}

function cleanErr(err) {
  return String(err?.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

// ---------- 換新網址 ----------

let urlTask = null;
function askUrl(task) {
  urlTask = task;
  $('#urlTaskName').textContent = task.name;
  $('#urlInput').value = '';
  $('#urlDialog').showModal();
  $('#urlInput').focus();
}
function setupUrl() {
  $('#urlCancel').addEventListener('click', () => $('#urlDialog').close());
  $('#urlForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const url = $('#urlInput').value.trim();
    const ok = urlTask && await api.tasks.updateUrl(urlTask.id, url);
    if (!ok) {
      toast(t('error.badUrl'), true);
      return;
    }
    $('#urlDialog').close();
  });
}

// ---------- 移除 ----------

let removing = null;
function askRemove(task) {
  removing = task;
  $('#removeMsg').textContent = t('remove.message', { name: task.name });
  $('#removeFiles').checked = false;
  $('#removeDialog').showModal();
}
function setupRemove() {
  $('#removeCancel').addEventListener('click', () => $('#removeDialog').close());
  $('#removeDialog').querySelector('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const task = removing;
    $('#removeDialog').close();
    if (task) await api.tasks.remove(task.id, $('#removeFiles').checked);
  });
}

// ---------- 拖放 ----------

function setupDrop() {
  let depth = 0;
  const overlay = $('#dropOverlay');
  const isTask = (e) => e.dataTransfer?.types.includes(DRAG_TYPE);
  window.addEventListener('dragenter', (e) => {
    if (isTask(e)) return;
    e.preventDefault();
    depth += 1;
    overlay.classList.remove('hidden');
  });
  window.addEventListener('dragleave', (e) => {
    if (isTask(e)) return;
    depth -= 1;
    if (depth <= 0) { depth = 0; overlay.classList.add('hidden'); }
  });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    if (isTask(e)) return;
    depth = 0;
    overlay.classList.add('hidden');
    const dt = e.dataTransfer;
    const torrents = [];
    for (const f of dt.files || []) {
      if (/\.torrent$/i.test(f.name)) {
        const p = api.pathForFile(f);
        if (p) torrents.push(p);
      }
    }
    let urls = [];
    if (!dt.files?.length) {
      const text = dt.getData('text/uri-list') || dt.getData('text/plain') || '';
      urls = parseUrls(text.split(/\r?\n/).filter((l) => !l.startsWith('#')).join('\n'))
        .filter((u) => /^(https?|ftp|magnet):/i.test(u));
    }
    if (!torrents.length && !urls.length) return;
    if ($('#addDialog').open) {
      const cur = $('#addUrls').value.trim();
      $('#addUrls').value = [cur, ...urls].filter(Boolean).join('\n');
      add.torrents.push(...torrents);
      renderTorrentChips();
      refreshVideoBox();
    } else openAdd({ urls, torrents });
  });
}

// ---------- 啟動 ----------

async function main() {
  hydrateIcons();
  const init = await api.init();
  Object.assign(state, {
    dict: init.dict,
    locale: init.locale,
    settings: init.settings,
    engines: init.engines,
    tasks: init.tasks,
    version: init.version,
    platform: init.platform,
    homepage: init.homepage,
    extensions: init.extensions,
    serverPort: init.serverPort,
    update: init.update,
    afterAll: init.afterAll || 'none',
  });
  applyTheme();
  setupNav();
  setupSettings();
  setupAdd();
  setupRemove();
  setupUrl();
  setupStats();
  setupDrop();
  applyI18n();
  showView('tasks');

  api.onTasks((tasks, speed) => {
    state.tasks = tasks;
    state.speed = speed;
    renderTasks();
  });
  api.onEngines((engines) => {
    state.engines = engines;
    renderEngines();
  });
  api.onSettings((s) => {
    state.settings = s;
    applyTheme();
    renderSettings();
  });
  api.onI18n(({ locale, dict }) => {
    state.locale = locale;
    state.dict = dict;
    applyI18n();
  });
  api.onAfterAll((v) => {
    state.afterAll = v;
    $('#afterAll').value = v;
  });
  api.onUpdate((u) => {
    state.update = u;
    renderUpdate();
  });
  api.onStats(() => {
    if (state.view === 'stats') loadStats();
    else state.stats = null;
  });
  // 伺服器埠號在啟動後才確定，重新抓一次
  setTimeout(async () => {
    const again = await api.init();
    state.serverPort = again.serverPort;
    state.engines = again.engines;
    renderEngines();
    renderSettings();
  }, 1500);

  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'n') {
      e.preventDefault();
      openAdd();
    }
  });
}

main().catch((err) => {
  console.error(err);
  document.body.textContent = `PGet failed to start: ${err.message}`;
});
