'use strict';

/* ==========================================================================
   Elysium 前端
   结构：工具 → 状态 → 主题 → 音质/媒体 → 播放 → 收藏 → 渲染组件
        → 视图 → 下载 → 设置 → 事件 → boot
   ========================================================================== */

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// Android 宿主（Chaquopy APK）注入 window.ElysiumAndroid；UA 兜底 --serve 浏览器调试
const IS_ANDROID = (typeof window !== 'undefined' && window.ELYSIUM_PLATFORM === 'android') ||
  /Android/i.test(navigator.userAgent || '');
const icon = (n) => `<svg><use href="#i-${n}"/></svg>`;

const pad = (n) => (n < 10 ? '0' + n : '' + n);
const fmtTime = (sec) => {
  sec = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
};
const fmtSize = (n) => {
  n = Number(n) || 0;
  if (n >= 1073741824) return (n / 1073741824).toFixed(1) + ' GB';
  if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
  if (n >= 1024) return Math.round(n / 1024) + ' KB';
  return n + ' B';
};
const fmtSpeed = (n) => (n ? fmtSize(n) + '/s' : '');

async function post(url, body) {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  const d = await r.json().catch(() => ({}));
  if (d && d.ok === false && d.error) throw new Error(d.error);
  return d;
}
async function getJson(url) {
  const r = await fetch(url);
  return r.json();
}
/* 设置写入串行化：后发的必须后到。
   服务端是线程化的，多条连接上的写入可能反序到达，落盘值会回退到旧的那一次。
   （注：曾观察到「主题被写回旧值」，实测根因是重复实例 + 自测脚本残留点击，不是这里；
    这条串行化是防御性加固，避免多连接并发时的乱序写。） */
let _settingsChain = Promise.resolve();
function postSettings(payload) {
  _settingsChain = _settingsChain
    .then(() => post('/api/store', { op: 'settings', payload }))
    .catch(() => {});
  return _settingsChain;
}
let rpcSeq = 0;
async function rpc(fn, params) {
  const t0 = performance.now();
  const d = await post('/api/rpc', { fn, params });
  if (!d.ok) throw new Error(d.error || '请求失败');
  return d.data;
}

/* ------------------------------------------------------------------ 状态 */
/* 歌手页是「一次抓全、分批渲染」：几百行的表格一次性插进 DOM 会卡住主线程，
   探测也会被塞满。所以只渲前 ARTIST_PAGE 条，滚动到底再续。 */
const ARTIST_PAGE = 60;
const ARTIST_ALBUM_PAGE = 30;

const state = {
  settings: {},
  version: '',                     // 后端 /api/store 带来的 _version，设置页展示用
  hasUndo: false,                  // 是否存在「上一次删除」的撤销快照（data.json.undo）
  update: null,                    // /api/update/status 的缓存：{latest, has_update, url, error…}
  updateDl: null,                  // /api/update/download 的进度：{state, url, path, got, total, speed, verified…}
  _updToastShown: false,           // 本次运行只弹一次新版本 toast，之后只靠红点
  favs: [],
  playlists: [],                    // 用户自建歌单 [{id,name,items:[...]}]
  recent: [],
  tasks: [],
  downloads: [],
  platform: 'kuwo',
  quality: 'best',
  route: { name: 'home' },
  stack: [],
  eqSel: -1,                          // 曲线里选中的参数段（瞬时态，不落盘）
  items: [],                       // 搜索结果（已跨源折叠，重复项在 alts 里）
  reco: null,                      // 本地推荐候选
  stats: null,                     // 我的统计（/api/stats/summary）
  statsLoading: false,
  taste: {},                       // 口味画像
  genreList: null,                 // 风格分类表（后端 /api/genres）
  styles: null,                    // 全风格卡片歌单
  recoLoading: false,
  recoError: false,
  styleLoading: false,
  styleError: false,
  recoExpanded: false,
  recentExpanded: false,
  q: { keyword: '', page: 1, total: 0 },
  list: [],                        // 当前渲染的曲目（播放上下文）
  playList: [],
  playIndex: -1,
  playing: null,
  currentQuality: null,
  resumePos: 0,                    // 启动恢复的待播位置（真正起播时用掉）
  queueSource: '',               // 队列来源（搜索结果 / 为你推荐 / 歌手页…）
  npTab: 'lyric',                // Now Playing 面板：lyric / queue
  mode: 'order',                   // order / one / shuffle
  tabs: { search: 'song', artist: 'song', library: 'song' },
  panelTab: 'queue',
  loading: false,
  local: { items: [], dir: '', roots: [], scanning: null, loaded: false, loading: false, error: '' },
  works: [],                       // K 歌作品（懒加载：进「我的作品」才拉）
  worksLoaded: false,
  worksLoading: false,
  artist: null,
  artistShown: ARTIST_PAGE,          // 歌手页曲目：先渲这么多，剩下的滚动再补
  artistAlbumShown: ARTIST_ALBUM_PAGE,
  artistSeq: 0,                      // 防抖：连点不同歌手时旧请求不许回填
  artistFilling: false,              // 后台补齐全量曲目中
  album: null,
  urlCache: new Map(),
  imp: null,                       // 导入预览（dry-run，确认后才落盘）
  impTimer: 0,
};

const MODES = [
  { key: 'order', icon: 'repeat', label: '顺序播放' },
  { key: 'one', icon: 'repeat-one', label: '单曲循环' },
  { key: 'shuffle', icon: 'shuffle', label: '随机播放' },
];
let lastSaveAt = 0;
const LS_LAST = 'elysium.lastTrack';

/* ------------------------------------------------------------------ 提示 */
/* 原始错误 → 口语一句话。只认熟面孔（HTTP 码 / 英文 Error 名 / 机读串），
   认不出的原样保留 —— 后端不少错误文案本来就是给人看的中文，别改坏。
   带「前缀：」的（播放失败：…）把前缀留下，失败的是哪一步还在。 */
const _ERR_RULES = [
  [/接口异常|HTTP \d{3}|Bad Gateway|Internal Server|Service Unavailable|Gateway Time/i,
    '音源服务这会儿不稳定 · 稍后再试'],
  [/Failed to fetch|NetworkError|ERR_CONNECTION|ERR_INTERNET|ERR_NAME|DNS/i,
    '网络连不上 · 检查网络后再试'],
  [/timeout|timed?[\s_-]?out|AbortError|aborted/i, '请求超时了 · 稍后再试'],
  [/signature|签名|请求已过期|凭证过期/i, '音源凭证过期了 · 过会儿再试'],
  [/不是 JSON|Unexpected token|JSON/i, '音源返回了异常数据 · 稍后再试'],
  [/NotAllowedError|NotReadableError|NotFoundError|SecurityError|PermissionDenied/i,
    '设备或浏览器没放行 · 检查权限后重试'],
];
function humanizeErr(msg) {
  const s = String(msg || '').trim();
  if (!s) return s;
  for (const [re, txt] of _ERR_RULES) {
    if (re.test(s)) {
      const i = s.indexOf('：');
      const pre = i > 0 && i <= 12 ? s.slice(0, i) : '';
      return pre ? pre + ' · ' + txt : txt;
    }
  }
  return s;
}

function toast(msg, kind = '') {
  const box = $('#toasts');
  const el = document.createElement('div');
  el.className = 'toast' + (kind === 'err' ? ' err' : '');
  el.textContent = kind === 'err' ? humanizeErr(msg) : msg;
  box.appendChild(el);
  setTimeout(() => {
    el.style.transition = 'opacity .25s,transform .25s';
    el.style.opacity = '0';
    el.style.transform = 'translateY(6px)';
    setTimeout(() => el.remove(), 260);
  }, 2600);
}

/* 主题化输入浮层，替代原生 prompt()（原生对话框不受主题控制、与整体风格断裂）。
   返回 Promise<string|null>：确定给字符串（未trim，调用方自行处理），取消/关层给 null。 */
let _askResolve = null;
function askText(title, value = '') {
  return new Promise((resolve) => {
    if (_askResolve) _askResolve(null);      // 上一次没答完的按取消处理
    _askResolve = resolve;
    $('#askTitle').textContent = title;
    const inp = $('#askInput');
    inp.value = value || '';
    $('#askLayer').hidden = false;
    inp.focus();
    inp.select();
  });
}
function _askDone(val) {
  const r = _askResolve;
  _askResolve = null;
  $('#askLayer').hidden = true;
  if (r) r(val);
}

/* ------------------------------------------------------------------ 主题 */
const mqLight = window.matchMedia('(prefers-color-scheme: light)');
function resolveTheme(mode) {
  if (mode === 'auto') return mqLight.matches ? 'light' : 'dark';
  return mode === 'light' ? 'light' : 'dark';
}
function applyTheme(mode) {
  const real = resolveTheme(mode || 'light');
  document.documentElement.dataset.theme = real;
  const btn = $('#themeBtn');
  if (btn) btn.innerHTML = real === 'dark' ? icon('sun') : icon('moon');
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', real === 'dark' ? '#08080b' : '#fbfbfd');
  // Android edge-to-edge：系统栏透明、露出页面背景，图标明暗跟着页面主题走
  // （浅色页配深色图标，否则白底白图标看不见）。theme-color meta 只对浏览器
  // 生效，WebView 里靠原生桥。
  if (window.ElysiumAndroid && window.ElysiumAndroid.themeUpdate) {
    try { window.ElysiumAndroid.themeUpdate(real); } catch (e) { /* 桥暂未就绪 */ }
  }
}
mqLight.addEventListener('change', () => {
  if ((state.settings.theme || 'light') === 'auto') applyTheme('auto');
});

/* ------------------------------------------------------ 来源 / 音质（实测） */
const SRC = {
  kuwo: { label: '酷我', cls: 'kuwo' },
  wyy: { label: '网易云', cls: 'wyy' },
  netease: { label: '网易云', cls: 'wyy' },
  migu: { label: '咪咕', cls: 'migu' },
  qq: { label: 'QQ音乐', cls: 'qq' },
  kugou: { label: '酷狗', cls: 'kugou' },
};
const srcOf = (it) => SRC[(it && it.platform) || '']
  || { label: String((it && it.platform) || '?').toUpperCase(), cls: 'x' };

/* 来源只做标注，不分成两个渠道。同一首在另一源也有时（alts），
   徽章变成可点的换源开关 —— 两个源都拿得到，但屏幕上永远只有一行。 */
function srcBadge(it, idx) {
  if (it.platform === 'local') return `<span class="src src-loc" title="本地文件 · 下载目录">本地</span>`;
  const s = srcOf(it);
  const alt = (it && it.alts && it.alts.length) ? it.alts[0] : null;
  if (alt && idx != null && idx >= 0) {
    const o = srcOf(alt);
    const more = it.alts.length > 1 ? ` 等 ${it.alts.length + 1} 个来源` : '';
    return `<button class="src src-${s.cls} swap" data-act="altswap" data-i="${idx}"
      title="同一首还有${o.label}版本${more} · 点击切换">${s.label}<i>⇄</i></button>`;
  }
  return `<span class="src src-${s.cls}" title="来源：${s.label}">${s.label}</span>`;
}

const qKey = (m) => (isLosslessFmt(m.format) ? 'lossless:' + _fmtOf(m) : String(m.bitrate));
/* 采样率 kHz 文案：96k → '96'，96.5k → '96.5' */
const srKHz = (sr) => {
  const n = Number(sr) || 0;
  return n % 1000 === 0 ? String(n / 1000) : (n / 1000).toFixed(1);
};

/* ---- 连续质量分：与后端 main.py 的 quality_score 同一套口径，改动必须两边同步 ----
   旧模型只认 flac/mp3，wav/ape/aac/opus 全被丢掉。新模型每个候选算一个分：
   无损段（flac/wav/ape/alac/wv/tta/aiff/dsf…）基础 100 万恒压有损，段内按码率、
   Hi-Res 采样率/位深加权；有损段 = 码率 × 编码效率（mp3 1 / aac 1.3 / opus 1.5 …）。
   这样 aac256≈332 落在 mp3320 之上、无损之下——中间档位有正确位置。 */
const LOSSLESS_FMT = new Set(['flac', 'wav', 'ape', 'alac', 'wv', 'tta', 'aiff', 'aif', 'dsf', 'dff', 'pcm']);
const LOSSY_EFF = { mp3: 1.0, m4a: 1.3, aac: 1.3, ogg: 1.15, vorbis: 1.15, opus: 1.5, wma: 0.9 };
const isLosslessFmt = (f) => LOSSLESS_FMT.has(String(f || '').toLowerCase());
const _fmtOf = (m) => String((m && m.format) || '').trim().toLowerCase();
const qScore = (m) => {
  const fmt = _fmtOf(m), br = _br(m);
  if (isLosslessFmt(fmt)) {
    const sr = Number(m.sample_rate) || 0, bd = Number(m.bit_depth) || 0;
    const hires = (sr > 48000 || bd > 16) ? 200000 : 0;
    return 1000000 + hires + Math.min(br, 8000);
  }
  return Math.floor(br * (LOSSY_EFF[fmt] || 1.0));   // 与后端 int() 对齐（正数截断）
};
const qSort = (list) => (list || []).slice().sort((a, b) => qScore(b) - qScore(a) || _br(b) - _br(a));

/* 音质档文案：无损显示大写格式名 + 规格，有损显示 格式名+码率（不再只有 FLAC/MP3 两种） */
const qLabel = (m) => {
  const f = _fmtOf(m) || '音轨';
  const up = f.toUpperCase();
  if (isLosslessFmt(f)) {
    const sr = Number(m.sample_rate) || 0, bd = Number(m.bit_depth) || 0;
    return (sr > 48000 || bd > 16) ? `无损 ${up} ${srKHz(sr)}kHz/${bd}bit` : `无损 ${up}`;
  }
  return `${up} ${m.bitrate}k`;
};
const qName = (m) => (isLosslessFmt(m.format) ? _fmtOf(m).toUpperCase() : m.bitrate + 'K');
const qChip = (m) => {
  const cls = isLosslessFmt(m.format) ? 'flac' : Number(m.bitrate) >= 320 ? 'hi' : 'lo';
  return `<span class="chip ${cls}">${qName(m)}</span>`;
};
const _br = (m) => Number(m.bitrate) || 0;

/* 实测探针：plat:id -> {valid,fmt,label,kbps,size,mismatch} */
const PROBE = new Map();
const pk = (it) => `${it.platform}:${it.id}`;

/* 播放实测的时长：plat:id -> 秒。上游搜索常不给时长（行里 0:00 赖着），
   探针只拉 256B 头也算不出时长 —— 只有真播起来 audio 才知道真值。
   播到就记下并回填行内格子，跟「实测规格」同一口径：只认实测。
   顺带兜底：折叠进 alts 的同曲条目常有一个带时长的（±4s 同曲口径），拿来补位。 */
const DUR = new Map();
const knownDur = (it) => (it && it.duration) || DUR.get(pk(it)) || 0;
const altDur = (it) => ((it && it.alts) || []).reduce(
  (d, a) => d || (a && a.duration) || 0, 0);
/* loadedmetadata 里调：真时长到手，记下并就地改可见行的格子（不重排） */
function rememberDur() {
  const it = state.playing;
  const a = audio();
  const d = a && isFinite(a.duration) ? Math.round(a.duration) : 0;
  if (!it || !d) return;
  const k = pk(it);
  if (DUR.get(k) === d) return;
  DUR.set(k, d);
  const cell = document.querySelector(`[data-pk="${CSS.escape(k)}"] .tr-dur`);
  if (cell) cell.textContent = fmtTime(d);
}

/* 列表里的音质格子：只认实测结果，上游声称不算数。
   idx 有两个用途：探测徽标的波浪错峰（animation-delay）+ 失效行的「换源」钮
   （data-i 指向 state.items 下标）。给没有 data-row 的容器（推荐卡）传 idx 时
   必须同时传 noSwap —— 换源钮的下标语义在那种容器里是错的。 */
function qualityChip(it, idx, noSwap) {
  if (it.platform === 'local') {            // 本地文件：mutagen 读出的就是真实值
    const fmt = _fmtOf(it).toUpperCase();
    const br = it.bitrate ? ' ' + it.bitrate + 'k' : '';
    const h = it.hires || null;
    const isHi = h && (Number(h.sample_rate) > 48000 || Number(h.bit_depth) > 16);
    const spec = isHi ? `${srKHz(h.sample_rate)}kHz/${Number(h.bit_depth)}bit` : '';
    const tip = isHi ? `本地文件 · Hi-Res ${spec} · ${esc(it.id)}` : `本地文件 · ${esc(it.id)}`;
    return `<span class="chip ${isLosslessFmt(it.format) ? 'flac' : (it.bitrate || 0) >= 192 ? 'hi' : 'lo'}${isHi ? ' hi-res' : ''}"
      title="${esc(tip)}">${esc(fmt || '音轨')}${spec ? ' ' + spec : br}</span>`;
  }
  const p = PROBE.get(pk(it));
  if (!p) {
    const q = bestQuality(it);
    const tip = q ? `正在实测真实格式与码率（上游声称 ${qLabel(q)}）` : '正在实测';
    /* 负延迟按行错开：整列不再同步呼吸（25 枚徽标一起闪是视觉噪音），呈波浪扫过 */
    const dl = idx == null ? '' : ` style="animation-delay:-${((idx % 10) * 0.22).toFixed(2)}s"`;
    return `<span class="chip probing"${dl} title="${esc(tip)}">检测中</span>`;
  }
  /* 探测没跑出结果（请求失败 / 上游无响应）：落成静态「待测」，不再永远 pulse */
  if (p.unresolved) {
    return `<span class="chip wait" title="${esc(p.reason || '实测未完成')}">待测</span>`;
  }
  if (!p.valid) {
    const btn = (idx == null || noSwap) ? ''
      : `<button class="lnk" data-act="swap" data-i="${idx}" title="${esc(p.reason || '链接不可用')}">换源</button>`;
    return `<span class="chip dead" title="${esc(p.reason || '链接不可用')}">失效</span>${btn}`;
  }
  let label = '音轨';
  let cls = 'hi';
  if (isLosslessFmt(p.fmt)) { label = _fmtOf(p).toUpperCase(); cls = 'flac'; }
  else if (_fmtOf(p) === 'mp3') { label = 'MP3'; cls = p.kbps >= 192 ? 'hi' : 'lo'; }
  else { label = String(p.label || p.fmt || '').toUpperCase() || '音轨'; cls = 'hi'; }
  const br = p.kbps ? ' ' + p.kbps + 'k' : '';
  const flag = p.mismatch ? ' flag' : '';
  const tip = p.mismatch ? '上游标称无损，实测并非无损格式' : '';
  /* 拼接/试听实测：酷我免费档 mp3 是「试听片段+广告」拼接流，实测出来就在
     格子上亮牌，用户自己决定换源或忽略。 */
  const bad = p.spliced
    ? `<span class="chip bad" title="实测音频内混有拼接广告帧：听感为试听片段+广告">拼接</span>`
    : p.truncated
      ? `<span class="chip bad" title="实测时长${p.dur_real ? '约 ' + Math.round(p.dur_real) + 's' : ''}与标称不符，疑似试听片段">试听</span>`
      : '';
  return `${bad}<span class="chip ${cls}${flag}"${tip ? ` title="${esc(tip)}"` : ''}>${label}${br}</span>`;
}

let _probeSeq = 0;
/* 一批 12 条：服务端并发 8，基本两轮就回来。批越小出结果越早，
   整列不会一次性卡在「检测中」等最后一条慢的。 */
const PROBE_CHUNK = 12;

/* 回填已探测的格子：只改对应单元格，不重排。
   列表行有 data-row（下标指向 state.items），推荐卡没有 → 不给它「换源」按钮，
   否则那个下标会被误当成 state.items 的下标，换成另一首歌。 */
function paintProbeCells(items) {
  const byKey = new Map();
  (items || []).forEach((it) => byKey.set(pk(it), it));
  document.querySelectorAll('[data-pk]').forEach((row) => {
    const k = row.getAttribute('data-pk');
    const p = PROBE.get(k);
    if (!p) return;
    const it = byKey.get(k);
    const cell = row.querySelector('.tr-spec, .rspec');
    const idxAttr = row.getAttribute('data-row');
    if (it && cell) cell.innerHTML = qualityChip(it, idxAttr == null ? null : Number(idxAttr));
    /* 大小格子跟着实测一起回填（大小只有探测回来才知道） */
    const szCell = row.querySelector('.tr-size');
    if (szCell) szCell.textContent = p.size ? fmtSize(p.size) : (it && it.size ? fmtSize(it.size) : '');
    /* 实测白捡的真时长（FLAC STREAMINFO / m4a mvhd / 整文件帧扫）：有就顺手
       回填时长列，0:00 不用等这首歌真被播过才消失。 */
    const durCell = row.querySelector('.tr-dur');
    const dr = (p.hires && p.hires.duration) || p.dur_real;
    if (durCell && p.valid && dr) {
      const d = Math.round(dr);
      if (DUR.get(k) !== d) { DUR.set(k, d); durCell.textContent = fmtTime(d); }
    }
    row.classList.toggle('dead', !p.valid && !p.unresolved);
  });
}

/* 探测结果条目带 at 时间戳：失效/超时的结果 10 分钟后允许重测，
   不然网络恢复后那一列永远停在「失效」。 */
const PROBE_TTL = 10 * 60 * 1000;

/* 渲染完一批就并发探一遍，回来只改对应格子，不重排。
   分片串行：前一片回来先回填，尾部的条目不会永远停在骨架屏。 */
async function probeRows(items) {
  const all = (items || []).filter((it) => it && it.id && it.platform && it.platform !== 'local');
  if (!all.length) return;
  const seq = ++_probeSeq;
  const list = all.filter((it) => {
    const hit = PROBE.get(pk(it));
    return !hit || Date.now() - (hit.at || 0) > PROBE_TTL;
  });
  if (!list.length) return;                       // 全部已有实测结果，不重复探测
  for (let off = 0; off < list.length; off += PROBE_CHUNK) {
    if (seq !== _probeSeq) return;
    const chunk = list.slice(off, off + PROBE_CHUNK);
    const payload = chunk.map((it) => {
      const q = bestQuality(it);
      return Object.assign({}, it, { _probeq: q ? { format: q.format, bitrate: q.bitrate } : {} });
    });
    try {
      const res = await post('/api/probe', { items: payload, limit: PROBE_CHUNK });
      if (seq !== _probeSeq) return;
      Object.entries(res.data || {}).forEach(([k, v]) =>
        PROBE.set(k, Object.assign({ at: Date.now() }, v)));
      chunk.forEach((it) => {
        const k = pk(it);
        if (!PROBE.has(k)) PROBE.set(k, { at: Date.now(), unresolved: true, reason: '探测未返回结果' });
      });
    } catch (e) {
      if (seq !== _probeSeq) return;
      chunk.forEach((it) => PROBE.set(pk(it), { at: Date.now(), unresolved: true, reason: '探测请求失败' }));
    }
    paintProbeCells(chunk);
  }
}

/* 在线播放音质档位排序：与后端 quality_candidates 同一套质量分口径。
   auto=有损优先（起播快/省流量）、best/flac=无损优先、320/128=指定档优先；
   数组里保留其余档位，按分从高到低用于失败自动降级。 */
function qualityRank(item, want) {
  const minfo = item.minfo || [];
  if (!minfo.length) return [];
  const w = want || state.settings.play_quality || 'auto';
  const ranked = qSort(minfo);
  if (w === 'best' || w === 'flac') return ranked;
  if (w === '320' || w === '128') {
    // 显式 MP3 档：命中的排最前，其余有损按分降级，无损垫底（别把 320 下成无损）
    const n = Number(w);
    const hit = ranked.filter((m) => _fmtOf(m) === 'mp3' && _br(m) === n);
    const lossy = ranked.filter((m) => !isLosslessFmt(_fmtOf(m)) && !(hit.includes(m)));
    const lossless = ranked.filter((m) => isLosslessFmt(_fmtOf(m)));
    return [...hit, ...lossy, ...lossless];
  }
  // auto：有损在前（起播快），无损垫底；各自内部按质量分
  const lossy = ranked.filter((m) => !isLosslessFmt(_fmtOf(m)));
  const lossless = ranked.filter((m) => isLosslessFmt(_fmtOf(m)));
  return [...lossy, ...lossless];
}

function bestFor(item, mode) {
  const minfo = item.minfo || [];
  if (!minfo.length) return null;
  if (mode === 'play') return qualityRank(item)[0] || minfo[0];
  // 下载：与后端 quality_candidates(best/320/128) 同口径
  return qualityRank(item, state.quality)[0] || qSort(minfo)[0];
}

function playCandidates(item) {
  if (item && item.platform === 'work') return [{ format: 'wav', bitrate: 0 }];   // K 歌作品：wav 一种
  return qualityRank(item);
}

const songKey = (it) => `${it.platform}_${it.id}`;

/* 歌单条目落盘时只存了展示字段（无 minfo/time/sign），直接播/下/K歌会报
   「没有可用音质」或拿不到歌词。回源取一次完整条目补全，再写回原数组，
   下次不必重取。本地文件 / K 歌作品没有在线元数据，原样返回。 */
async function ensureMinfo(item) {
  if (!item || !item.platform || !item.id) return item;
  if (item.platform === 'work' || item.platform === 'local') return item;
  const hasMeta = (item.minfo || []).length && item.time && item.sign;
  if (hasMeta) return item;
  try {
    const d = await rpc('song', { platform: item.platform, id: item.id });
    const full = ((d && d.list) || [])[0];
    if (full && (full.minfo || []).length) {
      const merged = Object.assign({}, item, full, { name: item.name || full.name });
      if (Array.isArray(state.list)) {
        const i = state.list.indexOf(item);
        if (i >= 0) state.list[i] = merged;
      }
      return merged;
    }
  } catch (e) { /* 回源失败按原样返回，播放侧再报错 */ }
  return item;
}

async function fetchUrl(item, q) {
  const key = `${item.platform}:${item.id}:${q.format}:${q.bitrate}`;
  const hit = state.urlCache.get(key);
  if (hit && Date.now() - hit.at < 25 * 60 * 1000) return hit.url;
  const data = await rpc('geturl', {
    platform: item.platform, id: item.id,
    format: q.format, bitrate: q.bitrate,
    time: item.time, sign: item.sign,
  });
  const url = data && data.url;
  if (!url) throw new Error('没有拿到播放链接');
  state.urlCache.set(key, { url, at: Date.now() });
  return url;
}

const mediaKey = (item, q) => `${item.platform}_${item.id}_${q.bitrate}_${q.format}`;
function mediaSrc(item, q) {
  if (item.platform === 'diag') {          // 网络自检测试音：本地生成，不经网络
    return '/api/diag/tone';
  }
  if (item.platform === 'work') {           // K 歌作品：本机 works/ 目录里的 wav
    return '/api/works/file?id=' + encodeURIComponent(item.id);
  }
  if (item.platform === 'local') {          // 本地文件直连磁盘，不走在线代理与缓存
    return '/api/local/file?p=' + encodeURIComponent(item.id);
  }
  const p = new URLSearchParams({
    key: mediaKey(item, q), ext: q.format, platform: item.platform,
    sid: item.id, fmt: q.format, br: q.bitrate, name: item.name || '',
    dur: knownDur(item) || 0,
  });
  if (item.time) p.set('time', item.time);
  if (item.sign) p.set('sign', item.sign);
  return '/api/media?' + p.toString();
}

/* ------------------------------------------------------------------ 收藏 */
const fKind = (f) => f.kind || 'song';
const isFav = (kind, id, platform) => state.favs.some(
  (f) => fKind(f) === kind && String(f.id) === String(id)
    && (!platform || f.platform === platform));
const favsOf = (kind) => state.favs.filter((f) => fKind(f) === kind);

// 收藏写入串行化：每次响应都带「服务端此刻的完整收藏列表」，并发点击时
// 后到的旧快照会覆盖新快照 —— 连点 30 个心，侧栏计数可能少一截。
// 排队后每个请求都在前一个落盘后再发，响应顺序与点击顺序一致。
let _favChain = Promise.resolve();
function toggleFav(kind, payload) {
  const run = async () => {
    try {
      const data = await post('/api/store', { op: 'fav_toggle', payload: { kind, ...payload } });
      state.favs = (data.data && data.data.favorites) || [];
      renderSide();
      render();
      return data.data ? data.data.active : false;
    } catch (e) {
      toast(e.message || '收藏失败', 'err');
      return false;
    }
  };
  const p = _favChain.then(run, run);
  _favChain = p.then(() => {}, () => {});
  return p;
}

/* ------------------------------------------------------------------ 歌单 */
// 与收藏完全独立：加歌到歌单不写 favorites，反之亦然。
async function plOp(op, payload) {
  try {
    const data = await post('/api/store', { op, payload });
    state.playlists = (data.data && data.data.playlists) || [];
    renderSide();
    render();
    return true;
  } catch (e) {
    toast(e.message || '歌单操作失败', 'err');
    return false;
  }
}

const plById = (id) => state.playlists.find((p) => p.id === id) || null;

async function plCreate(name) {
  const n = String(name || '').trim();
  if (!n) return false;
  return plOp('playlist_create', { name: n });
}

async function plAddSongs(plid, songs) {
  const list = (Array.isArray(songs) ? songs : [songs]).filter((s) => s && s.id && s.platform);
  if (!list.length) return false;
  const before = (plById(plid) || { items: [] }).items.length;
  const ok = await plOp('playlist_add', { id: plid, items: list });
  if (!ok) return false;
  const after = (plById(plid) || { items: [] }).items.length;
  return after - before;                    // 返回实际新增数
}

/* ------------------------------------------------------------------ 导入歌单 */
/* 三桶一律「声明 + 用户决定」：L1 默认纳入，L2/L3 默认不选、绝不静默丢弃。
   预览是 dry-run，只有点「导入所选」才写 data.json。 */
const IMPORT_ACCEPT = '.kgl,.txt,.csv,.m3u8,.m3u';
const impSrcLabel = (p) => ({ kuwo: '酷我', wyy: '网易云' }[p] || p || '未知');

function impReset() {
  if (state.impTimer) { clearInterval(state.impTimer); state.impTimer = 0; }
  const prev = state.imp && state.imp.enhance;
  state.imp = {
    phase: 'input', task: '', done: 0, total: 0, result: null,
    filename: '', fileText: '',
    enhance: prev ? { ...prev } : { enabled: false, token: '', userid: '' },
    manual: {}, name: '', target: '',
  };
}

function openImport() {
  $('#npDrawer').hidden = true;
  $('#panelDrawer').hidden = true;
  $('#settingsDrawer').hidden = true;
  $('#importDrawer').hidden = false;
  if (!state.imp) impReset();
  renderImport();
}

function impInputHtml() {
  const e = state.imp.enhance;
  return `<div class="imp-pane">
    <div class="imp-lead">粘贴歌单链接 / 分享文本，或选择客户端导出的歌单文件</div>
    <textarea class="imp-ta" id="impText" placeholder="网易云 / QQ音乐 / 酷狗歌单链接、分享文案，或&#10;邓紫棋 - 泡沫&#10;孙燕姿 - 我不难过">${esc(state.imp.fileText || '')}</textarea>
    <div class="imp-row">
      <button class="btn sm" data-imp="file">选择文件</button>
      <input type="file" id="impFile" accept="${IMPORT_ACCEPT}" data-imp-field="file" hidden>
      <span class="imp-a" id="impFileName">${esc(state.imp.filename || '未选择文件')}</span>
    </div>
    <div class="imp-hint">主通道：酷狗客户端「播放列表 → 菜单 → 导出列表」得到的 .kgl，或 .txt / .csv / .m3u8 / 纯文本「歌名 - 歌手」。零登录、零联网取数。<br>次通道：三家歌单链接；酷狗新版分享链接免登录只给前 10 首，会明确提示。</div>
    <button class="btn primary" data-imp="start">解析并预览</button>

    <div class="imp-sec">
      <h4>接口自检与更新</h4>
      <div class="imp-ver" id="impVer">规则版本加载中…</div>
      <div class="imp-row">
        <button class="btn sm" data-imp="health">检查三家接口</button>
        <button class="btn sm" data-imp="update">检查更新</button>
      </div>
      <div id="impHealth"></div>
    </div>

    <div class="imp-sec">
      <h4>酷狗完整歌单 · 可选增强</h4>
      <label class="imp-a"><input type="checkbox" id="impEnhanceOn" data-imp-field="enhance" ${e.enabled ? 'checked' : ''}> 启用（默认关闭，仅本次请求带凭据）</label>
      <div class="imp-row">
        <input class="imp-in" id="impToken" data-imp-field="token" placeholder="token" value="${esc(e.token)}" style="flex:1">
        <input class="imp-in" id="impUserid" data-imp-field="userid" placeholder="userid" value="${esc(e.userid)}" style="width:130px">
      </div>
      <div class="imp-hint">新版酷狗分享链接免登录只给 10 首预览；填入凭据后可取全量。凭据不写入 data.json、不上传别处。最稳的仍是本地 .kgl 导出文件。</div>
    </div>
  </div>`;
}

function impProgressHtml() {
  const s = state.imp;
  const pct = s.total ? Math.round(s.done / s.total * 100) : 0;
  return `<div class="imp-pane">
    <div class="imp-progress" id="impProgText">正在逐条核对歌名与作者… ${s.done}/${s.total || '?'}</div>
    <div class="imp-bar"><i id="impProgBar" style="width:${pct}%"></i></div>
    <button class="btn sm" data-imp="cancel">取消</button>
  </div>`;
}

function impCandHtml(c, attrs, on) {
  return `<div class="imp-cand${on ? ' on' : ''}" ${attrs}>
    <span>${esc(c.name || '')}</span>
    <span class="imp-a">${esc(c.artist || '')}</span>
    <span class="mono">${esc(impSrcLabel(c.platform))}</span>
  </div>`;
}

function impRowHtml(x, tier) {
  const cands = x.candidates || [];
  let extra = '';
  if (tier === 'l2' && cands.length) {
    extra = `<div class="imp-cands">${cands.map((c, i) => impCandHtml(c,
      `data-imp="cand" data-tier="l2" data-i="${x.index}" data-c="${i}"`,
      i === x.selected)).join('')}</div>`;
  }
  if (tier === 'l3') {
    const m = state.imp.manual[x.index] || {};
    extra = `<div class="imp-manual">
      <input class="imp-in" data-imp-field="mq" data-i="${x.index}" placeholder="手动搜索歌名" value="${esc(m.q || '')}">
      <button class="btn sm" data-imp="manual-search" data-i="${x.index}">查找</button>
    </div>`;
    if ((m.list || []).length) {
      extra += `<div class="imp-cands">${m.list.map((c, i) => impCandHtml(c,
        `data-imp="manual-pick" data-i="${x.index}" data-c="${i}"`,
        x.item && x.item.id === c.id && x.item.platform === c.platform)).join('')}</div>`;
    }
  }
  return `<div class="imp-item${x.chosen ? ' pick' : ''}">
    <div class="imp-item-top">
      <input type="checkbox" data-imp-field="pick" data-tier="${tier}" data-i="${x.index}" ${x.chosen ? 'checked' : ''}>
      <div class="imp-item-main">
        <div class="imp-n">${esc(x.name || x.raw || '（未解析出行）')}</div>
        <div class="imp-a">${esc(x.artist || '作者未知')}${x.raw && x.raw !== x.name ? ' · 原文 ' + esc(x.raw) : ''}</div>
        ${extra}
      </div>
    </div>
  </div>`;
}

function impResultHtml() {
  const r = state.imp.result;
  const b = r.buckets || {};
  const src = r.source || {};
  const n1 = (b.l1 || []).length, n2 = (b.l2 || []).length, n3 = (b.l3 || []).length;
  const chosen = ['l1', 'l2', 'l3'].reduce((n, t) =>
    n + (b[t] || []).filter((x) => x.chosen).length, 0);
  const targets = `<option value="">新建歌单</option>` + state.playlists.map((p) =>
    `<option value="${esc(p.id)}" ${state.imp.target === p.id ? 'selected' : ''}>合并到「${esc(p.name)}」</option>`).join('');
  const tier = (t, title, note) => (b[t] || []).length
    ? `<div class="imp-tier">${title} <em>${note} · ${(b[t] || []).length} 首</em></div>` +
      (b[t] || []).map((x) => impRowHtml(x, t)).join('')
    : '';
  return `<div class="imp-pane">
    <div class="imp-sum">
      <span>来源 <b>${esc(src.label || '本地')}</b></span>
      <span>共 <b>${n1 + n2 + n3}</b> 首</span>
      <span>精密匹配 <b>${n1}</b></span>
      <span>待确认 <b>${n2}</b></span>
      <span>未找到 <b>${n3}</b></span>
    </div>
    ${src.partial || src.note ? `<div class="imp-warn">${esc(src.note || '该来源只返回了部分曲目，建议改用本地导出文件导入完整歌单。')}</div>` : ''}
    ${r.order === 'swap' ? '<div class="imp-hint">已按「歌名 - 歌手」方向解析（自动判定）。</div>' : ''}
    <div class="imp-row">
      <input class="imp-in" id="impName" placeholder="歌单名称" value="${esc(state.imp.name)}" style="flex:1">
      <select class="imp-in" id="impTarget" style="width:190px">${targets}</select>
    </div>
    ${tier('l1', '① 精密匹配', '歌名与作者都严格对上，默认纳入')}
    ${tier('l2', '② 歌名对上、作者对不上', '默认不选，勾选后才加入，绝不擅自合并')}
    ${tier('l3', '③ 本地音源未找到', '默认不选，可手动搜索指定，绝不静默丢弃')}
    <div class="imp-foot">
      <span class="grow">已勾选 <b>${chosen}</b> 首</span>
      <button class="btn sm" data-imp="reset">重新导入</button>
      <button class="btn primary" data-imp="commit">导入所选</button>
    </div>
  </div>`;
}

function renderImport() {
  const box = $('#importBody');
  if (!box) return;
  if (!state.imp) impReset();
  const s = state.imp;
  // 重绘前把用户已编辑的字段收回来：点候选 / 勾选都会整块重建 DOM，
  // 不回收的话刚输入的歌单名、凭据会悄悄回到旧值。
  const nm = box.querySelector('#impName'); if (nm) s.name = nm.value;
  const tg = box.querySelector('#impTarget'); if (tg) s.target = tg.value;
  const tk = box.querySelector('#impToken'); if (tk) s.enhance.token = tk.value.trim();
  const uid = box.querySelector('#impUserid'); if (uid) s.enhance.userid = uid.value.trim();
  const en = box.querySelector('#impEnhanceOn'); if (en) s.enhance.enabled = en.checked;
  box.innerHTML = s.phase === 'running' ? impProgressHtml()
    : s.phase === 'result' && s.result ? impResultHtml() : impInputHtml();
  if (s.phase === 'input') loadImportVersion();
}

function renderImportProgress() {
  const s = state.imp;
  const t = $('#impProgText'), bar = $('#impProgBar');
  if (t) t.textContent = `正在逐条核对歌名与作者… ${s.done}/${s.total || '?'}`;
  if (bar) bar.style.width = (s.total ? Math.round(s.done / s.total * 100) : 0) + '%';
}

async function loadImportVersion() {
  try {
    const d = await getJson('/api/update/check');
    const u = d.data || {};
    const el = $('#impVer');
    if (el) el.textContent = `规则版本 ${u.rules_version || '?'} · 客户端 v${u.client_version || '?'}` +
      (u.degraded && u.degraded.length ? ' · 规则文件降级' : '');
  } catch (e) { /* 版本信息只是提示，失败不打断导入 */ }
}

/* ------------------------------------------------------------------ 更新追踪
   后台线程每 6h 查一次 GitHub Releases，这里只轮询它缓存的结论（秒回、不打 GitHub）。
   提醒三层：左侧「设置」红点 → 启动 toast → 设置页「更新」区块；绝不自动下载。 */
function updDismissed() {
  return state.settings.update_dismissed || '';
}

function updTipText() {
  const u = state.update;
  const cur = state.version ? `当前 v${state.version}` : '';
  if (!u) return `还没检查过${cur ? ' · ' + cur : ''}`;
  if (u.has_update) return `发现新版本 ${u.latest}${cur ? ' · ' + cur : ''}，去发布页下载`;
  if (u.error) return `上次检查失败（网络不可达）${cur ? ' · ' + cur : ''}`;
  if (u.latest) return `已是最新${cur ? ' · ' + cur : ''}`;
  return `还没检查过${cur ? ' · ' + cur : ''}`;
}

function paintUpdateBadge() {
  const u = state.update;
  const on = !!(u && u.has_update && u.latest !== updDismissed());
  document.querySelectorAll('[data-nav="settings"]').forEach((el) => {
    el.classList.toggle('has-update', on);
  });
}

function paintUpdateSection() {
  const tip = $('#updTip');
  if (tip) tip.textContent = updTipText();
  const show = !!(state.update && state.update.has_update);
  const open = $('#updOpen');
  if (open) open.hidden = !show;
  const dismiss = $('#updDismiss');
  if (dismiss) dismiss.hidden = !(show && state.update.latest !== updDismissed());
  paintUpdateAssets();
  paintUpdateBadge();     // 忽略/发现新版本都可能改红点，统一在这里兜一遍
}

/* 直链 / 镜像行：打不开 GitHub 的用户也能拿链接去任意下载器。
   「下载」走应用内通道：后端流式下载 + SHA-256 强制校验，文件落到下载目录，
   替换 / 运行由用户手动完成（不碰运行中的 exe，砖不了机）。 */
function dlLabel(url) {
  const d = state.updateDl;
  if (d && d.url === url) {
    if (d.state === 'running') {
      const pct = d.total ? Math.min(100, Math.round(d.got / d.total * 100)) : null;
      return pct === null ? '下载中…' : `${pct}%`;
    }
    if (d.state === 'done') return '重新下载';
    if (d.state === 'error') return '重试';
  }
  return '下载';
}

function paintUpdateAssets() {
  const box = $('#updAssets');
  if (!box) return;
  const u = state.update;
  const assets = (u && u.has_update ? (u.assets || []) : []);
  const dl = state.updateDl;
  const rows = assets.map((a) => {
    const urls = [{ label: 'GitHub 直链', url: a.url }].concat(
      (a.mirrors || []).map((m, i) => ({ label: `镜像 ${i + 1}`, url: m })));
    const sha = a.sha256
      ? `<p class="tip">SHA-256 前 16 位 <code>${esc(String(a.sha256).slice(0, 16))}…</code>，下载完成后自动比对</p>`
      : '<p class="tip">远端未提供 SHA-256，请留意下载来源</p>';
    const prog = dl && dl.state === 'running'
      ? `<p class="tip">${fmtSize(dl.got)}${dl.total ? ' / ' + fmtSize(dl.total) : ''} · ${fmtSpeed(dl.speed) || '…'}</p>`
      : '';
    const doneTip = (dl && dl.state === 'done' && dl.path) ? `
      <p class="tip">${dl.verified ? 'SHA-256 已通过 · ' : ''}${esc(dl.path)}</p>
      ${IS_ANDROID
        ? `<div class="field-acts"><button class="btn sm" data-act="upd-install" data-path="${esc(dl.path)}">安装更新</button></div>`
        : '<p class="tip">手动运行即可完成更新</p>'}` : '';
    const errTip = dl && dl.state === 'error'
      ? `<p class="tip">下载失败：${esc(dl.error || '')}（可换镜像再试）</p>`
      : '';
    const lines = urls.map((x) => `
      <div class="field-acts" style="margin-top:4px">
        <button class="btn sm" data-act="upd-open-url" data-url="${esc(x.url)}">${esc(x.label)}</button>
        <button class="btn sm ghost" data-act="upd-dl" data-url="${esc(x.url)}" data-sha="${esc(a.sha256 || '')}"${dl && dl.state === 'running' ? ' disabled' : ''}>${dlLabel(x.url)}</button>
        <button class="btn sm ghost" data-act="upd-copy" data-url="${esc(x.url)}">复制</button>
      </div>`).join('');
    return `
      <div class="field" style="display:block">
        <div><label>${esc(a.name || '下载')}</label>${sha}${prog}${doneTip}${errTip}</div>
        ${lines}
      </div>`;
  });
  const none = u && u.has_update && !assets.length
    ? '<p class="tip">远端未提供直链，请从发布页下载</p>' : '';
  box.innerHTML = rows.join('') + none;
}

function openExternal(url) {
  const u = String(url || '');
  if (!/^https?:\/\//i.test(u)) return;
  if (IS_ANDROID && window.ElysiumAndroid && window.ElysiumAndroid.openUrl) {
    window.ElysiumAndroid.openUrl(u);      // Android WebView 里 window.open 不可靠，走原生 Intent
  } else if (window.pywebview && window.pywebview.api && window.pywebview.api.open_url) {
    window.pywebview.api.open_url(u);      // WebView2 里交给系统默认浏览器
  } else {
    window.open(u, '_blank');
  }
}

async function copyText(t) {
  try {
    await navigator.clipboard.writeText(t);
    return true;
  } catch (e) {
    // WebView2 旧内核 / 非安全上下文兜底：隐藏 textarea + execCommand
    const ta = document.createElement('textarea');
    ta.value = t;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e2) { ok = false; }
    ta.remove();
    return ok;
  }
}

let updDlTimer = null;
function pollUpdateDl() {
  clearTimeout(updDlTimer);
  getJson('/api/update/download').then((d) => {
    const prev = state.updateDl;
    state.updateDl = d.data || { state: 'idle' };
    if (prev && prev.state === 'running') {          // 只在状态跃迁时弹，刷新页面不重复打扰
      if (state.updateDl.state === 'done') {
        toast(IS_ANDROID ? '新版本已下载完成，去「更新」里点「安装更新」'
                         : '新版本已下载到下载目录，手动运行即可完成更新');
      }
      if (state.updateDl.state === 'error') toast('下载失败：' + (state.updateDl.error || ''), 'err');
    }
    paintUpdateAssets();
    if (state.updateDl.state === 'running') updDlTimer = setTimeout(pollUpdateDl, 1000);
  }).catch(() => {
    if (state.updateDl && state.updateDl.state === 'running') {
      updDlTimer = setTimeout(pollUpdateDl, 3000);   // 网络抖动重试，别把进度条弄丢
    }
  });
}

async function loadUpdateStatus(refresh) {
  try {
    const d = await getJson('/api/update/status' + (refresh ? '?refresh=1' : ''));
    state.update = d.data || null;
    paintUpdateBadge();
    paintUpdateSection();
    const u = state.update;
    if (u && u.has_update && !state._updToastShown && u.latest !== updDismissed()) {
      state._updToastShown = true;
      toast(`发现新版本 ${u.latest}，设置页可查看`);
    }
  } catch (e) { /* 更新提示失败不打扰主流程 */ }
}

async function startImportPreview() {
  const ta = $('#impText');
  const text = String((ta && ta.value) || '').trim();
  if (!text) { toast('先粘贴内容或选一个文件', 'err'); return; }
  const hasUrl = /https?:\/\//i.test(text);
  const e = state.imp.enhance;
  state.imp.fileText = text;
  state.imp.phase = 'running';
  state.imp.done = 0; state.imp.total = 0; state.imp.task = '';
  renderImport();
  try {
    const d = await post('/api/import/preview', {
      text, filename: hasUrl ? '' : state.imp.filename,
      enhance: { enabled: !!e.enabled, token: e.token, userid: e.userid },
    });
    state.imp.task = d.data.task_id;
    pollImport(d.data.task_id);
  } catch (err) {
    state.imp.phase = 'input'; renderImport();
    toast(err.message || '解析失败', 'err');
  }
}

function pollImport(tid) {
  if (state.impTimer) clearInterval(state.impTimer);
  state.impTimer = setInterval(async () => {
    let d;
    try { d = await getJson('/api/import/status?id=' + encodeURIComponent(tid)); }
    catch (e) { return; }
    const s = d.data || {};
    state.imp.done = s.done || 0;
    state.imp.total = s.total || 0;
    if (s.state === 'running') { renderImportProgress(); return; }
    clearInterval(state.impTimer); state.impTimer = 0;
    if (s.state === 'done') {
      state.imp.result = s.result;
      state.imp.phase = 'result';
      const src = s.result.source || {};
      state.imp.name = src.name || (state.imp.filename
        ? state.imp.filename.replace(/\.[^.]+$/, '') : '') || '导入歌单';
      renderImport();
    } else if (s.state === 'cancelled') {
      state.imp.phase = 'input'; renderImport(); toast('已取消');
    } else {
      state.imp.phase = 'input'; renderImport();
      toast(s.error || '解析失败', 'err');
    }
  }, 600);
}

function impFind(tier, i) {
  const b = (state.imp.result && state.imp.result.buckets) || {};
  return (b[tier] || []).find((x) => String(x.index) === String(i)) || null;
}

async function commitImport() {
  const r = state.imp.result;
  if (!r) return;
  const items = [];
  let skipped = 0;
  for (const t of ['l1', 'l2', 'l3']) {
    for (const x of (r.buckets[t] || [])) {
      if (!x.chosen) continue;
      const it = x.item || (x.candidates && x.candidates[x.selected]) || null;
      if (it && it.platform && it.id) items.push(it);
      else skipped++;
    }
  }
  if (!items.length) { toast('没有勾选任何可导入的曲目', 'err'); return; }
  const name = String(($('#impName') || {}).value || state.imp.name || '导入歌单').trim();
  const target = ($('#impTarget') || {}).value || '';
  const src = r.source || {};
  try {
    const d = await post('/api/import/commit', {
      name, target_id: target, items,
      source: {
        mode: src.mode, platform: src.platform, label: src.label,
        filename: src.filename, name: src.name, partial: src.partial,
        note: src.note, rules_version: r.rules_version,
      },
    });
    const st = await getJson('/api/store');
    state.playlists = st.playlists || [];
    renderSide(); render();
    $('#importDrawer').hidden = true;
    go({ name: 'playlist', id: d.data.id });
    toast(`已导入 ${d.data.added} 首` + (skipped ? ` · ${skipped} 条未选定已跳过` : ''));
    impReset();
  } catch (err) {
    toast(err.message || '导入失败', 'err');
  }
}

async function onImportClick(e) {
  const el = e.target.closest('[data-imp]');
  if (!el) return;
  const act = el.dataset.imp;
  const i = el.dataset.i;
  switch (act) {
    case 'file': {
      const f = $('#impFile');
      if (f) f.click();
      break;
    }
    case 'start': await startImportPreview(); break;
    case 'cancel': {
      if (state.imp.task) { try { await post('/api/import/cancel', { id: state.imp.task }); } catch (e2) {} }
      if (state.impTimer) { clearInterval(state.impTimer); state.impTimer = 0; }
      state.imp.phase = 'input'; renderImport(); toast('已取消');
      break;
    }
    case 'reset': impReset(); renderImport(); break;
    case 'cand': {
      const x = impFind('l2', i);
      if (!x) break;
      x.selected = Number(el.dataset.c);
      x.item = x.candidates[x.selected] || null;
      renderImport();
      break;
    }
    case 'manual-search': {
      const inp = document.querySelector(`[data-imp-field="mq"][data-i="${i}"]`);
      const q = String((inp && inp.value) || (state.imp.manual[i] || {}).q || '').trim();
      if (!q) { toast('先输入要查找的歌名', 'err'); break; }
      try {
        const d = await rpc('search', { keyword: q, page: 1, size: 10 });
        state.imp.manual[i] = { q, list: (d.list || []).slice(0, 6) };
        renderImport();
      } catch (err) { toast(err.message || '搜索失败', 'err'); }
      break;
    }
    case 'manual-pick': {
      const x = impFind('l3', i);
      const m = state.imp.manual[i] || {};
      const c = (m.list || [])[Number(el.dataset.c)];
      if (!x || !c) break;
      x.item = c; x.chosen = true;
      renderImport();
      break;
    }
    case 'commit': await commitImport(); break;
    case 'health': {
      const box = $('#impHealth');
      if (box) box.textContent = '正在检查三家接口…';
      try {
        const d = await getJson('/api/providers/health');
        const u = d.data || {};
        if (box) box.innerHTML = (u.providers || []).map((p) =>
          `<div class="imp-ok">${p.ok ? '✓' : '!'} ${esc(p.label)} · ${p.tracks} 首 ${esc(p.error || '')}</div>`).join('')
          + `<div class="imp-ver">规则 ${esc(u.rules_version || '?')} · ${u.ok ? '全部正常' : '有通道降级（不影响本地文件导入）'}</div>`;
      } catch (err) { if (box) box.textContent = '检查失败：' + err.message; }
      break;
    }
    case 'update': {
      try {
        const d = await getJson('/api/update/check');
        const u = d.data || {};
        const rm = u.remote;
        toast(rm && rm.has_update ? '发现新规则版本，请更新客户端或替换 providers/ 规则文件'
          : (rm === 'not_configured' ? `已是本地最新 · 规则 ${u.rules_version}` : '远端版本检查暂不可用'));
      } catch (err) { toast(err.message || '检查失败', 'err'); }
      break;
    }
    default: break;
  }
}

function onImportChange(e) {
  const el = e.target.closest('[data-imp-field]');
  if (!el) return;
  const f = el.dataset.impField;
  if (f === 'file') {
    const file = el.files && el.files[0];
    if (!file) return;
    file.arrayBuffer().then((buf) => {
      let text = new TextDecoder('utf-8').decode(buf);
      // 酷狗旧版 .kgl 常见 GBK / windows-1252，UTF-8 解码会出现替换字符，换编码重读
      if ((text.match(/\uFFFD/g) || []).length > 0) {
        try { text = new TextDecoder('gb18030').decode(buf); } catch (e2) { /* 保留 UTF-8 结果 */ }
      }
      state.imp.filename = file.name;
      state.imp.fileText = text;
      const ta = $('#impText'); if (ta) ta.value = text;
      const fn = $('#impFileName');
      if (fn) fn.textContent = `${file.name} · ${text.length} 字`;
    }).catch(() => toast('文件读取失败', 'err'));
    return;
  }
  if (f === 'enhance') { state.imp.enhance.enabled = !!el.checked; return; }
  if (f === 'token') { state.imp.enhance.token = String(el.value || '').trim(); return; }
  if (f === 'userid') { state.imp.enhance.userid = String(el.value || '').trim(); return; }
  if (f === 'mq') {
    state.imp.manual[el.dataset.i] = Object.assign({}, state.imp.manual[el.dataset.i], { q: el.value });
    return;
  }
  if (f === 'pick') {
    const x = impFind(el.dataset.tier, el.dataset.i);
    if (!x) return;
    // L3 没有选定曲目时不许勾上，避免「勾了却导不进去」的假状态
    if (el.checked && el.dataset.tier === 'l3' && !x.item) {
      el.checked = false;
      toast('先手动查找并选中一首歌', 'err');
      return;
    }
    x.chosen = !!el.checked;
    if (x.chosen && !x.item && (x.candidates || []).length) x.item = x.candidates[x.selected || 0];
    renderImport();
  }
}

/* ------------------------------------------------------------------ 播放引擎 2.0
   单 <audio> 升级为「双元素 + Web Audio 图」，为 gapless / crossfade / EQ 服务。

   两条铁律：
   1. `audio()` 永远返回**当前活动的那个元素** —— 进度、音量、歌词、SMTC、
      续播那几百行代码一行都不用改，它们本来就是在读「正在响的那个」。
   2. 引擎关掉时退回 1.x 的原生单元素路径，行为完全一致。不是「旁路一下看看」，
      而是把元素整个重建 —— Web Audio 一旦接管就不可撤销，只有重建才真的回到旧路径。

   音频图（两元素各一个 Gain 做交叉，之后汇入同一条 EQ 链）：

       #audio   → srcA → gainA ┐
                               ├→ eq[0..9] → master → destination
       #audio-b → srcB → gainB ┘

   gapless 的实现不是「等 ended 再 play」（那有 200ms 启动空档），而是
   「提前把下一首启动、增益压到 0、到点开闸淡入」——声音在 A 结束的瞬间接上，
   静音空洞为 0。crossfade 就是把这个开闸过程拉长到 0.3~2s。 */
const EQ_FREQS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
const EQ_PRESETS = {
  flat: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  bass: [6, 5, 3.5, 1.5, 0, 0, 0, 0, 0, 0],
  vocal: [-2, -1.5, -0.5, 1, 2.5, 3.5, 3.5, 2, 0.5, 0],
  classical: [3, 2.5, 1.5, 0.5, 0, 0, 0.5, 1.5, 2.5, 2.5],
  pop: [-1.5, -1, 0.5, 1.5, 2.5, 2, 0.5, -0.5, 0, 0.5],
  rock: [4.5, 3.5, 2, -0.5, -1, -0.5, 1.5, 2.5, 3.5, 3.5],
};
const EQ_LABEL = {
  flat: '平直', bass: '低音增强', vocal: '人声',
  classical: '古典', pop: '流行', rock: '摇滚', custom: '自定义', autoeq: '导入',
};
const ENG_LEAD = 0.16;        // gapless 开闸提前量：160ms 的双向淡入淡出
const PRELOAD_AT = 8;         // 剩余多少秒时把下一首塞进备用元素

const ENG = {
  on: false, ctx: null, master: null, eq: [], els: [], gains: [], srcs: [], louds: [],
  preamp: null, pbTimer: null,
  slot: 0, pre: null, cross: ENG_LEAD, gapless: true, eqTimer: null,
};

const engActive = () => (ENG.on ? ENG.els[ENG.slot] : $('#audio'));
const engOther = () => (ENG.on ? ENG.els[1 - ENG.slot] : null);
const audio = () => engActive();
const engGainOf = (el) => {
  const i = ENG.els.indexOf(el);
  return i < 0 ? null : ENG.gains[i];
};

/** 引擎开关没显式设过时：桌面默认开，Android 默认关（P4.0 只做了桌面 spike） */
function engWant() {
  const v = state.settings && state.settings.engine_v2;
  if (v === false || v === 0 || v === 'false') return false;
  if (v === true || v === 1 || v === 'true') return true;
  return !IS_ANDROID;
}

/** 交叉时长：crossfade 设置优先，否则取 gapless 的 160ms；两者都关就是 0（回 ended 切） */
function engCrossSeconds() {
  const cf = Number((state.settings && state.settings.crossfade_ms) || 0);
  if (cf > 0) return Math.min(2000, Math.max(300, cf)) / 1000;
  return ENG.gapless ? ENG_LEAD : 0;
}

function engNewEl(id, preload) {
  const el = document.createElement('audio');
  el.id = id;
  el.preload = preload;
  el.setAttribute('playsinline', '');   // Android 不弹全屏播放器接管
  document.body.appendChild(el);
  return el;
}

function engVolume(v) {
  const val = Math.max(0, Math.min(1, Number(v) || 0));
  if (ENG.on) ENG.els.forEach((el) => { try { el.volume = val; } catch (e) { /* ignore */ } });
  else { const el = $('#audio'); if (el) el.volume = val; }
}

function engResume() {
  if (!ENG.on || !ENG.ctx) return;
  if (ENG.ctx.state === 'suspended') ENG.ctx.resume().catch(() => {});
}

function engBuild(elA, elB) {
  try {
    const CE = window.AudioContext || window.webkitAudioContext;
    if (!CE) return false;
    const ctx = new CE();
    const master = ctx.createGain();
    master.gain.value = 1;
    const eq = EQ_FREQS.map((f) => {
      const b = ctx.createBiquadFilter();
      b.type = 'peaking';
      b.frequency.value = f;
      b.Q.value = 1.0;
      b.gain.value = 0;
      return b;
    });
    for (let i = 1; i < eq.length; i += 1) eq[i - 1].connect(eq[i]);
    eq[eq.length - 1].connect(master);
    master.connect(ctx.destination);

    const preamp = ctx.createGain();   // 前级：自动补偿 + 手动增益（发烧客 B-1），EQ 前统一一道闸
    preamp.gain.value = 1;

    const els = [elA, elB];
    const gains = [];
    const srcs = [];
    const louds = [];
    for (let i = 0; i < els.length; i += 1) {
      const src = ctx.createMediaElementSource(els[i]);   // 每个元素只能接一次
      const g = ctx.createGain();
      const lg = ctx.createGain();   // 响度预增益：mode=track 时按实测 LUFS 预置，跟曲走
      lg.gain.value = 1;
      src.connect(g);
      g.connect(lg);
      lg.connect(preamp);
      preamp.connect(eq[0]);
      srcs.push(src);
      gains.push(g);
      louds.push(lg);
    }
    Object.assign(ENG, { on: true, ctx, master, preamp, eq, els, gains, srcs, louds, slot: 0 });
    return true;
  } catch (e) {
    return false;                          // 老内核 / Web Audio 被禁用：静默降级
  }
}

/** 实际生效的段表（eq_bands 唯一真相，≤10 段）。后端写入时已校验过，
    这里再做一层防御性钳制 —— data.json 手改坏值不该有路径摸到音频图。 */
/** 图形推子（老数据）→ 参数段迁移：
    把 eq_gains 里非零的段映射为同频率 peaking（Q=1）——与图形推子的
    BiquadFilter(peaking, Q=1) 逐双二次等价，迁移前后听感完全一致。
    只迁移一次：已有参数段（或 eq_bands 里已有内容）直接跳过；全 0 也不迁移。 */
function migrateEqToBands() {
  const s = state.settings || {};
  if (Array.isArray(s.eq_bands) && s.eq_bands.length) return;
  const gains = Array.isArray(s.eq_gains) ? s.eq_gains : [];
  const bands = [];
  for (let i = 0; i < EQ_FREQS.length; i++) {
    const db = Math.max(-12, Math.min(12, Number(gains[i]) || 0));
    if (Math.abs(db) > 0.001) bands.push({ type: 'peaking', f: EQ_FREQS[i], q: 1, db });
  }
  if (!bands.length) return;
  s.eq_bands = bands;
  s.eq_preset = 'custom';
  postSettings({ eq_bands: bands, eq_preset: 'custom' })
    .then(() => toast('图形推子调音已迁移为参数段，可逐段精修'))
    .catch(() => {});
}

function engBands() {
  const v = (state.settings && state.settings.eq_bands) || [];
  const out = [];
  for (const b of (Array.isArray(v) ? v : [])) {
    if (!b || typeof b !== 'object') continue;
    const f = Number(b.f);
    const q = Number(b.q);
    const db = Number(b.db);
    const type = (b.type === 'lowshelf' || b.type === 'highshelf') ? b.type : 'peaking';
    if (!(Number.isFinite(f) && Number.isFinite(q) && Number.isFinite(db))) continue;
    out.push({
      type,
      f: Math.max(20, Math.min(20000, f)),
      q: Math.max(0.1, Math.min(10, q)),
      db: Math.max(-12, Math.min(12, db)),
    });
    if (out.length >= 10) break;
  }
  return out;
}

/** 自动补偿量：抵掉段表里拉得最高的正增益，EQ 推再高叠加起来也过不了 0dB（B-3） */
function engAutoPreampDb(dbs) {
  if (state.settings.eq_auto_preamp === false) return 0;
  const maxDb = (dbs || []).reduce((m, v) => Math.max(m, Number(v) || 0), 0);
  return -Math.max(0, maxDb);
}

function engApplyEq(immediate) {
  /* 曲线每次 EQ 改动都重画：画布只在设置抽屉打开时存在（getElementById 空过，零成本） */
  paintEqCurve();
  if (!ENG.on) return;
  const on = state.settings.eq_enabled === true;
  const now = ENG.ctx.currentTime;
  const bands = on ? engBands() : null;   // null = 全 identity（EQ 关闭 = 直通）
  /* 10 个 BiquadFilter 节点复用（B-2/B-4）：段表重配 type/frequency/Q/gain，
     不足 10 段的余下节点落 identity；图不重建、不做节点动态增删 —— 加减段只是重配。
     只有 gain 走平滑，type/frequency/Q 是瞬跳：切预设瞬间可能有一声轻「咔」，
     10 节点复用的固有代价，实测可感度低。 */
  ENG.eq.forEach((b, i) => {
    const bd = bands ? bands[i] : null;
    const type = bd ? bd.type : 'peaking';
    const f = bd ? bd.f : EQ_FREQS[i];
    const q = bd ? bd.q : 1.0;
    const db = bd ? bd.db : 0;
    try {
      b.type = type;
      b.frequency.value = f;
      b.Q.value = q;
      b.gain.cancelScheduledValues(now);
      if (immediate) b.gain.setValueAtTime(db, now);
      else b.gain.setTargetAtTime(db, now, 0.03);   // 平滑过渡，切换预设不爆音
    } catch (e) {
      try { b.gain.value = db; } catch (e2) { /* ignore */ }
    }
  });
  /* 前级：自动补偿（抵掉最高拉升的正增益）+ 手动前级；EQ 关闭时恒 0dB */
  engApplyPreamp(bands ? bands.map((x) => x.db) : null, on, immediate);
}

/** 前级增益：自动补偿 + 手动前级，setTargetAtTime 平滑防爆音（B-3）。
    active = EQ 启用（关闭时恒 0dB）。
    自动补偿抵掉段表里拉得最高的正增益，EQ 推再高叠加起来也过不了 0dBFS。
    响度增益挂在各槽 louds 节点上（跟曲走、钳 ±15dB），与本节点分层；
    极端叠加（补偿关闭 + 段表全负 + 手动 +12 + 响度 +15）Web Audio 全程
    浮点运算，只在设备端取整钳一次，不会中途削波（B-5）。 */
function engApplyPreamp(dbs, active, immediate) {
  if (!ENG.on || !ENG.preamp) return;
  const auto = active ? engAutoPreampDb(dbs) : 0;
  const manual = active ? Math.max(-12, Math.min(12, Number(state.settings.eq_preamp) || 0)) : 0;
  const db = Math.max(-24, Math.min(12, auto + manual));
  const lin = Math.pow(10, db / 20);
  try {
    const now = ENG.ctx.currentTime;
    ENG.preamp.gain.cancelScheduledValues(now);
    if (immediate) ENG.preamp.gain.setValueAtTime(lin, now);
    else ENG.preamp.gain.setTargetAtTime(lin, now, 0.03);
  } catch (e) {
    try { ENG.preamp.gain.value = lin; } catch (e2) { /* ignore */ }
  }
}

/* ---------------------------------------------------------------- 发烧客·响度归一化 */
/* 按曲目实测响度（EBU R128 / ITU-R BS.1770-4）预置增益：实测过的歌播起来响度一致，
   没实测的原样播放 —— 和音质徽标同一条铁律：没实测就不冒充。
   测量跟播后台做（整曲解码 → K 加权 → 400ms 窗 / 100ms 步门控），一次一首、切歌作废；
   结果走 loudness_set 落 data.json（上限 5000 条由后端按时间淘汰）。 */

let LOUD_JOB = 0;                 // 令牌：切歌后旧测量的后续步骤全部作废
let LOUD_FETCH = null;            // 在途下载，切歌即断
let LOUD_DEC = null;              // 解码用 OfflineAudioContext（顺带统一重采样到 48k）

function loudTargetVal() {
  return Math.max(-40, Math.min(-6, Math.round(Number(state.settings.loudness_target) || -18)));
}

/** 当前曲该预置的增益 dB（没开 / 没实测 / 值离谱 = 0，绝不猜） */
function loudGainDb(item) {
  if (!item || (state.settings.loudness_mode || 'off') !== 'track') return 0;
  const rec = (state.loudness || {})[`${item.platform}:${item.id}`];
  if (!rec || !Number.isFinite(rec.lufs)) return 0;
  return Math.max(-15, Math.min(15, loudTargetVal() - rec.lufs));
}

/** 预置增益跟曲走：换曲直接置位（不带上一首的拖尾），运行中改设置用平滑过渡 */
function engSetLoudness(item, slot, smooth) {
  if (!ENG.on || !ENG.louds || !ENG.louds.length) return;
  const node = ENG.louds[(slot == null || slot < 0) ? ENG.slot : slot];
  if (!node) return;
  const lin = Math.pow(10, loudGainDb(item) / 20);
  try {
    const now = ENG.ctx.currentTime;
    if (smooth) node.gain.setTargetAtTime(lin, now, 0.05);
    else node.gain.setValueAtTime(lin, now);
  } catch (e) {
    try { node.gain.value = lin; } catch (e2) { /* ignore */ }
  }
}

function loudPaintTarget() {
  const el = $('#setLoudVal');
  if (el) el.textContent = `−${Math.abs(loudTargetVal())} LUFS`;
}

function loudPaintCount() {
  const el = $('#setLoudCount');
  if (el) el.textContent = String(Object.keys(state.loudness || {}).length);
}

function loudNudgeTarget(d) {
  const v = Math.max(-40, Math.min(-6, loudTargetVal() + d));
  state.settings.loudness_target = v;
  postSettings({ loudness_target: v });
  loudPaintTarget();
  engSetLoudness(state.playing, null, true);
}

/* BS.1770-4 的 48kHz 标准 K 加权两级系数：stage1 高频搁板(+4dB) + stage2 RLB 高通。
   直接按系数手写双二阶，不借 Web Audio 的 highshelf/highpass 近似（曲线不一致）。
   系数取自 libebur128 的设计常数（f0=38.1355 Q=0.50033 RBJ 双二阶）在 48kHz 的精确
   解 —— a2 抄成 0.9900422… 会让极点落到 1.0005，十几秒就爆到 1e48（实测过）。 */
const KWB = [
  [1.53512485958697, -2.69169618940638, 1.19839281085285, -1.69065929318241, 0.73248077421585],
  [1.0, -2.0, 1.0, -1.99004745483398, 0.99007225036621],
];

/* 对一段已重采样到 48k 的声道数据做 K 加权滤波，返回每 100ms 块的 Σy²（两声道共用调用）。
   state = 滤波器跨块状态 {x1,x2,y1,y2 × 2 级}，块间续着用。 */
function kwChunk(x, from, to, state2) {
  const [b0, b1, b2, a1, a2] = KWB[0];
  const [c0, c1, c2, d1, d2] = KWB[1];
  let s1x1 = state2.s1x1, s1x2 = state2.s1x2, s1y1 = state2.s1y1, s1y2 = state2.s1y2;
  let s2x1 = state2.s2x1, s2x2 = state2.s2x2, s2y1 = state2.s2y1, s2y2 = state2.s2y2;
  let acc = 0;
  for (let i = from; i < to; i += 1) {
    const yi = b0 * x[i] + b1 * s1x1 + b2 * s1x2 - a1 * s1y1 - a2 * s1y2;
    s1x2 = s1x1; s1x1 = x[i]; s1y2 = s1y1; s1y1 = yi;
    const y = c0 * yi + c1 * s2x1 + c2 * s2x2 - d1 * s2y1 - d2 * s2y2;
    s2x2 = s2x1; s2x1 = yi; s2y2 = s2y1; s2y1 = y;
    acc += y * y;
  }
  state2.s1x1 = s1x1; state2.s1x2 = s1x2; state2.s1y1 = s1y1; state2.s1y2 = s1y2;
  state2.s2x1 = s2x1; state2.s2x2 = s2x2; state2.s2y1 = s2y1; state2.s2y2 = s2y2;
  return acc;
}

/** EBU R128 集成响度（LUFS）。分块算、每 2s 让出主线程一次，5 分钟的歌也不卡 UI。 */
async function ebur128Lufs(ab, my) {
  const AC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (!AC) return null;
  try {
    LOUD_DEC = LOUD_DEC || new AC(2, 1, 48000);
    const raw = await LOUD_DEC.decodeAudioData(ab);      // 解码顺带重采样到 48k（BS.1770 系数按 48k 定死）
    if (my !== LOUD_JOB || raw.numberOfChannels < 1 || raw.numberOfChannels > 2) return null;
    const data = [];
    for (let c = 0; c < raw.numberOfChannels; c += 1) data.push(raw.getChannelData(c));
    const n = raw.length;
    const CH = 4800;                                     // 100ms 一块
    const nblk = Math.ceil(n / CH);
    const sums = new Float64Array(nblk);                 // 每块 Σy²（两声道相加）
    const st = data.map(() => ({ s1x1: 0, s1x2: 0, s1y1: 0, s1y2: 0, s2x1: 0, s2x2: 0, s2y1: 0, s2y2: 0 }));
    for (let b = 0; b < nblk; b += 1) {
      const from = b * CH;
      const to = Math.min(n, from + CH);
      let acc = 0;
      for (let c = 0; c < data.length; c += 1) acc += kwChunk(data[c], from, to, st[c]);
      sums[b] = acc;
      if ((b & 31) === 31) {                             // 每 32 块（3.2s）让一次主线程
        if (my !== LOUD_JOB) return null;
        await new Promise((r) => setTimeout(r, 0));
      }
    }
    /* 400ms 窗 = 相邻 4 个 100ms 块（滑动求和）；窗响度 = -0.691 + 10lg(Σy²/19200) */
    const W = 19200;
    const l = [];
    for (let j = 0; j + 4 <= nblk; j += 1) {
      const s = sums[j] + sums[j + 1] + sums[j + 2] + sums[j + 3];
      if (s > 0) l.push(-0.691 + 10 * Math.log10(s / W));
    }
    if (!l.length) return null;
    /* 门控（BS.1770-4）：绝对阈 -70，再按剩余均值 -10 出相对阈 */
    const abs = l.filter((v) => v > -70);
    if (!abs.length) return null;
    const meanAbs = abs.reduce((a, v) => a + Math.pow(10, v / 10), 0);
    const relThr = -0.691 + 10 * Math.log10(meanAbs / abs.length) - 10;
    const keep = abs.filter((v) => v > relThr);
    if (!keep.length) return null;
    const mean = keep.reduce((a, v) => a + Math.pow(10, v / 10), 0);
    return -0.691 + 10 * Math.log10(mean / keep.length);
  } catch (e) {
    return null;                                         // 解码失败 / 中断：静默，下次播放再试
  }
}

/** 跟播实测：mode=track 且这首歌还没记录时，后台下载→解码→算响度→落盘→当前曲即刻生效 */
async function loudMeasure(item) {
  if (!ENG.on || !item) return;                          // 引擎 1.x 没有 Web Audio 链，没处挂增益
  if (item.platform === 'diag' || item.platform === 'work') return;
  if (typeof AbortController !== 'function') return;     // 老内核没有取消能力：不测，播到下次再试
  const key = `${item.platform}:${item.id}`;
  if ((state.loudness || {})[key]) return;
  if ((state.settings.loudness_mode || 'off') !== 'track') return;
  const q = playCandidates(item)[0];
  if (!q) return;
  const my = ++LOUD_JOB;
  if (LOUD_FETCH) { try { LOUD_FETCH.abort(); } catch (e) { /* ignore */ } }
  const ctrl = new AbortController();
  LOUD_FETCH = ctrl;
  try {
    const resp = await fetch(mediaSrc(item, q), { signal: ctrl.signal });
    const ab = await resp.arrayBuffer();
    if (my !== LOUD_JOB) return;
    let lufs = await ebur128Lufs(ab, my);
    if (my !== LOUD_JOB || !Number.isFinite(lufs)) return;
    // 与后端 loudness_set 的钳制口径一致（[-70,0]）：内存与落盘同一份值，
    // 否则极响曲目（integrated > 0 LUFS）重启后增益会跳
    lufs = Math.max(-70, Math.min(0, lufs));
    state.loudness = state.loudness || {};
    state.loudness[key] = { lufs: Math.round(lufs * 10) / 10, at: Math.floor(Date.now() / 1000) };
    post('/api/store', { op: 'loudness_set', payload: { platform: item.platform, id: item.id, lufs } })
      .catch(() => {});
    const p = state.playing;
    if (p && String(p.id) === String(item.id) && p.platform === item.platform) {
      engSetLoudness(p, null, true);                     // 正在播的就是这首：立刻接上增益
    }
    loudPaintCount();
  } catch (e) {
    /* 切歌 abort / 网络失败：静默，下一次播到这首再试 */
  }
}

/** 预设（快速起手）：把图形预设等价为参数段——与图形推子逐双二次等价（同频/同增益/峰/Q=1） */
function engSetPreset(name) {
  const spec = EQ_PRESETS[name] || EQ_PRESETS.flat;
  const bands = [];
  EQ_FREQS.forEach((f, i) => {
    const db = spec[i];
    if (Math.abs(db) > 0.001) bands.push({ type: 'peaking', f, q: 1, db });
  });
  state.settings.eq_bands = bands;
  state.settings.eq_preset = name;
  state.eqSel = bands.length ? 0 : -1;
  postSettings({ eq_bands: bands, eq_preset: name });
  engApplyEq();
  paintEqParam();
  paintEqPreamp();
  paintEqCurve();
}

/* ------------------------------------------------ 发烧客·参数 EQ 与 AutoEq（B/C-3/D 组） */
/* 参数段的值改动走 350ms 防抖（同图形推子，D-5），结构性改动（加减段/换类型/
   切模式）即时落盘 —— 后者用户手感是「点了一下」，拖尾反而让设置页重开时闪旧值。 */

/** 参数段值改动：先落内存 + 立刻听感，落盘防抖。
    定时器到点现读内存、不闭包捕获当时的数组：拖完推子 350ms 内又做了删段/
    导入这类即时落盘的结构操作时，旧定时器会把改动前的段表再写回去。 */
function engParamChanged() {
  state.settings.eq_preset = 'custom';
  engApplyEq();
  paintEqGraphic();
  paintEqPreamp();               // 段增益变了，补偿量/实际读数跟着变
  if (ENG.pbTimer) clearTimeout(ENG.pbTimer);
  ENG.pbTimer = setTimeout(() => postSettings({ eq_bands: state.settings.eq_bands, eq_preset: 'custom' }), 350);
}

/** 结构改动：撤掉挂着的防抖写盘（它带的是旧表），自己即时落盘 */
function engParamStructural() {
  if (ENG.pbTimer) { clearTimeout(ENG.pbTimer); ENG.pbTimer = null; }
  state.settings.eq_preset = 'custom';
  engApplyEq();
  paintEqGraphic();
  paintEqSelBar();
  paintEqPreamp();
  postSettings({ eq_bands: state.settings.eq_bands, eq_preset: 'custom' });
}

function engSetParamBand(i, patch) {
  const bands = engBands();
  if (!bands[i]) return;
  Object.assign(bands[i], patch);
  state.settings.eq_bands = bands;
  engParamChanged();
}

function engAddParamBand() {
  const bands = engBands();
  if (bands.length >= 10) { toast('最多 10 段'); return false; }
  bands.push({ type: 'peaking', f: 1000, q: 1, db: 0 });
  state.settings.eq_bands = bands;
  engParamStructural();
  return true;
}

function engDelParamBand(i) {
  const bands = engBands();
  if (!bands[i]) return;
  bands.splice(i, 1);
  state.settings.eq_bands = bands;
  engParamStructural();
}

function engSetBandType(i, type) {
  const bands = engBands();
  if (!bands[i] || bands[i].type === type) return;
  bands[i].type = type;
  state.settings.eq_bands = bands;
  engParamStructural();
}

function engNudgePreamp(d) {
  const v = Math.max(-12, Math.min(12,
    Math.round(((Number(state.settings.eq_preamp) || 0) + d) * 10) / 10));
  state.settings.eq_preamp = v;
  postSettings({ eq_preamp: v });
  engApplyEq();
  paintEqPreamp();
}

function engSetAutoPreamp(v) {
  state.settings.eq_auto_preamp = !!v;
  postSettings({ eq_auto_preamp: !!v });
  engApplyEq();
  paintEqPreamp();
}

/** 应用档案库里的一份调音（换耳机一键切回）：段表 + 前级整包落，型号名同步 */
function engApplyEqPresetLib(name) {
  const rec = (state.eqpresets || {})[name];
  if (!rec || !Array.isArray(rec.bands) || !rec.bands.length) {
    toast('这份档案没有可用调音段，不能应用', 'err');
    return;
  }
  if (ENG.pbTimer) { clearTimeout(ENG.pbTimer); ENG.pbTimer = null; }   // 别让挂着的防抖把旧段表写回来
  state.settings.eq_mode = 'parametric';
  state.settings.eq_bands = rec.bands;
  state.settings.eq_preamp = Math.max(-12, Math.min(12, Number(rec.preamp) || 0));
  state.settings.eq_headphone = name;
  postSettings({
    eq_mode: 'parametric', eq_bands: rec.bands,
    eq_preamp: state.settings.eq_preamp, eq_headphone: name,
  });
  engApplyEq();
  state.eqSel = 0;
  paintEqParam();
  paintEqPreamp();
  paintEqLib();
  toast(`已切到「${name}」`);
}

/** AutoEq 导入（C-2/C-3）：文本 POST 给后端解析 —— 段表校验口径只在 main.py
    一份，前端不复刻第二遍；拿回段表落参数模式，顺手存一份进档案库。 */
async function eqImportSubmit() {
  const txtEl = $('#eqImportText');
  const hpEl = $('#eqHpModel');
  const txt = (txtEl && txtEl.value) || '';
  const model = ((hpEl && hpEl.value) || '').trim().slice(0, 80);
  if (!txt.trim()) { toast('先粘贴 autoeq.app 导出的 ParametricEQ 文本', 'err'); return; }
  const btn = $('#eqImportGo');
  if (btn) { btn.disabled = true; btn.textContent = '解析中…'; }
  try {
    const d = await post('/api/eq/parse', { text: txt });
    // post() 对「响应不是约定形状」（网关 502 / 非 JSON）不抛错，这里必须自己验：
    // 拿不到段表就停，绝不把用户的当前调音清空
    if (!d || d.ok !== true) throw new Error((d && d.error) || '解析服务没有按约定应答');
    const r = d.data || {};
    const bands = Array.isArray(r.bands) ? r.bands : [];
    if (!bands.length) throw new Error('没有解析到可用调音段，已保留当前设置');
    const preamp = Math.max(-12, Math.min(12, Number(r.preamp) || 0));
    state.settings.eq_mode = 'parametric';
    state.settings.eq_bands = bands;
    state.settings.eq_preamp = preamp;
    state.settings.eq_headphone = model;
    state.settings.eq_preset = 'autoeq';
    postSettings({
      eq_mode: 'parametric', eq_bands: bands, eq_preamp: preamp,
      eq_headphone: model, eq_preset: 'autoeq',
    });
    engApplyEq();
    state.eqSel = 0;
    paintEqParam();
    paintEqPreamp();
    const name = model || 'AutoEq 导入';
    try {
      await post('/api/store', { op: 'eqpreset_set', payload: { name, bands, preamp } });
      state.eqpresets = state.eqpresets || {};
      state.eqpresets[name] = { bands, preamp, at: Math.floor(Date.now() / 1000) };
      paintEqLib();
    } catch (e2) {
      toast(`导入已应用，但存进档案库失败：${e2.message}`, 'err');
    }
    const extra = r.truncated ? `，超 10 段截掉 ${r.truncated} 段` : '';
    toast(`已导入${model ? `「${model}」` : ''} ${bands.length} 段 · 前级 ${eqFmtDb(preamp)} dB${extra}`);
    // 成功即收：盒子还开着容易让人再点一次或以为没生效
    const box = $('#eqImportBox');
    if (box) box.hidden = true;
    const ib = $('#eqImportBtn');
    if (ib) ib.textContent = '导入 AutoEq';
    if (txtEl) txtEl.value = '';
  } catch (e) {
    toast(e.message || '解析失败', 'err');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '解析并应用'; }
  }
}

/** 预载失败也一样要走：拿不到音质候选（缺 minfo）就交给 ended 路径回源补全 */
function engCanChain() {
  if (!ENG.on || !ENG.gapless) return false;
  if (state.mode !== 'order') return false;      // 单曲循环 / 随机不做链式切换
  if (SLEEP.mode === 'track') return false;      // 播完就停，别偷偷预载下一首
  return state.playList.length > 1;
}

function engPreload() {
  const idx = nextIndexOf(1);
  if (idx < 0 || idx === state.playIndex) return;
  const item = state.playList[idx];
  if (!item || !item.id) return;
  const b = engOther();
  if (!b) return;
  // 刚淡出的元素还在收尾：这时候覆写 src 会把淡出腰斩成一段真的静音。
  // 等冷却过去（recycle 跑完）再来 —— 短音频可能等不到，那就交给 ended 路径。
  if (b.__coolUntil && Date.now() < b.__coolUntil) return;
  const cands = playCandidates(item);
  if (!cands.length) return;
  const q = cands[0];
  try {
    b.volume = engActive().volume;
    b.src = mediaSrc(item, q);
    b.load();
    engSetLoudness(item, 1 - ENG.slot);   // 预载那首的预增益提前放好，开闸即用
  } catch (e) { return; }
  ENG.pre = { index: idx, item, q, el: b, at: Date.now() };
}

function engAdopt(index, item, q) {
  state.playIndex = index;
  state.playing = item;
  state.currentQuality = q;
  if (item.platform === 'local' && !item.cover) {
    item.cover = '/api/local/cover?p=' + encodeURIComponent(item.id);
  }
  lastCountedKey = '';                 // 下一首重新计一次「听完」
  paintPlayer(item);
  renderPlaying();
  renderQueue();
  renderNp();
  touchRecent(item);
  const btn = $('#playBtn');
  if (btn) btn.innerHTML = icon('pause');
  setBuffering(false);
}

function engRecycle(el, g, delay) {
  setTimeout(() => {
    if (el === engActive()) return;    // 期间用户又切回来了，别动它
    // 已经被下一次预载征用了：只把增益复位，src 留着别清
    if (ENG.pre && ENG.pre.el === el) {
      try {
        const now = ENG.ctx.currentTime;
        g.gain.cancelScheduledValues(now);
        g.gain.setValueAtTime(1, now);
      } catch (e) { /* ignore */ }
      return;
    }
    try { el.pause(); el.removeAttribute('src'); el.load(); } catch (e) { /* ignore */ }
    delete el.__coolUntil;
    try {
      const now = ENG.ctx.currentTime;
      g.gain.cancelScheduledValues(now);
      g.gain.setValueAtTime(1, now);
    } catch (e) { /* ignore */ }
  }, Math.max(80, delay));
}

/** 手动起播前把两条增益拉回 1：上一轮交叉被打断时可能停在半路 */
function engGainReset() {
  if (!ENG.on) return;
  const now = ENG.ctx.currentTime;
  ENG.gains.forEach((g) => {
    try {
      g.gain.cancelScheduledValues(now);
      g.gain.setValueAtTime(1, now);
    } catch (e) { /* ignore */ }
  });
}

/** 开销闸：备用元素已经开播、增益压到 0，到点把两条 gain 反向拉过去 */
function engCross(remain) {
  const pre = ENG.pre;
  if (!pre || !ENG.on) return;
  const oldEl = engActive();
  const newEl = pre.el;
  if (newEl !== engOther()) { ENG.pre = null; return; }
  const gOld = engGainOf(oldEl);
  const gNew = engGainOf(newEl);
  if (!gOld || !gNew) { ENG.pre = null; return; }
  ENG.pre = null;

  // 交叉时长以设置为准，但不能超过当前曲剩下的时间（短音频 / 用户拖到末尾时）
  const left = Number.isFinite(remain) ? remain : ENG.cross;
  const sec = Math.max(0.06, Math.min(ENG.cross, Math.max(0.06, left)));
  const now = ENG.ctx.currentTime;
  try { newEl.currentTime = 0; } catch (e) { /* 元数据还没到，交给 play() 自己定位 */ }
  const p = newEl.play();
  if (p && p.catch) p.catch(() => {});   // 被自动播放策略拦下就回落到 ended 路径
  try {
    gNew.gain.cancelScheduledValues(now);
    gNew.gain.setValueAtTime(0, now);
    gNew.gain.linearRampToValueAtTime(1, now + sec);
    gOld.gain.cancelScheduledValues(now);
    gOld.gain.setValueAtTime(1, now);
    gOld.gain.linearRampToValueAtTime(0, now + sec);
  } catch (e) {
    try { gNew.gain.value = 1; gOld.gain.value = 0; } catch (e2) { /* ignore */ }
  }

  ENG.slot = 1 - ENG.slot;             // 先换槽：之后 audio() 读到的就是新曲
  engSetLoudness(pre.item, ENG.slot);  // 换槽即置位（预载时已放过一次，这里兜底对齐）
  engAdopt(pre.index, pre.item, pre.q);
  loudMeasure(pre.item);               // 无缝接的下一首也要实测（若有记录会直接跳过）
  oldEl.__coolUntil = Date.now() + sec * 1000 + 250;   // 淡出期不许被预载抢走
  engRecycle(oldEl, gOld, sec * 1000 + 120);
  engResume();
}

/** timeupdate 里调：按剩余时长决定预载 / 开闸 */
function engTick() {
  if (!engCanChain()) return;
  const a = engActive();
  const d = a.duration || 0;
  if (!d || !isFinite(d)) return;
  const remain = d - a.currentTime;
  if (!ENG.pre) {
    // 下限只留 0.5s，不跟交叉时长绑：短音频（试听片段 / 铃声）缓冲慢一点就会
    // 错过预载窗口，那时宁可用一次更短的交叉，也不能掉回 200ms 的 ended 空档。
    if (remain <= PRELOAD_AT && remain > 0.5) engPreload();
    return;
  }
  // 预载刚下发时别急着开闸（给 load() 一点时间）；但已经到底了就不再等
  const waited = Date.now() - (ENG.pre.at || 0);
  if (remain <= ENG.cross && (waited >= 200 || remain < 0.25)) engCross(remain);
}

/** 手动换歌时把备用元素按住：否则预载残留会在新曲开始时冒出来 */
function engHaltOther() {
  if (!ENG.on) return;
  ENG.pre = null;
  const o = engOther();
  if (!o) return;
  try { o.pause(); } catch (e) { /* ignore */ }
  const g = engGainOf(o);
  if (!g) return;
  try {
    const now = ENG.ctx.currentTime;
    g.gain.cancelScheduledValues(now);
    g.gain.setValueAtTime(1, now);
  } catch (e) { /* ignore */ }
}

function engTeardown() {
  ENG.pre = null;
  if (ENG.eqTimer) { clearTimeout(ENG.eqTimer); ENG.eqTimer = null; }
  if (ENG.pbTimer) { clearTimeout(ENG.pbTimer); ENG.pbTimer = null; }
  if (ENG.ctx) { try { ENG.ctx.close(); } catch (e) { /* ignore */ } }
  // 引擎没起来时 ENG.els 是空的，但 DOM 里仍有 #audio —— 一并收走，否则重建会撞 id
  const els = ENG.els.length
    ? ENG.els.slice()
    : Array.from(document.querySelectorAll('#audio, #audio-b'));
  els.forEach((el) => {
    try { el.pause(); el.removeAttribute('src'); el.remove(); } catch (e) { /* ignore */ }
  });
  Object.assign(ENG, {
    on: false, ctx: null, master: null, preamp: null, eq: [], els: [],
    gains: [], srcs: [], louds: [], slot: 0,
  });
}

function engBoot() {
  if (ENG.on) return;              // 幂等：refreshStore 会被多次调用，图只搭一次
  const a = $('#audio');
  if (!a) return;
  ENG.gapless = state.settings.gapless !== false;
  ENG.cross = engCrossSeconds();
  if (!engWant()) { bindAudioEl(a); return; }
  const b = $('#audio-b') || engNewEl('audio-b', 'auto');
  if (!engBuild(a, b)) { bindAudioEl(a); return; }
  engVolume(Number(state.settings.volume ?? 80) / 100);
  bindAudioEl(b);
  bindAudioEl(a);
  engApplyEq(true);
}

/** 音频事件绑定：跟着元素走（引擎切换会整只重建），非活动元素的事件一律不理 */
function bindAudioEl(a) {
  if (!a || a.dataset.engBound === '1') return;
  a.dataset.engBound = '1';
  const mine = () => (ENG.on ? a === engActive() : a === $('#audio'));

  a.addEventListener('play', () => {
    if (!mine()) return;
    engResume();
    $('#playBtn').innerHTML = icon('pause');
    syncNpDock();
    renderPlaying();
    mediaPushMeta(true);           // SMTC / Android 通知栏状态 → playing（即时，不吃节流）
    postLyricNow();
  });
  a.addEventListener('pause', () => {
    if (!mine()) return;
    $('#playBtn').innerHTML = icon('play');
    syncNpDock();
    saveLastTrack(true);
    mediaPushMeta(true);
    postLyricNow();
  });
  a.addEventListener('timeupdate', () => {
    if (!mine()) return;
    paintSeek();
    updateLyricTick();
    postLyricNow();
    mediaPushTick(false);
    if (!a.paused) {
      const d = a.duration || 0;
      // 重听检测：计过数后又回到前 20% 段（单曲循环 / 拖回开头 / 重播），
      // 清掉计数标志，这次听完再计一次 —— 否则同一会话内永远只计 1 次，
      // 「当天听完 2 次进今日缓存」在循环播放下凑不齐。
      const k = state.playing ? songKey(state.playing) : '';
      if (lastCountedKey && lastCountedKey === k && d && a.currentTime < d * 0.2) {
        lastCountedKey = '';
      }
      if (d && a.currentTime / d >= 0.98 && !lastCountedKey) reportPlay(true);
      engTick();                   // 曲末预载 + 开闸，都是这里推进的
    }
  });
  a.addEventListener('ended', () => {
    if (!mine()) return;           // 交叉期间的旧元素由 engRecycle 收拾，不重复切歌
    reportPlay(true);
    if (SLEEP.mode === 'track') {  // 睡眠定时「播完这首就停」：计完数就地停下
      SLEEP.mode = 'off';
      syncSleepUI();
      toast('睡眠定时：已按约定停在曲末');
      return;
    }
    if (state.mode === 'one') {
      a.currentTime = 0;
      a.play().catch(() => {});
      return;
    }
    playNext(1);
  });
  a.addEventListener('error', () => {
    if (!mine()) return;
    if (a.src && !a.dataset.errShown) {
      a.dataset.errShown = '1';
      setBuffering(false);
      setTimeout(() => { delete a.dataset.errShown; }, 3000);
    }
  });
  a.addEventListener('seeking', () => { if (mine()) setBuffering(false); });
  a.addEventListener('waiting', () => { if (mine()) setBuffering(true); });
  a.addEventListener('playing', () => { if (mine()) setBuffering(false); });
  a.addEventListener('loadedmetadata', () => {
    if (!mine()) return;
    setBuffering(false); rememberDur(); paintSeek(); mediaPushTick(true);
  });
  a.addEventListener('seeked', () => {
    if (!mine()) return;
    mediaPushTick(true); postLyricNow();
  });
}

/** 切换引擎开关：重建两个元素，彻底回到 / 离开 Web Audio 路径，并把当前曲目接着放 */
async function engRebuild() {
  const a0 = audio();
  const keep = (state.playing && a0) ? {
    list: state.playList.slice(),
    index: state.playIndex,
    pos: a0.currentTime || 0,
    playing: !a0.paused,
    source: state.queueSource,
  } : null;
  engTeardown();
  engNewEl('audio', 'metadata');
  engBoot();
  if (keep && keep.list.length && keep.index >= 0) {
    await playAt(keep.list, keep.index, {
      position: keep.pos, keepPaused: !keep.playing, source: keep.source,
    });
  }
}

function setBuffering(on) {
  const el = $('#buffering');
  if (el) el.hidden = !on;
}

/* ------------------------------------------------------------------ 系统媒体集成
   页面只维护一份「对外播放状态」，两端各走各的原生通道：
   · 桌面：navigator.mediaSession → Windows SMTC（任务栏媒体浮层 / 锁屏 /
     键盘媒体键 / 蓝牙耳机控制）。WebView2 是 Chromium 内核，原生支持。
   · Android：window.ElysiumAndroid.mediaUpdate → 原生 PlaybackService
     （前台服务 + MediaStyle 通知 + 线控），原生命令经 window.__elysiumMedia
     打回页面 —— Android WebView 的媒体会话归原生管，避免出现两套控制。 */
const MS_ON = ('mediaSession' in navigator)
  && document.documentElement.dataset.platform !== 'android';
const ANDROID_BR = !!(window.ElysiumAndroid && window.ElysiumAndroid.mediaUpdate);
let _msPosAt = 0;
let _andPosAt = 0;
let _msMetaKey = '';

function mediaPushMeta(force) {
  const it = state.playing;
  const a = audio();
  const key = it ? `${it.platform}:${it.id}:${it.name || ''}` : '';
  if (MS_ON && it && (force || key !== _msMetaKey)) {
    _msMetaKey = key;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: it.name || '',
        artist: it.artist || '',
        album: it.album_name || '',
        artwork: it.cover ? [{ src: it.cover, sizes: '512x512' }] : [],
      });
    } catch (e) { /* 老内核没有 MediaMetadata 构造器就静默降级 */ }
  }
  if (MS_ON) {
    try { navigator.mediaSession.playbackState = a.paused ? 'paused' : 'playing'; } catch (e) {}
  }
  if (ANDROID_BR && it) {
    const now = Date.now();
    if (force || now - _andPosAt >= 3000) {
      _andPosAt = now;
      try {
        window.ElysiumAndroid.mediaUpdate(JSON.stringify({
          title: it.name || '', artist: it.artist || '', album: it.album_name || '',
          cover: it.cover || '', playing: !a.paused && !a.ended,
          position: Math.floor(a.currentTime || 0), duration: Math.floor(a.duration || 0),
        }));
      } catch (e) { /* 桥暂时不通（页面比原生先加载）下个 tick 再试 */ }
    }
  }
}

function mediaPushTick(force) {
  const a = audio();
  const d = a.duration;
  if (MS_ON && isFinite(d) && d > 0) {
    const now = Date.now();
    if (force || now - _msPosAt >= 5000) {
      _msPosAt = now;
      try {
        navigator.mediaSession.setPositionState({
          duration: d, position: Math.min(a.currentTime || 0, d),
          playbackRate: a.playbackRate || 1,
        });
      } catch (e) { /* position 越界等边界值，下个 tick 会修正 */ }
    }
  }
  if (force) mediaPushMeta(true);   // seek 后两端进度都立即校正
}

/* Android 返回键 / 侧边返回手势入口（MainActivity.onBackPressed 查询）：
   返回 true = 已消化（关浮层 / 路由退一级）；false = 已在根视图，
   原生自行收尾 —— 播放中退后台保播放，空闲才退出。
   层级顺序与 Esc 一致：K 歌层 > 确认框 > 菜单 > 抽屉 > 路由栈。 */
window.__elysiumBack = () => {
  /* KAR / state 都是脚本级 const（不在 window 上），hook 只会在整页加载后被
     原生调起，此时初始化必然完成 —— 直接裸引用，别用 window.KAR 短路。 */
  if (KAR.open) { karClose(); return true; }
  const ask = $('#askLayer');
  if (ask && !ask.hidden) { _askDone(null); return true; }
  const qm = $('#qmenu'), cm = $('#ctxmenu');
  if ((qm && !qm.hidden) || (cm && !cm.hidden)) {
    closeQualityMenu();
    closeCtxMenu();
    return true;
  }
  let closed = false;
  ['npDrawer', 'panelDrawer', 'settingsDrawer', 'importDrawer', 'syncDrawer']
    .forEach((id) => {
      const el = document.getElementById(id);
      if (el && !el.hidden) { el.hidden = true; closed = true; }
    });
  const side = document.querySelector('.side');
  if (side && side.classList.contains('open')) {
    side.classList.remove('open');
    closed = true;
  }
  if (closed) {
    // 遮罩显隐由 MutationObserver 跟着抽屉 hidden 同步；移除 side.open 不是属性
    // 变更，同 Esc：直接归位，别留一层压暗。
    const mask = $('#drawerMask');
    if (mask) mask.hidden = true;
    return true;
  }
  if (state.stack.length) { goBack(); return true; }
  return false;
};

/* 原生（Android PlaybackService）→ 页面的命令入口；桌面端不会被调用 */
window.__elysiumMedia = (cmd, arg) => {
  const a = audio();
  switch (String(cmd || '')) {
    case 'toggle': if (a.paused) a.play().catch(() => {}); else a.pause(); break;
    case 'play': a.play().catch(() => {}); break;
    case 'pause': a.pause(); break;
    case 'next': playNext(1); break;
    case 'prev': playNext(-1); break;
    case 'seek': {
      if (a.duration) a.currentTime = Math.min(a.duration, Math.max(0, Number(arg) || 0));
      break;
    }
    case 'stop': a.pause(); try { a.currentTime = 0; } catch (e) { /* ignore */ } break;
    default: break;
  }
};

if (MS_ON) {
  const msAct = {
    play: () => audio().play().catch(() => {}),
    pause: () => audio().pause(),
    previoustrack: () => playNext(-1),
    nexttrack: () => playNext(1),
    seekbackward: (d) => {
      const a = audio();
      a.currentTime = Math.max(0, a.currentTime - ((d && d.seekOffset) || 10));
    },
    seekforward: (d) => {
      const a = audio();
      if (a.duration) a.currentTime = Math.min(a.duration, a.currentTime + ((d && d.seekOffset) || 10));
    },
    seekto: (d) => {
      const a = audio();
      if (d && (d.fastSeek || d.hasDuration !== false)) {
        try { a.currentTime = d.seekTime; } catch (e) { /* ignore */ }
      }
    },
    stop: () => {
      const a = audio();
      a.pause();
      try { a.currentTime = 0; } catch (e) { /* ignore */ }
    },
  };
  Object.keys(msAct).forEach((k) => {
    try { navigator.mediaSession.setActionHandler(k, msAct[k]); } catch (e) { /* 内核不认就算了 */ }
  });
}

/* ------------------------------------------------------------------ 睡眠定时
   两种口径：until = 到点就暂停（倒计时）；track = 播完当前这首就停。
   会话级设置，不落盘 —— 定时睡觉是每次的行为，不是偏好。 */
const SLEEP = { mode: 'off', at: 0, timer: null };

function setSleep(mode, minutes) {
  if (SLEEP.timer) { clearInterval(SLEEP.timer); SLEEP.timer = null; }
  if (mode !== 'until' && mode !== 'track') {
    SLEEP.mode = 'off'; SLEEP.at = 0;
    toast('睡眠定时已取消');
    syncSleepUI();
    return;
  }
  SLEEP.mode = mode;
  if (mode === 'track') {
    SLEEP.at = 0;
    toast('睡眠定时：播完当前这首就停');
  } else {
    SLEEP.at = Date.now() + minutes * 60000;
    toast(`睡眠定时：${minutes} 分钟后暂停播放`);
    SLEEP.timer = setInterval(() => {
      if (Date.now() >= SLEEP.at) fireSleep();
    }, 1000);
  }
  syncSleepUI();
}

function fireSleep() {
  if (SLEEP.timer) { clearInterval(SLEEP.timer); SLEEP.timer = null; }
  SLEEP.mode = 'off'; SLEEP.at = 0;
  const a = audio();
  if (a && !a.paused) a.pause();
  toast('睡眠时间到，已暂停播放');
  syncSleepUI();
}

function syncSleepUI() {
  const sel = $('#setSleep');
  if (sel) sel.value = SLEEP.mode;
}

/* 桌面歌词小窗的数据推送：行变化时把当前行推给本地中继（纯内存）。 */
let _lyricPostAt = 0;
function postLyricNow() {
  if (document.documentElement.dataset.platform === 'android') return;
  const now = Date.now();
  if (now - _lyricPostAt < 300) return;
  _lyricPostAt = now;
  const it = state.playing || {};
  const i = lyricIdx;
  const cur = (lyricLines && i >= 0 && lyricLines[i] && lyricLines[i].text) || '';
  const nxt = (lyricLines && i >= 0 && lyricLines[i + 1] && lyricLines[i + 1].text) || '';
  const tr = (lyricLines && i >= 0 && lyricLines[i] && lyricLines[i].trans) || '';
  post('/api/lyric/now', {
    title: it.name || '', artist: it.artist || '',
    line: cur, next: nxt, trans: tr, cover: it.cover || '',
    playing: !audio().paused,
  }).catch(() => {});
}

function paintPlayer(item) {
  const art = $('#plArt');
  art.innerHTML =
    (item.cover ? `<img src="${esc(item.cover)}" alt="" onerror="artFail(this)">` : phImg('song')) +
    '<span class="spin" id="buffering" hidden></span>';
  $('#plTitle').textContent = item.name || '';
  $('#plSub').textContent = [item.artist, item.album_name].filter(Boolean).join(' · ');
  const fav = isFav('song', item.id, item.platform);
  const fb = $('#plFav');
  fb.innerHTML = icon(fav ? 'heart' : 'heart-o');
  fb.classList.toggle('on', fav);
  paintSpec();
  mediaPushMeta(true);            // SMTC 元数据 + Android 通知栏同步换曲
  if (!$('#npDrawer').hidden) renderNp();   // 换曲时展开层同步刷新头部与歌词
}

/* 迷你条：窗口缩成 430×138 只留播放条。窗口尺寸由 Python 侧改，
   前端只负责切布局 —— 两边必须一起动，否则会出现「界面缩了但窗口还大」。 */
function setMini(on) {
  const api = window.pywebview && window.pywebview.api;
  if (!api || typeof api.mini_mode !== 'function') {
    toast('迷你条只在桌面端可用', 'err');
    return;
  }
  document.documentElement.dataset.mini = on ? 'on' : 'off';
  const btn = $('#miniBtn');
  if (btn) {
    btn.innerHTML = icon(on ? 'restore' : 'mini');
    btn.title = on ? '还原窗口' : '迷你条';
  }
  try { api.mini_mode(!!on); } catch (e) { /* 窗口改不动就保持布局，至少不崩 */ }
}

/** Hi-Res 徽标文案：只认实测 —— 本地文件读 STREAMINFO/mutagen（位深/采样率
    来自文件本体，上游声称不算数），线上走 probe 探头；超过 CD 规格
    （48kHz/16bit）才标，44.1k/16 的 FLAC 不是 Hi-Res；没数据不显示（不给假情报）。
    单位写全 kHz：音质 chip 里「900k」的 k 是码率，徽标里再缩写就撞量纲了。 */
function hiresTag(item) {
  if (!item) return '';
  let h = null;
  if (item.platform === 'local') h = item.hires || null;          // 本地：扫描期即实测落库
  else {
    const p = PROBE.get(pk(item));
    h = (p && p.valid && p.hires) ? p.hires : null;
  }
  if (!h) return '';
  const sr = Number(h.sample_rate) || 0;
  const bits = Number(h.bit_depth) || 0;
  if (!sr || !bits || (sr <= 48000 && bits <= 16)) return '';
  const k = srKHz(sr);
  return `${k}kHz/${bits}bit`;
}

/** 当前曲没探测过就补一发探测（256B 探头，代价极小），给 Hi-Res 徽标供数。
    播放链路拿到的歌不一定在列表里被探过。TTL 按探测音质记：先以 MP3 探过
    （无 hires）再切 FLAC 的歌不能吃 10 分钟的旧账，得换档重探。 */
function probeForHires(item) {
  if (!item || item.platform === 'local' || item.platform === 'work' || item.platform === 'diag') return;
  const q = state.currentQuality;
  const qKey = q ? `${q.format}|${q.bitrate}` : '';
  const hit = PROBE.get(pk(item));
  if (hit && hit._pq === qKey && Date.now() - (hit.at || 0) < PROBE_TTL) return;
  post('/api/probe', {
    items: [Object.assign({}, item, {
      _probeq: q ? { format: q.format, bitrate: q.bitrate } : {},
    })],
    limit: 1,
  }).then((res) => {
    Object.entries(res.data || {}).forEach(([k, v]) =>
      PROBE.set(k, Object.assign({ at: Date.now(), _pq: qKey }, v)));
    const p = PROBE.get(pk(item));
    if (p && p.valid && p.hires) paintSpec();     // 探到了才值得重画
  }).catch(() => {});
}

function paintSpec() {
  const q = state.currentQuality;
  const el = $('#plSpec');
  const np = $('#npSpec');
  if (!q) {
    if (el) el.textContent = '—';
    if (np) np.textContent = '—';
    return;
  }
  const base = (state.playing && state.playing.platform === 'work') ? '作品 · WAV'
    : qLabel(q);
  const hr = hiresTag(state.playing);
  const txt = base + (hr ? ' · ' + hr : '');
  if (el) el.textContent = txt;
  if (np) np.textContent = txt;   // 展开页曲目信息行的音质 chip 同步
  probeForHires(state.playing);
}

let lastCountedKey = '';
/** 开播即记入最近播放（与缓存计数无关，那个仍要听完才算） */
function touchRecent(item) {
  if (!item || !item.id) return;
  state.recent = [item].concat(state.recent.filter(
    (r) => !(String(r.id) === String(item.id) && r.platform === item.platform))).slice(0, 60);
  post('/api/store', { op: 'recent_add', payload: item }).catch(() => {});
}

function reportPlay(completed) {
  const item = state.playing;
  if (!item || !state.currentQuality) return;
  const key = songKey(item);          // 只认歌曲，切换音质不会重复计数
  if (completed && key === lastCountedKey) return;
  if (completed) lastCountedKey = key;
  post('/api/play', { item, quality: state.currentQuality, completed })
    .then((r) => {
      if (completed) refreshStatsQuiet();
      const t = r && r.data;
      if (!t || !t.triggered) return;
      if (t.triggered === 'long') toast(`「${item.name}」已升为长期缓存`);
      else toast(`「${item.name}」已存入今日缓存`);
    })
    .catch(() => {});
}

function maybeCountOnLeave() {
  const a = audio();
  const d = a.duration || 0;
  if (!d || !state.playing) return;
  if (a.currentTime / d >= 0.98) reportPlay(true);
}

async function startTrack(item, cands, i, position, opts = {}) {
  // 代际检查放最前：state.playing 已被更新的点击换走时，这条旧链连同它的
  // 「候选耗尽自动跳歌」都必须整体作废。没有它，连点两首歌会变成两条链互踩
  // audio.src（AbortError → 误判网络 → 换档重试 → 再互踩），实测最终停在
  // 用户没点过的歌上不出声，播放键和切音质都救不活。
  if (state.playing !== item) return;
  const q = cands[i];
  if (!q) {
    setBuffering(false);
    // 音质候选全试完仍失败：区分「这首歌彻底播不了」与「网络抖了一下」。
    // 只有彻底不可用才换下一首，否则网络卡顿会让人以为歌单被跳过。
    if (state.playList.length > 1 && !opts.networkIssue) {
      toast('这首播不了，已切到下一首', 'err');
      playNext(1);
    } else {
      toast('网络不稳，这首暂时放不出来 · 可点播放键重试', 'err');
    }
    return;
  }
  setBuffering(true);
  const a = audio();
  let mySrc = '';                   // 本链写进 a.src 的地址：回读对不上 = src 被别的链换走
  try {
    engResume();                      // Web Audio 上下文要用户手势才能跑
    engGainReset();                   // 新曲从满增益开始，别继承上一轮未走完的淡出
    a.src = mediaSrc(item, q);        // 同步设 src，保住用户手势
    mySrc = a.src;
    a.dataset.media = mySrc;
    engSetLoudness(item, null);       // 响度预增益跟曲走：实测过才预置，没测过 = 原样
    engVolume((Number(state.settings.volume ?? 80)) / 100);
    if (position > 0) {
      a.addEventListener('loadedmetadata', () => {
        try { a.currentTime = position; } catch (e) { /* ignore */ }
      }, { once: true });
    }
    await a.play();
    if (state.playing !== item || a.src !== mySrc) return;   // 等待期间被新点击顶掉
    state.currentQuality = q;
    if (!opts.keepCounted) lastCountedKey = '';
    paintSpec();
    if (opts.keepPaused) {          // 暂停时切音质，保持暂停态
      a.pause();
      $('#playBtn').innerHTML = icon('play');
    } else {
      $('#playBtn').innerHTML = icon('pause');
    }
    touchRecent(item);            // 开播即进「最近播放」，不必等听完
  } catch (e) {
    // 被顶掉的链（新点击换歌 / 快速连切音质）在这里退场，绝不补救：
    // 走重试会把 src 再写回去，跟接管者打架（实测 zombie 复现路径）。
    if (state.playing !== item || (mySrc && a.src !== mySrc)) return;
    if (e && (e.name === 'NotAllowedError' || /not allowed|user gesture/i.test(e.message || ''))) {
      setBuffering(false);
      $('#playBtn').innerHTML = icon('play');
      toast('点一下播放键开始播放');
      return;
    }
    // 加载慢/连接被掐断 = 网络问题，不是这首歌的问题：
    // 同一首换一个音质再试，都不行就停在原地提示，绝不自动跳下一首。
    // （abort 不算网络问题：a.play() 的 AbortError 是 src 被新 load 顶掉的
    // 标志，上面已经按「被顶掉」拦住了；真网络中断走的是 error 事件。）
    const netIssue = /network|load|interrupted|timeout|stall|failed to load/i
      .test((e && e.message) || '') || (e && e.name === 'NotSupportedError');
    if (i + 1 < cands.length) {
      startTrack(item, cands, i + 1, position, { ...opts, networkIssue: netIssue });
      return;
    }
    setBuffering(false);
    $('#playBtn').innerHTML = icon('play');
    if (netIssue) {
      toast('网络不稳，这首暂时放不出来 · 可点播放键重试', 'err');
      return;                      // 停在当前曲，不切歌
    }
    toast('播放失败：' + (e.message || '未知错误'), 'err');
    if (state.playList.length > 1) playNext(1);
  }
}

/* 断流看门狗：上游 CDN 的单条连接被掐断时，audio 元素既不报错也不结束，
   只会一直等待数据 —— 对外表现就是「听到一半卡死」，进度停在半首歌上，
   重连按钮也没有。这里每 1s 盯一次播放位置：播放中缓冲区空了（readyState<3）
   且进度连续 15s 不动，就按当前进度重新走一遍 startTrack（服务端每次
   /api/media 都会重新取一条新直链），最多重试 3 次，进度恢复后计数清零。 */
let _stallPos = -1, _stallMs = 0, _stallTry = 0;
setInterval(() => {
  const a = audio();
  if (!state.playing || a.paused || a.seeking || !a.src) {
    _stallPos = a.currentTime || 0; _stallMs = 0; return;
  }
  if (a.readyState >= 3) {            // 缓冲区里还有货，不算卡
    _stallPos = a.currentTime; _stallMs = 0; _stallTry = 0; return;
  }
  if (_stallPos < 0) { _stallPos = a.currentTime; return; }
  if (Math.abs(a.currentTime - _stallPos) > 0.15) {
    _stallPos = a.currentTime; _stallMs = 0; _stallTry = 0; return;
  }
  _stallMs += 1000;
  if (_stallMs < 15000) return;
  _stallMs = 0;
  if (_stallTry >= 3) {
    toast('网络反复中断，这首先停在这里 · 可点播放键重试', 'err');
    return;
  }
  _stallTry += 1;
  if (_stallTry === 1) toast('网络中断，正在重连…');
  const pos = a.currentTime || 0;
  startTrack(state.playing, playCandidates(state.playing), 0, pos, { keepCounted: true });
}, 1000);

const QUEUE_SRC = {
  search: '搜索结果', home: '首页', library: '收藏本',
  artist: '歌手页', album: '专辑', taste: '口味画像', local: '本地音乐',
};

async function playAt(list, index, opts = {}) {
  let item = list[index];
  if (!item) return;
  item = await ensureMinfo(item);       // 歌单条目缺 minfo：回源补全再播
  const cands = playCandidates(item);
  if (!cands.length) { toast('这首歌没有可用音质', 'err'); return; }
  state.resumePos = 0;             // 换歌/重播都用新的位置，旧的待续位置作废
  maybeCountOnLeave();
  engHaltOther();                  // 上一轮预载的下一首作废，别让它在新曲里冒头
  state.playList = list.slice();
  state.playIndex = index;
  state.playing = item;
  if (item.platform === 'local' && !item.cover) {   // 封面惰性取：只取真正开播的这首
    item.cover = '/api/local/cover?p=' + encodeURIComponent(item.id);
  }
  state.queueSource = opts.source || (
    list === (state.reco && state.reco.list) ? '为你推荐'
      : list === state.recent ? '最近播放'
        : (QUEUE_SRC[state.route.name] || '播放列表'));
  loudMeasure(item);                     // mode=track 且没实测过：后台测，测完自动接上增益
  paintPlayer(item);
  renderPlaying();
  renderQueue();
  renderNp();
  await startTrack(item, cands, 0, opts.position || 0, { keepPaused: !!opts.keepPaused });
}

function nextIndexOf(step = 1) {
  const n = state.playList.length;
  if (!n) return -1;
  if (state.mode === 'shuffle') {
    if (n === 1) return 0;
    let i = Math.floor(Math.random() * (n - 1));
    if (i >= state.playIndex) i += 1;
    return i;
  }
  return (state.playIndex + step + n) % n;
}

function playNext(step) {
  if (!state.playList.length) return;
  if (state.mode === 'one' && step > 0) {
    const a = audio();
    a.currentTime = 0;
    a.play().catch(() => {});
    return;
  }
  playAt(state.playList, nextIndexOf(step), { source: state.queueSource });
}

function cycleMode() {
  const i = MODES.findIndex((m) => m.key === state.mode);
  const next = MODES[(i + 1) % MODES.length];
  state.mode = next.key;
  const btn = $('#modeBtn');
  btn.innerHTML = icon(next.icon);
  btn.title = next.label;
  btn.classList.toggle('on', next.key !== 'order');
  post('/api/store', { op: 'settings', payload: { mode: next.key } }).catch(() => {});
  syncNpDock();                              // 展开页模式键同步
  toast(next.label);
}

/* ------------------------------------------------------------------ 续播 */
function saveLastTrack(force) {
  const a = audio();
  if (!state.playing || !state.currentQuality || !a.currentTime) return;
  if (!force && a.paused) return;
  const now = Date.now();
  if (!force && now - lastSaveAt < 5000) return;
  lastSaveAt = now;
  const lt = {
    item: state.playing,
    quality: state.currentQuality,
    position: Math.floor(a.currentTime),
    // 时长一起存：启动恢复播放条时没有音频 metadata 可读，
    // 有这个才能把进度条画在正确位置，而不是永远 00:00 / 空条。
    duration: Math.floor(a.duration || 0),
    at: now,
  };
  state.settings.last_track = lt;
  try { localStorage.setItem(LS_LAST, JSON.stringify(lt)); } catch (e) { /* ignore */ }
  post('/api/store', { op: 'settings', payload: { last_track: lt } }).catch(() => {});
}

function pickLastTrack() {
  const fromServer = state.settings.last_track || null;
  let fromLocal = null;
  try { fromLocal = JSON.parse(localStorage.getItem(LS_LAST) || 'null'); } catch (e) { fromLocal = null; }
  if (!fromLocal) return fromServer;
  if (!fromServer) return fromLocal;
  return (fromLocal.at || 0) >= (fromServer.at || 0) ? fromLocal : fromServer;
}

function restoreLast() {
  const lt = pickLastTrack();
  if (!lt || !lt.item || !lt.item.id) return false;
  const item = lt.item;
  state.playing = item;
  state.playList = [item];
  state.playIndex = 0;
  state.currentQuality = lt.quality || playCandidates(item)[0];
  paintPlayer(item);
  renderQueue();
  renderPlaying();
  /* 只摆播放条的样子，不预载音频。
     存下来的那条 media URL 带 time+sign 签名，隔一段时间启动必然过期：
     在这里 a.load() 一次就是一条 console 资源报错，而且 loadedmetadata
     永不触发、进度也恢复不了 —— 可用户已经看到「上次听到…按播放接着听」，
     说了能听、按下去才出问题。真正的取流留给 resume：
     playAt(..., {position}) 会重新签名并定位。 */
  const pos = Math.max(0, Math.floor(lt.position || 0));
  const dur = Math.max(0, Math.floor(lt.duration || 0));
  state.resumePos = pos;            // 真正起播时用它定位
  if (state.currentQuality) {
    if (pos) {
      $('#curTime').textContent = fmtTime(pos);
      if (dur > pos) {
        $('#allTime').textContent = fmtTime(dur);
        const r = Math.min(1, pos / dur);
        $('#seekFill').style.width = (r * 100).toFixed(2) + '%';
        $('#seekDot').style.left = (r * 100).toFixed(2) + '%';
        seekAria($('#seekBar'), pos, dur);
      }
      /* NP 展开层同一份数据：恢复态下 <audio> 没加载，paintSeek 读不到 duration，
         不补这段的话全屏页进度恒显 0:00/0:00（比迷你条少一拍） */
      const nc = $('#npCurTime'), na = $('#npAllTime');
      if (nc) nc.textContent = fmtTime(pos);
      if (dur > pos) {
        if (na) na.textContent = fmtTime(dur);
        const r = Math.min(1, pos / dur);
        const nf = $('#npSeekFill'), nd = $('#npSeekDot');
        if (nf) nf.style.width = (r * 100).toFixed(2) + '%';
        if (nd) nd.style.left = (r * 100).toFixed(2) + '%';
        seekAria($('#npSeekBar'), pos, dur);
      }
    }
    toast(`上次听到「${item.name}」，按播放接着听`);
  }
  return true;
}

/* 进度条 slider 语义：.seek 是 div，读屏器只认 aria-valuenow/valuetext（role=slider 在 index.html） */
function seekAria(el, cur, dur) {
  if (!el) return;
  el.setAttribute('aria-valuenow', (dur ? Math.min(100, (cur / dur) * 100) : 0).toFixed(1));
  el.setAttribute('aria-valuetext', fmtTime(cur) + ' / ' + fmtTime(dur));
}

function paintSeek() {
  const a = audio();
  const d = a.duration || 0;
  const r = d ? Math.min(1, a.currentTime / d) : 0;
  $('#curTime').textContent = fmtTime(a.currentTime);
  $('#allTime').textContent = fmtTime(d);
  $('#seekFill').style.width = (r * 100).toFixed(2) + '%';
  $('#seekDot').style.left = (r * 100).toFixed(2) + '%';
  if (a.buffered.length) {
    const end = a.buffered.end(a.buffered.length - 1);
    $('#seekBuf').style.width = (d ? Math.min(1, end / d) * 100 : 0).toFixed(2) + '%';
  }
  seekAria($('#seekBar'), a.currentTime, d);
  /* 全屏展开层的进度条：同一份数据，不再另起一个时钟 */
  const nc = $('#npCurTime'), na = $('#npAllTime');
  if (nc) nc.textContent = fmtTime(a.currentTime);
  if (na) na.textContent = fmtTime(d);
  const nf = $('#npSeekFill'), nd = $('#npSeekDot'), nb = $('#npSeekBuf');
  if (nf) nf.style.width = (r * 100).toFixed(2) + '%';
  if (nd) nd.style.left = (r * 100).toFixed(2) + '%';
  if (nb && a.buffered.length) {
    const end = a.buffered.end(a.buffered.length - 1);
    nb.style.width = (d ? Math.min(1, end / d) * 100 : 0).toFixed(2) + '%';
  }
  seekAria($('#npSeekBar'), a.currentTime, d);
}

/* ------------------------------------------------------------------ 渲染组件 */
const isPlaying = (it) => state.playing && String(state.playing.id) === String(it.id)
  && state.playing.platform === it.platform;

function eqHtml() {
  return '<div class="eq"><i></i><i></i><i></i><i></i></div>';
}

/* ------------------------------------------------------------------ 美术占位 */
/* 封面加载失败兜底：换成淡音符占位（.no-art::after），别静默蒸发成死黑块。
   内联 onerror 调用，必须挂到 window。 */
window.artFail = function (img) {
  const host = img.closest('.card-art,.tr-cover,.pl-art,.np-art,.hero-art,.taste-av,.stats-art,.stylecard-art,.sca-cov,.k-ready-art,.q-art');
  img.remove();
  if (host) host.classList.add('no-art');
};

/* 上游没给封面时才用；空状态按当前主题取对应插画，避免浅底上出现深色方块 */
function phImg(kind) {
  /* 空状态用 CSS 背景：队列/下载抽屉只在 boot 渲染一次，靠 DOM 切主题会漏掉 */
  if (kind === 'empty') return '<span class="eico-art"></span>';
  const file = kind === 'artist' ? 'cover_artist.webp'
    : kind === 'album' ? 'cover_album.webp'
      : 'cover_song.webp';
  return `<img class="ph" src="/art/${file}" alt="" loading="lazy">`;
}

function coverHtml(url, shape) {
  const inner = url
    ? `<img src="${esc(url)}" alt="" loading="lazy" onerror="artFail(this)">`
    : phImg('song');
  return `<div class="tr-cover">${inner}</div>`;
}

/** 最高音质档（按质量分），用于探测选档与规格列展示 */
function bestQuality(item) {
  const minfo = (item && item.minfo) || [];
  if (!minfo.length) return null;
  return qSort(minfo)[0];
}

function rowHtml(it, i, opt = {}) {
  const on = isPlaying(it);
  const pr = PROBE.get(pk(it));
  const spec = qualityChip(it, i);
  const fav = isFav('song', it.id, it.platform);
  const loc = it.platform === 'local';
  const albumCell = opt.hideAlbum ? ''
    : `<div class="tr-album">${it.album_id
      ? `<button data-act="album" data-id="${esc(it.album_id)}" data-platform="${esc(it.platform)}" title="${esc(it.album_name || '')}">${esc(it.album_name || '—')}</button>`
      : esc(it.album_name || '—')}</div>`;
  const artistBtn = it.artist
    ? `<button data-act="artist" data-name="${esc(it.artist)}" data-platform="${esc(it.platform)}" data-aid="${esc(String(it.artist_id || '').trim())}">${esc(it.artist)}</button>`
    : '';
  return `
  <div class="tr${on ? ' on' : ''}${pr && !pr.valid && !pr.unresolved ? ' dead' : ''}" data-row="${i}" data-pk="${esc(pk(it))}" data-act="play" data-i="${i}">
    <div class="tr-n">
      ${on ? eqHtml() : `<span>${i + 1}</span>`}
      <button class="tr-play" data-act="play" data-i="${i}" title="播放" aria-label="播放">${icon('play')}</button>
    </div>
    ${coverHtml(it.cover)}
    <div class="tr-main">
      <div class="tr-name">${esc(it.name || '未知曲目')}</div>
      <div class="tr-sub">${artistBtn}</div>
    </div>
    <div class="tr-src">${srcBadge(it, i)}</div>
    ${albumCell}
    <div class="tr-spec">${spec}</div>
    <div class="tr-size">${pr && pr.size ? fmtSize(pr.size) : (it.size ? fmtSize(it.size) : '')}</div>
    <div class="tr-dur mono">${fmtTime(knownDur(it) || altDur(it))}</div>
    <div class="tr-act">
      <button class="ic tr-kar" data-act="tr-karaoke" data-i="${i}" title="K歌这一首" aria-label="K歌这一首">${icon('mic')}</button>
      <button class="ic${fav ? ' on' : ''}" data-act="fav" data-kind="song" data-i="${i}" title="收藏" aria-label="收藏">${icon(fav ? 'heart' : 'heart-o')}</button>
      ${loc ? '' : `<button class="ic" data-act="dl" data-i="${i}" title="下载" aria-label="下载">${icon('dl')}</button>`}
    </div>
  </div>`;
}

function theadHtml(opt = {}) {
  return `<div class="thead">
    <span class="th-n">#</span><span class="th-cover"></span><span class="th-main">曲目</span>
    <span class="th-src">来源</span>
    ${opt.hideAlbum ? '' : '<span class="th-album">专辑</span>'}
    <span class="th-spec">实测规格</span>
    <span class="th-size">大小</span>
    <span class="th-dur">时长</span><span class="th-act"></span>
  </div>`;
}

function trackListHtml(items, opt = {}) {
  if (!items.length) {
    return emptyHtml('disc', '这里是空的', opt.empty || '换个关键词再试试');
  }
  setTimeout(() => probeRows(items), 30);
  return theadHtml(opt) + items.map((it, i) => rowHtml(it, i, opt)).join('');
}

/* 专辑卡的备选来源：'kuwo:123,wyy:456'，主来源打不开时按序兜底 */
const altsAttr = (a) => ((a && a.alts) || []).map((x) => `${x.platform}:${x.id}`).join(',');
const parseAlts = (s) => String(s || '').split(',').map((x) => {
  const i = x.indexOf(':');
  return i > 0 ? { platform: x.slice(0, i), id: x.slice(i + 1) } : null;
}).filter(Boolean);

function albumCardHtml(a) {
  return `<button class="card" data-act="album" data-id="${esc(a.id)}" data-platform="${esc(a.platform)}" data-alts="${esc(altsAttr(a))}">
    <div class="card-art">${a.cover ? `<img src="${esc(a.cover)}" alt="" loading="lazy" onerror="artFail(this)">` : phImg('album')}
      <span class="cplay" data-act="album-play" data-id="${esc(a.id)}" data-platform="${esc(a.platform)}">${icon('play')}</span>
    </div>
    <div class="card-name">${esc(a.name || '未知专辑')}</div>
    <div class="card-sub">${esc(a.artist || '')}${a.count ? ` · <span class="mono">${a.count}</span>` : ''}</div>
  </button>`;
}

function playlistCardHtml(pl) {
  const n = (pl.items || []).length;
  return `<button class="card" data-act="playlist" data-id="${esc(pl.id)}">
    <div class="card-art pl-art"><svg><use href="#i-list"/></svg>
      ${n ? `<span class="cplay" data-act="pl-play" data-id="${esc(pl.id)}">${icon('play')}</span>` : ''}
    </div>
    <div class="card-name">${esc(pl.name)}</div>
    <div class="card-sub">${n ? `<span class="mono">${n}</span> 首` : '空歌单'}</div>
  </button>`;
}

function artistCardHtml(a, hideFav = false) {
  const fav = isFav('artist', a.name, a.platform);
  const aid = String(a.artist_id || '').trim();
  const inner = a.cover
    ? `<img src="${esc(a.cover)}" alt="" loading="lazy" onerror="artFail(this)">`
    : phImg('artist');
  /* 搜索结果卡（带 platforms）不标曲目数：搜索命中的只是零头，标上去是假情报。
     收藏歌手卡的 count 是歌手页双源抓全后存下的真实总数，照标。 */
  const sub = a.platforms
    ? a.platforms.map((p) => esc(srcOf({ platform: p }).label)).join(' · ')
    : `${a.count ? `<span class="mono">${a.count}</span> 首` : '歌手'} · ${esc(srcOf(a).label)}`;
  return `<button class="card round" data-act="artist" data-name="${esc(a.name)}" data-platform="${esc(a.platform)}" data-aid="${esc(aid)}">
    <div class="card-art">${inner}
      <span class="cplay" data-act="artist-play" data-name="${esc(a.name)}" data-platform="${esc(a.platform)}" data-aid="${esc(aid)}">${icon('play')}</span>
    </div>
    <div class="card-name">${esc(a.name)}</div>
    <div class="card-sub">${sub}${fav && !hideFav ? ' · 已收藏' : ''}</div>
  </button>`;
}

function initial(name) {
  const t = String(name || '').trim();
  if (!t) return '♪';
  return /[a-z0-9]/i.test(t[0]) ? t[0].toUpperCase() : t[0];
}

const losslessCount = (items) => (items || [])
  .filter((it) => (it.minfo || []).some((m) => isLosslessFmt(m.format))).length;

function songCardHtml(s) {
  return `<button class="card" data-act="card-play" data-id="${esc(s.id)}" data-platform="${esc(s.platform)}">
    <div class="card-art">${s.cover ? `<img src="${esc(s.cover)}" alt="" loading="lazy" onerror="artFail(this)">` : phImg('song')}
      <span class="cplay">${icon('play')}</span>
    </div>
    <div class="card-name">${esc(s.name)}</div>
    <div class="card-sub">${esc(s.artist || '')}</div>
  </button>`;
}

function emptyHtml(ic, title, sub) {
  return `<div class="empty">
    <div class="eico">${phImg('empty')}</div>
    <b>${esc(title)}</b>
    <p>${esc(sub || '')}</p>
  </div>`;
}

/* ------------------------------------------------------------------ 视图 · 首页 */
const GREETS = ['夜深了', '早上好', '上午好', '中午好', '下午好', '傍晚好', '晚上好'];
function greeting() {
  const h = new Date().getHours();
  if (h < 5) return GREETS[0];
  if (h < 9) return GREETS[1];
  if (h < 11) return GREETS[2];
  if (h < 13) return GREETS[3];
  if (h < 17) return GREETS[4];
  if (h < 19) return GREETS[5];
  return GREETS[6];
}

/* ---------------------------------------------------- 本地推荐（信号层） */
/* 搬 Spotify 客户端能复现的部分：口味画像、显式反馈、seed 候选、预览后入列、
   可一键关闭。召回/排序在服务端，这里不做，也不连任何推荐服务。

   这个函数只负责「取回数据」，不负责画。原来它在请求前后各 render() 一次，
   等于每点一下整页重建两遍 —— 闪屏、滚动归零都是这么来的。
   画由调用方决定：首屏整页，换批只重画这一块货架。 */
async function loadRecommend(force, limit) {
  const want = limit || 12;
  if (state.settings.personalized === false) {
    state.reco = { list: [], seeds: [], disabled: true };
    state.recoLoading = false;
    state.recoError = false;
    return false;
  }
  if (!force && !limit && state.reco && state.reco.list && state.reco.list.length) return false;
  state.recoLoading = true;
  state.recoError = false;
  try {
    const [t, r] = await Promise.all([
      getJson('/api/taste'),
      getJson('/api/recommend?limit=' + want + (force ? '&refresh=1' : '')),
    ]);
    if (t && t.data) state.taste = t.data;
    if (r && r.ok === false) throw new Error(r.error || '推荐接口没有返回数据');
    state.reco = (r && r.data) || { list: [], seeds: [] };
  } catch (e) {
    state.recoError = true;
    if (!(state.reco && state.reco.list && state.reco.list.length)) {
      state.reco = { list: [], seeds: [], disabled: false };
    }
  }
  state.recoLoading = false;
  probeRows((state.reco && state.reco.list) || []);
  return true;
}

/* ---------------------------------------------------- 我的统计（纯只读） */
/* 数据全在后端聚合（/api/stats/summary），这里只取和画。
   听完一首统计就变了：refreshStatsQuiet 在首页时静默重取，只重画统计卡。 */
async function loadStats() {
  state.statsLoading = true;
  try {
    const r = await getJson('/api/stats/summary');
    state.stats = (r && r.data) || null;
  } catch (e) {
    state.stats = state.stats || null;      // 失败保留旧数据，不清空
  }
  state.statsLoading = false;
}

function refreshStatsQuiet() {
  if (!$('#shelfStats')) return;            // 不在首页就不取
  loadStats().then(() => paintStats());
}

function fmtHours(sec) {
  const h = (Number(sec) || 0) / 3600;
  return h >= 100 ? Math.round(h) + ' h' : (Math.round(h * 10) / 10) + ' h';
}

function statsShelfHtml() {
  const s = state.stats;
  if (!s && state.statsLoading) {
    return `<section class="shelf" id="shelfStats"><div class="shelf-head"><h2>我的统计</h2></div>
      <div class="stats-grid">${Array.from({ length: 4 }, () => '<div class="skel stats-skel"></div>').join('')}</div></section>`;
  }
  if (!s || s.empty) {
    return `<section class="shelf" id="shelfStats">
      <div class="shelf-head"><h2>我的统计</h2></div>
      <div class="stats-empty">听完的歌会记进统计 · 数据只在本地</div></section>`;
  }
  const maxN = Math.max(1, ...s.by_day.map((d) => d.n));
  const maxH = Math.max(1, ...s.hours);
  // 全 0 的柱子画出来只是两条红 slivers（观感像坏了）；全 0 时整块换空态文案
  const hasActivity = s.by_day.some((d) => d.n > 0) || s.hours.some((n) => n > 0);
  const chartsHtml = hasActivity ? `<div class="stats-block">
        <div class="stats-cap">近 30 天</div>
        <div class="stats-bars">${s.by_day.map((d) =>
          `<i style="height:${Math.max(3, Math.round((d.n / maxN) * 100))}%" title="${d.date} · ${d.n} 次"></i>`).join('')}</div>
      </div>
      <div class="stats-block">
        <div class="stats-cap">时段分布</div>
        <div class="stats-bars">${s.hours.map((n, h) =>
          `<i style="height:${Math.max(3, Math.round((n / maxH) * 100))}%" title="${String(h).padStart(2, '0')}:00 · ${n} 次"></i>`).join('')}</div>
      </div>`
    : `<div class="stats-block">
        <div class="stats-cap">近 30 天 · 时段分布</div>
        <div class="stats-empty">还没有曲线 · 听满几首歌，这里就有了</div>
      </div>`;
  return `<section class="shelf" id="shelfStats">
    <div class="shelf-head"><h2>我的统计</h2></div>
    <div class="stats-grid">
      <div class="stat"><b>${s.plays_7d}</b><span>近 7 天收听</span></div>
      <div class="stat"><b>${fmtHours(s.total_seconds)}</b><span>累计时长</span></div>
      <div class="stat"><b>${s.listening_days}</b><span>累计天数</span></div>
      <div class="stat"><b>${s.favorites}</b><span>收藏</span></div>
    </div>
    <div class="stats-body">
      ${chartsHtml}
      ${s.top_artists.length ? `<div class="stats-block">
        <div class="stats-cap">最常听</div>
        <div class="stats-arts">${s.top_artists.slice(0, 8).map((a) =>
          `<button class="stats-art" data-act="artist" data-name="${esc(a.name)}" title="${esc(a.name)} · ${a.plays} 次">
            ${a.cover ? `<img src="${esc(a.cover)}" alt="" loading="lazy" onerror="artFail(this)">` : ''}
            <span class="ell">${esc(a.name)}</span></button>`).join('')}</div>
      </div>` : ''}
    </div>
  </section>`;
}

function paintStats() {
  const host = $('#shelfStats');
  if (!host) return;
  const tpl = document.createElement('template');
  tpl.innerHTML = statsShelfHtml();
  const next = tpl.content.firstElementChild;
  if (!next) return;
  morphNode(host, next);
}

/* 推荐卡：整张卡点哪儿都能播（和「最近播放」一致），操作只留一套。
   之前是 div 不带 data-act（点不动）+ 右下角 cplay + 左下角三个圆钮，
   两套控件叠在一起，看起来像两种 UI。 */
function recoCardHtml(it, i) {
  const spec = qualityChip(it, i, true);   // 带卡位错峰但不给换源钮：data-i 在推荐卡里不是 state.items 下标
  return `<div class="card reco" role="button" tabindex="0" data-act="reco-play" data-i="${i}"
      data-pk="${esc(pk(it))}" data-pk-i="${i}" title="播放 ${esc(it.name || '')}">
    <div class="card-art">
      ${it.cover ? `<img src="${esc(it.cover)}" alt="" loading="lazy" onerror="artFail(this)">` : phImg('song')}
      <div class="racts">
        <button data-act="reco-play" data-i="${i}" title="播放" aria-label="播放">${icon('play')}</button>
        <button data-act="reco-add" data-i="${i}" title="加入播放队列" aria-label="加入播放队列">${icon('queue')}</button>
        <button data-act="reco-like" data-i="${i}" title="喜欢，多推这类" aria-label="喜欢，多推这类">${icon('heart-o')}</button>
        <button data-act="reco-dislike" data-i="${i}" title="不推荐这首" aria-label="不推荐这首">${icon('close')}</button>
      </div>
    </div>
    <div class="card-name">${esc(it.name || '')}</div>
    <div class="card-sub">${esc(it.artist || '')}</div>
    <div class="rmeta">${srcBadge(it)}<div class="rspec">${spec}</div></div>
  </div>`;
}

async function recoFeedback(verdict, idx) {
  const it = (state.reco.list || [])[idx];
  if (!it) return;
  try {
    await post('/api/feedback', {
      platform: it.platform, id: it.id, name: it.name, artist: it.artist, verdict,
    });
    toast(verdict === 'exclude' ? '已排除，不再推荐这首' : '记下了，会多推这类');
    // 就地抹掉这一张，别整页重画：反馈是「把这首拿掉」，不是「换一屏」
    state.reco.list.splice(idx, 1);
    paintReco();
  } catch (e) {
    toast('提交失败：' + e.message, 'err');
  }
}

/* 只重画「为你推荐」这一块。换成整页 render() 的话，
   下面的最近播放、我的歌手会跟着重建，封面全部重新解码 —— 满屏闪。 */
function paintReco() {
  const host = $('#shelfReco');
  if (!host) return;
  const tpl = document.createElement('template');
  tpl.innerHTML = recoShelfHtml();
  const next = tpl.content.firstElementChild;
  if (!next) return;
  morphNode(host, next);
  decorateShelves();
}

/* 「换一批」：按钮进忙碌态 → 取下一页 → 就地换卡片。
   后端把候选池留下来按窗口切，所以这一步基本是瞬时的；
   真正回上游时也不会整页空白，旧卡片留到新数据到为止。 */
/* 「正在换」的视觉过渡只在真的等久了才出现。
   换批在本机是纯切片（后端池子已经在了，一次 4~70ms 就回来），
   如果一按下就变灰转圈，用户看到的是页面「抖一下」——
   比什么都不做更像出了故障。140ms 大约是一次眨眼的量级，
   快过它就当无事发生，慢过它才让按钮转圈、内容变灰。 */
const SLOW_FEEDBACK_MS = 140;

function armSlowFeedback(pairs) {
  // pairs: [[元素, class], ...]，元素可能中途被换掉，回调里再确认一次
  return setTimeout(() => {
    pairs.forEach(([el, cls]) => {
      if (el && el.isConnected) el.classList.add(cls);
    });
  }, SLOW_FEEDBACK_MS);
}

function dropFeedback(pairs) {
  pairs.forEach(([el, cls]) => {
    if (el && el.isConnected) el.classList.remove(cls);
  });
}

async function refreshReco(btn) {
  if (state.recoLoading) return;
  const host = $('#shelfReco');
  const marks = [[btn, 'busy'], [host, 'swapping']];
  const arm = armSlowFeedback(marks);
  try {
    await loadRecommend(true, state.recoExpanded ? 26 : 12);
  } finally {
    clearTimeout(arm);
  }
  dropFeedback(marks);
  paintReco();
}

function recoShelfHtml() {
  const list = (state.reco && state.reco.list) || [];
  const seeds = (state.reco && state.reco.seeds) || [];
  const off = state.settings.personalized === false || (state.reco && state.reco.disabled);

  if (off) {
    return `<section class="shelf" id="shelfReco">
      <div class="shelf-head"><h2>为你推荐</h2>
        <button class="more" data-act="taste">去打开 ›</button></div>
      <div class="reco-off">个性化推荐已关闭 · 口味画像里可以重新打开</div></section>`;
  }
  if (!list.length && state.recoLoading) {
    return `<section class="shelf" id="shelfReco"><div class="shelf-head"><h2>为你推荐</h2></div>
      <div class="shelf-row">${Array.from({ length: 5 }, () => '<div class="skel reco-skel"></div>').join('')}</div></section>`;
  }
  if (!list.length) {
    // 分清楚「没信号」和「取失败」：前者给去处，后者才给重试。
    // 原来一律摆一个「重试」，没信号的人点了永远还是空 —— 那就是空壳。
    return `<section class="shelf" id="shelfReco">
      <div class="shelf-head"><h2>为你推荐</h2>
        ${state.recoError
          ? '<button class="more" data-act="reco-refresh">重试 ›</button>'
          : '<button class="more" data-act="taste">调口味 ›</button>'}</div>
      <div class="reco-off">${state.recoError
        ? '取推荐失败 · 音源这会儿可能连不上，稍后再试'
        : '还听不出你的口味 · 多听几首、收藏几个歌手，这里就有歌了'}</div></section>`;
  }
  return `<section class="shelf" id="shelfReco">
    <div class="shelf-head"><h2>为你推荐 <span class="cnt">${pad(list.length)}</span></h2>
      <div class="shelf-acts">
        <button class="more" data-act="taste">口味画像 ›</button>
        <button class="more" data-act="reco-expand">${state.recoExpanded ? '收起' : '显示全部'} ›</button>
        <button class="more" data-act="reco-refresh">换一批 ›</button>
      </div></div>
    ${seeds.length ? `<div class="shelf-sub">按 ${seeds.slice(0, 3).map((s) => esc(s)).join(' · ')} 的口味 · 来自你已有的音源</div>` : ''}
    <div class="shelf-row">${list.map(recoCardHtml).join('')}</div>
  </section>`;
}

/* --------------------------------------------------------- 全风格卡片歌单 */
/* SP 的「全风格」入口：一组风格卡片，每张卡是这个风格的真实曲目。
   卡片内容按用户口味加权 + 当日轮换生成（后端 /api/styles）。
   force=true 是「换一批歌」：后端按轮次换每张卡里取的歌，
   卡片集合一天内稳定 —— 所以换批只动卡片内部，不重新打上游。 */
async function loadStyles(force) {
  if (!force && state.styles && state.styles.cards && state.styles.cards.length) return false;
  state.styleLoading = true;
  state.styleError = false;
  try {
    const r = await getJson('/api/styles?cards=12&per=6' + (force ? '&refresh=1' : ''));
    if (r && r.ok === false) throw new Error(r.error || '风格歌单接口没有返回数据');
    state.styles = (r && r.data) || { cards: [] };
    if (!state.genreList && state.styles.genres) {
      const gs = state.styles.genres;
      const groups = [];
      gs.forEach((g) => { if (!groups.includes(g.group)) groups.push(g.group); });
      state.genreList = { groups, genres: gs };
    }
  } catch (e) {
    state.styleError = true;
    if (!(state.styles && state.styles.cards && state.styles.cards.length)) {
      state.styles = { cards: [] };
    }
  }
  state.styleLoading = false;
  return true;
}

function styleCardHtml(c) {
  const list = c.list || [];
  const art = list.find((x) => x.cover);
  const cover = art ? art.cover : '';
  return `<section class="stylecard" data-act="style-play" data-g="${esc(c.genre)}">
    <div class="stylecard-top">
      <span class="stylecard-art">${cover
        ? `<img src="${esc(cover)}" alt="" loading="lazy" onerror="artFail(this)">` : phImg('album')}</span>
      <div class="stylecard-meta">
        <div class="stylecard-name">${esc(c.name)}</div>
        <div class="stylecard-en">${esc(c.en)} · ${esc(c.group)}</div>
        <div class="stylecard-sub">${list.length} 首</div>
      </div>
      <button class="stylecard-play" data-act="style-play" data-g="${esc(c.genre)}" title="播放这一组" aria-label="播放这一组">${icon('play')}</button>
    </div>
    <div class="stylecard-list">${list.map((it, i) => `
      <div class="stylecard-row" data-act="style-one" data-g="${esc(c.genre)}" data-i="${i}"
           role="button" tabindex="0" aria-label="播放 ${esc(it.name || '')}${it.artist ? ' · ' + esc(it.artist) : ''}">
        <span class="sca-cov">${it.cover
          ? `<img src="${esc(it.cover)}" alt="" loading="lazy" onerror="artFail(this)">` : icon('note')}</span>
        <span class="ell sca-name">${esc(it.name || '')}</span>
        <span class="ell sca-artist">${esc(it.artist || '')}</span>
        <span class="sca-play" aria-hidden="true">${icon('play')}</span>
      </div>`).join('')}</div>
  </section>`;
}

/* 卡片区单独抽出来：换批只替换这一块，标题和按钮原地不动。 */
function styleGridInner() {
  const cards = (state.styles && state.styles.cards) || [];
  if (state.styleLoading && !cards.length) {
    // 首次进这个页面要回上游按风格抓歌（几十个请求并发），冷启动通常几秒。
    // 骨架按最终网格密度铺 8 格，别只铺 4 格 —— 卡片到位时布局不会整块跳一下；
    // 再补一行说明，用户至少知道在等什么，而不是盯着灰块怀疑卡死。
    return `<div class="skel stylecard-skel"></div>`.repeat(8)
      + `<p class="grid-note">正在从音源按风格取歌 · 第一次会慢一些，之后就是秒开</p>`;
  }
  if (!cards.length) {
    return `<div class="reco-off style-empty">${state.styleError
      ? '取风格歌单失败 · 音源这会儿可能连不上，点上面的「换一批歌」再试'
      : '上游这次没返回可用的曲目 · 换一批试试，或者过会儿再来'}</div>`;
  }
  return cards.map(styleCardHtml).join('');
}

function viewStyles() {
  return `<div class="page">
    <div class="vhead taste-head">
      <div class="kicker">STYLE RADIO · LOCAL ONLY</div>
      <h1>风格电台</h1>
      <p class="sub">每个卡片是一种风格 · 卡片按你的口味加权、每天轮换</p>
    </div>
    <div class="vhead-acts" style="margin-bottom:14px">
      <button class="btn" data-act="style-refresh">${icon('retry')}换一批歌</button>
      <button class="btn ghost" data-act="taste">口味画像 ›</button>
    </div>
    <div class="stylecards" id="styleGrid">${styleGridInner()}</div>
  </div>`;
}

function paintStyles() {
  const grid = $('#styleGrid');
  if (!grid) return;
  const tpl = document.createElement('template');
  tpl.innerHTML = styleGridInner();
  morphChildren(grid, tpl.content);
}

async function refreshStyles(btn) {
  if (state.styleLoading) return;
  const grid = $('#styleGrid');
  const marks = [[btn, 'busy'], [grid, 'swapping']];
  const arm = armSlowFeedback(marks);          // 同上：快就不闪，慢才转圈
  let ok = false;
  try {
    ok = await loadStyles(true);
  } finally {
    clearTimeout(arm);
  }
  dropFeedback(marks);
  paintStyles();
  if (ok && !state.styleError) toast('已换一批歌');
}

/* ------------------------------------------------------------- 口味画像页 */
async function loadTaste() {
  try {
    const [t, g] = await Promise.all([
      getJson('/api/taste'),
      state.genreList ? Promise.resolve({ data: state.genreList }) : getJson('/api/genres'),
    ]);
    state.taste = t.data || {};
    if (g && g.data) state.genreList = g.data;
    if (state.route.name === 'taste') render();
  } catch (e) { /* 静默，保留上一次画像 */ }
}

function tasteTags(arr, cls, label) {
  if (!arr || !arr.length) return '';
  return `<div class="taste-tags"><span class="kicker">${label}</span>${arr.map(
    (x) => `<span class="tag ${cls}">${esc(typeof x === 'string' ? x : (x.name || ''))}</span>`
  ).join('')}</div>`;
}

/* 风格选择器：固定分类多选，不让用户打字自述。
   分类来自后端 /api/genres（本地内置的中日+欧美主流风格表）。 */
function genrePickerHtml() {
  const gs = (state.genreList && state.genreList.genres) || [];
  if (!gs.length) return '<div class="reco-off">风格分类加载中…</div>';
  const picked = new Set(state.taste.genres || []);
  const groups = state.genreList.groups || [];
  const byGroup = new Map();
  gs.forEach((g) => {
    if (!byGroup.has(g.group)) byGroup.set(g.group, []);
    byGroup.get(g.group).push(g);
  });
  return groups.map((grp) => {
    const items = byGroup.get(grp) || [];
    if (!items.length) return '';
    return `<div class="gpick-grp">
      <div class="gpick-grp-t">${esc(grp)}</div>
      <div class="gpick-row">${items.map((g) => `
        <button class="gpick${picked.has(g.id) ? ' on' : ''}" data-act="gpick" data-g="${esc(g.id)}"
          title="${esc(g.name)} · ${esc(g.en)}">${esc(g.name)}</button>`).join('')}</div>
    </div>`;
  }).join('');
}

function viewTaste() {
  const t = state.taste || {};
  const arts = t.artists || [];
  // 只列听过的（plays>0）：收藏过但没听过的占着榜单把「常听」注水成 0
  const played = arts.filter((a) => (Number(a.plays) || 0) > 0);
  const unplayed = arts.length - played.length;
  // 条形按真实收听次数画
  const max = Math.max(1, ...played.map((a) => Number(a.plays) || 0));
  // 只列前 10 位：画像里能有几十个歌手，全铺出来这张卡会长到离谱，
  // 右边的风格选择器反而看不见了。剩下的给一行说明。
  const top = played.slice(0, 10);
  // taste_profile 一定会带 listened —— 没有这个键说明还没取回来。
  // 不然首次进页面会先摆一屏「还没有口味信号」，再换成真数据。
  const loaded = 'listened' in t;
  const rows = !loaded
    ? Array.from({ length: 4 }, () => '<div class="skel taste-skel"></div>').join('')
    : top.length ? top.map((a, i) => `
    <div class="taste-artist">
      <span class="taste-rank mono">${pad(i + 1)}</span>
      <span class="taste-av round">${a.cover
        ? `<img src="${esc(a.cover)}" alt="" onerror="artFail(this)">` : phImg('artist')}</span>
      <span class="taste-an ell">${esc(a.name || '')}</span>
      <span class="taste-bar"><i style="width:${Math.round((Number(a.plays) || 0) / max * 100)}%"></i></span>
      <span class="mono taste-score">${a.plays || 0}</span>
    </div>`).join('')
    : arts.length
      ? '<div class="reco-off">还没有听过的歌手 · 收藏过不算常听，多听几首再回来</div>'
      : '<div class="reco-off">还没有口味信号 · 多听几首、收藏几个歌手就有了</div>';

  const picked = (t.genres || []).length;
  const more = Math.max(0, played.length - top.length);

  return `<div class="page">
    <div class="vhead taste-head">
      <div class="kicker">TASTE PROFILE · LOCAL ONLY</div>
      <h1>口味画像</h1>
      <p class="sub">只依据本机的收藏、播放与反馈生成 · 不上传、不依赖任何账号</p>
    </div>
    <div class="taste-grid">
      <section class="taste-card">
        <div class="taste-head"><h2>常听歌手</h2>
          <span class="cnt">${pad(played.length)}</span></div>
        <p class="rule-note">数字是听完的次数 · 换音质不重复计</p>
        ${rows}
        ${more ? `<p class="taste-more">还有 ${more} 位没列出来</p>` : ''}
        ${unplayed ? `<p class="taste-more">另有 ${unplayed} 位收藏过但还没听过</p>` : ''}
        <div class="taste-stats">
          <span><b class="mono">${t.listened || 0}</b>次收听</span>
          <span><b class="mono">${t.songs || 0}</b>首曲目</span>
          <span><b class="mono">${t.favorites || 0}</b>项收藏</span>
        </div>
      </section>
      <section class="taste-card">
        <div class="taste-head"><h2>我喜欢的风格</h2>
          <span class="cnt">${pad(picked)}</span></div>
        <p class="rule-note">点一下就是选中 · 选中的风格会优先出现在「风格电台」</p>
        <div class="gpick-box" id="genrePicker">${genrePickerHtml()}</div>
        ${tasteTags(t.liked, 'good', '喜欢的')}
        ${tasteTags(t.excluded, 'bad', '已排除')}
      </section>
    </div>
    <section class="taste-card wide">
      <div class="taste-head"><h2>个性化推荐</h2></div>
      <label class="taste-switch">
        <input type="checkbox" class="switch" id="tasteEnabled" data-act="taste-toggle" ${t.enabled === false ? '' : 'checked'}/>
        <span>生成首页「为你推荐」<span class="tip">关掉后首页不出推荐，本地画像与反馈仍保留</span></span>
      </label>
      <div class="taste-acts">
        <button class="btn sm ghost" data-act="feedback-clear">清除全部反馈</button>
        <button class="btn sm" data-act="nav" data-view="home">返回首页</button>
      </div>
    </section>
  </div>`;
}

/* 首页快捷磁贴：只放侧栏里没有的入口，固定 4 格一行。
   原来的问题是「最近播放先占 2 格 + 功能入口补到 6 格」：
   一有播放记录，排最后的「口味画像」就被挤没了 —— 入口会自己消失。
   现在功能入口是固定集合，磁贴不随播放历史变化；最近播放下面有独立货架，
   不需要再在磁贴里重来一遍。搜索框在顶栏、收藏本和设置都在侧栏，也不用重复。 */
function shortcutTilesHtml() {
  const feats = [
    { label: '风格电台', ic: 'note', act: 'tile-styles' },
    { label: '口味画像', ic: 'spark', act: 'taste' },          // 不再用麦克风图标，避免和 K 歌入口混淆
    { label: '收藏本', ic: 'lib', act: 'tile-lib' },
    { label: '本地音乐', ic: 'disc', act: 'nav', view: 'local' },
  ];
  return `<div class="tiles">${feats.map((e) => `
    <button class="tile fn" data-act="${e.act}"${e.view ? ` data-view="${e.view}"` : ''}>
      <span class="tile-art">${icon(e.ic)}</span>
      <span class="tile-name ell">${e.label}</span>
      <span class="tile-ic">${icon('fwd')}</span>
    </button>`).join('')}</div>`;
}

function viewHome() {
  const arts = favsOf('artist');
  const albs = favsOf('album');
  const parts = [];

  parts.push(`<div class="vhead home-head">
    <h1>${greeting()}</h1>
    <p class="sub">${state.recent.length
      ? `最近听了 <span class="mono">${state.recent.length}</span> 首，收藏 <span class="mono">${state.favs.length}</span> 项`
      : '搜索一首歌，或者直接粘专辑链接'}</p>
  </div>`);

  parts.push(shortcutTilesHtml());

  const lt = pickLastTrack();
  if (lt && lt.item && lt.item.id) {
    const it = lt.item;
    const dur = Number(it.duration) || 0;
    const pos = Math.max(0, lt.position || 0);
    const pct = dur ? Math.min(100, (pos / dur) * 100) : 0;
    parts.push(`<div class="cont">
      <div class="cont-art">${it.cover
        ? `<img src="${esc(it.cover)}" alt="" onerror="artFail(this)">` : phImg('song')}</div>
      <div class="cont-main">
        <div class="kicker">CONTINUE</div>
        <div class="cont-name">${esc(it.name || '')}</div>
        <div class="cont-sub">${esc(it.artist || '')}${dur
          ? ` · 听到 <span class="mono">${fmtTime(pos)}</span> / <span class="mono">${fmtTime(dur)}</span>` : ''}</div>
        <div class="cont-bar"><i style="width:${pct.toFixed(1)}%"></i></div>
      </div>
      <button class="cont-play" data-act="resume" title="继续播放" aria-label="继续播放">${icon('play')}</button>
    </div>`);
  }

  parts.push(recoShelfHtml());

  if (state.recent.length) {
    parts.push(`<section class="shelf">
      <div class="shelf-head"><h2>最近播放 <span class="cnt">${pad(state.recent.length)}</span></h2>
        <div class="shelf-acts">
          <button class="more" data-act="recent-expand">${state.recentExpanded ? '收起' : '全部'} ›</button>
          <button class="more" data-act="recent-clear">清除记录</button>
        </div></div>
      <div class="shelf-row">${state.recent.slice(0, state.recentExpanded ? 60 : 14).map(songCardHtml).join('')}</div>
    </section>`);
  }

  if (arts.length) {
    parts.push(`<section class="shelf">
      <div class="shelf-head"><h2>我的歌手 <span class="cnt">${pad(arts.length)}</span></h2>
        <button class="more" data-act="nav" data-view="library" data-tab="artist">全部 ›</button></div>
      <div class="shelf-row">${arts.slice(0, 14).map((a) => artistCardHtml({ ...a, count: a.count })).join('')}</div>
    </section>`);
  }

  if (albs.length) {
    parts.push(`<section class="shelf">
      <div class="shelf-head"><h2>我的专辑 <span class="cnt">${pad(albs.length)}</span></h2>
        <button class="more" data-act="nav" data-view="library" data-tab="album">全部 ›</button></div>
      <div class="shelf-row">${albs.slice(0, 14).map((a) => albumCardHtml(a)).join('')}</div>
    </section>`);
  }

  parts.push(statsShelfHtml());

  if (!state.recent.length && !arts.length && !albs.length) {
    parts.push(`<div class="welcome">
      <div class="wico">${icon('spark')}</div>
      <h2>把喜欢的听回来</h2>
      <p>酷我与网易云双音源，无损直取。收藏的歌手和专辑会归到左侧，点开就是他们的全部作品。</p>
      <div class="chips">
        ${['周杰伦', '陈奕迅', '邓紫棋', '五月天', '李荣浩', '毛不易']
          .map((k) => `<button data-act="quick" data-kw="${esc(k)}">${esc(k)}</button>`).join('')}
      </div>
    </div>`);
  } else {
    parts.push(`<section class="shelf">
      <div class="shelf-head"><h2>换点别的听</h2></div>
      <div class="chips" style="justify-content:flex-start">
        ${['周杰伦', '陈奕迅', '邓紫棋', '五月天', '林俊杰', '毛不易', '张学友', '李荣浩']
          .map((k) => `<button data-act="quick" data-kw="${esc(k)}">${esc(k)}</button>`).join('')}
      </div>
    </section>`);
  }

  return `<div class="page">${parts.join('')}</div>`;
}

/* ------------------------------------------------------------------ 视图 · 搜索 */
function viewSearch() {
  const { keyword } = state.q;
  const tab = state.tabs.search;
  const all = state.items;
  const items = all;
  const artists = groupArtists(items);
  const albums = groupAlbums(items);

  const head = `<div class="vhead vhead-row">
    <div>
      <div class="kicker">SEARCH</div>
      <h1>${keyword ? esc(keyword) : '搜索'}</h1>
      <p class="sub">${keyword
        ? (state.q.error ? '搜索没有完成' : `${items.length} 首${state.q.merged ? ' · 已合并重复曲目' : ''}`)
        : '输入歌名、歌手、专辑，或粘贴链接'}</p>
    </div>
    <div class="vhead-acts">
      ${items.length ? `<button class="btn primary" data-act="play-all">${icon('play')}播放全部</button>
      <button class="btn" data-act="dl-all">${icon('dl')}全部下载</button>` : ''}
    </div>
  </div>`;

  if (!keyword) {
    return `<div class="page">${head}${emptyHtml('search', '还没有搜索', '试试「夜曲」「陈奕迅」，或贴一条专辑链接')}</div>`;
  }

  if (state.loading && !items.length) {
    return `<div class="page">${head}<div class="stabs">
      <button class="stab on">歌曲</button><button class="stab">歌手</button><button class="stab">专辑</button>
    </div>${Array.from({ length: 6 }, () => '<div class="skel"></div>').join('')}</div>`;
  }

  /* 搜索失败就地报错（对齐歌词错误态：小字 + 重试），不再只靠会消失的 toast */
  if (state.q.error) {
    return `<div class="page">${head}<p class="rule-note">搜索失败：${esc(state.q.error)}
      <button class="btn ghost sm" data-act="search-retry" title="重新搜索">重试</button></p></div>`;
  }

  const tabs = `<div class="stabs">
    <button class="stab${tab === 'song' ? ' on' : ''}" data-act="stab" data-tab="song">歌曲 <em>${items.length}</em></button>
    <button class="stab${tab === 'artist' ? ' on' : ''}" data-act="stab" data-tab="artist">歌手 <em>${artists.length}</em></button>
    <button class="stab${tab === 'album' ? ' on' : ''}" data-act="stab" data-tab="album">专辑 <em>${albums.length}</em></button>
  </div>`;

  // 某个源对这个词一条都不给时，说明一下，别让人以为是客户端漏了
  const emptyNote = (state.q.empty || []).length
    ? `<p class="rule-note">${state.q.empty.map((p) => srcOf({ platform: p }).label).join('、')} 没有收录这个词的结果，以下来自其余来源</p>`
    : '';

  let body = '';
  if (tab === 'song') {
    body = trackListHtml(items, { empty: '换个关键词，或粘贴专辑 / 歌单链接' })
      + (items.length && state.q.more
        ? `<div style="text-align:center;padding:16px 0">${state.q.moreErr
          ? `<p class="rule-note" style="margin:0 0 8px">加载更多失败：${esc(state.q.moreErr)}</p><button class="btn sm" data-act="more">重试</button>`
          : `<button class="btn sm" data-act="more">加载更多</button>`}</div>`
        : '');
  } else if (tab === 'artist') {
    body = `<p class="rule-note">以下为本次结果中出现的<b>记名演唱者</b>，只按歌曲署名归类；仅为作词 / 作曲 / 编曲参与的不并入，也不按搜索词合并。同名者已合并两个来源；曲目数不标在卡上——搜索命中的只是零头，点开抓全后才作数。</p>`
      + (artists.length
        ? `<div class="cards">${artists.map(artistCardHtml).join('')}</div>`
        : emptyHtml('mic', '没有识别出歌手', '试试直接搜歌手名字'));
  } else {
    body = albums.length
      ? `<div class="cards">${albums.map((a) => albumCardHtml(a)).join('')}</div>`
      : emptyHtml('disc', '没有识别出专辑', '当前结果里缺少专辑信息');
  }

  return `<div class="page">${head}${tabs}${emptyNote}${body}</div>`;
}

/* 折叠口径，与后端 fold_items 保持一致：曲名主干 + 主艺人 + 时长接近。 */
const FOLD_HINT = ['主题曲', '主题歌', '片头曲', '片尾曲', '插曲', '印象曲', '推广曲',
  '宣传曲', '原声', 'ost', 'live', '现场', '演唱会', '伴奏', 'instrumental',
  '翻唱', 'cover', 'remix', 'demo', '版', 'feat', '原唱', '原曲', '演奏'];

function coreTitle(name) {
  const s = String(name == null ? '' : name).normalize('NFKC').trim()
    .replace(/（/g, '(').replace(/）/g, ')');
  const m = s.match(/^([\s\S]*?)\s*[-–—]\s*([\s\S]*)$/);
  if (m) {
    const head = m[1].trim();
    const tail = m[2].trim();
    const low = tail.toLowerCase();
    if (head && (tail.startsWith('《') || FOLD_HINT.some((h) => low.includes(h)))) return head;
  }
  return s;
}

/* 零宽字符（\u200b-\u200f\u2060\ufeff）与全角｜/ 制表 │ 一并洗掉：
   上游脏数据会让两行打印一模一样却折不拢，与后端 _PUNCT_RE 同口径。 */
const foldText = (s) => String(s == null ? '' : s).normalize('NFKC').toLowerCase()
  .replace(/[\s\u3000\u200b-\u200f\u2060\ufeff·・\u2022\u2027,，、。.!！?？'"“”‘’()（）[\]【】《》〈〉<>~\-_/&+*#:：;；|\uff5c\u2502]+/g, '');

const mainArtist = (s) => foldText(String(s == null ? '' : s)
  .split(/\s*(?:\/|&|、|,|，|;|；|\bfeat\b|\bft\b|\bwith\b)\s*/i)[0]);

const albKey = (name, artist) => `${foldText(coreTitle(name))}::${mainArtist(artist)}`;

const foldKey = (it) => `${foldText(coreTitle(it && it.name))}::${mainArtist(it && it.artist)}`;
const durNear = (a, b) => !a || !b || Math.abs(a - b) <= 4;

/* 加载更多时把新一页并进已有结果：同一首只留一行，另一个源进 alts。
   后端只折叠「一页之内」，跨页的重复得在这里收口。 */
function expandFolded(items) {
  const out = [];
  (items || []).forEach((it) => {
    const copy = Object.assign({}, it);
    delete copy.alts;
    out.push(copy);
    (it.alts || []).forEach((a) => out.push(Object.assign({}, a)));
  });
  return out;
}

function foldRows(rows) {
  const groups = [];
  const index = new Map();
  rows.forEach((it) => {
    const k = foldKey(it);
    if (!index.has(k)) index.set(k, []);
    const bucket = index.get(k);
    let hit = null;
    for (const gi of bucket) {
      if (durNear(groups[gi].rep.duration, it.duration)) { hit = groups[gi]; break; }
    }
    if (hit) { hit.alts.push(it); return; }
    groups.push({ rep: it, alts: [] });
    bucket.push(groups.length - 1);
  });
  return groups.map(({ rep, alts }) => {
    let keep = rep;
    let rest = alts;
    const same = [rep].concat(alts).filter((x) => x.platform === 'kuwo');
    if (same.length && same[0] !== rep) {
      keep = same[0];
      rest = [rep].concat(alts).filter((x) => x !== same[0]);
    }
    if (!rest.length) return keep;
    const out = Object.assign({}, keep);
    out.alts = rest;
    return out;
  });
}

/* 行内换源：同一首在另一源也有 → 就地换掉这一行，不新增行。
   换下去的版本留在 alts 里，再点还能换回来。 */
function altswap(idx) {
  const arr = state.list;
  const cur = arr && arr[idx];
  if (!cur || !cur.alts || !cur.alts.length) return;
  const alts = cur.alts.slice();
  const next = alts.shift();
  const prev = {};
  ['platform', 'id', 'name', 'artist', 'artist_id', 'album_id', 'album_name',
    'duration', 'cover', 'pic_url', 'minfo', 'time', 'sign'].forEach((k) => { prev[k] = cur[k]; });
  const merged = Object.assign({}, next, { alts: alts.concat([prev]) });
  arr[idx] = merged;
  render();
  toast(`已切到 ${srcOf(merged).label}`);
}


/* 归类口径：仅以记名歌手归。
   上游搜索是关键词相关性召回，搜「周杰伦」会带出他作词作曲给别人唱的歌
   （蔡依林《布拉格广场》、李玟《刀马旦》）和综艺学员翻唱。这些歌的
   artist / artist_id 是真实演唱者，必须按它归到本人名下，绝不按搜索词归。 */
/* 同一位歌手在两个源各有一个 id：按署名归一成一张卡，口径与专辑卡
   的「专辑名 + 主艺人」一致；门面优先酷我，与折叠行（foldRows）同款。
   点开歌手页后端本来就是双源并发抓全，按哪张卡进都不丢曲目。 */
function groupArtists(items) {
  const map = new Map();
  items.forEach((it) => {
    const name = String(it.artist || '').trim();
    if (!name) return;
    const key = foldText(name);
    const aid = String(it.artist_id || '').trim();
    const hit = map.get(key);
    if (!hit) {
      map.set(key, {
        name, artist_id: aid, count: 1, cover: it.cover,
        platform: it.platform, platforms: [it.platform],
      });
      return;
    }
    hit.count += 1;
    if (!hit.platforms.includes(it.platform)) hit.platforms.push(it.platform);
    if (it.platform === 'kuwo' && hit.platform !== 'kuwo') {
      hit.artist_id = aid;
      hit.platform = 'kuwo';
      hit.cover = it.cover || hit.cover;
    }
  });
  /* platforms 只标「这位歌手在哪些源出现过」，按 SRC 固定顺序展示 */
  const order = Object.keys(SRC);
  return [...map.values()]
    .map((a) => Object.assign(a, { platforms: order.filter((p) => a.platforms.includes(p)) }))
    .sort((a, b) => b.count - a.count);
}

function groupAlbums(items) {
  const map = new Map();
  items.forEach((it) => {
    const id = String(it.album_id || '');
    const name = it.album_name || '';
    if (!id || !name) return;
    // 同一张专辑在两个源各有一个 id：按「专辑名 + 主艺人」归一，只留一张卡
    const key = albKey(name, it.artist);
    const hit = map.get(key);
    if (!hit) {
      map.set(key, {
        id, name, cover: it.cover, artist: it.artist,
        artist_id: String(it.artist_id || '').trim(),
        platform: it.platform, count: 1, alts: [],
      });
      return;
    }
    if (it.platform === hit.platform) { hit.count += 1; return; }
    if (it.platform === 'kuwo' && hit.platform !== 'kuwo') {
      hit.alts.push({ id: hit.id, platform: hit.platform });   // 旧的那个降为备选
      hit.id = id;
      hit.platform = 'kuwo';
      hit.cover = it.cover || hit.cover;
    } else {
      hit.alts.push({ id, platform: it.platform });
    }
  });
  return [...map.values()];
}

/* ------------------------------------------------------------------ 视图 · 歌手 */
/* 曲目一次抓全（后端双源深翻页），这里只按需分批画：
   几百行一次性塞进 DOM 会卡住主线程，实测规格也会被塞满队列。
   所以「歌曲 / 专辑」做成两个 tab，而不是专辑堆在曲目上面逼人往下滑。 */
function viewArtist() {
  const d = state.artist;
  if (!d) return `<div class="page">${emptyHtml('mic', '正在取这位歌手的全部作品', '两个来源一起翻页，歌多的会多等几秒')}</div>`;
  const all = d.list || [];
  const albums = d.albums || [];
  const tab = state.tabs.artist;
  const shown = Math.min(state.artistShown, all.length);
  const songs = all.slice(0, shown);
  const albumsShown = Math.min(state.artistAlbumShown, albums.length);
  const cover = (all[0] || {}).cover || (albums[0] || {}).cover || '';
  const fav = isFav('artist', d.name, d.platform);
  const plats = (d.platforms && d.platforms.length ? d.platforms : [d.platform]);

  const hero = `<div class="hero">
    <div class="hero-art round">${cover
      ? `<img src="${esc(cover)}" alt="" onerror="artFail(this)">`
      : phImg('artist')}</div>
    <div class="hero-meta">
      <div class="kicker">ARTIST</div>
      <h1>${esc(d.name)}</h1>
      <div class="hero-spec">
        <span class="mono">${all.length}</span> 首
        <span class="sep"></span>
        <span class="mono">${albums.length}</span> 张专辑
        <span class="sep"></span>
        无损 <span class="mono">${losslessCount(all)}</span> 首
        <span class="sep"></span>
        ${plats.map((p) => srcOf({ platform: p }).label).join(' · ')}
        ${state.artistFilling ? '<span class="sep"></span><span class="mono" style="opacity:.6">正在补齐全部曲目…</span>' : ''}
      </div>
      <p class="rule-note">归类口径：仅以上游记名歌手为准，仅作词 / 作曲 / 编曲参与的不归入${d.reason ? ` · ${esc(d.reason)}` : ''}</p>
      <div class="hero-acts">
        <button class="btn primary" data-act="artist-play-all">${icon('play')}播放热门</button>
        <button class="btn${fav ? ' on' : ''}" data-act="fav-artist">${icon(fav ? 'heart' : 'heart-o')}${fav ? '已收藏' : '收藏歌手'}</button>
        <button class="btn" data-act="dl-artist">${icon('dl')}全部下载</button>
      </div>
    </div>
  </div>`;

  const tabs = `<div class="stabs">
    <button class="stab${tab === 'song' ? ' on' : ''}" data-act="atab" data-tab="song">歌曲 <em>${all.length}</em></button>
    <button class="stab${tab === 'album' ? ' on' : ''}" data-act="atab" data-tab="album">专辑 <em>${albums.length}</em></button>
  </div>`;

  let body = '';
  if (tab === 'album') {
    body = albums.length
      ? `<div class="cards">${albums.slice(0, albumsShown).map((a) => albumCardHtml(a)).join('')}</div>`
        + (albumsShown < albums.length
          ? `<div class="morewrap"><button class="btn sm" data-act="artist-more" data-kind="album">再展开 ${Math.min(ARTIST_ALBUM_PAGE, albums.length - albumsShown)} 张 ›</button></div>`
          : '')
      : emptyHtml('disc', '没有识别出专辑', d.reason || '上游没给这张专辑信息');
  } else {
    body = all.length
      ? trackListHtml(songs, { hideAlbum: false })
        + (shown < all.length
          ? `<div class="morewrap"><button class="btn sm" data-act="artist-more" data-kind="song">还有 ${all.length - shown} 首 · 继续展开 ›</button></div>`
          : '')
      : emptyHtml('mic', '没有记名到这位歌手的作品', d.reason || '两个来源都没收录');
  }

  return `<div class="page">${hero}${tabs}${body}</div>`;
}

/* ------------------------------------------------------------------ 视图 · 专辑 */
function viewAlbum() {
  const d = state.album;
  if (!d) return `<div class="page">${emptyHtml('disc', '加载中', '正在取专辑曲目')}</div>`;
  const info = d.info || {};
  const list = d.list || [];
  const cover = info.pic_url || (list[0] || {}).cover || '';
  const artist = info.artist || (list[0] || {}).artist || '';
  const fav = isFav('album', info.id, d.platform);
  const total = list.reduce((n, it) => n + (it.duration || 0), 0);

  const hero = `<div class="hero">
    <div class="hero-art">${cover ? `<img src="${esc(cover)}" alt="" onerror="artFail(this)">` : phImg('album')}</div>
    <div class="hero-meta">
      <div class="kicker">ALBUM</div>
      <h1>${esc(info.name || '专辑')}</h1>
      <div class="hero-spec">
        ${artist ? `<button data-act="artist" data-name="${esc(artist)}" data-platform="${esc(d.platform)}" data-aid="${esc(String(info.artist_id || (list[0] || {}).artist_id || '').trim())}" style="color:var(--ink-2)">${esc(artist)}</button><span class="sep"></span>` : ''}
        <span class="mono">${list.length}</span> 首
        <span class="sep"></span>
        <span class="mono">${fmtTime(total)}</span>
        <span class="sep"></span>
        无损 <span class="mono">${losslessCount(list)}</span> 首
        <span class="sep"></span>
        ${d.platform === 'kuwo' ? '酷我' : '网易云'}
      </div>
      <div class="hero-acts">
        <button class="btn primary" data-act="play-all">${icon('play')}播放专辑</button>
        <button class="btn${fav ? ' on' : ''}" data-act="fav-album">${icon(fav ? 'heart' : 'heart-o')}${fav ? '已收藏' : '收藏专辑'}</button>
        <button class="btn" data-act="dl-all">${icon('dl')}整张下载</button>
      </div>
    </div>
  </div>`;

  const desc = info.description
    ? `<p class="sub" style="margin:-8px 0 20px;max-width:760px;color:var(--muted);font-size:12.5px;line-height:1.7">${esc(info.description).slice(0, 320)}</p>`
    : '';

  return `<div class="page">${hero}${desc}${trackListHtml(list, { hideAlbum: true, empty: '这张专辑没有曲目' })}</div>`;
}

/* ------------------------------------------------------------------ 视图 · 本地曲库 */
/* 最小可用版：只扫下载目录，最新下载的排最前。点行直放本地文件，
   收听计数照走 /api/play（platform=local 只计数、不进在线缓存）。 */
async function loadLocal(force) {
  const L = state.local;
  if (L.loading) return;
  L.loading = true;
  L.error = '';
  if (state.route.name === 'local') render();
  try {
    const r = await getJson('/api/local/list' + (force ? '?refresh=1' : ''));
    if (!(r && r.ok)) throw new Error((r && r.error) || '扫描失败');
    L.items = r.data.items || [];
    L.dir = r.data.dir || '';
    L.roots = r.data.roots || (r.data.dir ? [r.data.dir] : []);
    L.scanning = r.data.scanning || null;
    L.loaded = true;
  } catch (e) {
    L.loaded = true;
    L.error = e.message || '扫描失败';
  }
  L.loading = false;
  const c = $('#localCount');
  if (c) c.textContent = L.items.length || '';
  if (state.route.name === 'local') render();
  pollLocalScan();
}

/* 大曲库：后端先把文件名列表秒级吐回来，标签在后台补。
   这里轮询进度，只改头部那行字 —— 整页重绘会把人滚动到一半的列表弹回顶部。 */
let localPollTimer = null;
function pollLocalScan() {
  const L = state.local;
  if (localPollTimer) { clearTimeout(localPollTimer); localPollTimer = null; }
  const sc = L.scanning;
  if (!sc || !sc.running) return;
  localPollTimer = setTimeout(async () => {
    try {
      const r = await getJson('/api/local/list');
      if (r && r.ok) {
        L.items = r.data.items || [];
        L.roots = r.data.roots || L.roots;
        L.scanning = r.data.scanning || null;
        const c = $('#localCount');
        if (c) c.textContent = L.items.length || '';
        const sub = $('#localSub');
        if (sub && L.scanning && L.scanning.running) {
          sub.textContent = `正在读取标签 ${L.scanning.done} / ${L.scanning.total}…`;
        } else if (state.route.name === 'local') {
          render();
        }
      }
    } catch (e) { /* 下一轮再试 */ }
    pollLocalScan();
  }, 900);
}

function viewLocal() {
  const L = state.local;
  if (!L.loaded && !L.loading) loadLocal();
  const rootsN = (L.roots || []).length;
  const sc = L.scanning;
  const head = `<div class="vhead vhead-row">
    <div>
      <div class="kicker">LOCAL LIBRARY</div>
      <h1>本地音乐</h1>
      <p class="sub" id="localSub">${L.loading
        ? '正在扫描曲库…'
        : L.error
          ? `扫描失败：${esc(L.error)}`
          : sc && sc.running
            ? `正在读取标签 ${sc.done} / ${sc.total}…`
            : L.items.length
              ? `<span class="mono">${L.items.length}</span> 个本地文件 · ${rootsN > 1 ? rootsN + ' 个目录' : '下载目录'}`
              : rootsN > 1 ? '这些目录里还没有音频文件' : '下载目录里还没有音频文件'}</p>
    </div>
    <div class="vhead-acts">
      <button class="btn" data-act="local-refresh" title="重新扫描曲库目录" aria-label="重新扫描曲库目录">${icon('retry')}重新扫描</button>
      ${L.items.length ? `<button class="btn primary" data-act="local-playall">${icon('play')}播放全部</button>` : ''}
    </div>
  </div>`;
  let body;
  if (L.loading && !L.items.length) body = emptyHtml('disc', '正在扫描…', '读取曲库目录里的音频文件');
  else if (L.error && !L.items.length) body = emptyHtml('folder', '扫不到这个目录', '可以在「设置 → 本地曲库」里换一个目录再试');
  else if (!L.items.length) body = emptyHtml('folder', '这里是空的', '下载几首歌，或在设置里添加你的音乐目录');
  else body = trackListHtml(L.items, { empty: '' });
  return `<div class="page">${head}${body}</div>`;
}

/* ------------------------------------------------------------------ 视图 · 收藏库 */
function viewLibrary() {
  const tab = state.tabs.library;
  const songs = favsOf('song');
  const artists = favsOf('artist');
  const albums = favsOf('album');
  const total = songs.length + artists.length + albums.length;

  const head = `<div class="vhead vhead-row">
    <div>
      <div class="kicker">LIBRARY</div>
      <h1>收藏库</h1>
      <p class="sub">${total
        ? `<span class="mono">${songs.length}</span> 首歌曲 · <span class="mono">${artists.length}</span> 位歌手 · <span class="mono">${albums.length}</span> 张专辑`
        : '还没有收藏。点曲目右侧的心，或在歌手 / 专辑页收藏。'}</p>
    </div>
    <div class="vhead-acts">
      ${tab === 'song' && songs.length ? `<button class="btn primary" data-act="play-all">${icon('play')}播放全部</button>
      <button class="btn" data-act="dl-all">${icon('dl')}全部下载</button>` : ''}
    </div>
  </div>`;

  const tabs = `<div class="stabs">
    <button class="stab${tab === 'song' ? ' on' : ''}" data-act="ltab" data-tab="song">歌曲 <em>${songs.length}</em></button>
    <button class="stab${tab === 'artist' ? ' on' : ''}" data-act="ltab" data-tab="artist">歌手 <em>${artists.length}</em></button>
    <button class="stab${tab === 'album' ? ' on' : ''}" data-act="ltab" data-tab="album">专辑 <em>${albums.length}</em></button>
    <button class="stab${tab === 'playlist' ? ' on' : ''}" data-act="ltab" data-tab="playlist">歌单 <em>${state.playlists.length}</em></button>
  </div>`;

  let body = '';
  if (tab === 'song') {
    body = songs.length
      ? trackListHtml(songs, { empty: '' })
      : emptyHtml('heart-o', '还没有收藏歌曲', '在搜索结果里点心形图标');
  } else if (tab === 'artist') {
    body = artists.length
      ? `<div class="cards">${artists.map((a) => artistCardHtml({ ...a, count: a.count }, true)).join('')}</div>`
      : emptyHtml('mic', '还没有收藏歌手', '打开歌手页，点「收藏歌手」');
  } else if (tab === 'playlist') {
    body = state.playlists.length
      ? `<div class="cards">${state.playlists.map((p) => playlistCardHtml(p)).join('')}</div>`
      : emptyHtml('list', '还没有歌单', '点侧栏「我的歌单」旁的 + 新建一个');
  } else {
    body = albums.length
      ? `<div class="cards">${albums.map((a) => albumCardHtml(a)).join('')}</div>`
      : emptyHtml('disc', '还没有收藏专辑', '打开专辑页，点「收藏专辑」');
  }
  return `<div class="page">${head}${tabs}${body}</div>`;
}

/* ------------------------------------------------------------------ 视图 · 歌单 */
function viewPlaylist() {
  const pl = plById(state.route.id);
  if (!pl) {
    return `<div class="page">${emptyHtml('list', '歌单不存在', '它可能已经被删掉了')}</div>`;
  }
  const items = pl.items || [];
  const head = `<div class="vhead vhead-row">
    <div>
      <div class="kicker">PLAYLIST</div>
      <h1>${esc(pl.name)}</h1>
      <p class="sub">${items.length
        ? `<span class="mono">${items.length}</span> 首歌曲`
        : '还是空的。右键任意一首歌，选「加入歌单…」。'}</p>
    </div>
    <div class="vhead-acts">
      ${items.length ? `<button class="btn primary" data-act="play-all" data-src="playlist">${icon('play')}播放全部</button>
      <button class="btn" data-act="dl-all" data-src="playlist">${icon('dl')}全部下载</button>` : ''}
      <button class="btn ghost" data-act="pl-rename" data-id="${esc(pl.id)}">重命名</button>
      <button class="btn ghost danger" data-act="pl-delete" data-id="${esc(pl.id)}">删除歌单</button>
    </div>
  </div>`;
  const body = items.length
    ? trackListHtml(items, { empty: '' })
    : emptyHtml('list', '歌单是空的', '右键任意一首歌，选「加入歌单…」');
  return `<div class="page">${head}${body}</div>`;
}

/* ------------------------------------------------------------------ 路由 */
function currentViewHtml() {
  switch (state.route.name) {
    case 'search': return viewSearch();
    case 'artist': return viewArtist();
    case 'album': return viewAlbum();
    case 'library': return viewLibrary();
    case 'local': return viewLocal();
    case 'works': return viewWorks();
    case 'playlist': return viewPlaylist();
    case     'taste': return viewTaste();
    case 'styles': return viewStyles();
    default: return viewHome();
  }
}

/* --------------------------------------------------------- 增量更新渲染 */
/* 整页 innerHTML 重建的代价：每张封面重新解码（白一下）、.page 的入场动画
   重播（整屏闪一下）、滚动位置归零。用户的体感就是「点一下闪一下」。
   这里按节点做最小合并，只替换真正变了的节点，其它原样留着。 */
function morphChildren(dst, src) {
  const a = [...dst.childNodes];
  const b = [...src.childNodes];
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) morphNode(a[i], b[i]);
  for (let i = n; i < b.length; i++) dst.appendChild(b[i].cloneNode(true));
  for (let i = a.length - 1; i >= n; i--) dst.removeChild(a[i]);
}

function morphNode(a, b) {
  if (a.nodeType !== b.nodeType || a.nodeName !== b.nodeName) {
    a.replaceWith(b.cloneNode(true));
    return;
  }
  if (a.nodeType === 3 || a.nodeType === 8) {
    if (a.nodeValue !== b.nodeValue) a.nodeValue = b.nodeValue;
    return;
  }
  if (a.nodeType !== 1) return;
  morphAttrs(a, b);
  // 封面地址没变就别碰它 —— 重设同一个 src 也会重新走一次解码，那就是闪的那一下
  morphChildren(a, b);
}

function morphAttrs(a, b) {
  for (let i = 0; i < b.attributes.length; i++) {
    const at = b.attributes[i];
    if (a.getAttribute(at.name) === at.value) continue;
    a.setAttribute(at.name, at.value);
    if (at.name === 'checked' && 'checked' in a) a.checked = true;
  }
  for (let i = a.attributes.length - 1; i >= 0; i--) {
    const name = a.attributes[i].name;
    if (b.hasAttribute(name)) continue;
    a.removeAttribute(name);
    if (name === 'checked' && 'checked' in a) a.checked = false;
  }
}

/* ------------------------------------------------------- 横向货架可滑动 */
/* 之前货架只有 overflow-x:auto 就完事了：滚轮不会横着走、鼠标拖不动，
   右边却永远切着半张封面 —— 看着能滑，试了滑不动，这才是最难受的地方。
   现在补上真正能用的三种手法：hover 箭头、按住拖动、触控板横扫。 */
function shelfRowOf(node) {
  const shelf = node.closest ? node.closest('.shelf') : null;
  return shelf ? shelf.querySelector('.shelf-row') : null;
}

function updateShelfNav(row) {
  const shelf = row.closest('.shelf');
  if (!shelf) return;
  const max = row.scrollWidth - row.clientWidth;
  const can = max > 2;
  shelf.classList.toggle('scrollable', can);
  const prev = shelf.querySelector('.shelf-nav.prev');
  const next = shelf.querySelector('.shelf-nav.next');
  if (prev) prev.hidden = !(can && row.scrollLeft > 2);
  if (next) next.hidden = !(can && row.scrollLeft < max - 2);
  if (can && prev && next) {
    // 箭头只覆盖货架本身那一条，别糊到标题上
    const top = row.offsetTop;
    const h = row.offsetHeight;
    [prev, next].forEach((b) => { b.style.top = top + 'px'; b.style.height = h + 'px'; });
  }
}

function enableDragScroll(row) {
  let down = false, startX = 0, startLeft = 0, moved = 0, draggedAt = 0;
  row.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest('button')) return;
    down = true; moved = 0; startX = e.clientX; startLeft = row.scrollLeft;
    row.classList.add('dragging');
    try { row.setPointerCapture(e.pointerId); } catch (err) { /* 老内核 */ }
  });
  row.addEventListener('pointermove', (e) => {
    if (!down) return;
    const dx = e.clientX - startX;
    if (Math.abs(dx) > Math.abs(moved)) moved = dx;
    if (Math.abs(dx) > 3) row.scrollLeft = startLeft - dx;
  });
  const end = (e) => {
    if (!down) return;
    down = false;
    row.classList.remove('dragging');
    if (Math.abs(moved) > 5) draggedAt = Date.now();
    try { row.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
  };
  row.addEventListener('pointerup', end);
  row.addEventListener('pointercancel', end);
  // 拖完松手那一下还会补一个 click，别让它把卡片当播放键
  row.addEventListener('click', (e) => {
    if (Date.now() - draggedAt < 260) { e.stopPropagation(); e.preventDefault(); }
  }, true);
  row.addEventListener('scroll', () => updateShelfNav(row), { passive: true });
}

function decorateShelves() {
  $$('#view .shelf').forEach((shelf) => {
    const row = shelf.querySelector('.shelf-row');
    if (!row) return;
    if (!shelf.querySelector('.shelf-nav')) {
      shelf.insertAdjacentHTML('beforeend',
        `<button class="shelf-nav prev" data-act="shelf-prev" title="上一组" hidden>${icon('back')}</button>
         <button class="shelf-nav next" data-act="shelf-next" title="下一组" hidden>${icon('fwd')}</button>`);
    }
    if (row.dataset.drag !== '1') {
      row.dataset.drag = '1';
      enableDragScroll(row);
      // 封面陆续解码会改变 scrollWidth，得跟着重算有没有更多
      row.querySelectorAll('img').forEach((img) => {
        if (!img.complete) img.addEventListener('load', () => updateShelfNav(row), { once: true });
      });
    }
    updateShelfNav(row);
  });
}

function patchView(enter) {
  const view = $('#view');
  const y = view.scrollTop;
  const tpl = document.createElement('template');
  tpl.innerHTML = currentViewHtml();
  morphChildren(view, tpl.content);
  view.scrollTop = y;                    // 增量更新不该动静态页面里的阅读位置
  if (enter) {                           // 只有真的换页才播一次入场
    view.classList.remove('enter');
    void view.offsetWidth;
    view.classList.add('enter');
  }
}

function render(enter) {
  patchView(enter);
  // 列表上下文：当前视图的曲目集合，供播放/下载使用
  if (state.route.name === 'artist') state.list = (state.artist && state.artist.list) || [];
  else if (state.route.name === 'album') state.list = (state.album && state.album.list) || [];
  else if (state.route.name === 'library') state.list = favsOf('song');
  else if (state.route.name === 'local') state.list = (state.local && state.local.items) || [];
  else if (state.route.name === 'playlist') {
    const pl = plById(state.route.id);
    state.list = (pl && pl.items) || [];
  }
  else if (state.route.name === 'search') state.list = state.items;
  decorateShelves();
  syncNav();
  renderPlaying();
}

function renderPlaying() {
  $$('#view .tr').forEach((row) => {
    const i = Number(row.dataset.row);
    const it = state.list[i];
    if (!it) return;
    const on = isPlaying(it);
    row.classList.toggle('on', on);
    const n = row.querySelector('.tr-n');
    if (n) {
      const num = n.querySelector('span');
      const eq = n.querySelector('.eq');
      if (on && !eq) {
        if (num) num.remove();
        n.insertAdjacentHTML('afterbegin', eqHtml());
      } else if (!on && eq) {
        eq.remove();
        n.insertAdjacentHTML('afterbegin', `<span>${i + 1}</span>`);
      }
    }
  });
}

function syncNav() {
  // 高亮只跟主分区（首页/搜索/收藏库/设置）；歌手 / 专辑 / 歌单等详情页
  // 不属于任何分区，全部熄灭 —— 从侧栏进来高亮残留在「搜索」会误导。
  $$('#snav .snav-i').forEach((b) => b.classList.toggle('on', b.dataset.nav === state.route.name));
  $('#backBtn').disabled = !state.stack.length;
}

function go(route, push = true) {
  if (push) state.stack.push(state.route);
  state.route = route;
  if (route.name !== 'search') { /* 保留搜索状态 */ }
  render(true);
  $('#view').scrollTop = 0;
}

function goBack() {
  if (!state.stack.length) return;
  const prev = state.stack.pop();
  state.route = prev;
  render(true);
}

/* ------------------------------------------------------------------ 侧栏收藏 */
function renderSide() {
  const arts = favsOf('artist');
  const albs = favsOf('album');
  $('#artCount').textContent = arts.length || '';
  $('#albCount').textContent = albs.length || '';
  $('#libCount').textContent = state.favs.length || '';
  $('#plCount').textContent = state.playlists.length || '';
  { const lc = $('#localCount');                 // 本地曲库计数：扫过了才显示数字
    if (lc) { lc.textContent = state.local.items.length || ''; lc.hidden = !state.local.loaded; } }
  { const wc = $('#worksCount');                 // 作品计数：进过作品页才显示
    if (wc) { wc.textContent = (state.works || []).length || ''; wc.hidden = !state.worksLoaded; } }

  $('#sidePlaylists').innerHTML = state.playlists.length
    ? state.playlists.slice(0, 20).map((p) => `<button class="side-item" data-act="playlist" data-id="${esc(p.id)}">
        <span class="si-art"><svg><use href="#i-list"/></svg></span>
        <span class="si-txt"><b>${esc(p.name)}</b></span>
        <em class="si-n">${(p.items || []).length}</em>
      </button>`).join('')
    : '<div class="side-empty">新建歌单，把歌装进来</div>';

  $('#sideArtists').innerHTML = arts.length
    ? arts.slice(0, 12).map((a) => `<button class="side-item" data-act="artist" data-name="${esc(a.name)}" data-platform="${esc(a.platform)}" data-aid="${esc(String(a.artist_id || '').trim())}">
        <span class="si-art round">${a.cover ? `<img src="${esc(a.cover)}" alt="">` : phImg('artist')}</span>
        <span class="si-txt"><b>${esc(a.name)}</b></span>
      </button>`).join('')
    : '<div class="side-empty">收藏的歌手会出现在这里</div>';

  $('#sideAlbums').innerHTML = albs.length
    ? albs.slice(0, 12).map((a) => `<button class="side-item" data-act="album" data-id="${esc(a.id)}" data-platform="${esc(a.platform)}" data-alts="${esc(altsAttr(a))}">
        <span class="si-art">${a.cover ? `<img src="${esc(a.cover)}" alt="">` : phImg('album')}</span>
        <span class="si-txt"><b>${esc(a.name)}</b></span>
      </button>`).join('')
    : '<div class="side-empty">收藏的专辑会出现在这里</div>';
}

/* ------------------------------------------------------------------ 队列 */
function queueHeadHtml() {
  return `<div class="qhead">
      <span class="mono">QUEUE · ${state.playList.length}${state.queueSource
        ? ` · 来自：${esc(state.queueSource)}` : ''}</span>
      <button class="btn sm ghost" data-act="qclear">清空</button>
    </div>`;
}

function queueRowsHtml() {
  return state.playList.map((it, i) => `
    <button class="qrow${i === state.playIndex ? ' on' : ''}" data-act="qplay" data-i="${i}"
            draggable="true" data-qi="${i}" title="拖动可调整顺序">
      <span class="qrow-n">${i === state.playIndex ? eqHtml() : pad(i + 1)}</span>
      <span class="qr-main">
        <span class="qr-name ell">${esc(it.name || '')}</span>
        <span class="qr-sub ell">${esc(it.artist || '')}</span>
      </span>
      <span role="button" tabindex="0" class="ic qr-next" data-act="qnext" data-i="${i}" draggable="false" title="插到下一首" aria-label="插到下一首">${icon('next')}</span>
      <span role="button" tabindex="0" class="ic" data-act="qremove" data-i="${i}" draggable="false" title="移出队列" aria-label="移出队列">${icon('close')}</span>
    </button>`).join('');
}

function renderQueue() {
  const pane = $('#queuePane');
  if (pane) {
    pane.innerHTML = state.playList.length
      ? queueHeadHtml() + queueRowsHtml()
      : emptyHtml('queue', '队列是空的', '点任意一首歌开始播放');
  }
  renderNp();
}

/* ------------------------------------------------- 队列内拖拽重排（Stage C）
   范围：只改内存态 state.playList，不跨页、不落盘。
   关键约束：正在播放的那首不能被打断 —— 靠对象引用重新定位 playIndex，
   不重新 load 音频。 */
let _dragFrom = -1;              // 拖动源索引
let _dragTo = -1;                // 落点（插入到该索引之前）

function queueRowEls() {
  return $$('#queuePane .qrow');
}

function clearDragMarks() {
  $$('#queuePane .qrow').forEach((r) => r.classList.remove('drag-src', 'drop-above', 'drop-below'));
  const line = $('#queueDropLine');
  if (line) line.remove();
}

function onQueueDragStart(e) {
  const row = e.target.closest && e.target.closest('.qrow');
  if (!row) return;
  // 从按钮上起拖不算排序
  if (e.target.closest('[data-act="qnext"],[data-act="qremove"]')) {
    e.preventDefault();
    return;
  }
  _dragFrom = Number(row.dataset.qi);
  _dragTo = -1;
  row.classList.add('drag-src');
  if (e.dataTransfer) {
    e.dataTransfer.effectAllowed = 'move';
    try { e.dataTransfer.setData('text/plain', String(_dragFrom)); } catch (err) { /* IE */ }
  }
}

function onQueueDragOver(e) {
  if (_dragFrom < 0) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
  const row = e.target.closest && e.target.closest('.qrow');
  queueRowEls().forEach((r) => r.classList.remove('drop-above', 'drop-below'));
  const line = $('#queueDropLine');
  if (line) line.remove();
  if (!row) { _dragTo = -1; return; }
  const r = row.getBoundingClientRect();
  const before = (e.clientY - r.top) < r.height / 2;
  const to = Number(row.dataset.qi);
  _dragTo = before ? to : to + 1;
  // 拖到自己身上（或紧邻自己）不显示指示线
  if (_dragTo === _dragFrom || _dragTo === _dragFrom + 1) {
    _dragTo = -1;
    return;
  }
  row.classList.add(before ? 'drop-above' : 'drop-below');
}

function onQueueDrop(e) {
  if (_dragFrom < 0) return;
  e.preventDefault();
  const from = _dragFrom;
  let to = _dragTo;
  clearDragMarks();
  _dragFrom = -1;
  _dragTo = -1;
  if (to < 0 || from === to) return;
  const list = state.playList;
  if (from < 0 || from >= list.length) return;
  // 正在播放的那首：用对象引用重新定位，绝不重载音频
  const playing = state.playing;
  const [moved] = list.splice(from, 1);
  let at = to;
  if (at > from) at -= 1;            // 移除源后目标索引左移
  at = Math.max(0, Math.min(at, list.length));
  list.splice(at, 0, moved);
  if (playing) {
    const ni = list.indexOf(playing);
    if (ni >= 0) state.playIndex = ni;
  }
  renderQueue();
}

function onQueueDragEnd() {
  clearDragMarks();
  _dragFrom = -1;
  _dragTo = -1;
}

/* ------------------------------------------------- Now Playing · SP 式全屏展开层
   桌面 = SP 桌面端全屏歌词页，手机 = 同骨架竖排；一份 DOM、两套 CSS。
   歌词容器 id 仍叫 npLyricBody，逐行高亮 / 自动跟随 / 点行 seek 整套复用。 */
function openNp(tab) {
  state.npTab = tab || state.npTab || 'lyric';
  $('#npDrawer').hidden = false;
  ['panelDrawer', 'settingsDrawer', 'importDrawer', 'syncDrawer'].forEach(
    (id) => { const el = document.getElementById(id); if (el) el.hidden = true; });
  const side = document.querySelector('.side');
  if (side) side.classList.remove('open');
  closeQualityMenu();
  renderNp();
}

/* 控制条状态：timeupdate / play / pause / 换曲 / 切音质 / 切模式 都会走到这里 */
function syncNpDock() {
  const a = audio();
  const play = $('#npPlay');
  if (play) play.innerHTML = icon(a.paused ? 'play' : 'pause');
  const m = MODES.find((x) => x.key === state.mode) || MODES[0];
  const mb = $('#npMode');
  if (mb) { mb.innerHTML = icon(m.icon); mb.title = m.label; mb.classList.toggle('on', m.key !== 'order'); }
  const fav = state.playing && isFav('song', state.playing.id, state.playing.platform);
  const fb = $('#npFav');
  if (fb) { fb.innerHTML = icon(fav ? 'heart' : 'heart-o'); fb.classList.toggle('on', !!fav); }
  const vb = $('#npMute');
  if (vb) vb.innerHTML = icon(a.muted ? 'vol-x' : 'vol');
  const vol = $('#npVol');
  if (vol) vol.value = Math.round(Number(state.settings.volume ?? 80));
  paintSpec();   // 展开页音质 chip 与播放条同一来源（含 Hi-Res 徽标）
}

/* 顶部信息 + 队列按钮状态（当前在队列视图时，按钮变成「回到歌词」） */
function syncNpHead() {
  const it = state.playing;
  const art = $('#npArt');
  if (!art) return;
  art.innerHTML = it
    ? (it.cover ? `<img src="${esc(it.cover)}" alt="" onerror="artFail(this)">` : phImg('song'))
    : phImg('song');
  const t = $('#npTitle'), sub = $('#npSub');
  if (t) t.textContent = it ? (it.name || '') : '未在播放';
  if (sub) sub.textContent = it
    ? [it.artist, it.album_name].filter(Boolean).join(' · ') : '选一首歌开始播放';
  const qb = $('#npQueueBtn');
  if (qb) {
    qb.dataset.tab = state.npTab === 'queue' ? 'lyric' : 'queue';
    qb.classList.toggle('on', state.npTab === 'queue');
    qb.title = state.npTab === 'queue' ? '回到歌词' : '查看队列';
  }
}

function renderNp() {
  const box = $('#npBody');
  if (!box || $('#npDrawer').hidden) return;
  syncNpHead();
  syncNpDock();
  const it = state.playing;
  if (!it) { box.innerHTML = emptyHtml('note', '未在播放', '选一首歌开始'); return; }
  if (state.npTab === 'queue') {
    box.innerHTML = `<div class="np-queue">${state.playList.length
      ? queueHeadHtml() + queueRowsHtml()
      : emptyHtml('queue', '队列是空的', '点任意一首歌开始播放')}</div>`;
    return;
  }
  /* 顶部工具行（时移 / 放大歌词）已按评审删除：时移仍可通过设置持久化生效，
     独立歌词层保留完整工具行 */
  box.innerHTML = `<div class="np-lyric" id="npLyricBody"><span class="muted">正在取歌词…</span></div>`;
  syncLrcOffUI();
  if (window.bindLyricScroll) window.bindLyricScroll($('#npLyricBody'));
  loadNpLyric(it);
}

/* ------------------------------------------------------------------ 歌词 · SP 式逐行 */
let lyricLines = [];      // [{t, text, trans?}] 按时间升序；空 = 无时间标签，降级纯文本
let lyricIdx = -1;
let lyricFollow = true;   // 是否跟随当前行滚动（用户手动滚动后置 false）
let lyricScrolling = false;// 正在做程序滚动，期间的 wheel 事件不算「用户滚动」
let lyricPending = false;  // 动画期间目标行变了，动画结束后补一次滚动
let LRC_OFF = 0;           // 歌词时间轴偏移（秒）：正=行延后出现，负=提前

function parseLrcText(raw) {
  const out = [];
  String(raw || '').split(/\r?\n/).forEach((ln) => {
    const tags = [...ln.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)];
    if (!tags.length) return;
    const text = ln.replace(/\[[^\]]*\]/g, '').trim();
    if (!text) return;
    tags.forEach((mt) => out.push({ t: (+mt[1]) * 60 + (+mt[2]), text }));
  });
  return out.sort((x, y) => x.t - y.t);
}

/* 翻译 LRC 与主 LRC 按时间戳就近对齐（两轴都升序，游标单调前进）。
   上游带不带翻译不一定（wyy 多数带，kuwo 基本没有）——取不到就单语，不承诺。 */
function parseLrc(raw, trans) {
  const lines = parseLrcText(raw);
  const tl = parseLrcText(trans);
  if (lines.length && tl.length) {
    let j = 0;
    lines.forEach((l) => {
      while (j + 1 < tl.length && Math.abs(tl[j + 1].t - l.t) <= Math.abs(tl[j].t - l.t)) j++;
      if (tl[j] && Math.abs(tl[j].t - l.t) <= 0.6 && tl[j].text !== l.text) l.trans = tl[j].text;
    });
  }
  return lines;
}

function lyricIndexAt(sec) {
  let lo = 0, hi = lyricLines.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lyricLines[mid].t + LRC_OFF <= sec + 0.25) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

function renderLyricLines(el, big) {
  if (!lyricLines.length) {
    const plain = String(currentLyric || '').replace(/\[[^\]]*\]/g, '').trim();
    el.innerHTML = `<div class="lyric-plain">${esc(plain || '这首没有歌词')}</div>`;
    return;
  }
  lyricIdx = -1;
  lyricFollow = true;
  el.innerHTML = lyricLines.map((l, i) =>
    `<button class="lyric-line${big ? ' big' : ''}" data-act="lyric-seek" data-i="${i}" data-t="${l.t}">${esc(l.text)}${l.trans ? `<span class="lt">${esc(l.trans)}</span>` : ''}</button>`
  ).join('');
  updateLyricTick();
}

/* 偏移控件状态同步：np 面板与放大层各有一组 [data-off]/[data-reset]。 */
function syncLrcOffUI() {
  const ms = Math.round(Number(state.settings.lrc_offset_ms) || 0);
  $$('[data-off]').forEach((el) => { el.textContent = (ms > 0 ? '+' : '') + ms + 'ms'; });
  $$('[data-reset]').forEach((el) => { el.hidden = ms === 0; });
}

/* 把当前行滚到容器正中。
   用 getBoundingClientRect 直接量，不用 offsetTop：
   offsetTop 是相对 offsetParent 的，歌词行与滚动容器常常不在同一个
   定位上下文里，基准会跑到外层祖先，算出来的位置能差 50px 上下，
   表现就是「高亮歌词不在视口中间」。
   做法：先量出行与容器当前的像素差，加上要滚的量，得到目标 scrollTop。
   滚动用 smooth，但只在「行变了」时滚一次 —— 之前每次 timeupdate 都滚，
   浏览器会把连续 smooth 动画叠加，看起来就是歌词自己乱飞。 */
function scrollLyricTo(box, idx) {
  const cur = idx >= 0 ? box.children[idx] : null;
  if (!cur) return;
  const boxRect = box.getBoundingClientRect();
  const curRect = cur.getBoundingClientRect();
  // 行中心与容器中心的差：正数表示行在下方，需要往下滚
  const curCenter = curRect.top + curRect.height / 2;
  const boxCenter = boxRect.top + boxRect.height / 2;
  const delta = curCenter - boxCenter;
  const top = Math.max(0, box.scrollTop + delta);
  // 动画进行中不要打断它 —— smooth 被反复打断/叠加就会飞快乱窜。
  // 只记一个「待重算」标记，动画结束后按当前高亮行再算一次。
  if (lyricScrolling) { lyricPending = true; return; }
  if (Math.abs(box.scrollTop - top) < 2) return;
  lyricScrolling = true;
  box.scrollTo({ top, behavior: 'smooth' });
  setTimeout(() => {
    lyricScrolling = false;
    if (lyricPending && lyricFollow) {
      lyricPending = false;
      // 用当前真正的高亮行重算，而不是动画开始时那行
      scrollLyricTo(box, lyricIdx);
    } else {
      lyricPending = false;
    }
  }, 420);
}

function updateLyricTick() {
  if (!lyricLines.length) return;
  const a = audio();
  const idx = lyricIndexAt(a.currentTime || 0);
  if (idx === lyricIdx) return;      // 行没变就不动，避免反复触发滚动
  lyricIdx = idx;
  ['npLyricBody', 'lyricBody'].forEach((id) => {
    const box = document.getElementById(id);
    if (!box || box.hidden || !box.offsetParent) return;
    box.querySelectorAll('.lyric-line').forEach((b, i) => {
      b.classList.toggle('on', i === idx);
      b.classList.toggle('near', Math.abs(i - idx) === 1);
    });
    if (lyricFollow) scrollLyricTo(box, idx);
  });
}

/* 歌词占位（加载/失败）画进两个容器：NP 层与歌词放大层都可能单独可见，
   只画 NP 那份时，放大层里点「重试」会像没反应（成功路径本来就两份都画，
   这里对齐）。 */
const LYRIC_LOADING_HTML = '<span class="muted">正在取歌词…</span>';
const LYRIC_ERR_HTML = `<span class="muted">歌词没取到——可能是网络波动或上游限制，点重试再试一次`
  + `<button class="btn ghost sm" data-act="lrc-retry" title="重新取歌词">重试</button></span>`;
function paintLyricState(html) {
  const np = $('#npLyricBody');
  if (np) np.innerHTML = html;
  const lb = $('#lyricBody');
  if (lb && !$('#lyricLayer').hidden) lb.innerHTML = html;
}
let _lyricSeq = 0;
/* 快速失败也要让「正在取」被看见：不足 450ms 补齐再落错误占位，
   不然点了重试页面纹丝不动，像没点过。 */
async function lyricMinWait(t0) {
  const wait = 450 - (performance.now() - t0);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
}

async function loadNpLyric(it) {
  const seq = ++_lyricSeq;
  const t0 = performance.now();
  paintLyricState(LYRIC_LOADING_HTML);
  lyricLines = []; lyricIdx = -1;
  try {
    const d = await rpc('getlyric', {
      platform: it.platform, id: it.id, time: it.time, sign: it.sign,
      name: it.name, artist: it.artist,
    });
    const raw = (d && (d.lyric || d.lrc || d.text || (typeof d === 'string' ? d : ''))) || '';
    const trans = (d && typeof d === 'object' && (d.tlyric || d.tLyric || d.trans)) || '';
    currentLyric = raw;
    if (!state.playing || pk(state.playing) !== pk(it) || seq !== _lyricSeq) return;
    lyricLines = parseLrc(raw, trans);
    renderLyricLines($('#npLyricBody'), false);
    if (!$('#lyricLayer').hidden) renderLyricLines($('#lyricBody'), true);
  } catch (e) {
    console.warn('[lyric] 取词失败：', e);
    if (seq !== _lyricSeq) return;        // 已有新一轮取词在跑，别拿旧失败改新占位
    await lyricMinWait(t0);
    if (seq !== _lyricSeq) return;
    paintLyricState(LYRIC_ERR_HTML);
  }
}

/* ------------------------------------------------------------------ 下载 */
const ACTIVE = ['queued', 'running'];
function stateText(t) {
  switch (t.state) {
    case 'queued': return '排队中';
    case 'running': return t.total
      ? `${fmtSize(t.got)} / ${fmtSize(t.total)} · ${fmtSpeed(t.speed)}${t.eta ? ' · 剩 ' + fmtTime(t.eta) : ''}`
      : '连接中';
    case 'done': return `${t.format ? t.format.toUpperCase() : ''}${t.bitrate ? ' ' + t.bitrate + 'k' : ''} · 完成`;
    case 'error': return t.error || '失败';
    case 'cancelled': return '已取消';
    case 'skipped': return '已跳过';
    default: return t.state;
  }
}

function renderTasks() {
  const pane = $('#dlPane');
  if (!pane) return;
  $('#dlCount').textContent = state.tasks.length;
  const active = state.tasks.filter((t) => ACTIVE.includes(t.state)).length;
  const badge = $('#dlBadge');
  if (active) { badge.hidden = false; badge.textContent = active; } else { badge.hidden = true; }

  if (!state.tasks.length) {
    pane.innerHTML = emptyHtml('dl', '没有下载任务', '在曲目右侧点下载图标');
    return;
  }
  pane.innerHTML = `<div class="qhead">
      <span class="mono">DOWNLOADS · ${state.tasks.length}</span>
      <button class="btn sm ghost" data-act="dl-clear">清理已完成</button>
    </div>` + state.tasks.map((t) => {
    const pct = t.total ? Math.min(100, (t.got / t.total) * 100) : (t.state === 'done' ? 100 : 0);
    const cls = t.state === 'error' ? ' err' : t.state === 'done' ? ' done' : '';
    const acts = ACTIVE.includes(t.state)
      ? `<button class="ic" data-act="dl-cancel" data-id="${t.id}" title="取消" aria-label="取消">${icon('close')}</button>`
      : t.state === 'error' || t.state === 'cancelled'
        ? `<button class="ic" data-act="dl-retry" data-id="${t.id}" title="重试" aria-label="重试">${icon('retry')}</button>
           <button class="ic" data-act="dl-remove" data-id="${t.id}" title="移除" aria-label="移除">${icon('trash')}</button>`
        : `<button class="ic" data-act="dl-remove" data-id="${t.id}" title="移除" aria-label="移除">${icon('trash')}</button>`;
    return `<div class="task${cls}">
      <div class="task-top">
        <div class="task-cover">${t.cover ? `<img src="${esc(t.cover)}" alt="">` : phImg('song')}</div>
        <div class="task-main">
          <div class="task-name">${esc(t.name)}</div>
          <div class="task-sub">${esc(stateText(t))}</div>
        </div>
        <div class="task-act">${acts}</div>
      </div>
      <div class="pbar"><i style="width:${pct.toFixed(1)}%"></i></div>
    </div>`;
  }).join('');
}

async function refreshTasks() {
  try {
    const d = await getJson('/api/downloads');
    if (d && d.data) {
      state.tasks = d.data.tasks || [];
      renderTasks();
    }
  } catch (e) { /* 静默 */ }
}

async function enqueue(items, quality) {
  if (!items || !items.length) return;
  try {
    await post('/api/downloads/add', { items, quality: quality || state.quality });
    toast(`已加入下载队列 · ${items.length} 首`);
    openPanel('dl');
    refreshTasks();
  } catch (e) {
    toast(e.message || '加入队列失败', 'err');
  }
}

/* ------------------------------------------------------------------ 音质菜单 */
function positionMenu(menu, anchor) {
  menu.hidden = false;
  const r = anchor.getBoundingClientRect();
  const w = menu.offsetWidth;
  const h = menu.offsetHeight;
  let left = Math.min(window.innerWidth - w - 10, r.right - w);
  let top = r.bottom + 6;
  if (top + h > window.innerHeight - 100) top = r.top - h - 6;
  menu.style.left = Math.max(8, left) + 'px';
  menu.style.top = Math.max(8, top) + 'px';
}

function openQualityMenu(anchor, items) {
  const menu = $('#qmenu');
  // 用第一首的可用音质做选项，按质量分从高到低；其余曲目按同规则降级
  const first = items[0];
  const minfo = qSort(first.minfo || []);
  if (!minfo.length) { toast('这首没有可用音质', 'err'); return; }
  const opts = minfo.map((m) => `<button data-act="pick-q" data-q="${m.format}:${m.bitrate}">
      <span>${qLabel(m)}</span>
    </button>`).join('');
  menu.innerHTML = `<div class="qm-t">选择下载音质${items.length > 1 ? ` · ${items.length} 首` : ''}</div>${opts}`;
  positionMenu(menu, anchor);
  menu._items = items;
  menu._mode = 'download';
}

/* 播放中切音质：列出当前曲目的真实档位，切完保持进度与播放/暂停态 */
function openPlayQualityMenu(anchor) {
  const it = state.playing;
  if (!it) { toast('先播放一首歌'); return; }
  const menu = $('#qmenu');
  if (!menu.hidden && menu._mode === 'play') { closeQualityMenu(); return; }
  const list = playCandidates(it);
  if (!list.length) { toast('这首没有可用音质', 'err'); return; }
  const cur = state.currentQuality || {};
  const opts = list.map((q) => {
    const on = q.format === cur.format && String(q.bitrate) === String(cur.bitrate);
    return `<button data-act="pick-q" data-q="${q.format}:${q.bitrate}"${on ? ' class="on"' : ''}>
      <span>${qLabel(q)}${on ? ' · 当前' : ''}</span>
    </button>`;
  }).join('');
  menu.innerHTML = `<div class="qm-t">播放音质 · ${esc(it.name || '')}</div>${opts}`;
  positionMenu(menu, anchor);
  menu._items = null;
  menu._mode = 'play';
}

async function switchQuality(q) {
  const it = state.playing;
  if (!it) return;
  const a = audio();
  const pos = Number.isFinite(a.currentTime) ? a.currentTime : 0;
  const wasPaused = a.paused;
  const exact = (it.minfo || []).find(
    (m) => m.format === q.format && String(m.bitrate) === String(q.bitrate)) || q;
  const rest = playCandidates(it).filter(
    (m) => !(m.format === exact.format && String(m.bitrate) === String(exact.bitrate)));
  const counted = lastCountedKey;
  await startTrack(it, [exact, ...rest], 0, pos,
    { keepPaused: wasPaused, keepCounted: true });
  lastCountedKey = counted;
  let pref = 'auto';
  if (isLosslessFmt(exact.format)) pref = 'best';
  else if (_br(exact) >= 320 || qScore(exact) >= 400) pref = '320';
  else pref = '128';
  state.settings.play_quality = pref;
  post('/api/store', { op: 'settings', payload: { play_quality: pref } }).catch(() => {});
  const sel = $('#setPlayQuality');
  if (sel) sel.value = pref;
  paintSpec();
  toast(`已切到 ${qLabel(exact)}`);
}

function closeQualityMenu() { $('#qmenu').hidden = true; }

/* ------------------------------------------------- 右键菜单（Stage D）
   范围（决策 4）：只新增一个动作「加入歌单…」，其余动作继续走 hover 按钮。
   自绘而非原生 contextmenu —— 原生样式不可控、无法加图标。 */
let _ctxTarget = null;           // {kind:'song'|'album'|'artist', ...}

function closeCtxMenu(keepTarget) {
  const m = $('#ctxmenu');
  if (m) m.hidden = true;
  // 面板切换到「选择歌单」时只是换个内容，不该清掉目标
  if (!keepTarget) _ctxTarget = null;
}

/* 按光标位置定位，贴近右/下边缘时向左/上翻转，不溢出视口 */
function positionCtxMenu(x, y) {
  const m = $('#ctxmenu');
  m.hidden = false;
  m._px = x;
  m._py = y;
  const w = m.offsetWidth;
  const h = m.offsetHeight;
  let left = x;
  let top = y;
  if (left + w > window.innerWidth - 8) left = x - w;
  if (top + h > window.innerHeight - 8) top = y - h;
  m.style.left = Math.max(8, Math.min(left, window.innerWidth - w - 8)) + 'px';
  m.style.top = Math.max(8, Math.min(top, window.innerHeight - h - 8)) + 'px';
}

function openCtxMenu(x, y, target) {
  const m = $('#ctxmenu');
  if (!m) return;
  _ctxTarget = target;
  let html = '';
  if (target.kind === 'song') {
    html = `<div class="qm-t">${esc(target.name || '')}</div>
      <button data-act="ctx-karaoke">${icon('mic')}K歌这一首</button>
      <button data-act="ctx-add-pl" data-kind="song">${icon('list')}加入歌单…</button>`;
  } else if (target.kind === 'album') {
    html = `<div class="qm-t">${esc(target.name || '')} · 专辑</div>
      <button data-act="ctx-add-pl" data-kind="album">${icon('list')}整张加入歌单…</button>`;
  } else if (target.kind === 'artist') {
    html = `<div class="qm-t">${esc(target.name || '')} · 歌手</div>
      <button data-act="ctx-add-pl" data-kind="artist">${icon('list')}全部加入歌单…</button>`;
  }
  m.innerHTML = html;
  positionCtxMenu(x, y);
}

/* 「加入歌单…」：列出所有歌单供选择 */
function openPlaylistPicker(target) {
  const m = $('#ctxmenu');
  if (!m) return;
  // 关键：这里要重新设回去 —— 上一步 closeCtxMenu() 已把 _ctxTarget 清空
  _ctxTarget = target;
  const pls = state.playlists;
  const rows = pls.length
    ? pls.map((p) => `<button data-act="pl-pick" data-id="${esc(p.id)}">
        <span>${esc(p.name)}</span><span class="mono">${(p.items || []).length}</span>
      </button>`).join('')
    : '<div class="qm-empty">还没有歌单</div>';
  m.innerHTML = `<div class="qm-t">加入歌单</div>${rows}
    <button data-act="pl-pick-new" class="qm-new">${icon('plus')}新建歌单…</button>`;
  positionCtxMenu(m._px || 40, m._py || 40);
}

/* 收集目标对应的曲目列表（单曲本身 / 专辑曲目 / 歌手曲目）。
   直接 rpc 取数：复用 openArtist/openAlbum 会把当前页面导航走 ——
   用户右键「加入歌单」后突然发现页面跳了，这是导航副作用不是他要的。 */
async function collectForAdd(target) {
  if (target.kind === 'song') {
    return target.item ? [target.item] : [];
  }
  if (target.kind === 'album') {
    const d = await rpc('album', { platform: target.platform || state.platform, id: target.id });
    return (d && d.list) || [];
  }
  if (target.kind === 'artist') {
    const d = await rpc('artist', {
      platform: target.platform || state.platform,
      name: target.name,
      artist_id: target.artist_id || '',
    });
    return (d && d.list) || [];
  }
  return [];
}

async function doAddToPlaylist(plid, target) {
  const songs = await collectForAdd(target);
  if (!songs.length) { toast('没找到可加入的曲目', 'err'); return; }
  const added = await plAddSongs(plid, songs);
  if (added) {
    const pl = plById(plid);
    toast(`已加入「${pl ? pl.name : '歌单'}」 · ${added} 首`);
  } else {
    toast('这些歌已在歌单里了');
  }
}

/* ------------------------------------------------------------------ 设置面板 */
/* ------------------------------------------------------------------ 多端同步
   与导入歌单同一套规矩：拉取只做 dry-run diff，逐项声明，勾了才落盘。
   本地已有的收藏 / 歌单永不因为「远端没有」而被删掉 —— 同步只做加法。 */
let SYNC_STATUS = null;
let SYNC_DIFF = null;

function fmtAgo(ts) {
  const t = Number(ts || 0);
  if (!t) return '从未';
  const s = Math.max(0, Math.floor(Date.now() / 1000 - t));
  if (s < 45) return '刚刚';
  if (s < 3600) return Math.floor(s / 60) + ' 分钟前';
  if (s < 86400) return Math.floor(s / 3600) + ' 小时前';
  return Math.floor(s / 86400) + ' 天前';
}

async function paintSyncTip() {
  const el = $('#syncTip');
  if (!el) return;
  try {
    const d = await getJson('/api/sync/status');
    SYNC_STATUS = (d && d.data) || {};
    if (!SYNC_STATUS.configured) { el.textContent = '还没填服务器和账号'; return; }
    const parts = [];
    if (SYNC_STATUS.last_push) parts.push('上次上传 ' + fmtAgo(SYNC_STATUS.last_push));
    if (SYNC_STATUS.last_pull) parts.push('上次拉取 ' + fmtAgo(SYNC_STATUS.last_pull));
    const r = SYNC_STATUS.remote;
    if (r && r.counts) {
      parts.push(`远端：收藏 ${r.counts.favorites} / 歌单 ${r.counts.playlists}`);
    }
    const pend = SYNC_STATUS.pending;
    let badge = '';
    if (pend) {
      const n = (pend.favorites || 0) + (pend.playlists || 0)
        + (pend.conflicts || 0) + (pend.last_track ? 1 : 0);
      if (n) badge = `<b class="sync-badge">远端有 ${n} 项待合并</b>`;
    }
    el.innerHTML = badge + esc(parts.length ? parts.join(' · ') : '已配置，还没同步过');
  } catch (e) {
    el.textContent = '读取同步状态失败';
  }
}

function syncForm() {
  return {
    url: ($('#setDavUrl') || {}).value || '',
    user: ($('#setDavUser') || {}).value || '',
    pass: ($('#setDavPass') || {}).value || '',
    dir: ($('#setDavDir') || {}).value || 'Elysium',
    auto: !!($('#setDavAuto') || {}).checked,
  };
}

async function syncSave() {
  try {
    const r = await post('/api/sync/config', syncForm());
    state.settings.webdav = Object.assign({}, r.data || {}, { has_pass: true });
    toast('已保存，正在测试连接…');
    const t = await post('/api/sync/test', {});
    if (!t.ok) throw new Error(t.error || '连接失败');
    const d = t.data || {};
    toast(d.exists
      ? `连上了 · 远端已有数据包（${(d.remote && d.remote.counts && d.remote.counts.favorites) || 0} 项收藏）`
      : '连上了 · 远端还没有数据包，可以直接上传');
    fillSettings();
    paintSyncTip();
  } catch (e) {
    toast(e.message || '保存失败', 'err');
    paintSyncTip();
  }
}

async function syncPush() {
  const btn = $('[data-act="sync-push"]');
  if (btn) btn.disabled = true;
  try {
    const r = await post('/api/sync/push', {});
    if (!r.ok) throw new Error(r.error || '上传失败');
    const d = r.data || {};
    toast(`已上传：收藏 ${d.favorites} 项 · 歌单 ${d.playlists} 个 · ${fmtSize(d.bytes)}`);
    paintSyncTip();
  } catch (e) {
    toast(e.message || '上传失败', 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function syncPull() {
  try {
    toast('正在读取远端…');
    const r = await post('/api/sync/pull', {});
    if (!r.ok) throw new Error(r.error || '拉取失败');
    openSyncDrawer(r.data || {});
    paintSyncTip();
  } catch (e) {
    toast(e.message || '拉取失败', 'err');
  }
}

function openSyncDrawer(data) {
  SYNC_DIFF = data;
  $('#npDrawer').hidden = true;
  $('#panelDrawer').hidden = true;
  $('#settingsDrawer').hidden = true;
  $('#importDrawer').hidden = true;
  $('#syncDrawer').hidden = false;
  renderSync();
}

const SYNC_KIND = { song: '歌曲', album: '专辑', artist: '歌手' };

function renderSync() {
  const box = $('#syncBody');
  if (!box) return;
  const d = SYNC_DIFF;
  if (!d) { box.innerHTML = ''; return; }
  const rm = d.remote || {};
  const cnt = rm.counts || {};
  let html = `<div class="sync-head">
    <b>远端数据包</b>
    <p class="tip">来自 ${esc(rm.device || '未知设备')} · ${rm.pushed_at ? fmtAgo(rm.pushed_at) + '上传' : '时间未知'}
      · 收藏 ${cnt.favorites || 0} 项 / 歌单 ${cnt.playlists || 0} 个</p>
  </div>`;

  if (d.empty) {
    html += `<div class="sync-empty">两端一致，没有需要合并的内容</div>
      <div class="set-actions"><button class="btn sm" data-close="syncDrawer">关闭</button></div>`;
    box.innerHTML = html;
    return;
  }

  const favs = d.favorites || [];
  if (favs.length) {
    html += `<div class="sync-sec">
      <label class="sync-all"><input type="checkbox" id="syncFav" checked/>
        <b>收藏</b><em class="tip">远端多出 ${favs.length} 项</em></label>
      <div class="sync-list">${favs.slice(0, 40).map((f) => `<div class="sync-row plain">
        <span class="sr-kind">${SYNC_KIND[f.kind] || '歌曲'}</span>
        <span class="sr-name">${esc(f.name || '')}</span>
        <span class="sr-sub">${esc(f.artist || '')}</span>
      </div>`).join('')}
      ${favs.length > 40 ? `<div class="sync-row plain muted">…另有 ${favs.length - 40} 项</div>` : ''}</div>
    </div>`;
  }

  const p = d.playlists || {};
  const news = p.new || [];
  if (news.length) {
    html += `<div class="sync-sec"><b class="sync-title">新歌单</b>
      <div class="sync-list">${news.map((x) => `<label class="sync-row">
        <input type="checkbox" data-pl-new="${esc(x.id)}" checked/>
        <span class="sr-name">${esc(x.name)}</span>
        <span class="sr-sub">${x.count} 首</span></label>`).join('')}</div>
    </div>`;
  }

  const fills = p.fill || [];
  if (fills.length) {
    html += `<div class="sync-sec"><b class="sync-title">可补条目</b>
      <div class="sync-list">${fills.map((x) => `<label class="sync-row">
        <input type="checkbox" data-pl-fill="${esc(x.id)}" checked/>
        <span class="sr-name">${esc(x.name)}</span>
        <span class="sr-sub">远端多 ${x.add} 首（共 ${x.total}）</span></label>`).join('')}</div>
    </div>`;
  }

  const conf = p.conflicts || [];
  if (conf.length) {
    html += `<div class="sync-sec"><b class="sync-title">同名分歧</b>
      <p class="tip">同名但内容不同的歌单，需要你定一个</p>
      ${conf.map((x) => `<div class="sync-row">
        <span class="sr-name">${esc(x.name)}</span>
        <span class="sr-sub">本机 ${x.local.count} 首 / 远端 ${x.remote.count} 首</span>
        <select data-conflict="${esc(x.name)}">
          <option value="local">保留本机</option>
          <option value="remote">用远端覆盖</option>
          <option value="both">两个都留</option>
        </select></div>`).join('')}
    </div>`;
  }

  const lt = d.last_track;
  if (lt) {
    html += `<div class="sync-sec"><label class="sync-row">
      <input type="checkbox" id="syncLt" checked/>
      <span class="sr-name">播放进度</span>
      <span class="sr-sub">切到「${esc((lt.item && lt.item.name) || '')}」
        ${lt.position ? fmtTime(lt.position) : ''}（${fmtAgo(lt.at)}）</span></label>
    </div>`;
  }

  html += `<div class="set-actions" style="padding-top:16px">
    <button class="btn sm primary" data-act="sync-commit">应用所选</button>
    <button class="btn sm ghost" data-close="syncDrawer">取消</button>
  </div>
  <p class="tip" style="padding-top:8px">没勾的部分不会动；本地已有的收藏和歌单不会因为远端没有而被删掉。</p>`;
  box.innerHTML = html;
}

async function syncCommit() {
  const newIds = $$('#syncBody input[data-pl-new]:checked').map((x) => x.dataset.plNew);
  const fillIds = $$('#syncBody input[data-pl-fill]:checked').map((x) => x.dataset.plFill);
  const conflicts = {};
  $$('#syncBody select[data-conflict]').forEach((sel) => {
    if (sel.value && sel.value !== 'local') conflicts[sel.dataset.conflict] = sel.value;
  });
  const payload = {
    favorites: !!($('#syncFav') || {}).checked,
    playlist_new: newIds,
    playlist_fill: fillIds,
    conflicts,
    last_track: !!($('#syncLt') || {}).checked,
  };
  try {
    const r = await post('/api/sync/commit', payload);
    if (!r.ok) throw new Error(r.error || '合并失败');
    const c = r.data || {};
    const parts = [];
    if (c.favorites) parts.push(`收藏 +${c.favorites}`);
    if (c.playlists_new) parts.push(`歌单 +${c.playlists_new}`);
    if (c.playlist_items) parts.push(`曲目 +${c.playlist_items}`);
    if (c.conflicts) parts.push(`分歧处理 ${c.conflicts}`);
    if (c.last_track) parts.push('进度已切');
    $('#syncDrawer').hidden = true;
    await refreshStore();
    renderSide();
    render();
    toast(parts.length ? '已合并：' + parts.join(' · ') : '没有可合并的内容');
  } catch (e) {
    toast(e.message || '合并失败', 'err');
  }
}

/* 曲库目录清单：0 号（下载目录）只读，其余可移除。移除只解除关联，不动文件。 */
function libDirsHtml() {
  const s = state.settings || {};
  const main = s.download_dir || '';
  const extra = Array.isArray(s.local_dirs) ? s.local_dirs : [];
  let html = `<div class="lib-dir main">
    <span class="ld-tag">下载目录</span>
    <span class="ld-path mono" title="${esc(main)}">${esc(main)}</span>
  </div>`;
  extra.forEach((d, i) => {
    html += `<div class="lib-dir">
      <span class="ld-tag alt">曲库 ${i + 1}</span>
      <span class="ld-path mono" title="${esc(d)}">${esc(d)}</span>
      <button class="ic" data-act="lib-remove" data-i="${i}" title="移除（不会删除文件）" aria-label="移除（不会删除文件）">${icon('close')}</button>
    </div>`;
  });
  if (!extra.length) {
    html += '<div class="lib-dir none"><span class="ld-path">没有额外目录 · 目前只扫下载目录</span></div>';
  }
  return html;
}

function afterLibChange() {
  const box = $('#libDirs');
  if (box) box.innerHTML = libDirsHtml();
  state.local.loaded = false;
  state.local.items = [];
  state.local.scanning = null;
  loadLocal(true);
}

/* —— 频段选择条：选中段的精确输入。画布上拖圆点改形态、
   这里输精确值 —— 推子条做不到的「调到 105.3 Hz / Q 0.71 / +6.5 dB」 */
const EQB_TYPE_LABEL = { peaking: '峰', lowshelf: '低架', highshelf: '高架' };
/** dB 读数：负号用 U+2212（与响度目标/K 歌变调读数同一排版口径） */
function eqFmtDb(db) {
  const v = Math.round(db * 10) / 10;
  const s = Math.abs(v).toFixed(1);
  return v > 0 ? '+' + s : v < 0 ? '−' + s : '0.0';
}

/* —— 十段推子：eq_bands 的标准位镜像视图。每个推子绑定一个 EQ_FREQS 频率：
   段表里有同频段就显示该增益，没有就显示 0。拉回 0 → 该段删除（identity = 不渲染）。
   推子本体三位一体：纵拖（0.1dB 步进）/ 数字直填（一位小数，Enter 或失焦生效）/
   滚轮微调（0.1dB，Shift+滚轮 = 1dB）—— 曲线和推子共享同一数据源，两侧互为镜像。 */
function eqGraphicSlots() {
  const bands = engBands();
  return EQ_FREQS.map((f, i) => ({ i, f, band: bands.find((x) => Math.abs(x.f - f) < 1) || null }));
}

function eqGraphicHtml() {
  return eqGraphicSlots().map(({ i, f, band }) => {
    const db = band ? Math.round((Number(band.db) || 0) * 10) / 10 : 0;
    const label = f >= 1000 ? (f / 1000) + 'k' : String(f);
    return `
    <div class="eq-band" data-gb="${i}">
      <span class="eq-slot">
        <input type="range" min="-12" max="12" step="0.1" value="${db}" data-gi="${i}" aria-label="${label}Hz 推子"/>
      </span>
      <input class="eq-db-in mono" type="number" min="-12" max="12" step="0.1"
        value="${db}" data-gn="${i}" aria-label="${label}Hz 增益（dB）"/>
      <span>${label}</span>
    </div>`;
  }).join('');
}

function paintEqGraphic() {
  const box = document.getElementById('eqBands');
  if (!box) return;
  const slots = eqGraphicSlots();
  for (const { i, band } of slots) {
    const db = Math.round((band ? Number(band.db) || 0 : 0) * 10) / 10;
    const range = box.querySelector(`input[data-gi="${i}"]`);
    const num = box.querySelector(`input[data-gn="${i}"]`);
    if (range && document.activeElement !== range) range.value = String(db);
    if (num && document.activeElement !== num) num.value = db.toFixed(1);
  }
}

/** 推子改动（拖/填/滚轮同一路径）：→ 0 删段，否则同频更新/新建（峰值 Q=1）。
    值域 ±12、一位小数（与后端 _clean_bands 的钳制口径一致）。 */
function engSetGraphicBand(i, db) {
  const f = EQ_FREQS[i];
  if (f == null) return;
  const bands = engBands();
  const idx = bands.findIndex((x) => Math.abs(x.f - f) < 1);
  const v = Math.max(-12, Math.min(12, Math.round((Number(db) || 0) * 10) / 10));
  if (v === 0) {
    if (idx >= 0) bands.splice(idx, 1);
    state.settings.eq_bands = bands;
    engParamStructural();                          // 删除 = 结构改动，即时落盘
    return;
  }
  if (idx >= 0) bands[idx].db = v;
  else bands.push({ type: 'peaking', f, q: 1, db: v });
  state.settings.eq_bands = bands;
  engParamChanged();
}

function engEqSel() {
  const bands = engBands();
  let sel = state.eqSel;
  if (!(sel >= 0) || sel >= bands.length) sel = bands.length ? 0 : -1;
  state.eqSel = sel;
  return { bands, sel };
}

function paintEqSelBar() {
  const box = document.getElementById('eqSelBar');
  if (!box) return;
  const { bands, sel } = engEqSel();
  if (!bands.length) {
    box.innerHTML = '<div class="eq-sel-empty eq-empty">还没有参数段 · 点「加一段」从零调，或导入 AutoEq 档案</div>';
    return;
  }
  if (sel < 0) {
    box.innerHTML = '<div class="eq-sel-empty">点曲线上的圆点选中一段；选中后可精调频率 / Q / 增益</div>';
    return;
  }
  const b = bands[sel];
  const typeOn = (t) => (b.type === t ? ' on' : '');
  box.innerHTML = `
    <div class="eq-sel-row">
      <div class="eq-sel-head"><span class="eq-sel-name mono">第 ${sel + 1} 段</span>
        <button type="button" class="eqb-del" id="eqDelBand" title="删掉这段" aria-label="删除第 ${sel + 1} 段">×</button></div>
      <div class="km-chips eqb-type" role="group" aria-label="第 ${sel + 1} 段滤波类型">
        ${['peaking', 'lowshelf', 'highshelf'].map((t) =>
          `<button type="button" data-t="${t}" title="${EQB_TYPE_LABEL[t]}滤波器" class="${b.type === t ? 'on' : ''}">${EQB_TYPE_LABEL[t]}</button>`).join('')}
      </div>
      <div class="eq-sel-fields">
        <label class="eq-sel-field"><span>频率</span><span class="eq-sel-in mono"><input id="eqF" type="number" min="20" max="20000" step="1" value="${Math.round(b.f)}" aria-label="第 ${sel + 1} 段 中心频率"/><i>Hz</i></span></label>
        <label class="eq-sel-field"><span>Q 值</span><span class="eq-sel-in mono"><input id="eqQ" type="number" min="0.1" max="10" step="0.01" value="${b.q.toFixed(2)}" aria-label="第 ${sel + 1} 段 Q 值"/><i>Q</i></span></label>
        <label class="eq-sel-field"><span>增益</span><span class="eq-sel-in mono"><input id="eqDb" type="number" min="-12" max="12" step="0.1" value="${(+b.db).toFixed(1)}" aria-label="第 ${sel + 1} 段 增益"/><i>dB</i></span></label>
      </div>
    </div>`;
}

/* paintEqParam 保留名字（各处调用不变）：内部就是选择条重绘 */
function paintEqParam() { paintEqGraphic(); paintEqSelBar(); }

function viewSettings() {
  const s = state.settings;
  return `
  <div class="set-sec">
    <h4>${icon('play')}播放与音质</h4>
    <div class="field">
      <div><label>在线播放音质</label><p class="tip">默认 MP3 优先起播快、省流量；播放条右侧规格可随时临时切换</p></div>
      <select id="setPlayQuality">
        <option value="auto">自动（MP3 优先）</option>
        <option value="best">无损优先（FLAC）</option>
        <option value="320">MP3 320k</option>
        <option value="128">MP3 128k</option>
      </select>
    </div>
    <div class="field">
      <div><label>下载音质</label><p class="tip">目标音质缺失时自动降级，不会中断</p></div>
      <select id="setQuality">
        <option value="best">最佳（优先无损）</option>
        <option value="320">MP3 320k</option>
        <option value="128">MP3 128k</option>
      </select>
    </div>
    <div class="field">
      <div><label>音量</label><p class="tip">也可以直接拖播放条右侧的滑杆</p></div>
      <input type="range" id="setVol" min="0" max="100" style="width:130px"/>
    </div>
    <div class="field">
      <div><label>睡眠定时</label><p class="tip">到点暂停播放；「播完当前这首」计完收听后停在曲末。本次会话有效，不保存</p></div>
      <select id="setSleep">
        <option value="off">不启用</option>
        <option value="track">播完当前这首就停</option>
        <option value="15">15 分钟</option>
        <option value="30">30 分钟</option>
        <option value="45">45 分钟</option>
        <option value="60">60 分钟</option>
        <option value="90">90 分钟</option>
      </select>
    </div>
  </div>

  <div class="set-sec">
    <h4>${icon('gear')}播放引擎</h4>
    <div class="field">
      <div><label>引擎 2.0</label><p class="tip">双缓冲无缝播放与均衡器都靠它；关掉即回到 1.x 的原生播放路径</p></div>
      <input type="checkbox" class="switch" id="setEngineV2"/>
    </div>
    <div class="field">
      <div><label>无缝播放</label><p class="tip">专辑顺序播放时曲末直接接上下一首，不留空档；单曲循环与随机不启用</p></div>
      <input type="checkbox" class="switch" id="setGapless"/>
    </div>
    <div class="field">
      <div><label>交叉淡入淡出</label><p class="tip">曲末让两首叠着过渡；设了就以它为准，否则用 160ms 的短交叉</p></div>
      <select id="setCrossfade">
        <option value="0">关闭（短交叉 160ms）</option>
        <option value="500">0.5 秒</option>
        <option value="1000">1 秒</option>
        <option value="2000">2 秒</option>
      </select>
    </div>
  </div>

  <div class="set-sec">
    <h4>${icon('mix')}均衡器</h4>
    <div class="field">
      <div><label>启用</label><p class="tip">拖动即时生效，只作用于本机播放；依赖播放引擎 2.0</p></div>
      <input type="checkbox" class="switch" id="setEqOn"/>
    </div>
    <div class="eq-graphic" id="eqGraphic">
      <div class="eq-curve-head"><span>十段推子</span><span class="mono">31Hz – 16kHz · Q = 1 · 拖 / 填 / 滚轮微调</span></div>
      <div class="eq-bands" id="eqBands">${eqGraphicHtml()}</div>
    </div>
    <div class="eq-curve" id="eqCurveWrap">
      <div class="eq-curve-head"><span>响应曲线</span><span class="mono" id="eqCurveNote">20Hz – 20kHz</span></div>
      <canvas id="eqCurve" height="116" aria-hidden="true"></canvas>
    </div>
    <div id="eqPane">
      <div class="eq-selbar" id="eqSelBar"></div>
      <div class="field">
        <div><label>预设</label><p class="tip">挑一个快速起手，再拖曲线微调；动过曲线或输入之后自动记为「自定义」</p></div>
        <select id="setEqPreset">
          ${Object.keys(EQ_PRESETS).map((k) => `<option value="${k}">${EQ_LABEL[k]}</option>`).join('')}
          <option value="custom">自定义</option>
          ${s.eq_preset === 'autoeq' ? `<option value="autoeq" disabled>${EQ_LABEL.autoeq}</option>` : ''}
        </select>
      </div>
      <div class="field">
        <div><label>前级</label><p class="tip">手动前级，与自动补偿相加才是链路实际增益；AutoEq 档案自带前级，自动补偿会把各段拉高的部分先压掉，防削波</p></div>
        <div class="loud-target">
          <button class="loud-tbtn" id="eqPreDown" title="前级 −0.5 dB" aria-label="前级减 0.5 dB">−</button>
          <span class="mono eq-pre-val" id="eqPreVal">0.0 dB</span>
          <button class="loud-tbtn" id="eqPreUp" title="前级 +0.5 dB" aria-label="前级加 0.5 dB">＋</button>
        </div>
      </div>
      <div class="field">
        <div><label>自动补偿</label><p class="tip">按各段里增益拉得最高的那段自动压前级；关掉后前级只听手动值</p></div>
        <input type="checkbox" class="switch" id="setEqAutoPre"/>
      </div>
      <div class="field" style="display:block">
        <div><label>档案库</label><p class="tip">导入过与存过的调音档案（耳机型号即档案名），换耳机一键切回；上限 50 份，超出淘汰最旧，仅存本机</p></div>
        <div class="field-acts eqlib-row">
          <select id="setEqLib"></select>
          <button class="btn ghost sm danger" id="eqLibDel" title="删除选中的档案">删档案</button>
        </div>
      </div>
      <div class="set-actions">
        <button class="btn sm primary" id="eqAddBand">＋ 加一段</button>
        <button class="btn ghost sm" id="eqImportBtn">导入 AutoEq</button>
      </div>
      <div class="eq-import" id="eqImportBox" hidden>
        <div class="field">
          <div><label>耳机型号</label><p class="tip">作为档案名存进档案库，方便下次一键切回</p></div>
          <input type="text" id="eqHpModel" maxlength="80" placeholder="如 HD 650"/>
        </div>
        <div class="field">
          <div><label>APO 配置文本</label><p class="tip">在 autoeq.app 结果页打开 ParametricEQ.txt，全文复制粘贴到这里</p></div>
        </div>
        <textarea id="eqImportText" rows="7" spellcheck="false"
          placeholder="Preamp: -3.5 dB&#10;Filter 1: ON PK Fc 105 Hz Gain 6.5 dB Q 0.71&#10;Filter 2: ON LS Fc 40 Hz Gain -4.2 dB Q 0.7&#10;…"></textarea>
        <div class="set-actions">
          <button class="btn sm" id="eqImportGo">解析并应用</button>
        </div>
        <p class="eq-import-tip">预设数据来自 <span class="mono">autoeq.app</span>（CC-BY-4.0）。解析在本机完成：能解才应用，解不了会明确报错。</p>
      </div>
    </div>
  </div>

  <div class="set-sec">
    <h4>${icon('vol')}响度归一化</h4>
    <div class="field">
      <div><label>归一化</label><p class="tip">按曲目实测响度（EBU R128）预置增益，歌与歌之间不再忽大忽小。只对实测过的歌生效，没测的原样播放——和音质徽标同一条规矩：没实测就不冒充。切歌后后台实测，测完自动接上；依赖播放引擎 2.0</p></div>
      <select id="setLoudMode">
        <option value="off">关闭</option>
        <option value="track">按曲目（实测增益）</option>
      </select>
    </div>
    <div class="field">
      <div><label>目标响度</label><p class="tip">ReplayGain 2.0 惯例 −18 LUFS，流媒体常取 −14；范围 −40 ~ −6。已实测 <span class="mono" id="setLoudCount">0</span> 首，播到哪测到哪</p></div>
      <div class="loud-target">
        <button class="loud-tbtn" id="setLoudDown" title="目标响度 −1 LUFS" aria-label="目标响度减 1 LUFS">−</button>
        <span class="mono loud-tval" id="setLoudVal">−18 LUFS</span>
        <button class="loud-tbtn" id="setLoudUp" title="目标响度 +1 LUFS" aria-label="目标响度加 1 LUFS">＋</button>
      </div>
    </div>
  </div>

  <div class="set-sec">
    <h4>${icon('sync')}多端同步</h4>
    <div class="field">
      <div><label>服务器</label><p class="tip">你自己的 WebDAV 地址，例如坚果云 https://dav.jianguoyun.com/dav</p></div>
      <input type="text" id="setDavUrl" placeholder="https://dav.jianguoyun.com/dav"/>
    </div>
    <div class="field">
      <div><label>账号</label><p class="tip">WebDAV 的登录邮箱 / 用户名</p></div>
      <input type="text" id="setDavUser" placeholder="you@example.com"/>
    </div>
    <div class="field">
      <div><label>应用密码</label><p class="tip">坚果云要填「应用密码」，不是登录密码</p></div>
      <input type="password" id="setDavPass" placeholder="未设置"/>
    </div>
    <div class="field">
      <div><label>远端目录</label><p class="tip">数据包放在这个目录下的 <span class="mono">elysium-sync.json</span>，没有会自动建</p></div>
      <input type="text" id="setDavDir" placeholder="Elysium"/>
    </div>
    <div class="field">
      <div><label>自动上传</label><p class="tip">本地改动后 5 分钟内最多推一次；拉取永远要你确认，不会自动改本地</p></div>
      <input type="checkbox" class="switch" id="setDavAuto"/>
    </div>
    <div class="set-actions">
      <button class="btn sm" data-act="sync-save">保存并测试</button>
      <button class="btn sm ghost" data-act="sync-push">立即上传</button>
      <button class="btn sm ghost" data-act="sync-pull">从远端拉取</button>
    </div>
    <p class="tip" id="syncTip" style="padding-top:7px">读取中…</p>
  </div>

  <div class="set-sec">
    <h4>${icon('moon')}界面</h4>
    <div class="field">
      <div><label>主题</label><p class="tip">深色取 Spotify 的密度，浅色取 Apple Music 的通透</p></div>
      <select id="setTheme">
        <option value="dark">深色</option>
        <option value="light">浅色</option>
        <option value="auto">跟随系统</option>
      </select>
    </div>
    ${document.documentElement.dataset.platform === 'android' ? '' : `
    <div class="field">
      <div><label>桌面歌词</label><p class="tip">开一个置顶小窗显示当前歌词行，整窗可拖动；数据只在本机回环里转</p></div>
      <input type="checkbox" class="switch" id="setLyricWin"/>
    </div>`}
  </div>

  <div class="set-sec">
    <h4>${icon('spark')}个性化推荐</h4>
    <div class="field">
      <div><label>总开关</label><p class="tip">关掉后首页不再生成推荐，本地口味数据仍保留</p></div>
      <input type="checkbox" class="switch" id="setPersonalized"/>
    </div>
    <div class="field" style="display:block">
      <div><label>我的口味</label>
        <p class="tip">写点什么，比如「偏安静的吉他，不要电子」——只留在本机，是你自己的备注</p></div>
      <textarea id="setTasteNote" rows="2" maxlength="280" placeholder="描述你喜欢的音乐…"></textarea>
    </div>
    <div class="field">
      <div><label>口味画像</label><p class="tip" id="tasteSummary">读取中…</p></div>
      <div class="field-acts">
        <button class="btn sm" data-act="taste">查看画像 ›</button>
        <button class="btn sm ghost" data-act="feedback-clear">清除反馈</button>
      </div>
    </div>
  </div>

  <div class="set-sec">
    <h4>${icon('dl')}下载</h4>
    <div class="field">
      <div><label>保存位置</label><p class="tip ell" id="dirTip">${esc(s.download_dir || '')}</p></div>
      <button class="btn sm" data-act="set-dir">更改</button>
    </div>
    <div class="field">
      <div><label>并发任务</label><p class="tip">同时下载的数量</p></div>
      <select id="setConc">
        <option value="1">1</option><option value="2">2</option>
        <option value="3">3</option><option value="4">4</option>
      </select>
    </div>
    <div class="field">
      <div><label>文件命名</label><p class="tip">可用 {name} {artist} {album} {bitrate}</p></div>
      <input type="text" id="setTpl" placeholder="{name} - {artist}"/>
    </div>
    <div class="field">
      <div><label>同名文件</label><p class="tip">已存在时的处理方式</p></div>
      <select id="setDup">
        <option value="rename">保留两份</option>
        <option value="overwrite">覆盖</option>
        <option value="skip">跳过</option>
      </select>
    </div>
    <div class="field">
      <div><label>写入标签</label><p class="tip">标题、歌手、专辑、封面、歌词写进音频</p></div>
      <input type="checkbox" class="switch" id="setTags"/>
    </div>
    <div class="field">
      <div><label>同时保存 .lrc</label><p class="tip">歌词单独存一份文件</p></div>
      <input type="checkbox" class="switch" id="setLrc"/>
    </div>
  </div>

  <div class="set-sec">
    <h4>${icon('clock')}试听缓存</h4>
    <div class="field" style="display:block">
      <div><label>自动缓存规则</label>
        <p class="tip">当天听完 2 次进今日缓存（跨天清）；7 天内听完 5 次以上升为长期缓存（3 天没听自动清）</p>
      </div>
    </div>
    <div class="field" style="display:block">
      <div class="meter"><i id="cacheBar" style="width:0%"></i></div>
      <p class="tip" id="cacheText">读取中…</p>
    </div>
    <div class="field">
      <div><label>缓存上限</label><p class="tip">超出后按最久未听淘汰</p></div>
      <select id="setCacheLimit">
        <option value="512">512 MB</option>
        <option value="1024">1 GB</option>
        <option value="2048">2 GB</option>
        <option value="4096">4 GB</option>
        <option value="8192">8 GB</option>
      </select>
    </div>
    <div class="field">
      <div><label>听满自动缓存</label><p class="tip">关掉后仍可试听，只是不落盘</p></div>
      <input type="checkbox" class="switch" id="setAutoCache"/>
    </div>
    <div class="set-actions">
      <button class="btn sm" data-act="cache-clear" data-tier="all">清空全部缓存</button>
      <button class="btn sm" data-act="cache-clear" data-tier="today">只清今日</button>
    </div>
  </div>

  ${document.documentElement.dataset.platform === 'android' ? '' : `
  <div class="set-sec">
    <h4>${icon('mini')}窗口</h4>
    <div class="field">
      <div><label>托盘图标</label><p class="tip">关掉后应用只活在任务栏；关掉后「收进托盘」也就不成立了。改完重启生效</p></div>
      <input type="checkbox" class="switch" id="setTray"/>
    </div>
    <div class="field">
      <div><label>点关闭按钮时</label><p class="tip">默认退出 —— 不惊喜。选「收进托盘」后歌不会断，从托盘图标再叫回来</p></div>
      <select id="setCloseBehavior">
        <option value="exit">退出应用</option>
        <option value="tray">收进托盘继续放</option>
      </select>
    </div>
    <div class="field">
      <div><label>迷你条</label><p class="tip">缩成 430×138 的小悬浮条，只留封面、切歌和进度；播放条最右侧那个小图标也能切</p></div>
      <button class="btn sm" data-act="mini-toggle">切换</button>
    </div>
  </div>`}

  <div class="set-sec">
    <h4>${icon('folder')}本地曲库</h4>
    <div class="field" style="display:block">
      <div><label>扫描目录</label>
        <p class="tip">默认只扫下载目录；这里可以再添几个你自己整理的目录。只扫你明确添加的地方，不做全盘扫描</p></div>
      <div id="libDirs" class="lib-dirs">${libDirsHtml()}</div>
      <div class="set-actions">
        <button class="btn sm" data-act="lib-add">添加目录</button>
      </div>
    </div>
  </div>

  <div class="set-sec danger">
    <h4>${icon('trash')}数据</h4>
    <div class="set-actions">
      <button class="btn sm danger" data-act="data-clear" data-what="recent_clear">清除播放记录</button>
      <button class="btn sm danger" data-act="data-clear" data-what="history_clear">清除搜索历史</button>
      <button class="btn sm danger" data-act="data-clear" data-what="downloads_clear">清除下载记录</button>
      <button class="btn sm danger" data-act="data-clear" data-what="favorites_clear">清空收藏</button>
    </div>
    <div class="set-actions" style="margin-top:8px">
      <button class="btn sm" data-act="data-undo" id="dataUndo" ${state.hasUndo ? '' : 'disabled title="暂无可撤销的删除"'}>撤销上次删除</button>
      <p class="tip">误清空收藏 / 删错歌单可一键恢复；仅保留最近一次删除前的快照，新删除会覆盖旧的。</p>
    </div>
  </div>

  <div class="set-sec">
    <h4>${icon('retry')}更新</h4>
    <div class="field">
      <div><label>版本状态</label><p class="tip" id="updTip">${esc(updTipText())}</p></div>
      <div class="field-acts">
        <button class="btn sm" data-act="upd-check" id="updBtn">检查更新</button>
        <button class="btn sm ghost" data-act="upd-open" id="updOpen" hidden>发布页 ›</button>
        <button class="btn sm ghost" data-act="upd-dismiss" id="updDismiss" hidden>忽略此版本</button>
      </div>
    </div>
    <div id="updAssets"></div>
    <div class="field">
      <div><label>自动检查</label><p class="tip">启动后和每 6 小时各查一次；只提醒，绝不自动下载</p></div>
      <input type="checkbox" class="switch" id="setAutoUpdate"/>
    </div>
  </div>

  <div class="set-sec">
    <h4>${icon('pulse')}网络自检</h4>
    <div class="field">
      <div><label>逐跳体检</label><p class="tip">「搜得到歌但放不出来」时逐跳定位：搜索与取流是两批不同主机，断哪一跳当场指认；不改动任何设置</p></div>
      <div class="field-acts">
        <button class="btn sm" id="diagBtn">开始自检</button>
      </div>
    </div>
    <div class="field">
      <div><label>本地测试音</label><p class="tip">不走网络，走同一条播放链：能响就说明解码 / 音频焦点 / 通知服务都没坏，问题只在网络链路</p></div>
      <div class="field-acts">
        <button class="btn sm" id="diagToneBtn">播放测试音</button>
      </div>
    </div>
    <div class="field">
      <div><label>耳返延迟自检</label><p class="tip">拔掉耳机、媒体音量开最大：扬声器放几发短脉冲、机身麦收，量「发出 → 麦里出现」的往返延迟。它和演唱页耳返走同一条采集+输出链，数字大就是平台栈天花板，不是设置能改的</p></div>
      <div class="field-acts">
        <button class="btn sm" id="diagMicBtn">测麦克风延迟</button>
      </div>
    </div>
    <div class="field" id="diagNativeRow" hidden>
      <div><label>原生耳返自检</label><p class="tip">原生 AudioRecord→AudioTrack 直通链的实测往返：拔耳机、媒体音量最大、安静环境，8 发脉冲约 9 秒。用来和上面的 WebView 数字对比；跑的时候别再放歌</p></div>
      <div class="field-acts">
        <button class="btn sm" id="diagNativeBtn">测原生直通</button>
        <button class="btn sm ghost" id="diagCrashBtn">崩溃日志</button>
      </div>
    </div>
    <div class="field" id="diagSweepRow" hidden>
      <div><label>输入通路扫描</label><p class="tip">把 AAudio / OpenSL × 5 种采集源逐个开一遍、各发 4 发脉冲量延迟（约 30 秒，有线耳机戴上测，声学回路才走真实演唱路径）。测完挑最小的应用，之后开唱按它起流</p></div>
      <div class="field-acts">
        <button class="btn sm" id="diagSweepBtn">扫描采集源</button>
      </div>
    </div>
    <div id="diagOut"></div>
  </div>

  <div class="set-ver">ELYSIUM ${state.version ? 'v' + esc(state.version) : ''} · 本机运行</div>`;
}

/* —— 均衡器区绘制：曲线 + 选择条 + 前级读数 + 档案库（发烧客 P2） ——
   只在设置抽屉开着时干活（$ 找不到节点就空过），改设置后随手调，不用管开没开。 */
/** 前级读数：手动值 + 自动补偿分开摆（D-3）—— 步进器只动手动值，
    补偿量是引擎按段表现算的，混在一起写就成假读数了。
    补偿生效且手动非零时补第三段「实际」，三个数各自有出处。 */
function paintEqPreamp() {
  const el = $('#eqPreVal');
  if (!el) return;
  const manual = Math.round((Number(state.settings.eq_preamp) || 0) * 10) / 10;
  const active = state.settings.eq_enabled === true;
  const auto = active ? engAutoPreampDb(engBands().map((b) => b.db)) : 0;
  let txt = `${eqFmtDb(manual)} dB`;
  if (auto < 0) {
    txt += ` · 补偿 ${eqFmtDb(auto)}`;
    if (manual !== 0) txt += ` · 实际 ${eqFmtDb(auto + manual)}`;
  }
  el.textContent = txt;
}

function paintEqLib() {
  const sel = $('#setEqLib');
  if (!sel) return;
  const lib = state.eqpresets || {};
  const names = Object.keys(lib).sort((a, b) => (lib[b].at || 0) - (lib[a].at || 0));
  const cur = state.settings.eq_headphone || '';
  sel.innerHTML = '<option value="">选择档案，一键切回…</option>' + names.map((n) =>
    `<option value="${esc(n)}"${n === cur ? ' selected' : ''}>${esc(n)}</option>`).join('');
}

function paintEqAll() {
  paintEqParam();
  paintEqPreamp();
  paintEqLib();
  paintEqCurve();
}

/* —— 响应曲线：eq_gains / eq_bands / 前级（含自动补偿）换算成 20Hz–20kHz 总响应。
   BiquadFilter 是级联的，各滤波器分贝直接相加就是精确总响应；EQ 关闭时
   链路就是直通，曲线也是平直线 —— 画一条假的不算数。 */
const EQ_FS = 48000;
const EQ_FMIN = 20, EQ_FMAX = 20000, EQ_SPAN = Math.log10(EQ_FMAX / EQ_FMIN);
const EQ_YC = 15;                          // 纵轴显示范围 ±15dB（段表最大 ±12 + 前级 12）
/* 画布内边距（画图与命中测试共用，别两处各写一套） */
const EQ_PAD_L = 22, EQ_PAD_R = 6, EQ_PAD_T = 6, EQ_PAD_B = 16;
const EQ_HANDLES = [];                      // 最近一次绘制的控制点位置（CSS 像素，命中测试用）

function eqCurveBiq(type, f0, q, gainDb) {
  const A = Math.pow(10, gainDb / 40);
  const W = 2 * Math.PI * f0 / EQ_FS;
  const cw = Math.cos(W), sw = Math.sin(W);
  const alpha = sw / (2 * Math.max(0.1, Math.min(10, q)));
  if (type === 'peaking') {
    return [1 + alpha * A, -2 * cw, 1 - alpha * A, 1 + alpha / A, -2 * cw, 1 - alpha / A];
  }
  const t = 2 * Math.sqrt(A) * alpha;
  if (type === 'lowshelf') {
    return [A * ((A + 1) - (A - 1) * cw + t), 2 * A * ((A - 1) - (A + 1) * cw), A * ((A + 1) - (A - 1) * cw - t),
            (A + 1) + (A - 1) * cw + t, -2 * ((A - 1) + (A + 1) * cw), (A + 1) + (A - 1) * cw - t];
  }
  return [A * ((A + 1) + (A - 1) * cw + t), -2 * A * ((A - 1) + (A + 1) * cw), A * ((A + 1) + (A - 1) * cw - t),
          (A + 1) - (A - 1) * cw + t, 2 * ((A - 1) - (A + 1) * cw), (A + 1) - (A - 1) * cw - t];
}

function eqCurveMagDb(band, f) {
  const c = eqCurveBiq(band.type, band.f, band.q, band.db);
  const b0 = c[0], b1 = c[1], b2 = c[2], a0 = c[3], a1 = c[4], a2 = c[5];
  const W = 2 * Math.PI * f / EQ_FS;
  const c1 = Math.cos(W), c2 = Math.cos(2 * W);
  const num = b0 * b0 + b1 * b1 + b2 * b2 + 2 * (b0 * b1 + b1 * b2) * c1 + 2 * b0 * b2 * c2;
  const den = a0 * a0 + a1 * a1 + a2 * a2 + 2 * (a0 * a1 + a1 * a2) * c1 + 2 * a0 * a2 * c2;
  return 10 * Math.log10(Math.max(1e-9, num / den));
}

/** 实际链路：仅 EQ 启用时才画非平直线（否则曲线不是耳朵听到的东西） */
function eqCurveChain() {
  const s = state.settings || {};
  if (s.eq_enabled !== true) return { bands: [], preamp: 0, mode: 'parametric', enabled: false };
  const bands = engBands();
  const manual = Math.max(-12, Math.min(12, Number(s.eq_preamp) || 0));
  const comp = s.eq_auto_preamp === false ? 0 : engAutoPreampDb(bands.map((b) => b.db));
  return { bands, preamp: manual + comp, mode: 'parametric', enabled: true };
}

function paintEqCurve() {
  const canvas = document.getElementById('eqCurve');
  if (!canvas) return;
  const cssW = canvas.clientWidth || (canvas.parentNode && canvas.parentNode.clientWidth) || 300;
  const cssH = 116;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.max(1, Math.round(cssW * dpr));
  canvas.height = Math.max(1, Math.round(cssH * dpr));
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  const chain = eqCurveChain();
  const noteEl = document.getElementById('eqCurveNote');
  if (noteEl) {
    if (!chain.enabled) noteEl.textContent = 'EQ 已关闭 · 直通';
    else if (chain.mode === 'parametric' && Math.abs(chain.preamp) >= 0.05) {
      noteEl.textContent = `EQ 响应 · 前级 ${eqFmtDb(chain.preamp)} dB`;
    } else noteEl.textContent = 'EQ 响应';
  }
  const css = getComputedStyle(document.documentElement);
  const cLine = (css.getPropertyValue('--line') || '').trim() || 'rgba(128,128,128,.25)';
  const cLine2 = (css.getPropertyValue('--line-2') || '').trim() || 'rgba(128,128,128,.4)';
  const cMuted = (css.getPropertyValue('--muted') || '').trim() || '#888';
  const cAccent = (css.getPropertyValue('--accent') || '').trim() || '#f5325b';
  const cAccent2 = (css.getPropertyValue('--accent-2') || '').trim() || '#ff5c7a';
  const L = EQ_PAD_L, R = EQ_PAD_R, T = EQ_PAD_T, B = EQ_PAD_B;
  const iw = cssW - L - R, ih = cssH - T - B;
  const xOf = (f) => L + (Math.log10(f / EQ_FMIN) / EQ_SPAN) * iw;
  const yOf = (db) => T + (1 - (Math.max(-EQ_YC, Math.min(EQ_YC, db)) + EQ_YC) / (2 * EQ_YC)) * ih;
  const bands = chain.bands;
  const eqShape = bands.length
    ? (f) => bands.reduce((acc, b) => acc + eqCurveMagDb(b, f), 0)
    : () => 0;                                     // 直通：0dB 平直线
  /* 链路 = EQ 响应 × 前级；图分两层画：accent 实线 = 频段形状（APO 口径），
     accent-2 虚线 = 手动+自动补偿合成的前级（只有非零才画）。 */
  const showPreampLine = chain.enabled && Math.abs(chain.preamp) >= 0.05;
  ctx.lineWidth = 1;
  for (const f of [31, 63, 125, 250, 500, 1000, 2000, 4000, 8000, 16000]) {
    ctx.strokeStyle = cLine;
    ctx.beginPath(); ctx.moveTo(xOf(f), T); ctx.lineTo(xOf(f), T + ih); ctx.stroke();
  }
  for (const db of [-12, -6, 6, 12]) {
    ctx.strokeStyle = cLine;
    ctx.beginPath(); ctx.moveTo(L, yOf(db)); ctx.lineTo(L + iw, yOf(db)); ctx.stroke();
  }
  ctx.strokeStyle = cLine2;
  ctx.beginPath(); ctx.moveTo(L, yOf(0)); ctx.lineTo(L + iw, yOf(0)); ctx.stroke();
  ctx.fillStyle = cMuted;
  ctx.font = '8px ui-monospace,Consolas,monospace';
  ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
  [['+12', 12], ['0', 0], ['−12', -12]].forEach(([t, db]) => ctx.fillText(t, L - 4, yOf(db)));
  ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  [[20, '20'], [100, '100'], [1000, '1k'], [10000, '10k']].forEach(([f, t]) => ctx.fillText(t, xOf(f), T + ih + 3));
  if (showPreampLine) {
    ctx.strokeStyle = cAccent2;
    ctx.lineWidth = 1.2;
    ctx.setLineDash([5, 4]);
    ctx.beginPath(); ctx.moveTo(L, yOf(chain.preamp)); ctx.lineTo(L + iw, yOf(chain.preamp)); ctx.stroke();
    ctx.setLineDash([]);
  }
  const N = 240;
  ctx.beginPath();
  for (let i = 0; i <= N; i++) {
    const f = EQ_FMIN * Math.pow(10, (i / N) * EQ_SPAN);
    const y = yOf(eqShape(f));
    if (i === 0) ctx.moveTo(xOf(f), y); else ctx.lineTo(xOf(f), y);
  }
  ctx.strokeStyle = cAccent;
  ctx.lineWidth = 1.8;
  ctx.shadowColor = cAccent;
  ctx.shadowBlur = 7;
  ctx.stroke();
  ctx.shadowBlur = 0;
  ctx.lineTo(L + iw, yOf(0)); ctx.lineTo(L, yOf(0)); ctx.closePath();
  const grad = ctx.createLinearGradient(0, T, 0, T + ih);
  grad.addColorStop(0, 'rgba(245,50,91,.22)');
  grad.addColorStop(0.5, 'rgba(245,50,91,.07)');
  grad.addColorStop(1, 'rgba(245,50,91,.14)');
  ctx.fillStyle = grad;
  ctx.fill();
  /* 频段圆点（只读）：点它 = 选中该段，给下面的精确输入用 */
  EQ_HANDLES.length = 0;
  for (let i = 0; i < bands.length; i++) {
    const b = bands[i];
    const hx = xOf(b.f), hy = yOf(b.db);
    EQ_HANDLES.push({ x: hx, y: hy, i });
    const sel = i === state.eqSel;
    if (sel) {
      ctx.beginPath(); ctx.arc(hx, hy, 9, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(245,50,91,.18)'; ctx.fill();
      ctx.strokeStyle = cAccent2; ctx.lineWidth = 1.4; ctx.stroke();
    }
    ctx.beginPath(); ctx.arc(hx, hy, sel ? 4.6 : 3.2, 0, Math.PI * 2);
    ctx.fillStyle = sel ? cAccent2 : cAccent; ctx.fill();
    ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.4; ctx.stroke();
  }
}
window.addEventListener('resize', () => requestAnimationFrame(paintEqCurve));

/* ---------------- 曲线只读：点击圆点选中该段；空白处点击取消选中。
   没有拖拽 —— 段值全部走推子（拖/填/滚轮）与精确输入框。 */
function eqCurvePointerPos(e) {
  const c = document.getElementById('eqCurve');
  if (!c) return null;
  const r = c.getBoundingClientRect();
  return { c, r, x: e.clientX - r.left, y: e.clientY - r.top };
}
function eqCurveHit(p) {
  for (const h of EQ_HANDLES) {
    if (Math.hypot(h.x - p.x, h.y - p.y) <= 11) return h.i;
  }
  return -1;
}
document.addEventListener('pointerdown', (e) => {
  if (e.button !== undefined && e.button !== 0) return;
  /* 只处理落在曲线画布上的指针。其他任何地方的点击不动选中态 ——
     否则点「峰/低架/高架」这类按钮时会先把选择条重渲染成占位符，
     真实的 mousedown/click 落到已替换的 DOM 上，chip 就永远点不动。 */
  if (!(e.target && e.target.closest && e.target.closest('#eqCurve'))) return;
  const p = eqCurvePointerPos(e);
  if (!p) return;
  const hit = eqCurveHit(p);
  if (hit >= 0) {
    state.eqSel = hit;
    paintEqSelBar();
    paintEqCurve();
    e.preventDefault();
    return;
  }
  if (state.eqSel >= 0) { state.eqSel = -1; paintEqSelBar(); paintEqCurve(); }
});

/* 推子滚轮微调：0.1dB/格（Shift = 1dB）；上滚 = 增，下滚 = 减 */
document.addEventListener('wheel', (e) => {
  const band = e.target && e.target.closest && e.target.closest('.eq-band');
  if (!band || band.dataset.gb == null) return;
  const i = Number(band.dataset.gb);
  const cur = (engBands().find((x) => Math.abs(x.f - EQ_FREQS[i]) < 1) || { db: 0 }).db;
  const step = e.shiftKey ? 1 : 0.1;
  const dir = e.deltaY > 0 ? -1 : 1;
  e.preventDefault();
  engSetGraphicBand(i, Math.round((Number(cur) + dir * step) * 10) / 10);
}, { passive: false });

document.addEventListener('click', (e) => {
  const chip = e.target.closest && e.target.closest('#eqSelBar button[data-t]');
  if (chip) {
    const sel = state.eqSel;
    const bands = engBands();
    if (bands[sel]) { engSetParamBand(sel, { type: chip.dataset.t }); paintEqSelBar(); }
    return;
  }
  const del = e.target.closest && e.target.closest('#eqDelBand');
  if (del) {
    const sel = state.eqSel;
    engDelParamBand(sel);
    const rest = engBands().length;
    state.eqSel = rest ? Math.min(sel, rest - 1) : -1;
    paintEqSelBar();
    paintEqCurve();
  }
});
document.addEventListener('input', (e) => {
  const inp = e.target;
  if (!inp) return;
  /* 十段推子：单独路由到标准位镜像逻辑 */
  if (inp.dataset && inp.dataset.gi !== undefined) {
    engSetGraphicBand(Number(inp.dataset.gi), Number(inp.value));   // 引擎重配 + 两侧镜像刷新
    return;
  }
  /* 推子数字直填：一位小数，清空/非法输入不提交（避免误删段） */
  if (inp.dataset && inp.dataset.gn !== undefined) {
    if (inp.value === '' || !Number.isFinite(Number(inp.value))) return;
    engSetGraphicBand(Number(inp.dataset.gn), Number(inp.value));
    return;
  }
  if (!/^eq(F|Q|Db)$/.test(inp.id || '')) return;
  const sel = state.eqSel;
  const bands = engBands();
  if (!(sel >= 0) || !bands[sel]) return;
  const v = Number(inp.value);
  if (!Number.isFinite(v)) return;
  const patch = inp.id === 'eqF' ? { f: Math.max(20, Math.min(20000, Math.round(v))) }
    : inp.id === 'eqQ' ? { q: Math.max(0.1, Math.min(10, v)) }
    : { db: Math.max(-12, Math.min(12, Math.round(v * 10) / 10)) };
  engSetParamBand(sel, patch);               // 引擎重配 + 曲线随动（engApplyEq → paintEqCurve）
});

function fillSettings() {
  const s = state.settings;
  const set = (id, v) => { const el = $(id); if (el) el.value = v; };
  set('#setQuality', s.quality || 'best');
  set('#setPlayQuality', s.play_quality || 'auto');
  set('#setTheme', s.theme || 'light');
  set('#setConc', String(s.concurrency || 2));
  set('#setDup', s.dup_policy || 'rename');
  set('#setTpl', s.name_template || '{name} - {artist}');
  set('#setCacheLimit', String(s.cache_limit_mb || 2048));
  const vol = $('#setVol');
  if (vol) vol.value = s.volume ?? 80;
  const chk = (id, v) => { const el = $(id); if (el) el.checked = !!v; };
  chk('#setTags', s.write_tags !== false);
  chk('#setLrc', !!s.save_lyric);
  chk('#setAutoCache', s.auto_cache !== false);
  chk('#setPersonalized', s.personalized !== false);
  chk('#setAutoUpdate', s.auto_check_update !== false);
  // 引擎开关没存过值时显示「平台默认」（桌面开、Android 关）
  chk('#setEngineV2', engWant());
  chk('#setGapless', s.gapless !== false);
  chk('#setEqOn', s.eq_enabled === true);
  const cf = Number(s.crossfade_ms) || 0;
  set('#setCrossfade', String([500, 1000, 2000].indexOf(cf) >= 0 ? cf : 0));
  // ↑ 预设名不在表里（老版本写坏的值）就退回平直，别让下拉框空着；autoeq 是导入标记，下拉里单独给选项
  set('#setEqPreset',
    EQ_PRESETS[s.eq_preset] || s.eq_preset === 'custom' || s.eq_preset === 'autoeq' ? s.eq_preset : 'flat');
  set('#setLoudMode', s.loudness_mode === 'track' ? 'track' : 'off');
  loudPaintTarget();
  loudPaintCount();
  /* ---- 均衡器（发烧客）：模式两态 + 参数段 + 前级读数 + 档案库 ---- */
  chk('#setEqAutoPre', s.eq_auto_preamp !== false);
  const hp = $('#eqHpModel');
  if (hp) hp.value = s.eq_headphone || '';
  paintEqAll();

  // ---- 多端同步（密码不回传，只告诉前端「有没有」）
  const wd = s.webdav || {};
  set('#setDavUrl', wd.url || '');
  set('#setDavUser', wd.user || '');
  set('#setDavDir', wd.dir || 'Elysium');
  const pw = $('#setDavPass');
  if (pw) {
    pw.value = '';
    pw.placeholder = wd.has_pass ? '已保存 · 留空不修改' : '未设置';
  }
  chk('#setDavAuto', wd.auto === true);
  paintSyncTip();

  // ---- 窗口
  chk('#setTray', s.tray !== false);
  set('#setCloseBehavior', s.close_behavior === 'tray' ? 'tray' : 'exit');
  const tn = $('#setTasteNote');
  if (tn) tn.value = (state.taste && state.taste.note) || '';
  getJson('/api/taste').then((d) => {
    const a = (d.data && d.data.artists) || [];
    const el = $('#tasteSummary');
    if (el) el.textContent = a.length
      ? `常听：${a.slice(0, 4).map((x) => x.name).join('、')} · 最近 ${d.data.listened} 首`
      : '还没有足够的收听信号';
  }).catch(() => {});
  refreshCache();
}

async function refreshCache() {
  try {
    const d = await getJson('/api/cache');
    const c = d.data || {};
    const size = c.size || 0;
    const limit = (c.limit || 2048) * 1024 * 1024;
    const bar = $('#cacheBar');
    if (bar) bar.style.width = Math.min(100, (size / limit) * 100).toFixed(1) + '%';
    const txt = $('#cacheText');
    if (txt) {
      const cap = c.limit >= 1024 ? (c.limit / 1024).toFixed(c.limit % 1024 ? 1 : 0) + ' GB' : c.limit + ' MB';
      txt.textContent = `今日 ${c.today_count || 0} 首 · 长期 ${c.long_count || 0} 首 · 共 ${fmtSize(size)} / ${cap}`
        + `　今天已听满的曲目 ${c.heard || 0} 首`;
    }
  } catch (e) { /* 静默 */ }
}

/* ------------------------------------------------------------------ 面板 */
function openPanel(tab) {
  $('#npDrawer').hidden = true;
  $('#settingsDrawer').hidden = true;
  $('#importDrawer').hidden = true;
  $('#panelDrawer').hidden = false;
  setPanelTab(tab || state.panelTab || 'queue');
}
function setPanelTab(tab) {
  state.panelTab = tab;
  $$('.dtab[data-pt]').forEach((b) => b.classList.toggle('on', b.dataset.pt === tab));
  $('#queuePane').hidden = tab !== 'queue';
  $('#dlPane').hidden = tab !== 'dl';
  if (tab === 'queue') renderQueue(); else refreshTasks();
}
function openSettings() {
  $('#npDrawer').hidden = true;
  $('#panelDrawer').hidden = true;
  $('#importDrawer').hidden = true;
  $('#settingsBody').innerHTML = viewSettings();
  $('#settingsDrawer').hidden = false;
  fillSettings();
  bindSettings();
}

/* ------------------------------------------------------------------ 设置绑定 */
function bindSettings() {
  const save = (k, v) => {
    state.settings[k] = v;
    postSettings({ [k]: v });
  };
  const on = (sel, ev, fn) => { const el = $(sel); if (el) el.addEventListener(ev, fn); };
  // 原生直通自检只在 Android + 桥可用时出现；桌面/旧 APK 整行退场
  const dnr = $('#diagNativeRow');
  if (dnr) dnr.hidden = !karNativeBridge();
  const dsr = $('#diagSweepRow');
  if (dsr) dsr.hidden = !karNativeBridge();

  on('#setQuality', 'change', (e) => { state.quality = e.target.value; save('quality', e.target.value); });
  on('#setPlayQuality', 'change', (e) => { save('play_quality', e.target.value); toast('下次播放起生效，当前曲目可在播放条直接切'); });
  on('#setTheme', 'change', (e) => { save('theme', e.target.value); applyTheme(e.target.value); });
  on('#setConc', 'change', (e) => save('concurrency', Number(e.target.value)));
  on('#setDup', 'change', (e) => save('dup_policy', e.target.value));
  on('#setTpl', 'change', (e) => save('name_template', e.target.value || '{name} - {artist}'));
  on('#setCacheLimit', 'change', async (e) => { save('cache_limit_mb', Number(e.target.value)); refreshCache(); });
  on('#setTags', 'change', (e) => save('write_tags', e.target.checked));
  on('#setLrc', 'change', (e) => save('save_lyric', e.target.checked));
  on('#setAutoCache', 'change', (e) => save('auto_cache', e.target.checked));
  on('#setPersonalized', 'change', (e) => {
    save('personalized', e.target.checked);
    loadRecommend(true);
  });
  on('#setAutoUpdate', 'change', (e) => {
    save('auto_check_update', e.target.checked);
    paintUpdateBadge();
  });
  on('#setTasteNote', 'change', async (e) => {
    try {
      await post('/api/taste_note', { text: e.target.value });
      state.taste = state.taste || {};
      state.taste.note = e.target.value;
      toast('口味备注已保存');
    } catch (err) { toast('保存失败：' + err.message, 'err'); }
  });
  on('#setVol', 'input', (e) => {
    const v = Number(e.target.value);
    engVolume(v / 100);
    $('#vol').value = v;
    state.settings.volume = v;
  });
  on('#setVol', 'change', (e) => save('volume', Number(e.target.value)));
  on('#setSleep', 'change', (e) => {
    const v = e.target.value;
    if (v === 'off' || v === 'track') setSleep(v);
    else setSleep('until', Number(v));
  });
  on('#setLyricWin', 'change', (e) => {
    // pywebview 的 js_api 返回 Promise，普通调用也兼容
    const api = window.pywebview && window.pywebview.api;
    if (!api || typeof api.lyric_window !== 'function') {
      e.target.checked = false;
      toast('这个环境不支持桌面歌词小窗', 'err');
      return;
    }
    try { api.lyric_window(e.target.checked); } catch (err) { /* 静默 */ }
  });

  /* ---- 网络自检 ---- */
  on('#diagBtn', 'click', async () => {
    const btn = $('#diagBtn'), out = $('#diagOut');
    if (!btn || !out) return;
    btn.disabled = true;
    btn.textContent = '检测中…';
    out.innerHTML = '<p class="tip">正在逐跳探测（最长约 1 分钟）…</p>';
    try {
      const d = await getJson('/api/diag');
      const hops = (d.data && d.data.hops) || [];
      state.diagHops = hops;
      out.innerHTML = hops.map((h) => `
        <div class="diag-row ${h.ok ? '' : 'bad'}">
          <span class="diag-mark">${h.ok ? '✓' : '✗'}</span>
          <span class="diag-name">${esc(h.name)}</span>
          <span class="mono diag-ms">${h.ms}ms</span>
        </div>
        <div class="diag-detail ${h.ok ? 'dim' : 'bad'}">${esc(h.detail || '')}</div>`).join('')
        + '<button class="btn sm ghost" id="diagCopy">复制结果</button>';
      const cp = $('#diagCopy');
      if (cp) cp.addEventListener('click', () => {
        const txt = (state.diagHops || []).map((h) =>
          `${h.ok ? '✓' : '✗'} ${h.name} ${h.ms}ms ${h.detail || ''}`).join('\n');
        navigator.clipboard.writeText(txt).then(
          () => toast('已复制，可粘贴给开发者'),
          () => toast('复制失败，请截图', 'err'));
      });
    } catch (e) {
      out.innerHTML = `<div class="diag-detail bad">自检请求失败：${esc(e.message || e)}</div>`;
    }
    btn.disabled = false;
    btn.textContent = '开始自检';
  });
  on('#diagToneBtn', 'click', () => {
    /* 走主 <audio>：解码 / 音频焦点 / 通知服务一条链全测。
       合成曲目占位，播完 ended 会被空队列吞掉，不惊动播放列表；
       预置 lastCountedKey 防止 3 秒测试音被记进收听统计。 */
    const it = { id: '__diag_tone', platform: 'diag', name: '自检测试音', artist: '本地', cover: '' };
    state.playList = [];
    state.playIndex = -1;
    state.playing = it;
    state.currentQuality = { format: 'wav', bitrate: 1411 };
    lastCountedKey = songKey(it);
    startTrack(it, [{ format: 'wav', bitrate: 1411 }], 0, 0, { keepCounted: true });
    paintPlayer(it);
    toast('正在播放本地测试音 · 有声 = 本地链路完好');
  });

  /* ---- 耳返延迟实测：外放短脉冲 → 机身麦收，量「脉冲排定 → 采集链里出现」的 Δt。
     这正是演唱页耳返的整条链（输出缓冲 + 采集缓冲之和），也是 JS 图里量不出来的两段；
     桌面 / 真机同一把尺，数字能直接对比。前提：拔耳机（插着时扬声器会被系统关掉）、
     媒体音量最大、环境安静 —— AEC/NS/AGC 已关，手机麦电平低，阈值只能靠本底噪声自适应。 */
  function diagMicRtt() {
    const mon = KAR_MON();
    if (!mon) return Promise.reject(new Error('这个窗口没有麦克风接口'));
    return mon({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } })
      .then((stream) => {
        const CE = window.AudioContext || window.webkitAudioContext;
        if (!CE) {
          stream.getTracks().forEach((t) => t.stop());
          throw new Error('窗口没有 WebAudio');
        }
        const ctx = new CE();
        const src = ctx.createMediaStreamSource(stream);
        const tap = ctx.createScriptProcessor(256, 1, 1);
        const sink = ctx.createGain(); sink.gain.value = 0;
        src.connect(tap); tap.connect(sink); sink.connect(ctx.destination);
        const warm = (ctx.state === 'suspended') ? ctx.resume().catch(() => {}) : Promise.resolve();
        return new Promise((resolve) => {
          const sr = ctx.sampleRate;
          const N = 8;
          const clicks = [];
          const hits = [];
          const gaps = [];
          let lastCb = 0, noiseP = 0, calib = 0;
          let thr = 0.03;
          // 脉冲：60ms 1kHz 正弦 + 5ms 收边，满幅 —— 手机外放对机身麦要有足够信噪比
          const burst = ctx.createBuffer(1, Math.round(sr * 0.06), sr);
          const bd = burst.getChannelData(0);
          for (let i = 0; i < bd.length; i += 1) {
            const env = Math.min(1, Math.min(i, bd.length - 1 - i) / (sr * 0.005));
            bd[i] = 0.9 * Math.sin(2 * Math.PI * 1000 * i / sr) * env;
          }
          for (let n = 0; n < N; n += 1) {
            const s = ctx.createBufferSource();
            s.buffer = burst;
            s.connect(ctx.destination);
            clicks.push(ctx.currentTime + 0.9 + n * 0.85);
            s.start(clicks[n]);
          }
          tap.onaudioprocess = (e) => {
            const now = ctx.currentTime;
            if (lastCb > 0 && now > lastCb) gaps.push((now - lastCb) * 1000);
            lastCb = now;
            const d = e.inputBuffer.getChannelData(0);
            // 前 0.5s 量本底噪声定阈值：不校准的话安静房间触发不了、嘈杂房间又全是误触发
            if (calib < 0.5) {
              for (let i = 0; i < d.length; i += 1) noiseP = Math.max(noiseP, Math.abs(d[i]));
              calib += d.length / sr;
              thr = Math.max(noiseP * 4, 0.02);
              return;
            }
            const bufDur = d.length / sr;
            for (let i = 0; i + 1 < d.length; i += 1) {
              if (Math.abs(d[i]) < thr || Math.abs(d[i + 1]) < thr) continue;
              const st = (now - bufDur + i / sr) * 1000;
              for (let k = 0; k < N; k += 1) {
                if (clicks[k] < 0) continue;
                const lat = st - clicks[k] * 1000;
                if (lat > 5 && lat < 600) {
                  hits.push(lat);
                  clicks[k] = -1;
                  i += Math.round(sr * 0.05) - 1;   // 跳过这发脉冲的其余样本：一发只记一次
                  break;
                }
              }
            }
          };
          setTimeout(() => {
            stream.getTracks().forEach((t) => t.stop());
            try { tap.disconnect(); src.disconnect(); } catch (e) { /* 层已收 */ }
            const r = {
              sampleRate: sr, base: ctx.baseLatency, out: ctx.outputLatency,
              hits, gaps, N,
            };
            ctx.close().catch(() => {});
            resolve(r);
          }, 900 + N * 850 + 1200);
        });
      });
  }

  on('#diagMicBtn', 'click', async () => {
    const btn = $('#diagMicBtn'), out = $('#diagOut');
    const a = audio();
    if (state.playing && a.src && !a.paused) {
      toast('测量需要安静环境：先暂停播放再跑延迟自检', 'err');
      return;
    }
    btn.disabled = true;
    btn.textContent = '测量中…';
    out.innerHTML = '<div class="diag-detail dim">正在测：扬声器会放 8 发短脉冲（约 8 秒），保持安静、别遮麦克风…</div>';
    try {
      const r = await diagMicRtt();
      const rate = Math.round(r.sampleRate);
      const base = Number.isFinite(r.base) ? Math.round(r.base * 1000) : null;
      const outL = Number.isFinite(r.out) ? Math.round(r.out * 1000) : null;
      const g = (r.gaps || []).slice().sort((x, y) => x - y);
      const gp = g.length ? Math.round(g[g.length >> 1]) : null;
      const hits = (r.hits || []).slice().sort((x, y) => x - y);
      const med = hits.length ? Math.round(hits[hits.length >> 1]) : null;
      const lo = hits.length ? Math.round(hits[0]) : null;
      const hi = hits.length ? Math.round(hits[hits.length - 1]) : null;
      let verdict;
      if (med === null) {
        verdict = ['bad', '没测到脉冲：媒体音量开到最大、离扬声器近一点、别用耳机，再测一次'];
      } else if (med < 90) {
        verdict = ['dim', '耳返可用：这个水平耳朵基本感觉不到滞后（桌面 Chrome 通常 30–60ms）'];
      } else if (med < 150) {
        verdict = ['dim', '偏大：耳返滞后可感，快歌会拖拍 —— JS 图已是最优，差值在平台栈里'];
      } else {
        verdict = ['bad', '平台栈天花板：WebView 采集 + 输出缓冲太大，设置调不动，要原生低延迟直通（AudioRecord→AudioTrack）才能压下来'];
      }
      const row = (name, val) => '<div class="diag-row"><span class="diag-mark">✓</span>'
        + '<span class="diag-name">' + name + '</span>'
        + '<span class="mono diag-ms">' + val + '</span></div>';
      out.innerHTML = row('往返延迟（耳返体感）', med === null ? '未测到' : med + 'ms' + (hits.length > 1 ? ' · 区间 ' + lo + '–' + hi : ''))
        + row('采样率', rate === 48000 ? '48000 Hz（无重采样）' : rate + ' Hz（非 48k，桥接多一层重采样）')
        + row('平台读数 base / output', (base === null || outL === null) ? '读不到' : base + 'ms / ' + outL + 'ms')
        + row('采集回调粒度', gp === null ? '未测到' : 'p50 ' + gp + 'ms')
        + '<div class="diag-detail ' + verdict[0] + '">' + esc(verdict[1]) + '</div>';
    } catch (e) {
      /* 失败不只吐错误名：完整 message（NotReadableError 带具体原因）+
         audioinput 枚举计数，把「枚举层就没设备」和「设备打开失败」分开。 */
      let probe;
      try {
        const devs = await navigator.mediaDevices.enumerateDevices();
        probe = ' · 麦克风枚举 ' + devs.filter((d) => d.kind === 'audioinput').length + ' 个';
      } catch (e2) {
        probe = ' · 设备枚举也失败';
      }
      const name = (e && e.name) || 'Error';
      const msg = (e && e.message) || String(e);
      out.innerHTML = '<div class="diag-detail bad">' + esc(name + ' · ' + msg + probe) + ' · 麦克风没测成</div>';
    }
    btn.disabled = false;
    btn.textContent = '测麦克风延迟';
  });

  /* ---- 原生耳返自检：同一把尺，量原生 AudioRecord→AudioTrack 链 ----
     结果从 status().diag 轮询；不阻塞页面（Java 侧后台线程跑 9 秒）。 */
  on('#diagNativeBtn', 'click', () => {
    const b = karNativeBridge();
    const btn = $('#diagNativeBtn'), out = $('#diagOut');
    if (!b || typeof b.startKaraokeMonitorDiag !== 'function') {
      toast('这个版本没有原生直通', 'err');
      return;
    }
    if (KAR.open) { toast('先退出 K 歌再测原生直通', 'err'); return; }
    const a = audio();
    if (state.playing && a.src && !a.paused) {
      toast('测量需要安静环境：先暂停播放再跑自检', 'err');
      return;
    }
    btn.disabled = true;
    btn.textContent = '测量中…';
    out.innerHTML = '<div class="diag-detail dim">原生直通自检：扬声器会放 8 发短脉冲（约 9 秒），拔耳机、保持安静、别遮麦克风…</div>';
    let res = null;
    try { res = JSON.parse(b.startKaraokeMonitorDiag('{}') || '{}'); }
    catch (e) { res = null; }
    if (!res || !res.ok) {
      btn.disabled = false;
      btn.textContent = '测原生直通';
      out.innerHTML = '<div class="diag-detail bad">原生自检启动失败：'
        + esc((res && (res.error || res.detail)) || '未知错误') + '</div>';
      return;
    }
    const t0 = Date.now();
    const poll = () => {
      let st = null;
      try { st = JSON.parse(b.karaokeMonitorStatus() || '{}'); } catch (e) { st = null; }
      const d = st && st.diag;
      if (d && (d.done || d.error)) {
        btn.disabled = false;
        btn.textContent = '测原生直通';
        if (d.error) {
          out.innerHTML = '<div class="diag-detail bad">原生自检失败：' + esc(d.error) + '</div>';
          return;
        }
        const hits = Array.isArray(d.hits) ? d.hits : [];
        const rtt = d.rttMs == null ? NaN : Number(d.rttMs);
        const route = d.route || (st && st.route) || '';
        let verdict;
        if (!hits.length || !Number.isFinite(rtt)) {
          verdict = ['bad', '没测到脉冲：媒体音量最大、离扬声器近一点、别用耳机，再测一次'];
        } else if (rtt <= 60) {
          verdict = ['dim', '原生直通可用：比 WebView 链路（实测 179ms）低一个数量级'];
        } else if (rtt <= 90) {
          verdict = ['dim', '原生直通可用：仍在 90ms 目标以内'];
        } else {
          verdict = ['warn', '原生直通偏大：已低于 WebView，但没到 90ms 目标；记录数字后再决定是否上 Oboe'];
        }
        const row = (name, val) => '<div class="diag-row"><span class="diag-mark">✓</span>'
          + '<span class="diag-name">' + name + '</span>'
          + '<span class="mono diag-ms">' + val + '</span></div>';
        const engRow = d.engine ? row('引擎 / 缓冲', esc(
          String(d.engine) + (d.api ? ' · ' + d.api : '')
          + (d.bufferFrames ? ' · ' + Math.round(Number(d.bufferFrames)) + ' 帧' : '')
          + (d.inputLatencyMs != null ? ' · 入 ' + d.inputLatencyMs + 'ms' : '')
          + (d.outputLatencyMs != null ? ' · 出 ' + d.outputLatencyMs + 'ms' : ''))) : '';
        out.innerHTML = row('原生往返延迟（耳返体感）', Number.isFinite(rtt) ? rtt + ' ms' : '未测到')
          + row('区间 / 命中', (d.minMs == null ? '—' : d.minMs) + '–' + (d.maxMs == null ? '—' : d.maxMs)
            + ' ms · ' + hits.length + ' 发')
          + row('输出路由', esc(route || '—'))
          + engRow
          + '<div class="diag-detail ' + verdict[0] + '">' + esc(verdict[1]) + '</div>';
        return;
      }
      if (Date.now() - t0 > 15000) {
        btn.disabled = false;
        btn.textContent = '测原生直通';
        out.innerHTML = '<div class="diag-detail bad">原生自检超时（15s）</div>';
        return;
      }
      setTimeout(poll, 400);
    };
    setTimeout(poll, 400);
  });

  /* ---- 输入通路扫描（P11.5）：AAudio/OpenSL × 5 采集源逐个量 RTT ----
     结果从 status().sweep 轮询（原生逐候选开流，约 30 秒）；挑中位 RTT 最小且
     命中 ≥3 的应用为 karaoke_native_prefer，之后开唱 start 带回原生排候选。 */
  const KAR_PRESET_ZH = {
    voice_performance: '性能优先', voice_communication: '通话（可能带 AEC/NS 染色）',
    unprocessed: '未处理', voice_recognition: '识别', generic: '通用',
  };
  const karSweepZh = (label) => label.replace(/^(opensl|aaudio)\/(\w+)$/,
    (m, api, p) => (api === 'opensl' ? 'OpenSL' : 'AAudio') + ' · ' + (KAR_PRESET_ZH[p] || p));
  on('#diagSweepBtn', 'click', () => {
    const b = karNativeBridge();
    const btn = $('#diagSweepBtn'), out = $('#diagOut');
    if (!b || typeof b.startKaraokeMonitorDiag !== 'function') {
      toast('这个版本没有原生直通', 'err');
      return;
    }
    if (KAR.open) { toast('先退出 K 歌再扫描', 'err'); return; }
    const a = audio();
    if (state.playing && a.src && !a.paused) {
      toast('测量需要安静环境：先暂停播放再扫描', 'err');
      return;
    }
    btn.disabled = true;
    btn.textContent = '扫描中…';
    out.innerHTML = '<div class="diag-detail dim">输入通路扫描：每发脉冲会响一下（约 30 秒），'
      + '保持安静…</div>';
    let res = null;
    try { res = JSON.parse(b.startKaraokeMonitorDiag('{"sweep":true}') || '{}'); }
    catch (e) { res = null; }
    if (!res || !res.ok) {
      btn.disabled = false;
      btn.textContent = '扫描采集源';
      out.innerHTML = '<div class="diag-detail bad">扫描启动失败：'
        + esc((res && (res.error || res.detail)) || '未知错误') + '</div>';
      return;
    }
    const t0 = Date.now();
    const poll = () => {
      let st = null;
      try { st = JSON.parse(b.karaokeMonitorStatus() || '{}'); } catch (e) { st = null; }
      const s = st && st.sweep;
      if (!s) {
        if (Date.now() - t0 > 60000) {
          btn.disabled = false;
          btn.textContent = '扫描采集源';
          out.innerHTML = '<div class="diag-detail bad">扫描状态读取超时（60s）</div>';
          return;
        }
        setTimeout(poll, 500);
        return;
      }
      if (s.running) {
        if (s.current) {
          out.innerHTML = '<div class="diag-detail dim">扫描中… 当前：'
            + esc(karSweepZh(s.current)) + '</div>';
        }
        if (Date.now() - t0 > 90000) {
          btn.disabled = false;
          btn.textContent = '扫描采集源';
          out.innerHTML = '<div class="diag-detail bad">扫描超时（90s），可用「崩溃日志」看断点</div>';
          return;
        }
        setTimeout(poll, 500);
        return;
      }
      btn.disabled = false;
      btn.textContent = '扫描采集源';
      if (s.error) {
        out.innerHTML = '<div class="diag-detail bad">扫描失败：' + esc(s.error) + '</div>';
        return;
      }
      const rows = Array.isArray(s.results) ? s.results : [];
      const okRows = rows.filter((r) => r.ok && Number.isFinite(Number(r.rttMs)));
      const best = okRows.slice().sort((x, y) => Number(x.rttMs) - Number(y.rttMs))[0] || null;
      const cur = String(state.settings.karaoke_native_prefer || '').trim();
      const line = (r) => {
        const rtt = r.ok ? Math.round(Number(r.rttMs)) : null;
        const mark = best && r.label === best.label ? '★' : ' ';
        const zh = esc(karSweepZh(r.label));
        return '<div class="diag-row"><span class="diag-mark">' + mark + '</span>'
          + '<span class="diag-name">' + zh + (r.ok ? '' : ' · ' + esc(r.error || '不可用')) + '</span>'
          + '<span class="mono diag-ms">'
          + (rtt === null ? '—' : rtt + ' ms · ' + (r.hits || 0) + ' 发'
            + (r.inBurst ? ' · burst ' + r.inBurst : '')) + '</span></div>';
      };
      let html = rows.map(line).join('')
        + '<div class="diag-detail ' + (best ? 'dim' : 'bad') + '">'
        + (best
          ? '最优：' + esc(karSweepZh(best.label)) + ' ' + Math.round(Number(best.rttMs)) + 'ms'
            + '（中位；数字只在该源实际可用时可信，人耳复核染色后再定）'
          : '没有候选测到足够脉冲：媒体音量最大、离扬声器/耳机近一点再扫一次') + '</div>';
      if (cur) {
        html += '<div class="diag-detail dim">当前应用：' + esc(karSweepZh(cur)) + '</div>';
      }
      if (best) {
        html += '<div class="field-acts" style="margin-top:6px">'
          + '<button class="btn sm" id="diagSweepApply">应用最优（'
          + esc(karSweepZh(best.label)) + '）</button>'
          + (cur ? '<button class="btn sm ghost" id="diagSweepClear">清除偏好</button>' : '')
          + '</div>';
      }
      out.innerHTML = html;
      const ap = $('#diagSweepApply');
      if (ap) {
        ap.onclick = () => {
          save('karaoke_native_prefer', best.label);
          toast('已应用：' + karSweepZh(best.label) + ' · 下次开唱生效');
          ap.disabled = true;
        };
      }
      const cl = $('#diagSweepClear');
      if (cl) {
        cl.onclick = () => {
          save('karaoke_native_prefer', '');
          toast('已清除采集源偏好 · 回默认顺序');
          cl.disabled = true;
        };
      }
    };
    setTimeout(poll, 500);
  });

  /* ---- 崩溃/桥面包屑：闪退后打开这里，最后一条就是断点（beta10） ---- */
  on('#diagCrashBtn', 'click', () => {
    const b = karNativeBridge();
    const out = $('#diagOut');
    if (!b || typeof b.crashLog !== 'function') {
      out.innerHTML = '<div class="diag-detail bad">这个版本没有崩溃日志接口</div>';
      return;
    }
    let txt = '';
    try { txt = String(b.crashLog() || ''); } catch (e) { txt = '读取失败：' + e; }
    // 分享/清空按桥能力显形：桌面或旧 APK 没有这两个方法，整行退场不报错
    const canShare = typeof b.shareCrashLog === 'function';
    const canClear = typeof b.clearCrashLog === 'function';
    out.innerHTML = '<div class="diag-detail mono" style="white-space:pre-wrap;word-break:break-all">'
      + esc(txt.trim() || '暂无记录（本轮没有捕获到崩溃/桥异常）') + '</div>'
      + (canShare || canClear ? '<div class="field-acts" style="margin-top:6px">'
        + (canShare ? '<button class="btn sm" id="crashShareBtn">分享整份日志</button>' : '')
        + (canClear ? '<button class="btn sm ghost" id="crashClearBtn">清空日志</button>' : '')
        + '</div>' : '')
      + (canShare
        ? '<div class="diag-detail dim">Android 11+ 文件管理器进不去 Android/data，整份文件用「分享」交出去（发给文件传输/网盘应用即可）</div>'
        : '<div class="diag-detail dim">文件在 Android/data/com.elysium.player/files/，复制时请整份带上</div>');
    const sh = $('#crashShareBtn');
    if (sh) sh.onclick = () => {
      try {
        toast(b.shareCrashLog() ? '已交给系统分享面板' : '日志文件还不存在');
      } catch (e) { toast('分享失败：' + e.message, 'err'); }
    };
    const cl = $('#crashClearBtn');
    if (cl) cl.onclick = () => {
      if (!confirm('清空崩溃/桥面包屑日志？（排查证据将不可恢复）')) return;
      try {
        b.clearCrashLog();
        const mono = out.querySelector('.diag-detail');
        if (mono) mono.textContent = '已清空';
        toast('日志已清空');
      } catch (e) { toast('清空失败：' + e.message, 'err'); }
    };
  });

  /* ---- 窗口 ---- */
  on('#setTray', 'change', (e) => {
    save('tray', e.target.checked);
    toast(e.target.checked ? '托盘图标会在下次启动时出现' : '下次启动不再建托盘图标');
  });
  on('#setCloseBehavior', 'change', (e) => {
    save('close_behavior', e.target.value);
    toast(e.target.value === 'tray'
      ? '以后点关闭会收进托盘，歌不会断'
      : '以后点关闭就是退出应用');
  });

  /* ---- 播放引擎 ---- */
  on('#setEngineV2', 'change', async (e) => {
    const want = e.target.checked;
    save('engine_v2', want);
    await engRebuild();          // 元素整只重建：Web Audio 接管不可撤销，只能新建
    toast(want ? '已启用引擎 2.0' : '已回到原生播放路径');
  });
  on('#setGapless', 'change', (e) => {
    save('gapless', e.target.checked);
    ENG.gapless = e.target.checked;
    ENG.cross = engCrossSeconds();
    if (!e.target.checked) engHaltOther();   // 关掉就把已预载的下一首撤了
  });
  on('#setCrossfade', 'change', (e) => {
    const ms = Number(e.target.value) || 0;
    save('crossfade_ms', ms);
    ENG.cross = engCrossSeconds();
    toast(ms ? `交叉淡入淡出 ${ms / 1000} 秒` : '已关闭长交叉（仍走 160ms 短交叉）');
  });
  on('#setEqOn', 'change', (e) => {
    save('eq_enabled', e.target.checked);
    engApplyEq();                // 平滑过渡，切换不当场爆音
    paintEqPreamp();             // 补偿量跟总开关走，读数同步
    toast(e.target.checked ? '均衡器已开启' : '均衡器已关闭');
  });
  on('#setEqPreset', 'change', (e) => engSetPreset(e.target.value));

  /* ---- 均衡器·交互曲线与 AutoEq（发烧客 P2） ---- */
  on('#eqAddBand', 'click', () => {
    if (engAddParamBand()) {
      state.eqSel = engBands().length - 1;   // 新段直接选中，画布上即有焦点
      paintEqParam();
      paintEqPreamp();
      paintEqCurve();
    }
  });
  on('#eqPreDown', 'click', () => engNudgePreamp(-0.5));
  on('#eqPreUp', 'click', () => engNudgePreamp(0.5));
  on('#setEqAutoPre', 'change', (e) => engSetAutoPreamp(e.target.checked));
  on('#setEqLib', 'change', (e) => {
    if (e.target.value) engApplyEqPresetLib(e.target.value);
  });
  on('#eqLibDel', 'click', async () => {
    const sel = $('#setEqLib');
    const name = sel ? sel.value : '';
    if (!name) { toast('先在档案库里选中一份'); return; }
    // 与删歌单/清收藏同级：不可撤销（删了只能回 autoeq.app 重新导入），先问一句
    if (!confirm(`删除档案「${name}」？\n删除后可在 autoeq.app 重新导入。`)) return;
    try {
      await post('/api/store', { op: 'eqpreset_del', payload: { name } });
      if (state.eqpresets) delete state.eqpresets[name];
      paintEqLib();
      toast(`已删除档案「${name}」`);
    } catch (e) {
      toast('删除失败：' + e.message, 'err');
    }
  });
  on('#eqImportBtn', 'click', () => {
    const box = $('#eqImportBox');
    if (!box) return;
    box.hidden = !box.hidden;
    const btn = $('#eqImportBtn');
    if (btn) btn.textContent = box.hidden ? '导入 AutoEq' : '收起导入';
    if (!box.hidden) box.scrollIntoView({ block: 'nearest' });   // 段卡多时盒子常在视口外
  });
  on('#eqImportGo', 'click', eqImportSubmit);

  /* ---- 响度归一化 ---- */
  on('#setLoudMode', 'change', (e) => {
    save('loudness_mode', e.target.value);
    engSetLoudness(state.playing, null, true);   // 立刻听感：开=预置增益，关=回原样
    toast(e.target.value === 'track' ? '响度归一化：实测过的歌自动预置增益' : '响度归一化已关闭');
  });
  on('#setLoudDown', 'click', () => loudNudgeTarget(-1));
  on('#setLoudUp', 'click', () => loudNudgeTarget(1));
}

/* ------------------------------------------------------------------ 歌词 */
let currentLyric = '';
async function showLyric() {
  const item = state.playing;
  if (!item) { toast('还没有播放的歌曲'); return; }
  $('#lyricTitle').textContent = `${item.name} — ${item.artist || ''}`;
  $('#lyricBody').innerHTML = LYRIC_LOADING_HTML;
  $('#lyricLayer').hidden = false;
  lyricLines = []; lyricIdx = -1;
  const t0 = performance.now();
  try {
    const d = await rpc('getlyric', {
      platform: item.platform, id: item.id, time: item.time, sign: item.sign,
      name: item.name, artist: item.artist,
    });
    currentLyric = (d && (d.lyric || d.lrc || (typeof d === 'string' ? d : ''))) || '';
    if (!currentLyric && typeof d === 'object') {
      currentLyric = d.lyric || d.lrc || d.text || '';
    }
    const trans = (d && typeof d === 'object' && (d.tlyric || d.tLyric || d.trans)) || '';
    lyricLines = parseLrc(currentLyric, trans);
    renderLyricLines($('#lyricBody'), true);
  } catch (e) {
    console.warn('[lyric] 取词失败：', e);
    await lyricMinWait(t0);              // 与 NP 层同款：快速失败别闪一下就装没发生
    if ($('#lyricLayer').hidden) return;  // 层已关，占位留给下次打开时重取
    $('#lyricBody').innerHTML = LYRIC_ERR_HTML;
  }
}

async function saveLyric() {
  const item = state.playing;
  if (!item || !currentLyric) { toast('没有可保存的歌词'); return; }
  try {
    const d = await post('/api/save-lyric', {
      name: item.name, artist: item.artist, content: currentLyric,
    });
    toast('歌词已保存到 ' + (d.data ? d.data.path : '下载目录'));
  } catch (e) {
    toast(e.message || '保存失败', 'err');
  }
}

/* ------------------------------------------------------------------ 搜索 */
function parseLink(text) {
  const s = String(text || '').trim();
  if (!/^https?:\/\//i.test(s)) return null;
  let u;
  try { u = new URL(s); } catch (e) { return null; }
  const host = u.hostname.replace(/^www\./, '');
  const full = s;
  const grab = (re) => { const m = full.match(re); return m ? m[1] : null; };

  if (host.endsWith('music.163.com')) {
    const hash = u.hash || '';
    const qs = new URLSearchParams((hash.split('?')[1] || u.search.split('?')[1] || ''));
    const id = qs.get('id') || grab(/(\d{4,})/);
    if (/album/.test(full) && id) return { kind: 'album', platform: 'wyy', id };
    if (/playlist/.test(full) && id) return { kind: 'playlist', platform: 'wyy', id };
    if (/song/.test(full) && id) return { kind: 'song', platform: 'wyy', id };
    return id ? { kind: 'song', platform: 'wyy', id } : null;
  }
  if (host.endsWith('kuwo.cn')) {
    if (/album_detail/.test(full)) { const id = grab(/album_detail\/(\d+)/); return id ? { kind: 'album', platform: 'kuwo', id } : null; }
    if (/playlist/.test(full)) { const id = grab(/playlist[^/]*\/(\d+)/) || grab(/[?&]id=(\d+)/); return id ? { kind: 'playlist', platform: 'kuwo', id } : null; }
    const id = grab(/play_detail\/(\d+)/) || grab(/[?&]id=(\d+)/);
    return id ? { kind: 'song', platform: 'kuwo', id } : null;
  }
  return null;
}

/* 换源：用歌名+歌手在全部来源里找最接近的一条，顶掉失效的那条 */
async function switchSource(idx) {
  const it = state.list[idx];
  if (!it) return;
  const kw = [it.name, it.artist].filter(Boolean).join(' ').trim();
  if (!kw) { toast('缺少歌名信息，无法换源'); return; }
  toast(`正在为「${it.name || ''}」寻找其他来源…`);
  try {
    const d = await rpc('search', { keyword: kw, page: 1, size: 20 });
    const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, '');
    const target = norm(it.name);
    const cands = (d.list || []).filter(
      (x) => !(x.platform === it.platform && String(x.id) === String(it.id)));
    const scored = [];
    for (const c of cands) {
      const n = norm(c.name);
      if (!n) continue;
      const nameHit = n === target ? 0 : ((n.includes(target) || target.includes(n)) ? 1 : 9);
      if (nameHit > 1) continue;
      const dt = it.duration && c.duration ? Math.abs(c.duration - it.duration) : 20;
      scored.push({ c, s: nameHit * 100 + dt });
    }
    scored.sort((a, b) => a.s - b.s);
    const hit = scored[0] && scored[0].c;
    if (!hit) { toast('其他来源也没有这首歌', 'err'); return; }
    // 写回当前列表（搜索结果 / 歌手页 / 收藏都走同一条）
    const arr = state.list;
    arr[idx] = hit;
    render();
    toast(`已换到 ${srcOf(hit).label} · ${hit.name || ''}`);
    playAt(arr, idx);
  } catch (e) {
    toast('换源失败：' + e.message, 'err');
  }
}

let _searchGen = 0;                   // 搜索代际：换词/翻页/单曲链接互斥，旧响应一律作废。
                                      // 没有它，「加载更多」在飞时换词回车，旧词的 page2
                                      // 回来会把结果并进新词的列表（标题与内容错位）。

async function doSearch(text, opts = {}) {
  const kw = String(text == null ? '' : text).trim();
  if (!kw) return;

  const link = parseLink(kw);
  if (link) { openLink(link); return; }

  const gen = ++_searchGen;           // 领新代际：作废在飞的旧搜索/翻页
  state.q = { keyword: kw, page: 1, total: 0, merged: false, empty: [] };
  state.items = [];
  state.loading = true;
  // 搜索也进返回栈：否则从首页搜完，顶栏返回键是死的（用户明明从首页来）
  if (state.route.name !== 'search') state.stack.push(state.route);
  state.route = { name: 'search' };
  render();

  try {
    const d = await rpc('search', { keyword: kw, page: 1, size: 20 });
    if (gen !== _searchGen) { state.loading = false; return; }   // 期间又有了新动作：旧结果丢弃
    state.items = d.list || [];
    state.q.total = d.total || state.items.length;
    state.q.empty = d.empty || [];
    state.q.merged = state.items.some((it) => it.alts && it.alts.length);
    state.q.more = !!d.has_more;
    state.loading = false;
    render();
    if (!state.items.length) toast('两个来源都没搜到，换个关键词试试');
  } catch (e) {
    if (gen !== _searchGen) { state.loading = false; return; }
    /* 失败留在页面里（in-place）：toast 会自己消失，用户回来只剩一个空搜索页 */
    state.loading = false;
    state.q.error = e.message || '网络请求失败';
    render();
  }
}

async function loadMore() {
  if (state.loading) return;
  const gen = ++_searchGen;           // 翻页也领新代际：作废在飞的旧请求
  state.loading = true;
  state.q.moreErr = '';               // 重试前清掉上一轮错误
  try {
    const page = ++state.q.page;
    const d = await rpc('search', { keyword: state.q.keyword, page, size: 20 });
    if (gen !== _searchGen) { state.loading = false; return; }   // 换词了：旧词这页绝不并进新结果
    const add = d.list || [];
    // 跨页也可能撞上同一首（上一页从另一个源折进来的），展开后整体重折
    state.items = foldRows(expandFolded(state.items).concat(expandFolded(add)));
    state.q.total = state.items.length;
    state.q.more = !!d.has_more;
    state.q.merged = state.items.some((it) => it.alts && it.alts.length);
  } catch (e) {
    if (gen !== _searchGen) { state.loading = false; return; }   // 过期请求别动新词的页码/错误位
    /* 页底加载失败不走 toast：结果还挂在页面上，错误写在加载按钮旁边并给重试 */
    state.q.page -= 1;                // 页码回退，重试才是同一页
    state.q.moreErr = e.message || '网络请求失败';
  }
  state.loading = false;
  render();
}

async function openLink(link) {
  if (link.kind === 'album') { openAlbum(link.id, link.platform); return; }
  if (link.kind === 'playlist') { openPlaylist(link.id, link.platform); return; }
  // 单曲链接：搜出这首歌
  const gen = ++_searchGen;           // 领新代际：作废在飞的搜索/翻页，别让它们覆盖这首歌
  try {
    const d = await rpc('song', { platform: link.platform, id: link.id });
    if (gen !== _searchGen) return;   // 期间又有了新的搜索动作：这首单曲让位
    const list = d.list || [];
    if (!list.length) { toast('没解析到这首歌'); return; }
    state.q = { keyword: list[0].name, page: 1, total: list.length };
    state.items = list;
    state.loading = false;            // 旧搜索的加载态一并了结
    if (state.route.name !== 'search') state.stack.push(state.route);
    state.route = { name: 'search' };
    render();
  } catch (e) {
    toast('链接解析失败：' + e.message, 'err');
  }
}

/* 同一张专辑在两个源都有一份 id：默认那份打不开（上游空表）就换备选，
   这就是「重复专辑随机取一个能用的」。 */
async function openAlbum(id, platform, alts) {
  const plat = platform || state.platform;
  state.stack.push(state.route);
  state.route = { name: 'album' };
  state.album = null;
  render();
  $('#view').scrollTop = 0;

  const tries = [{ id, platform: plat }].concat(alts || []);
  let lastErr = null;
  for (const t of tries) {
    if (!t || !t.id) continue;
    try {
      const d = await rpc('album', { platform: t.platform || plat, id: t.id });
      if (d && (d.list || []).length) {
        state.album = { info: d.info || {}, list: d.list || [],
          platform: t.platform || plat, id: t.id };
        render();
        return;
      }
      lastErr = lastErr || new Error('这张专辑在这个来源是空的');
    } catch (e) {
      lastErr = e;
    }
  }
  if (lastErr) toast('专辑打开失败：' + lastErr.message, 'err');
  state.album = { info: {}, list: [], platform: plat, id };
  render();
}

async function openPlaylist(id, platform) {
  const plat = platform || state.platform;
  state.stack.push(state.route);
  state.route = { name: 'search' };
  state.loading = true;
  render();
  try {
    const d = await rpc('playlist', { platform: plat, id, page: 1, size: 100 });
    state.items = d.list || [];
    state.q = { keyword: (d.info && d.info.name) || '歌单', page: 1, total: d.total || state.items.length };
    state.loading = false;
    render();
  } catch (e) {
    state.loading = false;
    render();
    toast('歌单解析失败：' + e.message, 'err');
  }
}

async function openArtist(name, platform, aid) {
  const plat = platform || state.platform;
  const seq = ++state.artistSeq;          // 连点两位歌手时，旧请求的结果不许回填
  state.stack.push(state.route);
  state.route = { name: 'artist' };
  state.artist = null;
  state.artistFilling = false;
  state.tabs.artist = 'song';
  state.artistShown = ARTIST_PAGE;
  state.artistAlbumShown = ARTIST_ALBUM_PAGE;
  render();
  $('#view').scrollTop = 0;

  const base = { platform: plat, name };
  if (aid) base.artist_id = aid;          // 记名歌手 id，优先于按名字猜

  // 两段式：先拿第一页把页面点亮（两个源各一次请求），再后台补齐到上限。
  // 「总曲目」永远是补齐后的量，不是第一屏那几十条。
  try {
    const quick = await rpc('artist', Object.assign({ pages: 1 }, base));
    if (seq !== state.artistSeq) return;
    state.artist = quick;
    state.artistFilling = true;
    render();
  } catch (e) {
    if (seq !== state.artistSeq) return;
    toast('歌手页加载失败：' + e.message, 'err');
    state.artist = { name, list: [], albums: [], platform: plat, reason: '加载失败，稍后再试' };
    render();
    return;
  }

  try {
    const full = await rpc('artist', base);
    if (seq !== state.artistSeq) return;
    state.artist = full;
  } catch (e) {
    if (seq !== state.artistSeq) return;
    toast('补齐曲目失败，先显示已取到的部分', 'err');
  }
  state.artistFilling = false;
  render();
}

/* 滚动到底自动续画：歌手页一次抓到几百首，DOM 按屏续，
   省得用户手点「继续展开」。离底 320px 就预取下一批。 */
let _scrollRaf = 0;
function onViewScroll() {
  if (_scrollRaf) return;
  _scrollRaf = requestAnimationFrame(() => {
    _scrollRaf = 0;
    if (state.route.name !== 'artist' || !state.artist) return;
    const v = $('#view');
    if (!v) return;
    if (v.scrollHeight - v.scrollTop - v.clientHeight > 320) return;
    const d = state.artist;
    if (state.tabs.artist === 'album') {
      if (state.artistAlbumShown < (d.albums || []).length) {
        state.artistAlbumShown += ARTIST_ALBUM_PAGE;
        render();
      }
      return;
    }
    if (state.artistShown < (d.list || []).length) {
      state.artistShown += ARTIST_PAGE;
      render();
    }
  });
}

/* ------------------------------------------------------------------ 事件 */
function bind() {
  $('#view').addEventListener('scroll', onViewScroll, { passive: true });
  /* 队列拖拽重排（Stage C）：委托到 #queuePane，队列重渲染后依然有效 */
  const qpane = $('#queuePane');
  if (qpane) {
    qpane.addEventListener('dragstart', onQueueDragStart);
    qpane.addEventListener('dragover', onQueueDragOver);
    qpane.addEventListener('drop', onQueueDrop);
    qpane.addEventListener('dragend', onQueueDragEnd);
  }

  /* 顶栏 */
  $('#searchForm').addEventListener('submit', (e) => {
    e.preventDefault();
    doSearch($('#kw').value);
  });
  $('#kw').addEventListener('input', (e) => {
    $('#kwClear').hidden = !e.target.value;
  });
  $('#kwClear').addEventListener('click', () => {
    $('#kw').value = '';
    $('#kwClear').hidden = true;
    $('#kw').focus();
  });
  $('#themeBtn').addEventListener('click', () => {
    const cur = document.documentElement.dataset.theme;
    const next = cur === 'dark' ? 'light' : 'dark';
    state.settings.theme = next;
    applyTheme(next);
    postSettings({ theme: next });
    if ($('#settingsDrawer').hidden === false) fillSettings();
  });

  $('#panelBtn').addEventListener('click', () => openPanel());
  $('#panelBtn2').addEventListener('click', () => openPanel('queue'));   // 队列回右侧抽屉：近空的列表不配全屏接管
  $('#plArt').addEventListener('click', () => openNp('lyric'));
  // 标题/歌手区展开 NP 仅限手机：封面 48px 触区太小；桌面端点标题不该全屏接管
  document.querySelector('.player .pl-meta')
    ?.addEventListener('click', () => { if (window.innerWidth <= 480) openNp('lyric'); });
  $('#settingsBtn').addEventListener('click', openSettings);
  /* 抽屉遮罩：任一抽屉打开即压暗主区；点遮罩全部关闭。
     用 MutationObserver 盯 hidden 属性，覆盖所有开关路径（互斥切换 / data-close / Escape），免得逐点插桩。 */
  const _drawers = ['#panelDrawer', '#npDrawer', '#settingsDrawer', '#importDrawer'].map((s) => $(s));
  /* 手机侧栏抽屉（≤480px，样式在 style.css 移动端段）：侧栏滑入盖住主区，
     遮罩同时管它——syncDrawerMask 与 mask 点击都要把它算进去。 */
  const sideEl = $('.side');
  const closeSideDrawer = () => { sideEl.classList.remove('open'); };
  const sideOpen = () => sideEl.classList.contains('open');
  /* 全屏展开层自己铺满视口，不需要遮罩；只有其它抽屉 / 手机侧栏才压暗主区 */
  const syncDrawerMask = () => {
    const others = _drawers.filter((d) => d.id !== 'npDrawer');
    $('#drawerMask').hidden = !others.some((d) => !d.hidden) && !sideOpen();
  };
  const drawerObs = new MutationObserver(syncDrawerMask);
  _drawers.forEach((d) => drawerObs.observe(d, { attributes: true, attributeFilter: ['hidden'] }));
  $('#drawerMask').addEventListener('click', () => {
    _drawers.forEach((d) => { d.hidden = true; });
    closeSideDrawer();
    syncDrawerMask();
  });
  $('#navBtn').addEventListener('click', () => {
    sideEl.classList.toggle('open', !sideOpen());
    syncDrawerMask();
  });
  // 抽屉里点任何导航（snav / 歌单 / 歌手）都收起——手机上点完就要看到内容
  sideEl.addEventListener('click', (e) => {
    if (e.target.closest('.snav-i') && sideOpen()) { closeSideDrawer(); syncDrawerMask(); }
  });
  // 窗口拉宽回桌面布局时自动归位（手机转横屏 / 桌面调试拖窗口）
  window.addEventListener('resize', () => {
    if (window.innerWidth > 480 && sideOpen()) { closeSideDrawer(); syncDrawerMask(); }
  });

  /* 输入浮层（askText） */
  $('#askOk').addEventListener('click', () => _askDone($('#askInput').value));
  $('#askCancel').addEventListener('click', () => _askDone(null));
  $('#askLayer').addEventListener('click', (e) => { if (e.target === e.currentTarget) _askDone(null); });
  $('#askInput').addEventListener('keydown', (e) => {
    e.stopPropagation();                       // 别让全局快捷键（Esc 收起抽屉等）抢走
    if (e.key === 'Enter') { e.preventDefault(); _askDone($('#askInput').value); }
    else if (e.key === 'Escape') { e.preventDefault(); _askDone(null); }
  });

  $('#backBtn').addEventListener('click', goBack);
  $('#plImport').addEventListener('click', openImport);
  $('#importBody').addEventListener('click', onImportClick);
  $('#importBody').addEventListener('change', onImportChange);
  $('#plAdd').addEventListener('click', async () => {
    const name = await askText('新歌单名称');
    if (name == null) return;
    const n = String(name).trim();
    if (!n) { toast('名称不能为空', 'err'); return; }
    plCreate(n).then((ok) => {
      if (!ok) return;
      const pl = state.playlists[state.playlists.length - 1];
      if (pl) go({ name: 'playlist', id: pl.id });
    });
  });
  $('#styleBtn').addEventListener('click', () => {
    $('#settingsDrawer').hidden = true;
    $('#npDrawer').hidden = true;
    go({ name: 'styles' });
    loadStyles(false);
  });

  $('#snav').addEventListener('click', (e) => {
    const b = e.target.closest('.snav-i');
    if (!b) return;
    const v = b.dataset.nav;
    if (v === 'settings') { openSettings(); return; }
    if (v === 'search') { go({ name: 'search' }); $('#kw').focus(); return; }
    go({ name: v });
  });

  /* 抽屉关闭 */
  document.addEventListener('click', (e) => {
    const c = e.target.closest('[data-close]');
    if (c) {
      const el = document.getElementById(c.dataset.close);
      if (el) el.hidden = true;
      return;
    }
    // 点规格按钮本身不在这里关，交给 openPlayQualityMenu 做开关切换
    if (!e.target.closest('#qmenu') && !e.target.closest('[data-act="pq"]')) closeQualityMenu();
  });

  $$('.dtab[data-pt]').forEach((b) => b.addEventListener('click', () => setPanelTab(b.dataset.pt)));

  /* 播放器 */
  $('#playBtn').addEventListener('click', () => {
    const a = audio();
    if (!a.src) {
      /* 还没有音频源，两种可能：
         ① 启动时恢复了「上次听到」——播放条上有歌，但故意没预载（签名会过期）；
         ② 点了一首歌但还没起播。
         两种都该接着播放条上这首来，而不是从当前列表第一首重头开始。
         原来是靠 restoreLast 预载 a.src 蒙混过去的，去掉预载后必须显式处理。 */
      if (state.playing) {
        const pos = state.resumePos || 0;
        state.resumePos = 0;
        playAt([state.playing], 0, { position: pos, source: '上次会话' });
        return;
      }
      const list = state.list.length ? state.list : state.items;
      if (list.length) playAt(list, 0);
      else if (state.recent.length) playAt(state.recent, 0);
      else toast('先搜一首歌');
      return;
    }
    if (a.paused) a.play().catch(() => {}); else a.pause();
  });
  $('#prevBtn').addEventListener('click', () => playNext(-1));
  $('#nextBtn').addEventListener('click', () => playNext(1));
  $('#modeBtn').addEventListener('click', cycleMode);
  $('#lyricBtn').addEventListener('click', () => openNp('lyric'));
  $('#miniBtn').addEventListener('click', () => setMini(document.documentElement.dataset.mini !== 'on'));
  $('#lyricSave').addEventListener('click', saveLyric);
  $('#plFav').addEventListener('click', () => {
    if (!state.playing) return;
    toggleFav('song', state.playing).then((on) => {
      $('#plFav').innerHTML = icon(on ? 'heart' : 'heart-o');
      $('#plFav').classList.toggle('on', on);
    });
  });

  const vol = $('#vol');
  vol.addEventListener('input', () => {
    engVolume(Number(vol.value) / 100);
    state.settings.volume = Number(vol.value);
    const sv = $('#setVol'); if (sv) sv.value = vol.value;
  });
  vol.addEventListener('change', () => {
    post('/api/store', { op: 'settings', payload: { volume: Number(vol.value) } }).catch(() => {});
  });
  $('#volBtn').addEventListener('click', () => {
    const a = audio();
    a.muted = !a.muted;
    $('#volBtn').innerHTML = icon(a.muted ? 'vol-x' : 'vol');
  });

  /* 进度条拖动 */
  const seek = $('#seekBar');
  const seekAt = (e) => {
    const a = audio();
    const d = a.duration || 0;
    if (!d) return;
    const r = seek.getBoundingClientRect();
    const x = Math.min(Math.max(0, e.clientX - r.left), r.width);
    a.currentTime = (x / r.width) * d;
    paintSeek();
  };
  seek.addEventListener('pointerdown', (e) => {
    seek.setPointerCapture(e.pointerId);
    seekAt(e);
    const move = (ev) => seekAt(ev);
    const up = () => {
      seek.removeEventListener('pointermove', move);
      seek.removeEventListener('pointerup', up);
      saveLastTrack(true);
    };
    seek.addEventListener('pointermove', move);
    seek.addEventListener('pointerup', up);
  });

  /* 全屏展开层：进度拖拽 / 音量沿用播放条同一套行为 */
  const npSeek = $('#npSeekBar');
  const npSeekAt = (e) => {
    const a = audio();
    const d = a.duration || 0;
    if (!d) return;
    const r = npSeek.getBoundingClientRect();
    const x = Math.min(Math.max(0, e.clientX - r.left), r.width);
    a.currentTime = (x / r.width) * d;
    paintSeek();
  };
  npSeek.addEventListener('pointerdown', (e) => {
    npSeek.setPointerCapture(e.pointerId);
    npSeekAt(e);
    const move = (ev) => npSeekAt(ev);
    const up = () => {
      npSeek.removeEventListener('pointermove', move);
      npSeek.removeEventListener('pointerup', up);
      saveLastTrack(true);
    };
    npSeek.addEventListener('pointermove', move);
    npSeek.addEventListener('pointerup', up);
  });
  const npVol = $('#npVol');
  npVol.addEventListener('input', () => {
    const v = Number(npVol.value);
    engVolume(v / 100);
    state.settings.volume = v;
    const pv = $('#vol'); if (pv) pv.value = v;
    const sv = $('#setVol'); if (sv) sv.value = v;
  });
  npVol.addEventListener('change', () => {
    post('/api/store', { op: 'settings', payload: { volume: Number(npVol.value) } }).catch(() => {});
  });

  /* 媒体事件见 bindAudioEl()（引擎要重建元素，绑定跟着元素走） */

  /* 歌词容器：用户手动滚动后停止自动跟随，滚回当前行才恢复。
     程序自己触发的 smooth 滚动也会冒出 wheel 事件，所以用 lyricScrolling 排除掉，
     否则每次程序滚动都会被误判成「用户在滚」，随后彻底失去跟随。 */
  /* npLyricBody 是展开层动态生成的，init 时还不存在 —— 做成可复用绑定，
     由 renderNp 生成后调用；lyricBody（放大层静态节点）在这里直接绑。 */
  window.bindLyricScroll = (el) => {
    if (!el || el.dataset.lyricBound === '1') return;
    el.dataset.lyricBound = '1';
    const mark = () => {
      if (lyricScrolling) return;
      lyricFollow = false;
    };
    ['wheel', 'touchmove', 'pointerdown'].forEach((ev2) =>
      el.addEventListener(ev2, mark, { passive: true }));
    // 滚回当前高亮行附近 → 恢复跟随
    el.addEventListener('scroll', () => {
      if (lyricScrolling || lyricFollow || lyricIdx < 0) return;
      const cur = el.children[lyricIdx];
      if (!cur) return;
      const boxRect = el.getBoundingClientRect();
      const curRect = cur.getBoundingClientRect();
      if (curRect.top <= boxRect.top + boxRect.height / 2
          && curRect.bottom >= boxRect.top + boxRect.height / 2) {
        lyricFollow = true;
      }
    }, { passive: true });
  };
  window.bindLyricScroll(document.getElementById('lyricBody'));

  /* 键盘 */
  document.addEventListener('keydown', (e) => {
    const tag = (e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      if (e.key === 'Escape') e.target.blur();
      return;
    }
    // role=button 卡片（推荐卡/队列操作等）没有原生 Enter/Space 激活；
    // 不拦住的话，焦点在卡片上按空格会落到下面的全局播放/暂停，认知错位
    const rb = e.target.closest && e.target.closest('[role="button"][data-act]');
    if (rb && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); rb.click(); return; }
    if (e.code === 'Space') { e.preventDefault(); $('#playBtn').click(); }
    else if (e.code === 'ArrowRight') { e.preventDefault(); const x = audio(); if (x.duration) x.currentTime = Math.min(x.duration, x.currentTime + 5); }
    else if (e.code === 'ArrowLeft') { e.preventDefault(); const x = audio(); x.currentTime = Math.max(0, x.currentTime - 5); }
    else if (e.code === 'ArrowUp') { e.preventDefault(); showVol(+5); }
    else if (e.code === 'ArrowDown') { e.preventDefault(); showVol(-5); }
    else if (e.code === 'KeyL') { e.preventDefault(); openNp('lyric'); }
    else if (e.code === 'KeyQ') { e.preventDefault(); openNp('queue'); }
    else if (e.code === 'KeyM') {
      e.preventDefault();
      const a = audio();
      a.muted = !a.muted;
      $('#volBtn').innerHTML = icon(a.muted ? 'vol-x' : 'vol');
      toast(a.muted ? '已静音' : '已取消静音');
    }
    else if (e.code === 'Slash') { e.preventDefault(); $('#kw').focus(); $('#kw').select(); }
    else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') { e.preventDefault(); $('#kw').focus(); $('#kw').select(); }
    else if (e.key === 'Escape') {
      // Esc = 退出当前浮层。以前只关 NP，设置 / 队列 / 导入抽屉
      // 打开时按 Esc 没反应，用户只能去点右上角或遮罩。
      if ($('#askLayer') && !$('#askLayer').hidden) _askDone(null);
      ['npDrawer', 'panelDrawer', 'settingsDrawer', 'importDrawer', 'syncDrawer']
        .forEach((id) => {
          const el = document.getElementById(id);
          if (el) el.hidden = true;
        });
      const side = document.querySelector('.side');
      if (side) side.classList.remove('open');
      // 遮罩显隐由 MutationObserver 跟着抽屉 hidden 同步；但「移除 side.open」
      // 不是属性变更，这里直接归位，别让 Esc 关掉侧栏后还留一层压暗。
      const mask = $('#drawerMask');
      if (mask) mask.hidden = true;
      closeQualityMenu();
      closeCtxMenu();
    }
  });

  const pageHide = () => { saveLastTrack(true); karNativeStop(false); };
  window.addEventListener('pagehide', pageHide);
  window.addEventListener('beforeunload', pageHide);
  // 页面滚动时收起浮层（浮层是 fixed，滚动后会脱离锚点）
  window.addEventListener('scroll', () => { closeQualityMenu(); closeCtxMenu(); }, true);

  /* 下载轮询 */
  setInterval(() => {
    if (!$('#panelDrawer').hidden || state.tasks.some((t) => ACTIVE.includes(t.state))) refreshTasks();
  }, 1200);
}

function showVol(delta) {
  const v = Math.min(100, Math.max(0, Number($('#vol').value) + delta));
  $('#vol').value = v;
  engVolume(v / 100);
  state.settings.volume = v;
  toast('音量 ' + v);
  post('/api/store', { op: 'settings', payload: { volume: v } }).catch(() => {});
}

/* ------------------------------------------------------------------ 交互动作（事件委托） */
document.addEventListener('contextmenu', (e) => {
  // 右键落在可加歌单的载体上才弹菜单，否则放浏览器默认菜单
  const target = ctxTargetOf(e.target);
  if (!target) return;
  e.preventDefault();
  closeQualityMenu();
  openCtxMenu(e.clientX, e.clientY, target);
});

/* 判断右键落点属于哪类可加入歌单的对象 */
function ctxTargetOf(node) {
  if (!node || !node.closest) return null;
  // 曲目行（搜索结果 / 收藏 / 歌单 / 队列）
  const tr = node.closest('.tr');
  if (tr) {
    const i = Number(tr.dataset.row);
    const it = state.list[i];
    if (it) return { kind: 'song', name: it.name, item: it };
  }
  // 专辑卡
  const alb = node.closest('[data-act="album"]');
  if (alb && alb.dataset.id) {
    return { kind: 'album', id: alb.dataset.id, platform: alb.dataset.platform,
             name: (alb.querySelector('.card-name') || {}).textContent || '专辑' };
  }
  // 歌手卡
  const art = node.closest('[data-act="artist"]');
  if (art && art.dataset.name) {
    return { kind: 'artist', name: art.dataset.name, platform: art.dataset.platform,
             artist_id: art.dataset.aid || '' };
  }
  return null;
}

document.addEventListener('click', async (e) => {
  // 右键菜单：点外部关闭。放在这里（而不是 bind() 里）是因为本监听器
  // 注册得更早 —— 菜单按钮被点击后 openPlaylistPicker 会重建 innerHTML，
  // 旧按钮会脱离 DOM，此时 closest('#ctxmenu') 返回 null，
  // 若在别的监听器里判断就会误判成「点了外部」。
  if (!e.target.closest('#ctxmenu')) closeCtxMenu();

  const el = e.target.closest('[data-act]');
  if (!el) return;
  const act = el.dataset.act;
  const idx = el.dataset.i != null ? Number(el.dataset.i) : -1;

  // 卡片上的播放键：不要冒泡成打开页面
  if (act === 'album-play' || act === 'artist-play' || act === 'card-play') {
    e.stopPropagation();
  }

  switch (act) {
    case 'nav': {
      const v = el.dataset.view;
      if (v === 'library') state.tabs.library = el.dataset.tab || 'song';
      go({ name: v });
      break;
    }
    case 'quick': doSearch(el.dataset.kw); break;
    case 'lrc-retry':                       // 歌词失败后的就地重试（NP 层 / 桌面歌词共用）
      if (state.playing) loadNpLyric(state.playing);
      else toast('当前没有在播的歌');
      break;
    case 'search-retry':                    // 搜索失败后的就地重试（对齐歌词错误态模式）
      doSearch(state.q.keyword);
      break;
    case 'resume': {
      const lt = pickLastTrack();
      if (!lt || !lt.item) { toast('没有上次播放记录'); break; }
      playAt([lt.item], 0, { position: lt.position || 0, source: '上次会话' });
      break;
    }
    case 'stab': state.tabs.search = el.dataset.tab; render(); break;
    case 'atab': {
      state.tabs.artist = el.dataset.tab || 'song';
      render();
      break;
    }
    case 'artist-more': {
      const kind = el.dataset.kind || 'song';
      if (kind === 'album') state.artistAlbumShown += ARTIST_ALBUM_PAGE;
      else state.artistShown += ARTIST_PAGE;
      render();
      break;
    }
    case 'altswap': altswap(Number(el.dataset.i)); break;
    case 'swap': switchSource(Number(el.dataset.i)); break;
    case 'reco-play': playAt((state.reco && state.reco.list) || [], Number(el.dataset.i), { source: '为你推荐' }); break;
    case 'reco-expand': {
      const want = state.recoExpanded ? 12 : 26;
      state.recoExpanded = !state.recoExpanded;
      await loadRecommend(false, want);
      paintReco();
      break;
    }
    case 'shelf-prev':
    case 'shelf-next': {
      const row = shelfRowOf(el);
      if (!row) break;
      const step = Math.max(160, Math.round(row.clientWidth * 0.82));
      row.scrollBy({ left: el.dataset.act === 'shelf-next' ? step : -step, behavior: 'smooth' });
      break;
    }
    case 'recent-expand': state.recentExpanded = !state.recentExpanded; render(); break;
    case 'tile-lib': go({ name: 'library' }); break;
    case 'tile-styles': {
      // 首次进页面就先把 loading 立起来，别先闪一个「没有歌单」的空态再换掉
      if (!((state.styles && state.styles.cards) || []).length) state.styleLoading = true;
      go({ name: 'styles' });
      if (await loadStyles(false)) paintStyles();
      break;
    }
    case 'mini-toggle':
      setMini(document.documentElement.dataset.mini !== 'on');
      break;
    case 'lib-add': {
      try {
        let path = '';
        if (window.pywebview && window.pywebview.api && window.pywebview.api.pick_dir) {
          path = await window.pywebview.api.pick_dir();
        } else {
          path = await askText('输入曲库目录的完整路径', '') || '';
        }
        if (!path) break;
        const norm = (x) => String(x || '').replace(/[\/]+$/, '').toLowerCase();
        const cur = Array.isArray(state.settings.local_dirs) ? state.settings.local_dirs.slice() : [];
        if (norm(path) === norm(state.settings.download_dir || '')) {
          toast('这就是下载目录，不用再加');
          break;
        }
        if (cur.some((x) => norm(x) === norm(path))) {
          toast('这个目录已经在列表里了');
          break;
        }
        cur.push(path);
        await post('/api/store', { op: 'settings', payload: { local_dirs: cur } });
        state.settings.local_dirs = cur;
        afterLibChange();
        toast('已添加，正在重新扫描…');
      } catch (err) { toast(err.message, 'err'); }
      break;
    }
    case 'lib-remove': {
      const i = Number(el.dataset.i);
      const cur = (state.settings.local_dirs || []).slice();
      if (!cur[i]) break;
      cur.splice(i, 1);
      try {
        await post('/api/store', { op: 'settings', payload: { local_dirs: cur } });
        state.settings.local_dirs = cur;
        afterLibChange();
        toast('已移除（文件没有被删除）');
      } catch (err) { toast(err.message, 'err'); }
      break;
    }
    case 'sync-save':
      await syncSave();
      break;
    case 'sync-push':
      await syncPush();
      break;
    case 'sync-pull':
      await syncPull();
      break;
    case 'sync-commit':
      await syncCommit();
      break;
    case 'taste':
      $('#settingsDrawer').hidden = true;
      $('#npDrawer').hidden = true;
      go({ name: 'taste' });
      loadTaste();
      break;
    case 'style-refresh':
      await refreshStyles(el);
      break;
    case 'style-play': {
      const gid = el.dataset.g;
      const c = ((state.styles && state.styles.cards) || []).find((x) => x.genre === gid);
      if (!c || !c.list.length) break;
      playAt(c.list, 0, { source: '风格电台 · ' + c.name });
      break;
    }
    case 'style-one': {
      const gid = el.dataset.g;
      const c = ((state.styles && state.styles.cards) || []).find((x) => x.genre === gid);
      if (!c) break;
      const i = Number(el.dataset.i);
      if (!c.list[i]) break;
      playAt(c.list, i, { source: '风格电台 · ' + c.name });
      break;
    }
    case 'taste-save': {
      const txt = ($('#tasteNote') || {}).value || '';
      await post('/api/taste_note', { text: txt });
      toast('口味备注已保存');
      loadTaste();
      break;
    }
    case 'gpick': {
      const gid = el.dataset.g;
      if (!gid) break;
      const cur = new Set(state.taste.genres || []);
      if (cur.has(gid)) cur.delete(gid); else cur.add(gid);
      const ids = [...cur];
      // 先本地更新再落盘，点完立刻看到高亮，不等网络
      state.taste.genres = ids;
      el.classList.toggle('on', cur.has(gid));
      await post('/api/taste_genres', { ids });
      const cnt = el.closest('.taste-card')?.querySelector('.cnt');
      if (cnt) cnt.textContent = pad(ids.length);
      toast(ids.length ? `已选 ${ids.length} 个风格` : '已清空风格选择');
      break;
    }
    case 'taste-toggle': {
      const on = !!el.checked;
      state.settings.personalized = on;
      await post('/api/store', { op: 'settings', payload: { personalized: on } });
      toast(on ? '已开启个性化推荐' : '已关闭个性化推荐');
      // 重新取一次状态，首页那块货架才会跟着变（关掉时显示「已关闭」而不是留着旧卡）
      await loadRecommend(true);
      break;
    }
    case 'reco-add': {
      const it = ((state.reco && state.reco.list) || [])[Number(el.dataset.i)];
      if (it) { state.playList.push(it); renderQueue(); toast('已加入播放队列'); }
      break;
    }
    case 'reco-like': recoFeedback('like', Number(el.dataset.i)); break;
    case 'reco-dislike': recoFeedback('exclude', Number(el.dataset.i)); break;
    case 'reco-refresh': await refreshReco(el); break;
    case 'feedback-clear': {
      // 这是不可撤销的破坏性操作：清掉的是「喜欢/排除」的歌手反馈。
      // 跟「清空收藏」「删除歌单」同级，必须先问一句。
      // 注意后端只清 feedback，不动 taste_genres —— 手动选的风格是明确意图，
      // 不算反馈。文案必须跟这个行为一致，别让用户以为连风格一起清了。
      if (!confirm('清除全部反馈？\n\n会清掉你对歌手的「喜欢 / 排除」，'
                   + '口味画像需要重新积累。\n'
                   + '已选风格、收藏、歌单和收听记录都不受影响。')) break;
      try {
        await post('/api/store', { op: 'feedback_clear' });
        await loadRecommend(true);
        paintReco();
        if (state.route && state.route.name === 'taste') render();
        toast('反馈记录已清空');
      } catch (e) {
        toast('清除失败：' + e.message, 'err');
      }
      break;
    }
    case 'ltab': state.tabs.library = el.dataset.tab; render(); break;
    case 'more': loadMore(); break;

    /* ------------------------------------------------------ K 歌 / 作品 */
    /* 全屏展开层控制条：与播放条共用同一套逻辑，不另写一份状态机 */
    case 'np-play': $('#playBtn').click(); break;
    case 'np-prev': playNext(-1); break;
    case 'np-next': playNext(1); break;
    case 'np-mode': cycleMode(); break;
    case 'np-fav': $('#plFav').click(); break;
    case 'np-mute': $('#volBtn').click(); syncNpDock(); break;

    case 'karaoke': karaokeStart(state.playing); break;
    // 行内 K 歌按钮（手机主入口：没右键菜单；桌面 .tr-kar 默认隐藏）
    case 'tr-karaoke': {
      const it = state.list[idx];
      if (it) karaokeStart(it);
      break;
    }
    case 'ctx-karaoke': {
      const t = _ctxTarget;
      closeCtxMenu();
      if (t && t.item) karaokeStart(t.item);
      break;
    }
    case 'k-begin': karaokeBegin(); break;
    case 'k-finish': karStop(); break;
    case 'k-save': karSave(); break;
    case 'k-discard':
      karClose();
      toast('已丢弃，没有保存');
      break;
    case 'k-close':
      // 唱到一半点关闭：先转回顾页（录音还在），别一把丢掉用户的真声
      if (KAR.phase === 'sing') karStop();
      else karClose();
      break;
    case 'k-mic-settings': {
      // 用户被拒过一次后系统不再弹窗：直接带去应用权限页，回来自动重试
      const b = window.ElysiumAndroid;
      let ok = false;
      if (b && typeof b.openAppSettings === 'function') {
        try { ok = !!b.openAppSettings(); } catch (e) { ok = false; }
      }
      if (ok) KAR.micRetry = true;
      else toast('打不开系统设置：请在系统设置 → 应用 → Elysium → 权限里允许麦克风', 'err');
      break;
    }
    case 'w-play': {
      const i = (state.works || []).findIndex((w) => w.id === el.dataset.id);
      if (i >= 0) playAt(state.works.map(workAsTrack), i, { source: '我的作品' });
      break;
    }
    case 'w-playall':
      if ((state.works || []).length) playAt(state.works.map(workAsTrack), 0, { source: '我的作品' });
      break;
    case 'w-del': workDelete(el.dataset.id); break;

    case 'playlist': go({ name: 'playlist', id: el.dataset.id }); break;
    case 'ctx-add-pl': {
      const t = _ctxTarget;
      closeCtxMenu(true);                 // 保留 target：下一步还要用它选歌单
      if (t) openPlaylistPicker(t);
      break;
    }
    case 'pl-pick': {
      const t = _ctxTarget;
      const pid = el.dataset.id;
      closeCtxMenu();
      if (t) await doAddToPlaylist(pid, t);
      break;
    }
    case 'pl-pick-new': {
      const t = _ctxTarget;
      closeCtxMenu();
      const name = await askText('新歌单名称');
      if (name == null) return;
      const n = String(name).trim();
      if (!n) { toast('名称不能为空', 'err'); return; }
      if (!await plCreate(n)) return;
      const pl = state.playlists[state.playlists.length - 1];
      if (t && pl) await doAddToPlaylist(pl.id, t);
      break;
    }
    case 'pl-play': {
      const pl = plById(el.dataset.id);
      if (pl && (pl.items || []).length) playAt(pl.items, 0, { source: pl.name });
      break;
    }
    case 'pl-rename': {
      const pl = plById(el.dataset.id);
      if (!pl) break;
      const name = await askText('歌单名称', pl.name);
      if (name == null) break;
      const n = String(name).trim();
      if (!n) { toast('名称不能为空', 'err'); break; }
      plOp('playlist_rename', { id: pl.id, name: n });
      break;
    }
    case 'pl-delete': {
      const pl = plById(el.dataset.id);
      if (!pl) break;
      if (!confirm(`删除歌单「${pl.name}」？\n歌单里的歌不会被删除。`)) break;
      plOp('playlist_delete', { id: pl.id });
      if (state.route.name === 'playlist' && state.route.id === pl.id) go({ name: 'library' });
      break;
    }

    case 'play': {
      const list = state.list;
      if (list[idx]) playAt(list, idx);
      break;
    }
    case 'play-all': {
      const list = state.list;
      if (list.length) playAt(list, 0);
      break;
    }
    case 'local-refresh': loadLocal(true); break;
    case 'local-playall': {
      const list = state.local.items;
      if (list.length) playAt(list, 0, { source: '本地音乐' });
      break;
    }
    case 'card-play': {
      const it = state.recent.find((x) => String(x.id) === el.dataset.id && x.platform === el.dataset.platform);
      if (it) playAt([it], 0);
      break;
    }

    case 'album': openAlbum(el.dataset.id, el.dataset.platform, parseAlts(el.dataset.alts)); break;
    case 'artist': openArtist(el.dataset.name, el.dataset.platform, el.dataset.aid); break;
    case 'album-play': {
      const plat = el.dataset.platform;
      openAlbum(el.dataset.id, plat, parseAlts(el.dataset.alts)).then(() => {
        if (state.album && state.album.list.length) playAt(state.album.list, 0);
      });
      break;
    }
    case 'artist-play': {
      openArtist(el.dataset.name, el.dataset.platform, el.dataset.aid).then(() => {
        if (state.artist && state.artist.list.length) playAt(state.artist.list, 0);
      });
      break;
    }
    case 'artist-play-all': {
      if (state.artist && state.artist.list.length) playAt(state.artist.list, 0);
      break;
    }

    case 'fav': {
      const it = state.list[idx];
      if (!it) break;
      const on = await toggleFav('song', it);
      el.innerHTML = icon(on ? 'heart' : 'heart-o');
      el.classList.toggle('on', on);
      if (state.playing && String(state.playing.id) === String(it.id)) {
        $('#plFav').innerHTML = icon(on ? 'heart' : 'heart-o');
        $('#plFav').classList.toggle('on', on);
      }
      break;
    }
    case 'fav-album': {
      const d = state.album;
      if (!d) break;
      const info = d.info || {};
      const payload = {
        id: String(info.id || ''), platform: d.platform, name: info.name || '',
        artist: info.artist || '', cover: info.pic_url || '', year: info.year || '',
      };
      const on = await toggleFav('album', payload);
      toast(on ? '已收藏专辑' : '已取消收藏');
      break;
    }
    case 'fav-artist': {
      const d = state.artist;
      if (!d) break;
      const payload = {
        id: d.name, platform: d.platform, name: d.name,
        artist_id: d.artist_id || '',
        cover: (d.list[0] || {}).cover || '', count: d.list.length,
      };
      const on = await toggleFav('artist', payload);
      toast(on ? '已收藏歌手' : '已取消收藏');
      break;
    }

    case 'dl': {
      const it = state.list[idx];
      if (!it) break;
      openQualityMenu(el, [await ensureMinfo(it)]);
      break;
    }
    case 'dl-all': {
      const list = state.list;
      if (!list.length) break;
      // 菜单选项由首条的 minfo 生成；歌单条目没有 minfo，回源补一条，
      // 其余条目交给后端的合成降级档兜底
      const first = await ensureMinfo(list[0]);
      openQualityMenu(el, [first].concat(list.slice(1)));
      break;
    }
    case 'dl-artist': {
      if (state.artist && state.artist.list.length) openQualityMenu(el, state.artist.list);
      break;
    }
    case 'pick-q': {
      const [format, bitrate] = String(el.dataset.q).split(':');
      const menu = $('#qmenu');
      const mode = menu._mode;
      const items = menu._items || [];
      closeQualityMenu();
      if (mode === 'play') switchQuality({ format, bitrate });
      else enqueue(items, `${format}:${bitrate}`);
      break;
    }
    case 'pq': openPlayQualityMenu(el); break;
    case 'nptab': state.npTab = el.dataset.tab || 'lyric'; renderNp(); break;
    case 'lyric-full': showLyric(); break;
    case 'lrc-off': {
      /* ±0.5s 累进、复位归零；±10s 封顶防手滑。改完立即重算当前行并落设置。 */
      const isReset = el.dataset.d === '0';
      const cur = Math.round(Number(state.settings.lrc_offset_ms) || 0);
      const ms = isReset ? 0
        : Math.max(-10000, Math.min(10000, cur + Math.round(Number(el.dataset.d) * 1000)));
      state.settings.lrc_offset_ms = ms;
      LRC_OFF = ms / 1000;
      postSettings({ lrc_offset_ms: ms });
      syncLrcOffUI();
      updateLyricTick();
      break;
    }
    case 'lyric-seek': {
      const l = lyricLines[Number(el.dataset.i)];
      const a2 = audio();
      if (l && a2 && a2.src) {
        a2.currentTime = l.t;
        lyricFollow = true;          // 主动点行 = 想跟着这句看，恢复跟随
        updateLyricTick();
      }
      break;
    }

    case 'qplay': {
      maybeCountOnLeave();
      playAt(state.playList, idx, { source: state.queueSource });
      break;
    }
    case 'qnext': {
      e.stopPropagation();
      const from = idx;
      const cur = state.playIndex;
      if (from === cur || from === cur + 1) { toast('已经是下一首'); break; }
      const arr = state.playList.slice();
      const [it] = arr.splice(from, 1);
      const at = from < cur ? cur : cur + 1;
      arr.splice(at, 0, it);
      state.playList = arr;
      state.playIndex = from < cur ? cur - 1 : cur;
      renderQueue();
      toast('已插到下一首');
      break;
    }
    case 'qremove': {
      e.stopPropagation();
      if (idx < 0) break;
      state.playList.splice(idx, 1);
      if (idx < state.playIndex) state.playIndex -= 1;
      renderQueue();
      break;
    }
    case 'qclear': state.playList = []; state.playIndex = -1; renderQueue(); break;

    case 'dl-cancel': await post('/api/downloads/cancel', { id: el.dataset.id }); refreshTasks(); break;
    case 'dl-retry': await post('/api/downloads/retry', { id: el.dataset.id }); refreshTasks(); break;
    case 'dl-remove': await post('/api/downloads/remove', { id: el.dataset.id }); refreshTasks(); break;
    case 'dl-clear': {
      for (const t of state.tasks.filter((x) => x.state === 'done')) {
        await post('/api/downloads/remove', { id: t.id });
      }
      refreshTasks();
      break;
    }

    case 'upd-check': {
      const btn = $('#updBtn');
      if (btn) { btn.disabled = true; btn.textContent = '检查中…'; }
      try {
        await loadUpdateStatus(true);
        const u = state.update;
        if (u && u.has_update) toast(`发现新版本 ${u.latest}`);
        else if (u && u.latest && !u.error) toast('已是最新版本');
      } catch (err) {
        state.update = null;
        paintUpdateSection();
        const tip = $('#updTip');
        if (tip) tip.textContent = '检查失败：' + err.message;
      }
      if (btn) { btn.disabled = false; btn.textContent = '检查更新'; }
      break;
    }
    case 'upd-open':
    case 'upd-open-url': {
      openExternal(el.dataset.url);
      break;
    }
    case 'upd-dl': {
      try {
        const d = await post('/api/update/download', {
          url: el.dataset.url || '', sha256: el.dataset.sha || '',
        });
        state.updateDl = d.data || { state: 'idle' };
        paintUpdateAssets();
        pollUpdateDl();                      // 立刻接管轮询（页面刷新后也靠它恢复进度）
      } catch (err) { toast(err.message || '下载启动失败', 'err'); }
      break;
    }
    case 'upd-install': {
      const bridge = window.ElysiumAndroid;
      const path = el.dataset.path || '';
      if (bridge && bridge.installUpdate) {
        const ok = bridge.installUpdate(path);
        toast(ok ? '已调起系统安装器，请确认安装' : '调起安装器失败（文件不存在或权限不足）',
              ok ? '' : 'err');
      } else {
        toast('此版本不支持应用内安装，请用文件管理器手动安装 APK', 'err');
      }
      break;
    }
    case 'upd-copy': {
      const ok = await copyText(el.dataset.url || '');
      toast(ok ? '已复制直链，可粘贴到浏览器或下载器' : '复制失败，请手动选中链接复制', ok ? '' : 'err');
      break;
    }
    case 'upd-dismiss': {
      const u = state.update;
      if (!u || !u.latest) break;
      state.settings.update_dismissed = u.latest;
      await post('/api/store', { op: 'settings', payload: { update_dismissed: u.latest } });
      paintUpdateBadge();
      paintUpdateSection();
      toast(`已忽略 ${u.latest}，下个新版本会再提醒`);
      break;
    }
    case 'set-dir': {
      try {
        let path = '';
        if (window.pywebview && window.pywebview.api && window.pywebview.api.choose_dir) {
          path = await window.pywebview.api.choose_dir();
        } else {
          path = await askText('输入下载目录的完整路径', state.settings.download_dir || '') || '';
          if (path) {
            state.settings.download_dir = path;
            await post('/api/store', { op: 'settings', payload: { download_dir: path } });
          }
        }
        if (path) {
          state.settings.download_dir = path;
          const tip = $('#dirTip'); if (tip) tip.textContent = path;
          toast('保存位置已更新');
        }
      } catch (err) {
        toast('更改失败：' + err.message, 'err');
      }
      break;
    }
    case 'cache-clear': {
      try {
        await post('/api/cache/clear', { tier: el.dataset.tier || 'all' });
        toast('缓存已清理');
        refreshCache();
      } catch (err) { toast(err.message, 'err'); }
      break;
    }
    case 'data-clear': {
      const what = el.dataset.what;
      if (what === 'favorites_clear' && !confirm('确定清空所有收藏（歌曲、歌手、专辑）？')) break;
      try {
        await post('/api/store', { op: what, payload: {} });
        await refreshStore();
        renderSide();
        render();
        toast('已清除 · 如误删可点「撤销上次删除」恢复');
      } catch (err) { toast(err.message, 'err'); }
      break;
    }
    case 'data-undo': {
      if (!confirm('撤销上一次删除？当前数据会被那次删除前的快照替换。')) break;
      try {
        const r = await post('/api/store', { op: 'undo', payload: {} });
        if (!r.ok) { toast(r.error || '没有可撤销的删除', 'err'); break; }
        await refreshStore();
        renderSide();
        render();
        toast('已恢复');
      } catch (err) { toast(err.message, 'err'); }
      break;
    }
    case 'recent-clear': {
      await post('/api/store', { op: 'recent_clear', payload: {} });
      state.recent = [];
      render();
      toast('播放记录已清除');
      break;
    }
    default: break;
  }
});

/* ------------------------------------------------------------------ 启动 */
async function refreshStore() {
  try {
    const d = await getJson('/api/store');
    state.settings = d.settings || {};
    migrateEqToBands();                      // 图形推子 → 参数段（一次性，双二次等价）
    LRC_OFF = (Number(state.settings.lrc_offset_ms) || 0) / 1000;
    state.version = d._version || '';    // 单一来源：别在前端再写死一份版本号
    state.hasUndo = !!d._has_undo;       // 撤销按钮的显示依据
    state.favs = d.favorites || [];
    state.playlists = d.playlists || [];
    state.recent = d.recent || [];
    state.downloads = d.downloads || [];
    state.loudness = d.loudness || {};   // 发烧客：已实测响度表 {platform:id: {lufs, at}}
    state.eqpresets = d.eqpresets || {}; // 发烧客：参数 EQ 档案库 {name: {bands, preamp, at}}
    state.platform = state.settings.platform || 'kuwo';
    state.quality = state.settings.quality || 'best';
    state.mode = state.settings.mode || 'order';
    applyTheme(state.settings.theme || 'light');
    $('#vol').value = state.settings.volume ?? 80;
    engVolume((Number(state.settings.volume ?? 80)) / 100);
    const m = MODES.find((x) => x.key === state.mode) || MODES[0];
    $('#modeBtn').innerHTML = icon(m.icon);
    $('#modeBtn').title = m.label;
    $('#modeBtn').classList.toggle('on', state.mode !== 'order');
    engBoot();                 // 设置到手才开始搭音频图（要读 engine_v2 / eq_* 决定取舍）
    engApplyEq(true);          // 图已在（同步合并后 refreshStore）：eq_* 热生效
    engSetLoudness(state.playing, null, true);   // 响度设置同理跟一次
  } catch (e) {
    toast('读取本地数据失败：' + e.message, 'err');
  }
}

/* ------------------------------------------------------------------ K 歌（P8）
   任选曲库里的歌开口唱。三条边界一开始就定死：
   1. 音频图与播放器完全隔离：专用 <audio> + 专用 AudioContext，关层即
      ctx.close() —— 浏览器对 AudioContext 实例数有上限（约 6 个），不还就饿死。
   2. 录音只录 K 歌自己的混音总线（伴奏 + 人声），不碰播放器链路、不写
      听歌统计 —— 唱歌不是「听歌」，不进 plays。
   3. 消人声是经典中置相减（L−R），对「人声居中、两侧乐器」的混音有效，
      效果因歌而异 —— UI 如实说，且随时可切回原声跟唱，不假装是 AI 分离。 */
const KAR = {
  open: false, item: null, phase: '',     // '' | 'ready' | 'count' | 'sing' | 'review'
  ctx: null, el: null, cancel: null, orig: null, acc: null,
  micGain: null, wet: null, micLevel: 0, micStream: null,
  monOut: null,                                    // 监听出口增益：原生直通时 −3dB headroom
  // --- 原生直通（Android，2026-11-14）---
  // 只把干声耳返搬原生；录音/混响/音准仍走上面的 WebAudio 图。
  // failed = 本场启动失败或看门狗回退，不再自动重试；wanted 跟设置键走。
  native: { supported: false, wanted: true, on: false, failed: false,
    muted: false, stats: null, reason: '', badNative: 0, badWeb: 0, lastPoll: 0 },
  chunks: [], lines: [], sung: [], lastLine: -1, raf: 0,
  accVol: 0.9, micVol: 1.0, vocalOff: false,
  resume: null, t0: 0, saving: false, duration: 0,
  // --- P9 音准引擎 ---
  worker: null, melody: null, keyInfo: null, melodyRange: null,
  autoVocal: null, userMidi: null,
  convolver: null, echoGate: null, toneFilter: null,
  ringBuf: null, ringN: 0, userHist: [],          // 实时音高：环形攒帧 + 中值平滑
  pitchAcc: null,                                  // 当前行 {sum, n} |cents| 累计
  pitchRows: [],                                   // 结算 [{ok, avg}]
  echo: true, reverb: 'studio',
  solo: false,                                     // 单采集实验（P11.5）：WebView 不申请麦克风
  noMic: false,                                    // 听唱模式：麦克风权限未授予 / 设备无麦克风
  noMicReason: '',                                 // 具体原因（NotAllowedError / NotFoundError…）
  pendingStream: null,                             // 进层先申请的麦：开唱时直接接上，不二次弹窗
  micReq: null,                                    // 在途的 getUserMedia 请求（同一时刻只留一个）
  micRetry: false,                                 // 用户去系统设置开权限：回到前台自动重试
  prep: null,                                      // 元数据 + 歌词的后台准备 Promise
  beginBusy: false,                                // 「开始演唱」正在等准备/权限时防重复点
  lyricPending: false,                             // 歌词还在路上（ready 页如实显示）
  analyzeText: '',                                 // 原唱解析状态（重绘 ready 时不丢）
  gen: 0,                                          // 每次进场自增：迟到回调按它作废
  bound: false,                                    // 调音台监听只装一次（层是复用的）
  // --- P10 升降调（WSOLA 离线变调）---
  pitchSemi: 0,                                    // 目标半音数 −6..+6（0 = 原调）
  decodedBuf: null,                                // 原采样率解码缓存（变调原料）
  srcAB: null,                                     // 压缩音频原料缓存（~10MB；变调重解码免二次下载）
  abCtl: null,                                     // 解析 / 重解码 fetch 的中止器（换歌 / 关层用）
  pitchWorker: null, pitchBusy: false,
  pitchBuf: null,                                  // {buffer, semi} 变调产物
  bufSrc: null, bufT0: 0,                          // 变调播放路径（元素路径的替身）
};
const KAR_SING_THR = 0.035;   // 跟唱判定：行内 mic RMS 超过它算「唱了」（假麦正弦 ≈ 0.7）
/* getUserMedia 必须绑在 mediaDevices 上调用：摘成裸函数再调会 Illegal invocation。 */
const KAR_MON = () => (navigator.mediaDevices && navigator.mediaDevices.getUserMedia)
  ? navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices) : null;

/* ============================ 原生直通耳返（Android） ============================
   设计见 plans/NATIVE-MON-2026-11-14.md。要点：
   - 双采集：WebView 的 getUserMedia 继续供录音/混响/音准；原生另开一路只做干声耳返。
   - 不做人声补偿：伴奏输出延迟对「人声 vs 伴奏」是共模，真正偏移来自采集缓冲；
     原生把采集从 ~110ms 压到 ~5–10ms，偏移自然消失。加补偿只会放大偏移。
   - 任何失败/抢麦都回退 WebView 耳返，本场不再自动重试，不把 K 歌搞哑。
   桥只在 Android 宿主注入；桌面/旧 APK 上 karNativeBridge() 返回 null，整段退场。 */
function karNativeBridge() {
  if (!IS_ANDROID) return null;
  const b = window.ElysiumAndroid;
  return (b && typeof b.startKaraokeMonitor === 'function'
    && typeof b.karaokeMonitorStatus === 'function') ? b : null;
}

/* ---- JS 报错汇入 crash-log（beta2）：与 Java 桥面包屑、Python 服务端报错同
   一份文件、同一套自动生命周期。单页加载限 30 条防错误风暴刷盘；桌面无桥
   静默跳过。诊断层自身绝不抛 —— catch 里什么都不做。 ---- */
(() => {
  let n = 0;
  const send = (kind, msg, src, line) => {
    try {
      const b = window.ElysiumAndroid;
      if (b && typeof b.addCrashBreadcrumb === 'function' && n < 30) {
        n += 1;
        b.addCrashBreadcrumb(kind + ' ' + String(msg).slice(0, 300)
          + (src ? ' @' + String(src).split('/').pop() + ':' + line : ''));
      }
    } catch (e) { /* ignore */ }
  };
  window.addEventListener('error', (e) => send('err', e.message, e.filename, e.lineno));
  window.addEventListener('unhandledrejection', (e) => {
    const r = e.reason;
    send('rej', (r && (r.message || String(r))) || 'unknown', '', '');
  });
})();

function karNativeWanted() {
  const v = state.settings && state.settings.karaoke_native_mon;
  return !(v === false || v === 'false' || v === 0 || v === '0');
}

/** 单采集实验（P11.5）：开 K 歌不申请 WebView 麦克风，只有原生一路采集。
    用于鉴别「双采集并发是否把输入压到 legacy 路径」——没有录音/音准，
    纯测量场，跑输入通路扫描 + 体感对比用。 */
function karSoloCapture() {
  return state.settings.karaoke_solo_capture === true
    && karNativeWanted() && !!karNativeBridge();
}

function karNativeSetWebEcho(on) {
  if (!KAR.echoGate || !KAR.ctx) return;
  try {
    KAR.echoGate.gain.setTargetAtTime(on ? 1 : 0, KAR.ctx.currentTime, 0.03);
  } catch (e) {
    KAR.echoGate.gain.value = on ? 1 : 0;
  }
}

/** 原生人声进的是 OS 混音器，WebAudio 的 mon 限幅管不到它。
    原生开着时给伴奏监听分支 −3dB，留出求和 headroom（录音总线不动）。 */
function karNativeTrim(on) {
  if (!KAR.monOut || !KAR.ctx) return;
  const v = on ? 0.708 : 1;                 // 10^(-3/20)
  try {
    KAR.monOut.gain.setTargetAtTime(v, KAR.ctx.currentTime, 0.03);
  } catch (e) {
    KAR.monOut.gain.value = v;
  }
}

function karNativeStart() {
  const N = KAR.native;
  const b = karNativeBridge();
  N.supported = !!b;
  if (!b || N.wanted === false || N.failed) { karNativePaint(); return false; }
  if (!KAR.echo) { karNativePaint(); return false; }   // 耳返关着就不开原生麦
  if (N.on || !KAR.ctx) return false;
  // 单采集实验：WebView 没申请麦克风（micStream 为空）也照常起原生；
  // 正常场没有麦（noMic）就不起，没有耳返对象。
  if (!KAR.solo && (KAR.noMic || !KAR.micStream)) return false;
  const cfg = {
    gain: Number(KAR.micVol) || 1,
    toneDb: Number(state.settings.karaoke_voice_tone ?? 0) || 0,
    muted: !KAR.echo,
  };
  // 输入候选偏好（输入通路扫描应用的最优源，空 = 默认顺序）
  const prefer = String(state.settings.karaoke_native_prefer || '').trim();
  if (prefer) cfg.prefer = [prefer];
  let res = null;
  try { res = JSON.parse(b.startKaraokeMonitor(JSON.stringify(cfg)) || '{}'); }
  catch (e) { res = null; }
  if (!res || !res.ok) {
    N.on = false;
    N.failed = true;
    N.reason = (res && (res.error || res.detail)) || '启动失败';
    karNativePaint();
    toast('原生直通启动失败，已回退 WebView 耳返', 'err');
    return false;
  }
  N.on = true;
  N.failed = false;
  N.reason = '';
  N.stats = res;
  N.muted = !KAR.echo;
  N.badNative = 0;
  N.badWeb = 0;
  N.lastPoll = 0;
  karNativeSetWebEcho(false);     // 静音 WebAudio 耳返，避免双重人声
  karNativeTrim(true);
  karNativePaint();
  return true;
}

function karNativeUpdate(patch) {
  if (!KAR.native.on) return;
  const b = karNativeBridge();
  if (!b || typeof b.updateKaraokeMonitor !== 'function') return;
  try { b.updateKaraokeMonitor(JSON.stringify(patch || {})); } catch (e) { /* 桥忙，下个参数变更再试 */ }
}

/** restoreEcho=true：回退/手动关原生时把 WebView 耳返接回来；
    false：回顾/关闭页面/切后台，只停原生，不恢复监听。 */
function karNativeStop(restoreEcho) {
  const N = KAR.native;
  const b = karNativeBridge();
  if (N.on || N.stats) {
    try { if (b && typeof b.stopKaraokeMonitor === 'function') b.stopKaraokeMonitor(); }
    catch (e) { /* 引擎可能已自行退出 */ }
  }
  N.on = false;
  N.stats = null;
  N.muted = false;
  N.badNative = 0;
  N.badWeb = 0;
  N.lastPoll = 0;
  if (KAR.ctx) {
    karNativeTrim(false);
    if (restoreEcho && KAR.echo) karNativeSetWebEcho(true);
  }
}

function karNativeFallback(reason) {
  const N = KAR.native;
  if (!N.on) return;
  N.failed = true;
  N.reason = reason || '原生直通异常';
  karNativeStop(true);
  karNativePaint();
  toast('原生直通不可用（' + N.reason + '），已回退 WebView 耳返', 'err');
}

/** 1s 一次的状态轮询兼看门狗：双向 RMS 判定谁抢了麦。
    原生没声 + WebView 有声 = 原生被占用；WebView 没声 + 原生有声 = 原生抢麦。 */
function karNativePoll() {
  const N = KAR.native;
  if (!N.on) return;
  const b = karNativeBridge();
  if (!b) { karNativeFallback('原生桥不可用'); return; }
  const now = Date.now();
  if (now - (N.lastPoll || 0) < 1000) return;
  N.lastPoll = now;
  let st = null;
  try { st = JSON.parse(b.karaokeMonitorStatus() || '{}'); } catch (e) { st = null; }
  if (!st || st.ok === false) { karNativeFallback('状态读取失败'); return; }
  N.stats = st;
  if (!st.running) { karNativeFallback(st.lastError || '原生引擎已停止'); return; }
  const lvl = KAR.micLevel || 0;
  const inRms = Number(st.inRms) || 0;
  if (inRms < 0.002 && lvl > 0.02) {
    N.badNative = (N.badNative || 0) + 1;
    if (N.badNative >= 3) { karNativeFallback('原生采集被占用'); return; }
  } else {
    N.badNative = 0;
  }
  // 单采集实验没有 WebView 侧电平，badWeb 判定退场（否则必误判抢麦回退）
  if (!KAR.solo) {
    if (lvl < 0.002 && inRms > 0.01) {
      N.badWeb = (N.badWeb || 0) + 1;
      if (N.badWeb >= 3) { karNativeFallback('原生采集影响了 WebView 录音'); return; }
    } else {
      N.badWeb = 0;
    }
  }
  karNativePaint();
}

function karNativePaint() {
  const row = $('#kNativeRow'), info = $('#kNativeInfo'), box = $('#kNative');
  const srow = $('#kSoloRow'), sbox = $('#kSolo');
  const supported = !!karNativeBridge();
  KAR.native.supported = supported;
  if (!row || !info) return;
  row.hidden = !supported;
  info.hidden = !supported;
  if (srow) srow.hidden = !supported;   // 单采集实验只在 Android + 桥可用时出现
  if (!supported) return;
  if (box) box.checked = KAR.native.wanted !== false;
  const N = KAR.native;
  const st = N.stats;
  let txt;
  let warn = false;
  if (N.on && st) {
    const rate = st.sampleRate ? Math.round(Number(st.sampleRate) / 1000) + 'k' : '—';
    const rb = Math.round(Number(st.recordBufMs) || 0);
    const tb = Math.round(Number(st.trackBufMs) || 0);
    const eng = st.engine === 'oboe' ? 'Oboe' : '';
    txt = `原生直通${eng ? ' · ' + eng : ''} · ${rate} · 缓冲 ${rb}/${tb}ms`;
    if (st.engine === 'java') { txt += ' · 回退 Java'; warn = true; }
    if (st.engine === 'oboe') {
      if (st.source) {
        txt += st.inApi && st.inApi !== st.api ? ` · ${st.source}/${st.inApi}` : ` · ${st.source}`;
      }
      if (st.sharing === 'exclusive') txt += ' · 独占';
      if (st.ringMs != null) txt += ` · 环 ${Math.round(Number(st.ringMs) || 0)}ms`;
      // 平台侧链路拆分（P11.5）：采集腿/输出腿各占多少，归因用
      const ic = st.inCalcLatencyMs == null ? null : Math.round(Number(st.inCalcLatencyMs));
      const oc = st.outCalcLatencyMs == null ? null : Math.round(Number(st.outCalcLatencyMs));
      if (ic !== null || oc !== null) txt += ` · 链 ${ic ?? '—'}/${oc ?? '—'}ms`;
      const u = Number(st.underruns) || 0, o = Number(st.overruns) || 0;
      if (u || o) { txt += ` · xrun ${u}/${o}`; warn = true; }
    }
    if (KAR.solo) txt += ' · 单采集实验';
    if (st.route === 'bluetooth' || st.route === 'ble_headset') {
      txt += ' · 蓝牙延迟不可控，建议有线';
      warn = true;
    } else if (st.route === 'speaker') {
      txt += ' · 外放注意啸叫';
      warn = true;
    }
  } else if (N.failed) {
    txt = '原生直通不可用 · ' + (N.reason || '已回退 WebView 耳返');
    if (KAR.solo) txt += ' · 单采集模式下无耳返无录音';
    warn = true;
  } else if (N.wanted === false) {
    txt = '已关闭 · 走 WebView 耳返';
  } else {
    txt = '开唱时启用 · 有线耳机最佳';
  }
  info.textContent = txt;
  info.classList.toggle('warn', warn);
}

function karLineAt(t) {
  const ls = KAR.lines;
  let lo = 0, hi = ls.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (ls[mid].t <= t) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

/** 麦克风错误 → 用户能懂的话。原始 e.name/e.message 只进 console，绝不糊到 UI 上 */
function micFailReason(e) {
  const n = (e && e.name) || '';
  const msg = (e && e.message) || '';
  const t = n + ' ' + msg;
  if (/NotAllowedError|denied|permission|not allowed/i.test(t)) return '系统设置里没允许麦克风';
  if (/NotFoundError|OverconstrainedError|no .*device|not found/i.test(t)) return '没找到麦克风设备';
  if (/NotReadableError|TrackStartError|in use|readable|busy/i.test(t)) return '麦克风被别的程序占着';
  if (/SecurityError/i.test(t)) return '这个页面来源不被允许用麦克风';
  return '麦克风权限没拿到';
}

async function karaokeStart(item) {
  if (!item || !item.id) return;
  if (KAR.open) { toast('已经在 K 歌了'); return; }
  KAR.noMic = false;
  KAR.noMicReason = '';
  if (!KAR_MON()) {
    if (!IS_ANDROID) {
      toast('这个窗口拿不到麦克风。用系统浏览器打开 ' + location.origin + ' 就能 K 歌', 'err');
      return;
    }
    KAR.noMic = true;    // 拿不到 getUserMedia（旧 WebView / 非安全来源）：听唱模式
    KAR.noMicReason = '窗口没有麦克风接口';
  }
  // 播放器让位：暂停并记下位置，退出 K 歌回到原位（不自动续播，避免惊喜）
  const a = audio();
  if (state.playing && a.src) {
    KAR.resume = { position: a.currentTime || 0 };
    a.pause();
  } else KAR.resume = null;
  KAR.item = item;
  KAR.phase = 'ready';
  KAR.chunks = [];
  KAR.lastLine = -1;
  KAR.saving = false;
  KAR.lines = [];
  KAR.sung = [];
  KAR.lyricPending = true;   // 层先开，歌词/元数据后台补（上游慢时不再卡住入口）
  KAR.pitchRows = [];
  KAR.analyzeText = '';
  KAR.gen = (KAR.gen || 0) + 1;
  const gen = KAR.gen;
  KAR.open = true;
  // 音准偏好（全局记忆）：上次用过的混响 / 耳返 / 变调接着用
  KAR.reverb = state.settings.karaoke_reverb || 'studio';
  KAR.echo = state.settings.karaoke_echo !== false;
  KAR.pitchSemi = Math.max(-6, Math.min(6, Number(state.settings.karaoke_pitch) || 0));
  // 原生直通：每场重置失败标记，设置键决定是否尝试（默认开）
  KAR.native.wanted = karNativeWanted();
  KAR.native.on = false;
  KAR.native.failed = false;
  KAR.native.muted = !KAR.echo;
  KAR.native.stats = null;
  KAR.native.reason = '';
  KAR.native.badNative = 0;
  KAR.native.badWeb = 0;
  KAR.native.lastPoll = 0;
  // 单采集实验（P11.5）：不申请 WebView 麦克风，只有原生一路采集。
  // 复用 noMic 降级（不录音/不音准/控件退场），reason 写明是实验不是故障。
  KAR.solo = karSoloCapture();
  if (KAR.solo) {
    KAR.noMic = true;
    KAR.noMicReason = '单采集实验模式（设置里开启）：WebView 不申请麦克风，只有原生耳返，无录音无音准';
  }
  KAR.pitchBuf = null;                         // 换歌必须重算变调
  $('#singLayer').hidden = false;
  $('#singLayer').classList.remove('is-review', 'counting');
  karNoMicUI();
  karPaintReady();
  karBindOnce();
  // 歌单/收藏条目只有展示字段：K 歌同样要回源补 minfo + time/sign。
  // 不阻塞开层；karaokeBegin / 旋律解析都会等这同一份准备结果。
  KAR.prep = karPrepare(item, gen);
  karRequestMic(gen);                    // 进层即申请麦克风：权限弹窗先走，调音台不缺项
  karpAnalyze(item, gen);                // 后台解析原唱旋律 / Key / 原伴判定，不等它
}

/** 后台补齐 K 歌原料：条目元数据 + 带时间轴歌词。失败不阻塞开唱。 */
async function karPrepare(item, gen) {
  let full = item;
  try { full = await ensureMinfo(item); } catch (e) { /* 原样继续 */ }
  if (!KAR.open || KAR.gen !== gen) return full;
  KAR.item = full;
  // 歌词：上游抖一下很常见，空回/报错再试一次（K 歌才有的额外请求，代价可接受）
  let raw = '';
  let trans = '';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const d = await rpc('getlyric', {
        platform: full.platform, id: full.id, time: full.time, sign: full.sign,
        name: full.name, artist: full.artist,
      });
      raw = (d && (d.lyric || d.lrc)) || (typeof d === 'string' ? d : '');
      trans = (d && (d.tlyric || d.tLyric || d.trans)) || '';
      if (raw) break;
    } catch (e) { /* 网络失败：下一轮再试 */ }
    if (attempt === 0 && KAR.open && KAR.gen === gen) {
      await new Promise((r) => setTimeout(r, 900));
    }
  }
  if (!KAR.open || KAR.gen !== gen) return full;
  KAR.lines = parseLrc(raw, trans);
  if (!KAR.open || KAR.gen !== gen) return full;
  KAR.lyricPending = false;
  KAR.sung = KAR.lines.map(() => false);
  const layer = $('#singLayer');
  if (layer) layer.classList.toggle('no-preview', !KAR.lines.length);
  if (KAR.phase === 'ready') {
    karPaintReady();                     // 说明文字从「正在取歌词」换成真实行数
  } else if (KAR.phase === 'sing' || KAR.phase === 'count') {
    // 歌词迟到（上游慢）：唱到一半也要补上，不留白屏
    const a2 = KAR.el;
    const pos = KAR.bufSrc ? Math.max(0, KAR.ctx.currentTime - KAR.bufT0)
      : (a2 ? (a2.currentTime || 0) : 0);
    karPaintLines(KAR.lines.length ? karLineAt(pos + LRC_OFF) : 0);
  }
  return full;
}

/** 进层就申请麦克风：WebView 的权限弹窗要等系统回话，放到开唱时才问会让
    调音台缺人声 / 音色 / 混响一大块。拿不到就转听唱模式，并留下具体原因。
    只保留一个在途请求：开唱按得早时会等它，避免同时开两路采集。 */
function karRequestMic(gen) {
  if (KAR.noMic || KAR.pendingStream) return Promise.resolve();
  if (KAR.micReq) return KAR.micReq;
  KAR.micReq = (async () => {
    const mon = KAR_MON();
    if (!mon) {
      KAR.noMic = true;
      KAR.noMicReason = '窗口没有麦克风接口';
      karNoMicUI();
      return;
    }
    try {
      const stream = await mon({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      });
      if (!KAR.open || KAR.gen !== gen) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      KAR.pendingStream = stream;
    } catch (e) {
      if (!KAR.open || KAR.gen !== gen) return;
      console.warn('[kar] 麦克风申请失败：', e);
      KAR.noMic = true;
      KAR.noMicReason = micFailReason(e);
      karNoMicUI();
      if (IS_ANDROID) {
        toast('麦克风没打开：' + KAR.noMicReason + ' · 已转听唱模式；在系统设置里允许 Elysium 使用麦克风后重进');
      }
    }
    if (KAR.phase === 'ready') karPaintReady();   // 拿到麦 / 失败：听唱提示刷新
  })().finally(() => { KAR.micReq = null; });
  return KAR.micReq;
}

/** 听唱模式显隐：拿不到麦克风时，麦相关控件与实时音准条整体退场（CSS .nomi） */
function karNoMicUI() {
  const layer = $('#singLayer');
  if (layer) layer.classList.toggle('nomi', !!KAR.noMic);
}

/** 原唱解析状态：既写屏也记在 KAR 上 —— ready 页因麦克风/歌词回包重绘时，
    不能把已经解析完的结果又退回「正在取原唱数据…」。 */
function karSetAnalyze(text) {
  KAR.analyzeText = text || '';
  const el = $('#kAnalyze');
  if (el) el.textContent = KAR.analyzeText;
}

function karPaintReady() {
  const it = KAR.item || {};
  $('#kTitle').textContent = it.name || '';
  $('#kArtist').textContent = it.artist || '本地伴奏';
  const bg = $('#kBg');
  if (it.cover) { bg.style.backgroundImage = `url("${String(it.cover).replace(/"/g, '')}")`; }
  else bg.style.backgroundImage = 'none';
  const sub = KAR.noMic
    ? '听唱模式 · 麦克风不可用：伴奏 / 歌词 / 变调 / 消原唱都在，不录音'
    : (KAR.lyricPending
      ? '正在取歌词… 伴奏已经可以开唱'
      : (KAR.lines.length
        ? `已就位 ${KAR.lines.length} 行歌词 · 建议戴耳机（避免伴奏串进麦克风）`
        : '这首歌没找到带时间轴的歌词 · 纯伴奏模式'));
  $('#kStage').innerHTML = `
    <div class="k-ready">
      <div class="k-ready-art" id="kReadyArt"><svg><use href="#i-mic-sing"/></svg></div>
      <div class="k-ready-t">${KAR.noMic ? '跟着一起唱' : '准备好开嗓'}</div>
      <div class="k-ready-s">${sub}</div>
      <div class="k-ready-notes">
        <div class="k-analyze" id="kAnalyze">${esc(KAR.analyzeText || '正在取原唱数据…')}</div>
        <div class="k-analyze" id="kPitchProg"></div>
      </div>
      <div class="k-hint">${KAR.noMic
        ? (KAR.solo
          ? esc(KAR.noMicReason)
          : `麦克风没打开：${esc(KAR.noMicReason || '权限没拿到')}。到系统设置里允许 Elysium 使用麦克风，再重新进入 K 歌`)
        : '全程录音只保存在本机，唱完由你决定保存或丢弃'}</div>
      ${KAR.noMic && IS_ANDROID && !KAR.solo
        ? '<button class="btn ghost sm" data-act="k-mic-settings">去系统设置允许麦克风</button>'
        : ''}
    </div>`;
  const art = $('#kReadyArt');
  if (art && it.cover) {
    art.style.backgroundImage = `url("${String(it.cover).replace(/"/g, '')}")`;
    art.classList.add('has-cover');
  }
  const kb = $('#kBegin');   // CTA 常驻坞传输行，随态显隐（karPaintCtl）
  if (kb) { kb.innerHTML = icon('mic') + (KAR.noMic ? '开始跟唱' : '开始演唱'); kb.hidden = false; }
  karPaintLines(0);          // 有词就预览「当前句」的样子；没词不留空壳（no-preview 退场）
  const sLayer = $('#singLayer');
  if (sLayer) sLayer.classList.toggle('no-preview', !KAR.lines.length);
  karPaintCtl(true);
}

/** 控制条只绑一次（oninput/onclick 赋值，重复 open 不叠加） */
function karBindOnce() {
  const acc = $('#kAccVol'), mic = $('#kMicVol'), voc = $('#kVocal');
  // 控件初值跟全局记忆对齐：上次用的混响 / 耳返 / 亮暗接着用
  const rv0 = $('#kReverb'), tn0 = $('#kTone'), ec0 = $('#kEcho');
  if (rv0) rv0.value = KAR.reverb;
  if (tn0) tn0.value = String(Number(state.settings.karaoke_voice_tone ?? 0));
  if (ec0) ec0.checked = KAR.echo;
  acc.oninput = () => {
    KAR.accVol = Number(acc.value) / 100;
    if (KAR.acc) KAR.acc.gain.setTargetAtTime(KAR.accVol, KAR.ctx.currentTime, 0.03);
  };
  mic.oninput = () => {
    KAR.micVol = Number(mic.value) / 100;
    if (KAR.micGain) KAR.micGain.gain.setTargetAtTime(KAR.micVol, KAR.ctx.currentTime, 0.03);
    karNativeUpdate({ gain: KAR.micVol });      // 原生耳返音量跟推子同步
  };
  voc.onchange = () => {
    KAR.vocalOff = voc.checked;
    karSetVocal(!KAR.vocalOff);
    // 手动选择永远赢过自动判定，而且这首歌记住：下次直接用
    const key = songKey(KAR.item || {});
    const prefs = state.settings.karaoke_vocal_pref || {};
    prefs[key] = KAR.vocalOff ? 'orig' : 'cancel';
    state.settings.karaoke_vocal_pref = prefs;
    postSettings({ karaoke_vocal_pref: prefs });
    karPaintAutoTag();
    toast(voc.checked ? '已切回原声（跟原唱一起唱）· 记住这首歌的选择'
      : '已减弱原声（中置消人声）· 记住这首歌的选择');
  };
  const rv = $('#kReverb');
  rv.onchange = () => {
    karpSetReverb(rv.value);
    toast('混响：' + (KAR_REVERB[rv.value] || {}).label);
  };
  const tn = $('#kTone');
  tn.oninput = () => {
    const db = Number(tn.value);
    state.settings.karaoke_voice_tone = db;
    if (KAR.toneFilter) KAR.toneFilter.gain.setTargetAtTime(db, KAR.ctx.currentTime, 0.03);
    karNativeUpdate({ toneDb: db });            // 原生耳返音色跟推子同步
    if (tn._deb) clearTimeout(tn._deb);
    tn._deb = setTimeout(() => postSettings({ karaoke_voice_tone: db }), 400);
  };
  const ec = $('#kEcho');
  ec.onchange = () => {
    KAR.echo = ec.checked;
    state.settings.karaoke_echo = KAR.echo;
    postSettings({ karaoke_echo: KAR.echo });
    if (KAR.native.on) {
      // 原生接管耳返：WebAudio 耳返始终静音，只切原生输出 mute
      karNativeUpdate({ muted: !KAR.echo });
      karNativeSetWebEcho(false);
    } else if (!KAR.echo) {
      karNativeSetWebEcho(false);
    } else {
      // 原生没在跑：耳返刚开 → 能起原生就起，起不来回 WebView 耳返
      let started = false;
      if (KAR.native.wanted !== false && !KAR.native.failed && karNativeBridge()
          && (KAR.phase === 'count' || KAR.phase === 'sing')) {
        started = karNativeStart();
      }
      if (!started) karNativeSetWebEcho(true);
    }
    toast(KAR.echo ? '耳返已开（外放时小心啸叫）' : '耳返已关');
  };
  /* 原生直通开关（仅 Android + 桥可用时显示）：默认开，关掉即回 WebView 耳返。
     唱到一半切换也即时生效；启动失败/抢麦由 karNativeFallback 自动回退。 */
  const nt = $('#kNative');
  if (nt) {
    nt.checked = KAR.native.wanted !== false;
    nt.onchange = () => {
      const want = !!nt.checked;
      KAR.native.wanted = want;
      state.settings.karaoke_native_mon = want;
      postSettings({ karaoke_native_mon: want });
      if (!want) {
        karNativeStop(true);           // 恢复 WebView 耳返（echo 开着才接回）
        KAR.native.failed = false;
        KAR.native.reason = '';
      } else if (KAR.phase === 'count' || KAR.phase === 'sing') {
        karNativeStart();              // 唱到一半打开：即时切原生
      }
      karNativePaint();
      toast(want ? '原生直通已开（有线耳机最佳）' : '已切回 WebView 耳返');
    };
  }
  /* 单采集实验开关（P11.5，仅 Android + 桥显示）：本就只在进层前生效——
     唱到一半切只会提示下场生效，避免半场拆采集把录音搞哑。 */
  const st0 = $('#kSolo');
  if (st0) {
    st0.checked = state.settings.karaoke_solo_capture === true;
    st0.onchange = () => {
      const want = !!st0.checked;
      state.settings.karaoke_solo_capture = want;
      postSettings({ karaoke_solo_capture: want });
      KAR.solo = want && karNativeWanted() && !!karNativeBridge();
      karNativePaint();
      toast(want
        ? '单采集实验已开：下一场 K 歌生效（无录音/无音准，仅原生耳返）'
        : '单采集实验已关：下一场 K 歌恢复录音');
    };
  }
  const pk = $('#kPitch');
  if (pk) {
    pk.value = String(KAR.pitchSemi);
    karPaintPitchTxt();
    pk.onchange = () => {
      if (KAR.phase !== 'ready') {             // 唱到一半换调会让伴奏跳变，禁
        pk.value = String(KAR.pitchSemi);
        toast('唱完这首再换调', 'err');
        return;
      }
      const v = Math.max(-6, Math.min(6, Number(pk.value) || 0));
      KAR.pitchSemi = v;
      postSettings({ karaoke_pitch: v });
      KAR.pitchBuf = null;                     // 旧产物作废
      const pr = $('#kPitchProg');
      if (v === 0) {
        KAR.decodedBuf = null;
        if (pr) pr.textContent = '';
        toast('已恢复原调');
        return;
      }
      if (karPitchTooLong()) {                 // Android 长歌内存闸（karpPitch 里还有硬闸兜底）
        pk.value = '0';
        KAR.pitchSemi = 0;
        postSettings({ karaoke_pitch: 0 });
        return;
      }
      if (KAR.decodedBuf) {
        karpPitch(v);
      } else if (KAR.worker) {
        if (pr) pr.textContent = '取到原唱音频后开始生成变调…';
        // karpAnalyze decode 完成会自动带起 karpPitch
      } else {
        if (pr) pr.textContent = '正在重新解码…';
        karpReDecode();                        // 分析已完才选变调：补一次全速解码
      }
    };
  }

  /* —— 调音台面板 / 模式行（控件 id 不变，交互对齐全民K歌） —— */
  karPaintMixer();
  /* 层是复用的：addEventListener 只装一次。重复进入 K 歌再叠加一遍会让
     「调音」点一下开一下关（两次 toggle 抵消）、变调一次跳两格。 */
  if (KAR.bound) return;
  KAR.bound = true;
  const mixer = $('#kMixer');
  if (mixer) {
    mixer.addEventListener('input', (e) => { if (e.target.classList.contains('k-fader')) karPaintFader(e.target); });
  }
  const mixerBtn = $('#kMixerBtn');
  if (mixerBtn) {
    mixerBtn.addEventListener('click', () => {
      const p = $('#kMixer');
      if (!p) return;
      const on = p.hidden;
      p.hidden = !on;
      mixerBtn.classList.toggle('on', on);
      mixerBtn.setAttribute('aria-expanded', String(on));
    });
  }
  const chips = $('#kReverbChips');
  if (chips) {
    chips.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-v]');
      if (!b) return;
      const rv = $('#kReverb');
      if (!rv || rv.value === b.dataset.v) return;
      rv.value = b.dataset.v;
      rv.dispatchEvent(new Event('change'));
      karPaintReverb();
    });
  }
  const segOn = $('#kVocalOn'), segOff = $('#kVocalOff');
  if (segOn) segOn.addEventListener('click', () => karSetVocalUI(false));   // 原唱 = 不消人声
  if (segOff) segOff.addEventListener('click', () => karSetVocalUI(true));  // 伴唱 = 消人声
  const dn = $('#kPitchDown'), up = $('#kPitchUp');
  if (dn) dn.addEventListener('click', () => karNudgePitch(-1));
  if (up) up.addEventListener('click', () => karNudgePitch(1));
}

/* —— 调音台 / 模式行的绘制与驱动 —— */
function karSetVocalUI(vocalOff) {           // true=伴唱(消人声) false=原唱；复用 kVocal 的全套判定
  const cb = $('#kVocal');
  if (!cb || cb.checked === vocalOff) return;
  cb.checked = vocalOff;
  cb.dispatchEvent(new Event('change'));
}
function karNudgePitch(d) {
  const pk = $('#kPitch');
  if (!pk || pk.disabled) return;
  const n = Math.max(-6, Math.min(6, (Number(pk.value) || 0) + d));
  if (Number(pk.value) === n) return;
  pk.value = String(n);
  pk.dispatchEvent(new Event('change'));     // 拒绝（非 ready）时 onchange 会回写，读数跟着回
  karPaintPitchTxt();
}
function karPaintPitchTxt() {
  const el = $('#kPitchTxt');
  if (!el) return;
  const v = Number(($('#kPitch') || {}).value || 0);
  el.textContent = v === 0 ? '原调' : (v > 0 ? '+' + v : '−' + Math.abs(v));
}
function karPaintReverb() {
  const rv = $('#kReverb'), box = $('#kReverbChips');
  if (!rv || !box) return;
  [...box.querySelectorAll('button[data-v]')].forEach((b) => b.classList.toggle('on', b.dataset.v === rv.value));
}
function karPaintSeg() {                     // 原唱/伴唱高亮跟随 KAR.vocalOff
  const on = $('#kVocalOn'), off = $('#kVocalOff');
  if (!on || !off) return;
  on.classList.toggle('on', !KAR.vocalOff);
  off.classList.toggle('on', !!KAR.vocalOff);
}
function karPaintFader(el) {                 // 推子填充 + 通道读数
  if (!el || !el.classList.contains('k-fader')) return;
  const p = Math.round(((Number(el.value) - Number(el.min)) / (Number(el.max) - Number(el.min))) * 100) || 0;
  el.style.background = `linear-gradient(90deg,var(--accent) ${p}%,var(--hover-2) ${p}%)`;
  const out = { kAccVol: 'kAccValTxt', kMicVol: 'kMicValTxt', kTone: 'kToneValTxt' }[el.id];
  const t = out && document.getElementById(out);
  if (!t) return;
  if (el.id === 'kTone') {
    const n = Number(el.value);
    t.textContent = n === 0 ? '适中' : (n > 0 ? '亮 +' + n : '厚 −' + Math.abs(n));
  } else {
    t.textContent = Math.round(Number(el.value)) + '%';
  }
}
function karPaintMixer() {                   // 打开层/换歌后全量刷新一次
  ['#kAccVol', '#kMicVol', '#kTone'].forEach((s) => karPaintFader($(s)));
  karPaintReverb();
  karPaintSeg();
  karPaintPitchTxt();
  karNativePaint();
}

function karSetVocal(cancelOn) {
  if (!KAR.ctx) return;
  const now = KAR.ctx.currentTime;
  try {
    KAR.cancel.gain.setTargetAtTime(cancelOn ? 1 : 0, now, 0.05);
    KAR.orig.gain.setTargetAtTime(cancelOn ? 0 : 1, now, 0.05);
  } catch (e) {
    KAR.cancel.gain.value = cancelOn ? 1 : 0;
    KAR.orig.gain.value = cancelOn ? 0 : 1;
  }
}

/* —— 消原唱效果探针（beta14）：sing 期每 4s 比 cancel(L−R) 与 orig(全混合) 的
   RMS——人声居中且消得动时比值 ≈ 0.1 以下；> 0.55 说明这首歌人声不在正中
   或近单声道，L−R 消不动（此时用户听到的「伴唱」里原唱大头都在）。如实
   提示一次并建议切原唱，不替用户改选择。场内只提示一次。 —— */
function karVocalProbe() {
  const P = KAR.vocalProbe;
  if (!P || KAR.phase !== 'sing' || KAR.vocalProbeDone || KAR.vocalOff !== true) return;
  const now = performance.now();
  if (!P.t0) { P.t0 = now; return; }             // 首次只记起点（歌头/淡入不算）
  if (now - P.t0 < 5000) return;
  if (now - P.last < 4000) return;
  P.last = now;
  try {
    P.c.getFloatTimeDomainData(P.bufs[0]);
    P.o.getFloatTimeDomainData(P.bufs[1]);
    let ec = 0, eo = 0;
    for (let i = 0; i < P.bufs[0].length; i++) {
      ec += P.bufs[0][i] * P.bufs[0][i];
      eo += P.bufs[1][i] * P.bufs[1][i];
    }
    ec = Math.sqrt(ec / P.bufs[0].length);
    eo = Math.sqrt(eo / P.bufs[1].length);
    if (eo < 0.01) return;                       // 静音段不判
    if (ec / Math.max(1e-6, eo) > 0.55) {
      KAR.vocalProbeDone = true;
      toast('这首歌的人声消不干净（人声不在正中/接近单声道），建议切「原唱」跟唱');
    }
  } catch (e) { /* analyser 不可用就静默 */ }
}

/** 混响预设：秒数 = 衰减长度，wet = 湿声占比。IR 全部程序生成
   （指数衰减白噪声 + 轻低通 + 8ms 预延迟），零外部资源。 */
const KAR_REVERB = {
  dry: { label: '干声', t: 0, wet: 0 },
  room: { label: '小房间', t: 0.4, wet: 0.3 },
  studio: { label: '录音棚', t: 1.2, wet: 0.25 },
  stage: { label: '演唱会', t: 2.4, wet: 0.28 },
  bath: { label: '澡堂', t: 3.5, wet: 0.34 },
};

function karpIR(ctx, seconds) {
  const rate = ctx.sampleRate;
  const n = Math.floor(rate * seconds);
  const buf = ctx.createBuffer(2, n, rate);
  const preDelay = Math.floor(rate * 0.008);
  for (let ch = 0; ch < 2; ch += 1) {
    const d = buf.getChannelData(ch);
    let lp = 0;
    for (let i = preDelay; i < n; i += 1) {
      const decay = Math.pow(1 - (i - preDelay) / (n - preDelay), 2.2);
      lp = lp * 0.62 + (Math.random() * 2 - 1) * 0.38;
      d[i] = lp * decay;
    }
  }
  return buf;
}

/** 切混响：wet 先压到 0 再换 IR 再拉回来，避免换 buffer 的咔哒声 */
function karpSetReverb(name, immediate) {
  if (!KAR.ctx || !KAR.convolver) return;
  const preset = KAR_REVERB[name] || KAR_REVERB.studio;
  const now = KAR.ctx.currentTime;
  const apply = () => {
    try {
      KAR.convolver.buffer = preset.t > 0 ? karpIR(KAR.ctx, preset.t) : null;
    } catch (e) { /* 换 IR 失败保持现状 */ }
    try {
      KAR.wet.gain.setTargetAtTime(preset.wet, KAR.ctx.currentTime, 0.05);
    } catch (e) { KAR.wet.gain.value = preset.wet; }
  };
  if (immediate) {
    apply();
  } else {
    try { KAR.wet.gain.setTargetAtTime(0, now, 0.02); } catch (e) { /* ignore */ }
    setTimeout(apply, 70);
  }
  KAR.reverb = name;
  state.settings.karaoke_reverb = name;
  postSettings({ karaoke_reverb: name });
}

/** 音高显示工具：midi → {name, cents}（cents 是相对该音名的偏差，-50~+50） */
function karpNoteCents(f0) {
  const midiFloat = 69 + 12 * Math.log2(f0 / 440);
  const midi = Math.round(midiFloat);
  return { midi, name: karpNote(midi), cents: Math.round((midiFloat - midi) * 100) };
}

/** 混音总线软限幅（P8 挂账收口）。伴奏 + 大声人声 + 混响在 bus 上求和，
    超 ±1 时 16bit WAV 编码会切平顶（验收实测 peak 触顶 1.0）。
    曲线：|x|≤0.7 严格线性（正常响度零染色）；之后按 (1−u)^k 幂式压向 0.97
    天花板，k=(1−knee)/(top−knee) 使膝点斜率恰为 1（与线性区 C¹ 连续）且
    y≤x 全程成立（只压不抬）。WaveShaper 零延迟、无 worklet 依赖，
    桌面 Chromium 与 Android WebView 同源支持。 */
function karLimCurve() {
  const N = 2048, KNEE = 0.7, TOP = 0.97;
  const K = (1 - KNEE) / (TOP - KNEE);
  const curve = new Float32Array(N);
  for (let i = 0; i < N; i += 1) {
    const x = (i / (N - 1)) * 2 - 1;
    const a = Math.abs(x);
    if (a <= KNEE) { curve[i] = x; continue; }
    const u = (a - KNEE) / (1 - KNEE);
    curve[i] = Math.sign(x) * (KNEE + (TOP - KNEE) * (1 - (1 - u) ** K));
  }
  return curve;
}

function karLimiter(ctx) {
  const ws = ctx.createWaveShaper();
  ws.curve = karLimCurve();
  /* 不开 2x 超采样：抗混叠 FIR 在陡沿上振铃会冲破天花板（实测实时链路 0.97
     过冲到 1.018，编码时又被 1.0 削一次）。曲线查表线性插值本身零过冲，
     输出严格 ≤0.97；膝区混叠只在过热段落出现，好过切平顶。 */
  ws.oversample = 'none';
  return ws;
}

/** 音频图 + 录音抽头（P9 重构）。全程 try 包死：K 歌失败不能把播放器拖下水。

    伴奏： src → split → L·(+0.5)/R·(−0.5) → cancel ┐
            └──────────────────────────→ orig ──────┴→ acc ─┬→ bus → busLim(录音限幅)
                                                              └→ mon(监听限幅) → monOut(原生时 −3dB) → destination
    人声： micSrc → micTap(电平/音高抽头) → hp80 → micGain → tone(亮暗) → micBus ─┬→ bus
                                    convolver → wet ────────────────────────────┘
                                                          micBus → echoGate → mon
    监听拆开的含义：耳返开关只控制「自己的声音回不给耳朵」，伴奏监听永远在；
    录音 bus 不受耳返影响 —— 存下来的作品永远带人声与混响。
    限幅两道：busLim 守录音（求和超 1 不再切平顶），mon 守监听（伴奏+耳返
    求和同理，顺带护耳）。原生直通时人声在 OS 混音器里，不经过 mon，
    monOut 给伴奏让出 −3dB headroom。 */
function karBuild(stream) {
  try {
    const CE = window.AudioContext || window.webkitAudioContext;
    if (!CE) return false;
    const ctx = new CE();
    const el = document.createElement('audio');
    el.id = 'kAudio';
    el.preload = 'auto';
    el.setAttribute('playsinline', '');
    document.body.appendChild(el);
    let src;
    if (KAR.pitchBuf) {
      /* P10 变调路径：WSOLA 产物直接进图。音高与时长已烙进 buffer，
         元素留着壳（统一清理 / U10 断言）但不给 src，不发起流请求。 */
      el.preload = 'none';
      const bs = ctx.createBufferSource();
      bs.buffer = KAR.pitchBuf.buffer;
      bs.onended = () => { if (KAR.phase === 'sing') karStop(); };
      src = bs;
      KAR.bufSrc = bs;
    } else {
      el.src = mediaSrc(KAR.item, playCandidates(KAR.item)[0]);
      src = ctx.createMediaElementSource(el);
    }
    const split = ctx.createChannelSplitter(2);
    const l = ctx.createGain(); l.gain.value = 0.5;
    const r = ctx.createGain(); r.gain.value = -0.5;
    const cancel = ctx.createGain(); cancel.gain.value = 1;
    const orig = ctx.createGain(); orig.gain.value = 0;
    const acc = ctx.createGain(); acc.gain.value = KAR.accVol;
    src.connect(split);
    split.connect(l, 0); split.connect(r, 1);
    l.connect(cancel); r.connect(cancel);
    src.connect(orig);
    cancel.connect(acc); orig.connect(acc);

    const bus = ctx.createGain(); bus.gain.value = 1;
    acc.connect(bus);
    const mon = karLimiter(ctx);    // 监听求和限幅：伴奏 + 耳返都汇进它再出 destination
    const monOut = ctx.createGain(); monOut.gain.value = 1;   // 原生直通时 −3dB headroom
    acc.connect(mon); mon.connect(monOut); monOut.connect(ctx.destination);   // 监听：伴奏永远在；自己的声音只走耳返（echoGate）

    Object.assign(KAR, { ctx, el, cancel, orig, acc, monOut,
      micGain: null, wet: null, convolver: null, echoGate: null, toneFilter: null,
      micLevel: 0, micStream: stream,
      pitchAcc: null, pitchRows: [] });

    if (stream) {
      const micSrc = ctx.createMediaStreamSource(stream);
      // 分析抽头：录音电平 + 实时音高都从这里出（音高与音量无关，取在 gain 之前）。
      // 听唱模式（无 stream）整段跳过：micLevel 保持 0，跟唱判定/音准上屏自行降级。
      const micTap = ctx.createScriptProcessor(1024, 1, 1);
      const micSink = ctx.createGain(); micSink.gain.value = 0;
      micSrc.connect(micTap); micTap.connect(micSink); micSink.connect(ctx.destination);
      KAR.ringBuf = new Float32Array(4096);
      KAR.ringN = 0;
      KAR.userHist = [];
      /* 实时 ACF 的分析通路抽稀到 ~16k（karpDecimate）：基频只看 80~800Hz，
         48k 全带宽跑 ACF 在主线程是几十 M MAC/s，抽稀后低一个量级 */
      KAR.micDec = Math.max(1, Math.round(KAR.ctx.sampleRate / 16000));
      KAR.micDecBuf = new Float32Array(Math.floor(4096 / KAR.micDec));
      micTap.onaudioprocess = (e) => {
        /* 关闭层时 ringBuf 先被清 null、ctx.close() 还没走完：音频线程可能再进一次回调，
           不挡就 Uncaught TypeError（verify_karaoke U11 偶发复现过） */
        if (!KAR.ringBuf) return;
        const d = e.inputBuffer.getChannelData(0);
        let s = 0;
        for (let i = 0; i < d.length; i += 1) s += d[i] * d[i];
        const rms = Math.sqrt(s / d.length);
        KAR.micLevel = Math.max(rms, (KAR.micLevel || 0) * 0.82);
        // 攒满 4096 帧（85ms）跑一次实时 ACF：12Hz 刷新，跟唱足够
        const need = 4096 - KAR.ringN;
        const take = Math.min(need, d.length);
        KAR.ringBuf.set(d.subarray(0, take), KAR.ringN);
        KAR.ringN += take;
        if (KAR.ringN >= 4096) {
          const rmsBig = Math.sqrt(s / Math.max(1, d.length));
          let um = null;
          if (rmsBig > 0.012) {
            const dn = karpDecimate(KAR.ringBuf, KAR.micDec, KAR.micDecBuf);
            const p = karpACF(KAR.micDecBuf.subarray(0, dn),
              Math.round(KAR.ctx.sampleRate / KAR.micDec));
            if (p) um = karpMidi(p.f0);
          }
          KAR.userHist.push(um);
          if (KAR.userHist.length > 3) KAR.userHist.shift();
          const ms = KAR.userHist.filter((x) => x !== null).sort((a, b) => a - b);
          KAR.userMidi = ms.length ? ms[ms.length >> 1] : null;   // 3 帧中值去抖
          KAR.ringN = 0;
        }
      };

      // 人声链路：低切 → 音量 → 亮暗 → 混响
      const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 80;
      const micGain = ctx.createGain(); micGain.gain.value = KAR.micVol;
      const tone = ctx.createBiquadFilter(); tone.type = 'peaking';
      tone.frequency.value = 2500; tone.Q.value = 0.9;
      tone.gain.value = Number(state.settings.karaoke_voice_tone ?? 0);
      const micBus = ctx.createGain(); micBus.gain.value = 1;
      micSrc.connect(hp); hp.connect(micGain); micGain.connect(tone); tone.connect(micBus);

      const convolver = ctx.createConvolver();
      const wet = ctx.createGain();
      micBus.connect(convolver); convolver.connect(wet); wet.connect(bus);
      micBus.connect(bus);                                  // 干路永远在
      const echoGate = ctx.createGain(); echoGate.gain.value = KAR.echo ? 1 : 0;
      micBus.connect(echoGate); echoGate.connect(mon);   // 耳返（进监听限幅汇出）

      /* 消原唱效果探针（beta14）：cancel/orig 后各挂一个不外放的 analyser，
         karLoop 里节流比对能量——消不动的歌如实提示，见 karVocalProbe。 */
      const anaC = ctx.createAnalyser(); anaC.fftSize = 1024;
      const anaO = ctx.createAnalyser(); anaO.fftSize = 1024;
      cancel.connect(anaC); orig.connect(anaO);
      KAR.vocalProbe = { c: anaC, o: anaO,
        bufs: [new Float32Array(anaC.fftSize), new Float32Array(anaO.fftSize)],
        t0: 0, last: 0 };
      KAR.vocalProbeDone = false;

      const rec = ctx.createScriptProcessor(4096, 2, 2);
      const sink = ctx.createGain(); sink.gain.value = 0;    // SP 必须连到 destination 才会跑
      const busLim = karLimiter(ctx);          // 录音总线限幅：伴奏+干+湿求和超 1 不切平顶
      bus.connect(busLim); busLim.connect(rec); rec.connect(sink); sink.connect(ctx.destination);

      rec.onaudioprocess = (e) => {
        if (KAR.phase !== 'sing') return;      // 倒数 / 回顾不进录音
        KAR.chunks.push([new Float32Array(e.inputBuffer.getChannelData(0)),
                         new Float32Array(e.inputBuffer.getChannelData(1))]);
      };

      Object.assign(KAR, { micGain, wet, convolver, echoGate, toneFilter: tone });
    }

    karpSetReverb(KAR.reverb, true);
    el.addEventListener('ended', () => { if (KAR.phase === 'sing') karStop(); });
    return true;
  } catch (e) {
    return false;
  }
}

async function karaokeBegin() {
  if (!KAR.open || KAR.phase === 'sing' || KAR.phase === 'count') return;
  if (KAR.beginBusy) return;             // 准备/权限对话框期间重复点：只走一次
  KAR.beginBusy = true;
  try {
    if (KAR.prep) {                      // 条目元数据没回来就开唱会缺伴奏：等它（通常在毫秒级）
      try { await KAR.prep; } catch (e) { /* 下面按可用性报错 */ }
    }
    if (!KAR.open || KAR.phase === 'sing' || KAR.phase === 'count') return;
    const cands = playCandidates(KAR.item || {});
    if (!cands.length) {
      toast('这首歌没有可用音质，取不到伴奏 · 换一首再试', 'err');
      return;
    }
    let stream = KAR.pendingStream;
    KAR.pendingStream = null;
    if (!stream && !KAR.noMic && KAR.micReq) {
      // 进层时那次申请还在弹窗：等它，别同时再开一路采集
      try { await KAR.micReq; } catch (e) { /* ignore */ }
      stream = KAR.pendingStream;
      KAR.pendingStream = null;
    }
    if (!stream && !KAR.noMic) {
      try {
        stream = await KAR_MON()({
          audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
        });
      } catch (e) {
        console.warn('[kar] 麦克风申请失败：', e);
        if (!IS_ANDROID) {
          toast('拿不到麦克风：' + micFailReason(e), 'err');
          return;
        }
        KAR.noMic = true;               // 权限被拒 / 无设备：不白来一趟，转听唱模式
        KAR.noMicReason = micFailReason(e);
        karNoMicUI();
        toast('麦克风没打开：' + KAR.noMicReason + '，已转为听唱模式（伴奏 + 歌词 + 变调，不录音）');
      }
    }
    if (!karBuild(stream)) {
      toast('K 歌音频初始化失败', 'err');
      if (stream) stream.getTracks().forEach((t) => t.stop());
      return;
    }
    karSetVocal(!KAR.vocalOff);
    karNativeStart();       // 成功则静音 WebAudio 耳返，改走原生干声直通；失败保留原链路
    KAR.phase = 'count';
    const cap = $('#kClockCap');
    if (cap) cap.textContent = '准备中';
    $('#singLayer').classList.add('counting');
    $('#kStage').innerHTML = '<div class="k-count-wrap"><div class="k-count pop" id="kCount">3</div>'
      + '<div class="k-count-hint">准备好，马上开始</div></div>';
    karPaintCtl(false);
    try { await KAR.ctx.resume(); } catch (e) { /* ignore */ }
    for (const n of [3, 2, 1]) {
      const c = $('#kCount');
      if (!c) { KAR.phase = 'ready'; return; }   // 期间关了层
      c.textContent = n;
      c.classList.remove('pop'); void c.offsetWidth; c.classList.add('pop');
      karNativePoll();                            // 倒数期间也盯着引擎/抢麦，别等开唱
      await new Promise((res) => setTimeout(res, 700));
    }
    karGo();
  } finally {
    KAR.beginBusy = false;
  }
}

function karGo() {
  if (!KAR.open || !KAR.el) return;
  KAR.phase = 'sing';
  KAR.t0 = Date.now();
  KAR.chunks = [];
  // 清掉倒数：旧版把「1」留在舞台整首歌，还占着 flex 把歌词压到底部
  const stage = $('#kStage');
  if (stage) stage.innerHTML = '';
  $('#singLayer').classList.remove('counting');
  const cap = $('#kClockCap');
  if (cap) cap.textContent = '演唱中';
  if (KAR.bufSrc) {
    KAR.bufT0 = KAR.ctx.currentTime;
    KAR.bufSrc.start();                        // BufferSource 无自动播放策略问题
  } else {
    const p = KAR.el.play();
    if (p && p.catch) p.catch(() => { toast('伴奏没能播出来', 'err'); });
  }
  karPaintCtl(false, true);
  cancelAnimationFrame(KAR.raf);
  KAR.raf = requestAnimationFrame(karLoop);
}

function karLoop() {
  if (!KAR.open) return;
  KAR.raf = requestAnimationFrame(karLoop);
  if (KAR.phase !== 'sing' || !KAR.el) return;
  karNativePoll();        // 1s 节流；双采集抢麦/引擎退出在这里回退
  karVocalProbe();        // 4s 节流；伴唱消不动时如实提示（beta14）
  // 变调路径没有元素时钟：用 AudioContext 时钟减起点（WSOLA 输出与原曲等长同轴）
  const pos = KAR.bufSrc
    ? Math.max(0, KAR.ctx.currentTime - KAR.bufT0)
    : (KAR.el.currentTime || 0);
  const dur = KAR.bufSrc ? KAR.bufSrc.buffer.duration
    : ((isFinite(KAR.el.duration) && KAR.el.duration) || KAR.item.duration || 0);
  $('#kRecTime').textContent = fmtTime(pos) + (dur ? ' / ' + fmtTime(dur) : '');
  if (dur) $('#kProgFill').style.width = Math.min(100, (pos / dur) * 100).toFixed(2) + '%';

  // 电平条（麦克风）：与录音同构的 SP 抽头读到的 RMS
  const rms = KAR.micLevel || 0;
  const lvl = $('#kMicLvl');
  if (lvl) lvl.style.width = Math.min(100, rms * 220).toFixed(1) + '%';

  // 行进 + 跟唱判定 + 音准（P9）
  const t = pos + LRC_OFF;
  // 无歌词但有旋律参考时用 4s 伪行切分 —— 音准分不该因为没歌词就缺席
  const idx = KAR.lines.length ? karLineAt(t)
    : (KAR.melody && KAR.melody.length ? Math.floor(t / 4) : -1);
  if (idx !== KAR.lastLine) {
    karCloseLine();                        // 上一行的音准落账
    KAR.lastLine = idx;
    karPaintLines(idx);
    KAR.pitchAcc = { sum: 0, n: 0 };
  }
  if (idx >= 0 && rms > KAR_SING_THR) KAR.sung[idx] = true;
  karPaintPitch(t, idx);
  karPaintNowProgress(t, idx);
}

/** 当前句的跟唱进度（0~1）：按本句到下一句起点线性推进，写进 CSS 变量 --kp。
   进度变化不足 1.2% 时跳过，避免每帧重算文字渐变。 */
function karPaintNowProgress(t, idx) {
  const el = $('#kNowLine');
  if (!el || idx < 0 || !KAR.lines[idx]) return;
  const a = KAR.lines[idx].t || 0;
  const b = KAR.lines[idx + 1] ? KAR.lines[idx + 1].t : a + 4;
  const p = Math.max(0, Math.min(1, (t - a) / Math.max(0.4, b - a)));
  if (Math.abs(p - (KAR.nowP || 0)) < 0.012 && p < 1) return;
  KAR.nowP = p;
  el.style.setProperty('--kp', p.toFixed(3));
}

/** 音准上屏：大字音名 + 音分偏差 + 音阶刻度条。
   有参考音（原唱旋律）就是「跟唱模式」；没有就自由唱，只显示自己唱到哪。 */
function karPaintPitch(t, idx) {
  const um = KAR.userMidi;
  const ref = karRefMidiAt(t, idx);
  const noteEl = $('#kpNote'), centsEl = $('#kpCents'),
    needle = $('#kpNeedle'), target = $('#kpTarget');
  if (!noteEl) return;
  if (!um) {
    noteEl.textContent = '—';
    noteEl.classList.remove('ok', 'near', 'off');
    if (centsEl) centsEl.textContent = ref ? '等你开口' : '自由唱';
    if (needle) needle.style.left = '-10%';
    if (target) {
      // 还没开口也先把「该唱到的音」立在中轴：空轨道只剩一根线，看不出这句往哪唱
      target.hidden = ref === null;
      target.style.left = '50%';
    }
    if (ref !== null) karPaintScale(ref);
    return;
  }
  const cent = ref ? Math.round((um - ref) * 100) : null;
  noteEl.textContent = karpNote(um);
  noteEl.classList.toggle('ok', cent !== null && Math.abs(cent) <= KAR_CENTS_OK);
  noteEl.classList.toggle('near', cent !== null && Math.abs(cent) > KAR_CENTS_OK
    && Math.abs(cent) <= 100);
  noteEl.classList.toggle('off', cent === null || Math.abs(cent) > 100);
  if (centsEl) {
    centsEl.textContent = cent === null ? '自由唱'
      : `${cent > 0 ? '+' : ''}${cent}¢ ${cent > 25 ? '偏高' : cent < -25 ? '偏低' : '准'}`;
  }
  // 刻度条：以参考音为中心的 ±7 半音窗（无参考就跟着自己）
  const center = ref !== null ? ref : um;
  karPaintScale(center);
  const pos = ((um - (center - 7)) / 14) * 100;
  if (needle) needle.style.left = Math.max(0, Math.min(100, pos)).toFixed(1) + '%';
  if (target) {
    const tp = ref !== null ? 50 : -10;
    target.style.left = tp + '%';
    target.hidden = ref === null;
  }
  // 行内累计（行结束 karCloseLine 落账）
  if (cent !== null && KAR.pitchAcc) {
    KAR.pitchAcc.sum += Math.abs(cent);
    KAR.pitchAcc.n += 1;
  }
}

let karScaleCenter = null;
/** 14 格音阶刻度：C D E F G A B 全音名 + 黑键短格，中心变化才重画 */
function karPaintScale(center) {
  if (center === karScaleCenter) return;
  karScaleCenter = center;
  const ticks = $('#kpTicks');
  if (!ticks) return;
  let html = '';
  for (let i = -7; i <= 7; i += 1) {
    const m = center + i;
    const pc = ((m % 12) + 12) % 12;
    const black = KAR_NOTE_NAMES[pc].includes('#');
    // 刻度只画线，不再塞字母：26px 高的轨里字母会挤在一起，两端还会被圆角裁掉
    html += `<span class="kp-tick${black ? ' blk' : ''}${i === 0 ? ' c0' : ''}"
      style="left:${((i + 7) / 14) * 100}%" aria-hidden="true"></span>`;
  }
  ticks.innerHTML = html;
}

/** 一行唱完落账：行内音分均值 ≤50¢ 记「准」 */
function karCloseLine() {
  const acc = KAR.pitchAcc;
  const i = KAR.lastLine;
  if (!acc || i < 0 || !acc.n) return;
  const avg = acc.sum / acc.n;
  KAR.pitchRows[i] = { ok: avg <= KAR_CENTS_OK, avg: Math.round(avg) };
}

function karPaintLines(idx) {
  const box = $('#kLines');
  if (!box) return;
  const ls = KAR.lines;
  if (!ls.length) { box.innerHTML = '<div class="k-nolrc">纯伴奏模式 · 尽情唱</div>'; return; }
  // 当前句包一层 span：跟唱进度要在「文字本身」上做渐变，整行背景会被拉成通栏
  const row = (l, cls, now) => {
    const txt = esc((l && l.text) || '') || '&nbsp;';
    return `<div class="k-line ${cls}">`
      + (now ? `<span class="k-line-txt" id="kNowLine">${txt}</span>` : txt)
      + ((l && l.trans) ? `<span class="k-trans">${esc(l.trans)}</span>` : '') + '</div>';
  };
  // 七句一屏（三句已唱 / 当前 / 三句将唱）：歌词铺满主区，不再只缩在中间一条
  const near = (i, cls) => (ls[i] ? row(ls[i], cls) : '');
  box.innerHTML = near(idx - 3, 'far') + near(idx - 2, 'far') + near(idx - 1, 'dim')
    + (ls[idx] ? row(ls[idx], 'now', true)
      : '<div class="k-line now"><span class="k-line-txt" id="kNowLine">&nbsp;</span></div>')
    + near(idx + 1, 'dim') + near(idx + 2, 'far') + near(idx + 3, 'far');
  KAR.nowP = -1;                       // 换行后进度从 0 重新推
}

function karStop() {
  if (KAR.phase !== 'sing') return;
  KAR.phase = 'review';
  $('#singLayer').classList.remove('counting');
  $('#singLayer').classList.add('is-review');
  if (KAR.bufSrc) {
    try { KAR.bufSrc.stop(); } catch (e) { /* 已结束 */ }
  } else {
    try { KAR.el.pause(); } catch (e) { /* ignore */ }
  }
  karNativeStop(false);      // 回顾页不再监听；结算/录音已在上面的 bus 里完成
  karCloseLine();
  const sung = KAR.sung.filter(Boolean).length;
  const total = KAR.lines.filter((l, i, a) => !i || a[i].t - a[i - 1].t > 0.5).length || KAR.lines.length;
  // 音准结算（P9）：只统计「有参考旋律且真唱了」的行，参考缺失的行不冤枉人
  const rows = KAR.pitchRows.filter(Boolean);
  KAR.pitchHit = rows.filter((r) => r.ok).length;
  KAR.pitchTotal = rows.length;
  KAR.pitchAvg = rows.length
    ? Math.round(rows.reduce((s, r) => s + r.avg, 0) / rows.length) : null;
  const secs = Math.round((Date.now() - KAR.t0) / 1000);
  KAR.duration = secs;                 // 保存时用录制时长，不含回顾页停留
  KAR.blob = KAR.noMic ? null : karWav(KAR.chunks, KAR.ctx ? KAR.ctx.sampleRate : 48000);
  KAR.chunks = [];
  const pitchHtml = KAR.pitchTotal
    ? `<div class="k-pitch-score">音准 <b>${KAR.pitchHit}</b> / ${KAR.pitchTotal} 行
        <span class="mono">· 均差 ${KAR.pitchAvg}¢</span></div>`
    : '';
  const scoreTxt = KAR.noMic ? '听唱完成'
    : (KAR.lines.length ? `跟唱 <b>${sung}</b> / ${total} 行` : '录音完成');
  const sizeTxt = KAR.blob
    ? `时长 ${fmtTime(secs)} · ${Math.round((KAR.blob.size || 0) / 1048576 * 10) / 10} MB · 只存在本机`
    : `时长 ${fmtTime(secs)} · 听唱模式不产生录音`;
  const saveBtn = KAR.blob
    ? `<button class="btn primary" data-act="k-save">${icon('check')}保存作品</button>` : '';
  $('#kStage').innerHTML = `
    <div class="k-review">
      <div class="k-score">${scoreTxt}</div>
      ${pitchHtml}
      <div class="k-ready-s">${sizeTxt}</div>
      <div class="k-review-acts">
        ${saveBtn}
        <button class="btn ghost" data-act="k-discard">${icon('trash')}丢弃</button>
      </div>
    </div>`;
  karPaintCtl(false);
}

/** 两声道交错 → 16bit PCM WAV（44 字节头） */
function karWav(chunks, rate) {
  const frames = chunks.reduce((n, c) => n + c[0].length, 0);
  if (!frames) return null;
  const buf = new ArrayBuffer(44 + frames * 4);
  const v = new DataView(buf);
  const ws = (o, s) => { for (let i = 0; i < s.length; i += 1) v.setUint8(o + i, s.charCodeAt(i)); };
  ws(0, 'RIFF'); v.setUint32(4, 36 + frames * 4, true); ws(8, 'WAVE'); ws(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 2, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 4, true);
  v.setUint16(32, 4, true); v.setUint16(34, 16, true);
  ws(36, 'data'); v.setUint32(40, frames * 4, true);
  let o = 44;
  for (const c of chunks) {
    const n = Math.min(c[0].length, c[1].length);
    for (let i = 0; i < n; i += 1) {
      const Lv = Math.max(-1, Math.min(1, c[0][i]));
      const Rv = Math.max(-1, Math.min(1, c[1][i]));
      v.setInt16(o, Lv < 0 ? Lv * 32768 : Lv * 32767, true); o += 2;
      v.setInt16(o, Rv < 0 ? Rv * 32768 : Rv * 32767, true); o += 2;
    }
  }
  return new Blob([buf], { type: 'audio/wav' });
}

async function karSave() {
  if (KAR.saving || !KAR.blob) return;
  KAR.saving = true;
  const it = KAR.item || {};
  const q = new URLSearchParams({
    name: it.name || '未命名作品', artist: it.artist || '',
    platform: it.platform || '', sid: String(it.id || ''),
    cover: it.cover || '', duration: String(KAR.duration || 0),
  });
  // 音准结算随作品存档（P9）：后端 work_meta 透传 pitch_avg / pitch_hit
  if (KAR.pitchTotal) {
    q.set('pitch_avg', String(KAR.pitchAvg || 0));
    q.set('pitch_hit', String(KAR.pitchHit || 0));
  }
  // 录音是二进制：post() 固定 JSON.stringify，会把 Blob 变成 "{}"，
  // 后端按 Content-Length 只读到 2 字节就拒了。这里发 raw octet-stream。
  try {
    const r = await fetch('/api/works/upload?' + q.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: KAR.blob,
    });
    const d = await r.json().catch(() => ({}));
    if (d && d.ok && d.data) {
      state.works = [d.data].concat(state.works || []);
      state.worksLoaded = true;
      renderSide();
      toast('作品已保存，去「我的作品」听听');
      karClose();
    } else {
      toast((d && d.error) || '保存失败', 'err');
      KAR.saving = false;
    }
  } catch (e) {
    toast('保存失败：' + (e.message || e), 'err');
    KAR.saving = false;
  }
}

function karClose() {
  karNativeStop(false);                  // 先停原生（回顾页已停一次也幂等）
  cancelAnimationFrame(KAR.raf);
  KAR.gen = (KAR.gen || 0) + 1;          // 让所有在途的歌词 / 解析回调过期
  if (KAR.abCtl) { try { KAR.abCtl.abort(); } catch (e) { /* ignore */ } KAR.abCtl = null; }
  if (KAR.worker) { KAR.worker.terminate(); KAR.worker = null; }
  if (KAR.pitchWorker) { KAR.pitchWorker.terminate(); KAR.pitchWorker = null; }
  KAR.pitchBusy = false;
  if (KAR.micStream) KAR.micStream.getTracks().forEach((t) => t.stop());
  if (KAR.pendingStream) {
    KAR.pendingStream.getTracks().forEach((t) => t.stop());
    KAR.pendingStream = null;
  }
  KAR.micReq = null;
  if (KAR.el) {
    try { KAR.el.pause(); KAR.el.removeAttribute('src'); KAR.el.load(); } catch (e) { /* ignore */ }
    KAR.el.remove();
  }
  if (KAR.ctx) { try { KAR.ctx.close(); } catch (e) { /* ignore */ } }
  if (KAR.pitchCtx) { try { KAR.pitchCtx.close(); } catch (e) { /* ignore */ } }
  Object.assign(KAR, { open: false, phase: '', ctx: null, el: null, cancel: null,
    orig: null, acc: null, monOut: null, micGain: null, wet: null, micLevel: 0,
    micStream: null, chunks: [], blob: null, duration: 0, lastLine: -1,
    convolver: null, echoGate: null, toneFilter: null,
    melody: null, keyInfo: null, melodyRange: null, autoVocal: null, userMidi: null,
    ringBuf: null, ringN: 0, userHist: [], pitchAcc: null, pitchRows: [],
    pitchHit: 0, pitchTotal: 0, pitchAvg: null, noMic: false, noMicReason: '',
    decodedBuf: null, pitchBuf: null, bufSrc: null, pitchCtx: null,
    srcAB: null,
    prep: null, beginBusy: false, lyricPending: false, analyzeText: '',
    micRetry: false });
  karScaleCenter = null;
  karNoMicUI();
  $('#singLayer').classList.remove('is-review', 'counting');
  $('#singLayer').hidden = true;
  // 还位：播放器回到进入前的位置（保持暂停，用户自己决定续不续）
  if (KAR.resume) {
    const a = audio();
    if (a.src) {
      try { a.currentTime = KAR.resume.position; } catch (e) { /* ignore */ }
    }
    KAR.resume = null;
  }
  $('#playBtn').innerHTML = icon('play');
}

/** 控制条的显隐与按钮文案（ready/count/sing/review 各态不同） */
function karPaintCtl(ready, singing) {
  const layer = $('#singLayer');
  if (layer) layer.classList.toggle('sing', !!singing);
  if (layer) layer.classList.toggle('is-ready', !!ready && !singing);
  const begin = $('#kBegin');
  if (begin) begin.hidden = !ready;
  const fin = $('#kFinish');
  if (fin) fin.hidden = !singing;
  const back = $('#kBack');
  if (back) back.hidden = !!singing;
  const pk = $('#kPitch');
  if (pk) pk.disabled = !!singing;             // 变调只在 ready 态可选
  $$('.k-pitch-btn').forEach((b) => { b.disabled = !!singing; });
}

/* ------------------------------------------------------------------ K 歌音准引擎（P9）
   对标全民K歌的三件事，全部不引外部模型、不上传任何音频：

   1. 原唱解析（后台 Worker）：伴奏 fetch → decode → 重采样 8kHz 单声道 →
      只在歌词行时间窗内跑 ACF 自相关取 f0 → 中值滤波去野点 → 旋律线；
      melody 的音级直方图过 Krumhansl-Schmuckler 相关 → 「C 大调 / a 小调」+ 音域。
   2. 自动原伴：同一份数据比 mid(两侧同相) 与 side(L−R) 在人声频段的能量，
      side 占比够大说明中置确实有人声可消；近单声道直接判「保留原唱」。
   3. 实时音准：麦克风抽头攒 4096 帧（85ms）跑同一套 ACF，得到当前音高，
      与当前歌词行的参考旋律中位数比对，CDEFGAB 音名 + 音分偏差上屏。

   边界（如实写进 UI）：旋律是「自动提取的参考线」，伴奏强的段落置信度低就
   不给参考（显示 ——），绝不硬判；不做 AI 人声分离、不做逐字音高曲线。 */
const KAR_NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const KAR_F0_MIN = 80;      // 男低音下限
const KAR_F0_MAX = 800;     // 女高音上限（再高基本是泛音，防倍频误拾）
const KAR_CONF_MIN = 0.5;   // ACF 峰显著度门限：低于它判「这帧没有可信音高」
const KAR_CENTS_OK = 50;    // ±50 音分内算「准」（半音的四分之一）

const karpMidi = (f0) => Math.round(69 + 12 * Math.log2(f0 / 440));
const karpNote = (midi) => KAR_NOTE_NAMES[((midi % 12) + 12) % 12] + (Math.floor(midi / 12) - 1);

/** 实时分析通路抽稀：5 抽头三角窗（box-3 级联 = [1,2,3,2,1]/9）抗混叠 + 每 dec 取 1。
    48k→16k 时 8k 处 −7dB、12k 处 −19dB、16k（Fs/3）为零点；f0 只看 80~800Hz，
    残余高频混叠进 ACF 只是噪声，conf 门自己会拦。~9 add/输出样本，主线程无感。
    返回写入 out 的样本数。 */
function karpDecimate(x, dec, out) {
  const n = Math.min(out.length, ((x.length - 4) / dec) | 0);
  for (let o = 0; o < n; o += 1) {
    const j = o * dec + 2;
    out[o] = (x[j - 2] + 2 * x[j - 1] + 3 * x[j] + 2 * x[j + 1] + x[j + 2]) / 9;
  }
  return n;
}

/** 归一化自相关取 f0：返回 {f0, conf} 或 null。
   峰选择两定律（都拿真实信号验证过）：
   1. 只认「局部极大」里第一个 ≥0.85×全局峰的 —— 纯音 4096 窗的 ACF 峰宽达
      ±4 lag，直接扫「第一个超阈值的样本点」会踩在左坡上，频率系统性偏高
      近半音（验收里 440Hz 稳定检出 466Hz 就是它）；
   2. 不取全局最高峰 —— 周期整数倍 lag 的相关性同样高，会锁死倍频。 */
function karpACF(frame, rate, e0) {
  const n = frame.length;
  const lagMin = Math.max(2, Math.floor(rate / KAR_F0_MAX));
  const lagMax = Math.min((n >> 1) | 0, Math.ceil(rate / KAR_F0_MIN));
  if (lagMax <= lagMin) return null;
  /* 能量走前缀和：ea = P[n-lag]、eb = P[n]-P[lag]，内层只剩 s += a*b。
     原 3 MAC/样本 × 541 lag × 12Hz 在主线程是 ~72M MAC/s，这里砍掉 2/3。 */
  const P = new Float64Array(n + 1);
  for (let i = 0; i < n; i += 1) P[i + 1] = P[i] + frame[i] * frame[i];
  const en = P[n];
  const peaks = [];
  let gmax = 0;
  for (let lag = lagMin; lag <= lagMax; lag += 1) {
    let s = 0;
    for (let i = 0; i + lag < n; i += 1) s += frame[i] * frame[i + lag];
    const r = s / Math.sqrt((en - P[lag]) * P[n - lag] || 1);
    peaks.push(r);
    if (r > gmax) gmax = r;
  }
  if (gmax < KAR_CONF_MIN) return null;      // 没有可信周期性：静音 / 噪声 / 纯伴奏
  const thr = gmax * 0.85;
  let pick = -1;
  for (let i = 1; i < peaks.length - 1; i += 1) {
    if (peaks[i] >= thr && peaks[i] > peaks[i - 1] && peaks[i] >= peaks[i + 1]) {
      pick = i;
      break;
    }
  }
  if (pick < 1 || pick >= peaks.length - 1) pick = peaks.indexOf(gmax);
  // 抛物线插值细化峰位，音分精度全靠它
  const y0 = peaks[pick - 1], y1 = peaks[pick], y2 = peaks[pick + 1];
  const denom = (y0 - 2 * y1 + y2);
  const shift = denom ? 0.5 * (y0 - y2) / denom : 0;
  const lag = lagMin + pick + Math.max(-1, Math.min(1, shift));
  return { f0: rate / lag, conf: y1 };
}

/** Worker 源码：旋律提取 + Key 检测 + 自动原伴判定。内联字符串起 Blob，
   项目无 CSP，WebView2 / Android WebView 都吃这套。 */
const KAR_WORKER_SRC = `
const NOTE = ['C','C#','D','D#','E','F','F#','G','G#','A','A#','B'];
const CONF_MIN = 0.5, F0MIN = 80, F0MAX = 800, RMS_SKIP = 0.012;
/* 与主线程 karpACF 同一套算法（Worker 里不能共享闭包，拷一份保持同源）。
   能量归一化走前缀和（ea = P[n-lag]，eb = P[n]-P[lag]），内层只剩 s += a*b。 */
function acf(frame, rate) {
  const n = frame.length;
  const lagMin = Math.max(2, Math.floor(rate / F0MAX));
  const lagMax = Math.min((n >> 1) | 0, Math.ceil(rate / F0MIN));
  if (lagMax <= lagMin) return null;
  const P = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) P[i + 1] = P[i] + frame[i] * frame[i];
  const en = P[n];
  const peaks = [];
  let gmax = 0;
  for (let lag = lagMin; lag <= lagMax; lag++) {
    let s = 0;
    for (let i = 0; i + lag < n; i++) s += frame[i] * frame[i + lag];
    const r = s / Math.sqrt((en - P[lag]) * P[n - lag] || 1);
    peaks.push(r);
    if (r > gmax) gmax = r;
  }
  if (gmax < CONF_MIN) return null;
  const thr = gmax * 0.85;
  let pick = -1;
  for (let i = 1; i < peaks.length - 1; i++) {
    if (peaks[i] >= thr && peaks[i] > peaks[i - 1] && peaks[i] >= peaks[i + 1]) {
      pick = i; break;
    }
  }
  if (pick < 1 || pick >= peaks.length - 1) pick = peaks.indexOf(gmax);
  const y0 = peaks[pick - 1], y1 = peaks[pick], y2 = peaks[pick + 1];
  const den = y0 - 2 * y1 + y2;
  const sh = den ? 0.5 * (y0 - y2) / den : 0;
  const lag = lagMin + pick + Math.max(-1, Math.min(1, sh));
  return { f0: rate / lag, conf: y1 };
}
/* midiOf 保留小数：取整放在中值滤波之后 —— 8kHz 下 lag 精度有限，
   先取整会让边界帧系统性跳到隔壁半音，直方图和 Key 跟着歪。 */
const midiOf = (f0) => 69 + 12 * Math.log2(f0 / 440);
/* RBJ biquad：自动原伴判定要把 mid/side 都限制在人声频段（1k~3.8k） */
function biquad(kind, f, q, rate, data) {
  const w = 2 * Math.PI * f / rate, cw = Math.cos(w), al = Math.sin(w) / (2 * q);
  let b0, b1, b2, a0, a1, a2;
  if (kind === 'hp') { b0 = (1 + cw) / 2; b1 = -(1 + cw); b2 = b0; a0 = 1 + al; a1 = -2 * cw; a2 = 1 - al; }
  else { b0 = (1 - cw) / 2; b1 = 1 - cw; b2 = b0; a0 = 1 + al; a1 = -2 * cw; a2 = 1 - al; }
  b0 /= a0; b1 /= a0; b2 /= a0; a1 /= a0; a2 /= a0;
  const out = new Float32Array(data.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < data.length; i++) {
    const x = data[i];
    const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = x; y2 = y1; y1 = y;
    out[i] = y;
  }
  return out;
}
const energy = (d) => { let s = 0; for (let i = 0; i < d.length; i++) s += d[i] * d[i]; return s; };
/* Krumhansl-Schmuckler 音级轮廓：24 个大小调里挑相关系数最大的 */
const KS_MAJ = [6.35,2.23,3.48,2.33,4.38,4.09,2.52,5.19,2.39,3.66,2.29,2.88];
const KS_MIN = [6.33,2.68,3.52,5.38,2.60,3.53,2.54,4.75,3.98,2.69,3.34,3.17];
function corr(a, b) {
  const n = a.length;
  let ma = 0, mb = 0;
  for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; }
  ma /= n; mb /= n;
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < n; i++) { const x = a[i] - ma, y = b[i] - mb; num += x * y; da += x * x; db += y * y; }
  return num / (Math.sqrt(da * db) || 1);
}
function detectKey(hist) {
  let best = null;
  for (let t = 0; t < 12; t++) {
    const rot = (p) => p.map((_, i) => p[((i - t) % 12 + 12) % 12]);
    const cm = corr(hist, rot(KS_MAJ)), cn = corr(hist, rot(KS_MIN));
    if (!best || cm > best.r) best = { r: cm, tonic: t, mode: 'major' };
    if (cn > best.r) best = { r: cn, tonic: t, mode: 'minor' };
  }
  return best;
}

let L = null, R = null, RATE = 8000;

/* ---- WSOLA 变调（P10）：变调不变速 ----
   时域经典两步合一：先 WSOLA 把输入拉长 ratio 倍（慢放，音高不变），
   再线性插值抽稀 ratio 倍（时长回原，音高 ×ratio）。
   两步流式合并：stretch 域只保留最近 2 帧的滑窗，final 域边生成边推进 ——
   内存 = 输入 + 输出，没有全曲中间缓冲。
   δ 对齐两级搜索（粗步 16 → ±16 精搜）：WSOLA 是知觉容忍算法，这个精度足够。
   stretch[p] 在 p < k×Ha 后才是最终值（Hann 50% overlap 两帧叠加），final 只推进到
   k×Ha/ratio —— 这是滑窗收缩与插值边界的依据。L/R 共用 δ（保住声像）。 */
function wsolaPitch(lIn, rIn, rate, semi, progress) {
  const ratio = Math.pow(2, semi / 12);
  const n = lIn.length;
  const frame = Math.max(512, Math.round(rate * 0.046));
  const Ha = frame >> 1;                     // 输出 hop（50% overlap，Hann 和恒为 1）
  const tol = frame >> 2;                    // δ 搜索半径
  const hann = new Float32Array(frame);
  for (let i = 0; i < frame; i += 1) {
    hann[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / frame);
  }

  const nOut = n;                            // 最终输出与输入等长
  const lOut = new Float32Array(nOut);
  const rOut = new Float32Array(nOut);
  /* 滑窗 3 帧：收缩保留 [k×Ha−frame, k×Ha+frame)，下一帧要写到 k×Ha+Ha+frame
     —— 2 帧窗会越界（写上界超出保留区 Ha），被动截断就是每帧丢 1/4 波形。
     copyWithin 不清尾，尾部残留会被下一帧的 += 叠加进来，必须显式清零。 */
  const win = frame * 3;
  const sL = new Float32Array(win);
  const sR = new Float32Array(win);
  let sBase = 0;                             // 滑窗对应的 stretch 域起点
  let refL = new Float32Array(Ha);           // 上一帧输出尾部（δ 相关的参考）
  let refR = new Float32Array(Ha);
  let oStart = 0;                            // final 域已推进到的位置
  let k = 0;                                 // 帧号
  const report = Math.max(1, Math.floor(nOut / Ha / 30));

  while (oStart < nOut) {
    const wPos = k * Ha - sBase;             // 本帧在滑窗内的写入起点
    const baseIn = Math.round(k * Ha / ratio);
    /* δ 搜索：首帧 ref 全零 → 直取 δ=0 */
    let bestD = 0;
    if (k > 0) {
      let best = -1;
      for (let d = -tol; d <= tol; d += 16) {
        const p = baseIn + d;
        if (p < 0 || p + Ha > n) continue;
        let s = 0;
        for (let j = 0; j < Ha; j += 4) s += refL[j] * lIn[p + j] + refR[j] * rIn[p + j];
        if (s > best) { best = s; bestD = d; }
      }
      const lo = Math.max(-tol, bestD - 16);
      const hi = Math.min(tol, bestD + 16);
      for (let d = lo; d <= hi; d += 1) {
        const p = baseIn + d;
        if (p < 0 || p + Ha > n) continue;
        let s = 0;
        for (let j = 0; j < Ha; j += 2) s += refL[j] * lIn[p + j] + refR[j] * rIn[p + j];
        if (s > best) { best = s; bestD = d; }
      }
    }
    /* OLA：读输入 [baseIn+δ, +frame) 加 Hann 写进滑窗 */
    const src = baseIn + bestD;
    for (let j = 0; j < frame; j += 1) {
      const x = wPos + j;
      if (x >= win) break;                   // 不会发生（滑窗 2 帧），防御
      const iv = src + j;
      const w = hann[j];
      sL[x] += (iv >= 0 && iv < n ? lIn[iv] : 0) * w;
      sR[x] += (iv >= 0 && iv < n ? rIn[iv] : 0) * w;
    }
    /* ref = 本帧新贡献的尾部 Ha（stretch 域 [k×Ha+Ha, k×Ha+frame)） */
    for (let j = 0; j < Ha; j += 1) {
      const x = wPos + Ha + j;
      refL[j] = sL[x];
      refR[j] = sR[x];
    }
    /* final 推进到 k×Ha/ratio：那里的 stretch 已是最终值（两帧叠加完毕） */
    const oEnd = Math.min(nOut, Math.floor(k * Ha / ratio));
    for (let i = oStart; i < oEnd; i += 1) {
      const sp = i * ratio - sBase;          // 滑窗内位置
      const i0 = Math.floor(sp);
      if (i0 + 1 >= win) break;              // 防御，正常不会到
      const fr = sp - i0;
      lOut[i] = sL[i0] * (1 - fr) + sL[i0 + 1] * fr;
      rOut[i] = sR[i0] * (1 - fr) + sR[i0 + 1] * fr;
    }
    oStart = Math.max(oStart, oEnd);
    /* 滑窗右移：保留 [k×Ha − frame, …)，尾部清零 —— += 叠加不容残留 */
    const newBase = Math.max(0, k * Ha - frame);
    if (newBase > sBase) {
      const shift = newBase - sBase;
      sL.copyWithin(0, shift, win);
      sR.copyWithin(0, shift, win);
      sL.fill(0, win - shift);
      sR.fill(0, win - shift);
      sBase = newBase;
    }
    if (k % report === 0) progress(Math.min(1, oStart / nOut));
    k += 1;
    if (k > (nOut * ratio) / Ha + 8) break;  // 防御：数值异常时终止
  }
  return { l: lOut, r: rOut };
}

onmessage = (e) => {
  const msg = e.data;
  if (msg.type === 'pitch') {
    const lIn = new Float32Array(msg.l);
    const rIn = new Float32Array(msg.r);
    const out = wsolaPitch(lIn, rIn, msg.rate, msg.semi, (p) => {
      postMessage({ type: 'pitch-progress', p: p });
    });
    postMessage({ type: 'pitched', semi: msg.semi,
      l: out.l.buffer, r: out.r.buffer }, [out.l.buffer, out.r.buffer]);
    return;
  }
  if (msg.type !== 'analyze') return;
  L = new Float32Array(msg.l); R = new Float32Array(msg.r); RATE = msg.rate;
  const n = L.length;
  const mono = new Float32Array(n);
  for (let i = 0; i < n; i++) mono[i] = (L[i] + R[i]) * 0.5;

  /* 1) 自动原伴：mid/side 都带通到人声频段再比能量。
        side 占比 ≥0.22 → 消人声拿得走东西 → 有效；
        另查左右相关 ≥0.995 的近单声道 → 必无效。 */
  let vocalCancel = { effective: false, ratio: 0, mono: false };
  {
    const seg = Math.min(n, RATE * 30);
    const l = L.subarray(0, seg), r = R.subarray(0, seg);
    let sxy = 0, sxx = 0, syy = 0;
    for (let i = 0; i < seg; i++) { sxy += l[i] * r[i]; sxx += l[i] * l[i]; syy += r[i] * r[i]; }
    const cc = sxy / (Math.sqrt(sxx * syy) || 1);
    if (cc >= 0.995) {
      vocalCancel = { effective: false, ratio: 0, mono: true };
    } else {
      const midB = energy(biquad('lp', 3800, 0.9, RATE, biquad('hp', 1000, 0.9, RATE, mono.subarray(0, seg))));
      const side = new Float32Array(seg);
      for (let i = 0; i < seg; i++) side[i] = (l[i] - r[i]) * 0.5;
      const sideB = energy(biquad('lp', 3800, 0.9, RATE, biquad('hp', 1000, 0.9, RATE, side)));
      const ratio = midB > 0 ? sideB / midB : 0;
      vocalCancel = { effective: ratio >= 0.22, ratio: Number(ratio.toFixed(3)), mono: false };
    }
  }

  /* 2) 旋律线：只扫歌词行时间窗（并集已在主线程算好），128ms 帧 / 40ms 步进 */
  const wins = (msg.windows && msg.windows.length) ? msg.windows : [[0, n / RATE]];
  const melody = [];
  let lo = 0, hi = 0, minM = 127, maxM = 0, hist = new Array(12).fill(0), done = 0;
  const frame = new Float32Array(1024);
  for (const w of wins) {
    const t0 = Math.max(0, w[0] - 0.5), t1 = Math.min(n / RATE, w[1] + 0.5);
    const pitchWin = [];
    for (let t = t0; t < t1; t += 0.04) {
      const off = Math.round(t * RATE);
      if (off + 1024 > n) break;
      for (let i = 0; i < 1024; i++) frame[i] = mono[off + i];
      /* RMS 门提前短路：歌词行窗 ±0.5s padding + 行间气口里静音帧占三成往上，
         别为它们白跑 ACF（阈值与实时侧同款 0.012） */
      let e = 0;
      for (let i = 0; i < 1024; i++) e += frame[i] * frame[i];
      if (Math.sqrt(e / 1024) < RMS_SKIP) continue;
      const p = acf(frame, RATE);
      if (p) {
        const m = midiOf(p.f0);
        if (m > 20 && m < 108) pitchWin.push({ t: t + 0.064, midi: m, conf: p.conf });
      }
    }
    /* 5 帧中值滤波：杀掉倍频 / 半频跳变的野点，留下的才配当参考音 */
    for (let i = 2; i < pitchWin.length - 2; i++) {
      const ms = [pitchWin[i - 2].midi, pitchWin[i - 1].midi, pitchWin[i].midi, pitchWin[i + 1].midi, pitchWin[i + 2].midi].sort((a, b) => a - b);
      pitchWin[i].midi = ms[2];
    }
    for (const p of pitchWin) {
      const m = Math.round(p.midi);
      melody.push({ t: Number(p.t.toFixed(3)), midi: m, conf: Number(p.conf.toFixed(2)) });
      hist[((m % 12) + 12) % 12] += p.conf;
      if (m < minM) minM = m;
      if (m > maxM) maxM = m;
    }
    done += 1;
    postMessage({ type: 'progress', done: done, total: wins.length });
  }

  const key = minM <= maxM ? detectKey(hist) : null;
  postMessage({
    type: 'melody',
    melody: melody,
    key: key ? {
      label: NOTE[key.tonic] + (key.mode === 'major' ? ' 大调' : ' 小调'),
      minor: key.mode === 'minor',
    } : null,
    range: (minM <= maxM) ? [minM, maxM] : null,
    vocalCancel: vocalCancel,
  });
};
`;

/** Worker 脚本的 Blob URL 复用（源码不变）：每次 createObjectURL 且从不 revoke
   就是一次小泄漏，K 歌开关频繁时积少成多。 */
let _karWorkerURL = null;
function karWorkerURL() {
  if (!_karWorkerURL) {
    _karWorkerURL = URL.createObjectURL(
      new Blob([KAR_WORKER_SRC], { type: 'text/javascript' }));
  }
  return _karWorkerURL;
}

/** 进 K 歌即后台解析原唱：fetch → decode → 8kHz 重采样 → Worker。
   全程不 await（K 歌不等于解析），结果回来填 KAR.melody / keyInfo / autoVocal。
   回调一律校验 KAR.gen —— 关层重开另一首后，旧歌的迟到回调绝不污染新层。 */
async function karpAnalyze(item, gen) {
  KAR.worker = null;
  KAR.melody = null;
  KAR.keyInfo = null;
  KAR.autoVocal = null;
  KAR.decodedBuf = null;
  KAR.srcAB = null;
  if (KAR.abCtl) { try { KAR.abCtl.abort(); } catch (e) { /* ignore */ } KAR.abCtl = null; }
  // 先等条目元数据补齐：歌单里落盘的条目没有 minfo，直接取流会拼不出 URL
  if (KAR.prep) {
    try { await KAR.prep; } catch (e) { /* ignore */ }
  }
  if (!KAR.open || KAR.gen !== gen) return;
  item = KAR.item;                       // 补全后的条目（确保有 minfo/time/sign）
  const cands = playCandidates(item);
  if (!cands.length) {
    karSetAnalyze('这首缺音质信息，原唱解析不可用 · 纯伴奏模式');
    return;
  }
  const url = mediaSrc(item, cands[0]);
  try {
    const ctl = new AbortController();
    KAR.abCtl = ctl;
    const ab = await fetch(url, { signal: ctl.signal }).then((r) => {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.arrayBuffer();
    });
    // decode 用一次性 OfflineAudioContext：KAR.ctx 可能还没建（开唱前就要判定原伴）
    const oc = new OfflineAudioContext(1, 1, 48000);
    // decodeAudioData 会 detach 入参：srcAB 留一份压缩原料（~10MB，远小于 92MB 的
    // 解码 buffer），分析完才选变调时 karpReDecode 直接用，省第二次全曲下载
    KAR.srcAB = ab;
    const buf = await oc.decodeAudioData(ab.slice(0));
    if (KAR.gen !== gen || !KAR.open) return;  // 层已经换歌 / 关了：这批原料作废
    if (KAR.open && KAR.pitchSemi) {           // 选了变调：留着原采样率解码当 WSOLA 原料
      KAR.decodedBuf = buf;
      karpPitch(KAR.pitchSemi);
    }
    // 重采样到 8kHz（旋律分析 / 原伴判定都吃这个分辨率，内存也从 92MB 掉到 15MB）
    const n8 = Math.max(1, Math.ceil(buf.duration * 8000));
    const oc2 = new OfflineAudioContext(2, n8, 8000);
    const srcN = oc2.createBufferSource();
    srcN.buffer = buf;
    srcN.connect(oc2.destination);
    srcN.start();
    const small = await oc2.startRendering();
    const L = small.getChannelData(0).slice();
    const R = small.numberOfChannels > 1 ? small.getChannelData(1).slice() : L.slice();
    if (!KAR.open) return;                       // 期间退出了 K 歌

    // 歌词行时间窗并集：相邻行间隔 <1.2s 就并成一段，省得重复扫间奏
    const wins = [];
    let cur = null;
    for (const l of KAR.lines) {
      if (!cur || l.t - cur[1] > 1.2) {
        if (cur) wins.push(cur);
        cur = [l.t, l.t + 4];
      } else cur[1] = l.t + 4;
    }
    if (cur) wins.push(cur);
    const w = new Worker(karWorkerURL());
    KAR.worker = w;
    w.onmessage = (e) => {
      const m = e.data;
      if (KAR.gen !== gen || !KAR.open) {       // 换歌 / 关层：迟到回调全部丢弃
        w.terminate();
        return;
      }
      if (m.type === 'progress') {
        karSetAnalyze(`正在解析原唱旋律 ${Math.round(m.done / m.total * 100)}%`);
        return;
      }
      if (m.type === 'melody') {
        KAR.melody = m.melody;
        KAR.keyInfo = m.key;
        KAR.melodyRange = m.range;
        KAR.autoVocal = m.vocalCancel;
        karApplyAutoVocal();
        karPaintKeyBadge();
        karSetAnalyze(m.melody.length
          ? `已解析 ${m.melody.length} 个参考音 · ${m.key ? m.key.label : ''}`
          : '这首没提取到可信人声旋律 · 音准参考不可用');
        w.terminate();
        KAR.worker = null;
        // 解析跑着时选了调（选调 UI 的 worker 分支在等「decode 完自动带起」）——
        // 其实 decode 早在 worker 启动前就结束了，没人会带起，这里补一次解码
        if (KAR.pitchSemi && !KAR.decodedBuf && !KAR.pitchBuf && !KAR.pitchBusy) {
          karpReDecode();
        }
      }
    };
    w.postMessage({ type: 'analyze', l: L.buffer, r: R.buffer, rate: 8000, windows: wins },
      [L.buffer, R.buffer]);
  } catch (e) {
    if (e && e.name === 'AbortError') return;    // 换歌 / 关层主动中止：静默
    if (KAR.gen !== gen || !KAR.open) return;    // 层已不在：旧歌的失败别写进新层
    console.warn('[kar] 原唱解析失败：', e);
    karSetAnalyze('原唱数据没取到 · 先以纯伴奏练手');
  }
}

/** Android 长歌变调内存闸：WSOLA 峰值内存 ≈ 输入+输出+AudioBuffer ≈ 6MB/秒（双声道 48k）。
   +6 半音实测最坏 ~290MB（4-5 分钟）；8 分钟以上翻倍会顶到不少设备的 WebView 上限。
   返回 true = 已拦（toast + 复位到原调）。 */
const KAR_PITCH_MAX_SEC = 480;
function karPitchTooLong() {
  if (!IS_ANDROID) return false;
  const dur = KAR.decodedBuf ? KAR.decodedBuf.duration
    : (Number(KAR.item && KAR.item.duration) || 0);
  if (!dur || dur <= KAR_PITCH_MAX_SEC) return false;
  KAR.pitchSemi = 0;
  KAR.decodedBuf = null;
  KAR.pitchBuf = null;
  const pk = $('#kPitch'); if (pk) pk.value = '0';
  karPaintPitchTxt();
  const pr = $('#kPitchProg'); if (pr) pr.textContent = '';
  toast('这首歌超过 8 分钟，手机端暂不支持变调（内存限制）', 'err');
  return true;
}

/** 分析已完才选变调的兜底：补一次解码。优先吃 karpAnalyze 留下的压缩原料
   （KAR.srcAB，~10MB），没有才回源下载 —— 同一首歌不再拉第二遍。
   srcAB 不随解码释放：ready 态里反复换调每次都要解码一遍。 */
async function karpReDecode() {
  const item = KAR.item;
  try {
    let ab = KAR.srcAB;
    if (!ab) {
      const ctl = new AbortController();
      KAR.abCtl = ctl;
      ab = await fetch(mediaSrc(item, playCandidates(item)[0]), { signal: ctl.signal }).then((r) => {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.arrayBuffer();
      });
      if (KAR.item !== item || !KAR.open) return;
      KAR.srcAB = ab;
    }
    const oc = new OfflineAudioContext(1, 1, 48000);
    const buf = await oc.decodeAudioData(ab.slice(0));
    if (KAR.item !== item || !KAR.open) return;   // 层已换歌 / 关了
    KAR.decodedBuf = buf;
    if (KAR.pitchSemi && !karPitchTooLong()) karpPitch(KAR.pitchSemi);
  } catch (e) {
    if (e && e.name === 'AbortError') return;     // 换歌 / 关层主动中止：静默
    const pr = $('#kPitchProg');
    if (pr) pr.textContent = '';
    toast('变调原料解码失败：' + (e.message || e), 'err');
  }
}

/** 升降调生成（P10）：decodedBuf → Worker WSOLA → AudioBuffer。
   只在 ready 态可选；生成完成若还在 ready 就绪待用，开唱后禁换调。 */
function karpPitch(semi) {
  if (!KAR.open || !KAR.decodedBuf) return;
  if (karPitchTooLong()) return;
  if (KAR.pitchWorker) { KAR.pitchWorker.terminate(); KAR.pitchWorker = null; }
  KAR.pitchBusy = true;
  KAR.pitchSemi = semi;
  const pr = $('#kPitchProg');
  if (pr) pr.textContent = '正在生成变调伴奏 0%';
  const w = new Worker(karWorkerURL());
  KAR.pitchWorker = w;
  w.onmessage = (e) => {
    const m = e.data;
    if (m.type === 'pitch-progress') {
      const p = $('#kPitchProg');
      if (p) p.textContent = `正在生成变调伴奏 ${Math.round(m.p * 100)}%`;
      return;
    }
    if (m.type === 'pitched' && KAR.open) {
      const buf = KAR.decodedBuf;
      const out = ctxOf();
      if (buf && out) {
        const pb = out.createBuffer(buf.numberOfChannels, m.l.byteLength / 4,
          buf.sampleRate);
        pb.copyToChannel(new Float32Array(m.l), 0);
        pb.copyToChannel(new Float32Array(m.r), Math.min(1, buf.numberOfChannels - 1));
        KAR.pitchBuf = { buffer: pb, semi: m.semi };
        KAR.decodedBuf = null;                 // 变调产物就位，原料释放
        if (KAR.phase === 'ready') {
          toast(`变调伴奏已就绪（${semi > 0 ? '+' : ''}${semi} 半音）`);
          const p = $('#kPitchProg');
          if (p) p.textContent = '变调伴奏已就绪';
        }
      }
      KAR.pitchBusy = false;
      w.terminate();
      KAR.pitchWorker = null;
    }
  };
  w.onerror = () => {
    KAR.pitchBusy = false;
    KAR.pitchWorker = null;
    toast('变调生成失败，将用原调演唱', 'err');
  };
  const l = KAR.decodedBuf.getChannelData(0).slice();
  const r = (KAR.decodedBuf.numberOfChannels > 1
    ? KAR.decodedBuf.getChannelData(1) : KAR.decodedBuf.getChannelData(0)).slice();
  w.postMessage({ type: 'pitch', l: l.buffer, r: r.buffer,
    rate: KAR.decodedBuf.sampleRate, semi }, [l.buffer, r.buffer]);
}

/** 变调产物要建在播放用的那个 AudioContext 上；还没开唱就临时建一个 */
function ctxOf() {
  if (KAR.ctx) return KAR.ctx;
  try {
    const CE = window.AudioContext || window.webkitAudioContext;
    KAR.pitchCtx = new CE();                   // 存起来，karClose 一并关
    return KAR.pitchCtx;
  } catch (e) { return null; }
}

/** 自动原伴落地：用户手动选过的歌永远听用户的；没选过才听分析结果。 */
function karApplyAutoVocal() {
  const av = KAR.autoVocal;
  if (!av) return;
  const key = songKey(KAR.item || {});
  const pref = (state.settings.karaoke_vocal_pref || {})[key];
  if (pref !== undefined) return;                // 手动偏好优先，绝不覆盖
  KAR.vocalOff = !av.effective;                  // 消得动 → 消；消不动 → 原声
  const cb = $('#kVocal');
  if (cb) cb.checked = KAR.vocalOff;
  karSetVocal(!KAR.vocalOff);
  toast(av.mono ? '这首歌接近单声道，已保留原唱'
    : av.effective ? '已自动减弱原唱（消人声效果好）' : '消人声效果差，已保留原唱');
  karPaintAutoTag();
}

/** 原伴切换的判定来源不占版面：写进切换器 tooltip（行内「手动」小标签已按评审删除） */
function karPaintAutoTag() {
  const seg = $('#kSeg');
  if (seg) {
    const key = songKey(KAR.item || {});
    const manual = (state.settings.karaoke_vocal_pref || {})[key] !== undefined;
    seg.title = '消原唱为' + (manual ? '手动选择' : (KAR.autoVocal ? '自动判定（人声居中的混音才能消）' : '分析中…'));
  }
  karPaintSeg();                             // 原唱/伴唱高亮与消人声状态同步
}

/** 唱的时候每个歌词行的参考音：行窗内参考旋律的中位数（野点已被中值滤波杀过）。
   无歌词的伪行（4s 一窗）同样适用 —— 参考来自旋律线，不依赖歌词。 */
function karRefMidiAt(t, idx) {
  const mel = KAR.melody;
  if (!mel || !mel.length || idx < 0) return null;
  let t0, t1;
  if (KAR.lines[idx]) {
    t0 = KAR.lines[idx].t;
    t1 = (KAR.lines[idx + 1] ? KAR.lines[idx + 1].t : t0 + 8) - 0.1;
  } else {
    t0 = idx * 4;                            // 伪行窗
    t1 = t0 + 4;
  }
  const inWin = mel.filter((p) => p.t >= t0 && p.t < Math.max(t1, t0 + 0.8));
  if (inWin.length < 3) return null;         // 参考点太少，宁缺毋滥
  const ms = inWin.map((p) => p.midi).sort((a, b) => a - b);
  return ms[ms.length >> 1];
}

/** Key / 音域徽标（sing 页头部） */
function karPaintKeyBadge() {
  const el = $('#kKeyBadge');
  if (!el) return;
  const parts = [];
  if (KAR.keyInfo) parts.push(KAR.keyInfo.label);
  if (KAR.melodyRange) parts.push(`${karpNote(KAR.melodyRange[0])} – ${karpNote(KAR.melodyRange[1])}`);
  el.textContent = parts.join(' · ');
  el.hidden = !parts.length;
}

/* ------------------------------------------------------------------ 我的作品 */
async function loadWorks(force) {
  if (state.worksLoaded && !force) return;
  state.worksLoading = true;
  if (state.route.name === 'works') render();
  try {
    const d = await fetch('/api/works').then((r) => r.json());
    state.works = (d && d.data) || [];
    state.worksLoaded = true;
  } catch (e) {
    state.worksError = e.message;
  }
  state.worksLoading = false;
  if (state.route.name === 'works') render();
}

function viewWorks() {
  if (!state.worksLoaded && !state.worksLoading) loadWorks();
  const works = state.works || [];
  const head = `<div class="vhead vhead-row">
    <div>
      <div class="kicker">MY COVERS</div>
      <h1>我的作品</h1>
      <p class="sub">${works.length
        ? `<span class="mono">${works.length}</span> 个翻唱录音 · 只保存在本机`
        : '在这里收录你自己唱的歌'}</p>
    </div>
    <div class="vhead-acts">
      ${works.length ? `<button class="btn primary" data-act="w-playall">${icon('play')}播放全部</button>` : ''}
    </div>
  </div>`;
  let body;
  if (state.worksLoading && !works.length) body = emptyHtml('mic', '正在读取…', '从本机取作品列表');
  else if (!works.length) {
    body = emptyHtml('mic', '还没有作品',
      '播放任意一首歌 → 展开页控制条的 K 歌键，唱完保存就会出现在这里');
  } else {
    body = `<div class="cards">${works.map((w) => `
      <div class="card wcard">
        <div class="card-art">${w.cover
          ? `<img src="${esc(w.cover)}" alt="" onerror="artFail(this)">` : phImg('song')}
          <button class="card-play" data-act="w-play" data-id="${esc(w.id)}" title="播放" aria-label="播放">${icon('play')}</button>
        </div>
        <div class="card-name ell">${esc(w.name || '未命名作品')}</div>
        <div class="card-sub ell">${esc(w.artist || '原唱未知')}</div>
        <div class="wcard-foot">
          <span class="mono">${fmtTime(w.duration || 0)} · ${new Date((w.created || 0) * 1000)
            .toLocaleDateString()}</span>
          <span class="wcard-acts">
            <a class="ic" href="/api/works/file?id=${esc(w.id)}" download="${esc((w.name || '作品') + '.wav')}"
               title="导出 WAV" aria-label="导出 WAV">${icon('dl')}</a>
            <button class="ic" data-act="w-del" data-id="${esc(w.id)}" title="删除" aria-label="删除">${icon('trash')}</button>
          </span>
        </div>
      </div>`).join('')}</div>`;
  }
  return `<div class="page">${head}${body}</div>`;
}

async function workDelete(id) {
  const w = (state.works || []).find((x) => x.id === id);
  if (!w) return;
  // 破坏性操作，先问一句（与「清空收藏」同级）
  if (!confirm(`删除作品「${w.name || '未命名'}」？\n\n录音文件会一并从磁盘删掉，不可恢复。`)) return;
  try {
    await post('/api/works/delete', { id });
    state.works = (state.works || []).filter((x) => x.id !== id);
    renderSide();
    render();
    toast('已删除');
  } catch (e) {
    toast('删除失败：' + (e.message || e), 'err');
  }
}

/** 作品 meta → 可播放条目（playCandidates/mediaSrc 对 platform 'work' 有短路） */
function workAsTrack(w) {
  return {
    platform: 'work', id: w.id, name: w.name || '未命名作品',
    artist: w.artist || '我的作品', cover: w.cover || '', duration: w.duration || 0,
  };
}

async function boot() {
  bind();
  await refreshStore();
  renderSide();
  // 首屏就把推荐置成 loading：不然会先摆一屏「还听不出你的口味」的空态，
  // 数据回来再换成卡片 —— 那是两次重画，用户看到的是闪一下加一次跳变。
  if (state.settings.personalized !== false) state.recoLoading = true;
  render();
  renderQueue();
  refreshTasks();
  restoreLast();
  loadRecommend().then(() => paintReco());   // 首页推荐：异步，不挡首屏
  loadStats().then(() => paintStats());      // 首页统计：异步，不挡首屏
  loadUpdateStatus();                        // 更新追踪：读后端缓存 + 每 30 分钟轮询一次
  setInterval(() => loadUpdateStatus(), 30 * 60 * 1000);
  pollUpdateDl();                            // 若有进行中的版本下载（如刷新页面），恢复进度条
  /* 从系统设置回来后自动重试麦克风：Android 拒绝过一次权限后系统不再弹窗，
     用户去权限页打开开关，回到 K 歌应直接恢复完整调音台，不用重进。
     顺带管原生直通：切后台停（Android 麦克风只允许前台），回前台还在唱就重启。 */
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      if (KAR.native.on) karNativeStop(false);
      return;
    }
    if (KAR.open && (KAR.phase === 'count' || KAR.phase === 'sing')
        && KAR.native.wanted !== false && !KAR.native.failed && karNativeBridge()) {
      if (!karNativeStart() && KAR.echo) karNativeSetWebEcho(true);
    }
    if (!KAR.open || !KAR.micRetry) return;
    KAR.micRetry = false;
    if (!KAR.noMic || KAR.phase !== 'ready') return;   // 唱起来了就不再中途换麦
    KAR.noMic = false;
    KAR.noMicReason = '';
    karNoMicUI();
    karPaintReady();
    karRequestMic(KAR.gen);
  });
  $('#kw').focus();
}

boot();
