// 5G 信号台 WebUI：SukiSU/KernelSU 回调式桥（ksu.exec(cmd, opts, 回调名)）
const DIR = '/data/adb/nrsignal/data';
const CTL = '/data/adb/modules/nr_signal_monitor/bin/nrctl.sh';

const $ = (id) => document.getElementById(id);
let hist = {};          // 每卡 RSRP 走势
let tracks = [];        // hunt.csv → {ts,lat,lon,acc,rsrp,sinr,reg}
let last = null;        // 最近一次 status
let busy = false;
let rate = 0;           // 0 = 自适应
let ratePicked = false; // 用户手动选过刷新率后不再被 status 覆盖
let timer = 0;
let prevRsrp = null;
let floorOnly = true;    // 只看本层（需 GPS 海拔）

/* ---------- 桥 ---------- */
function sh(cmd, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const k = window.ksu || (typeof ksu !== 'undefined' ? ksu : null);
    if (!k || !k.exec) { reject(new Error('WebUI 桥不可用：请从 SukiSU 模块页打开本页')); return; }
    const cb = 'cb_' + Date.now() + '_' + Math.random().toString(36).slice(2);
    let done = false;
    const fin = (ok, val) => { if (done) return; done = true; delete window[cb]; clearTimeout(t); ok ? resolve(val) : reject(val); };
    const t = setTimeout(() => fin(false, new Error('超时 ' + timeoutMs + 'ms')), timeoutMs);
    window[cb] = (errno, stdout, stderr) =>
      fin(!errno, errno ? new Error((stderr || '').trim() || 'errno ' + errno) : (stdout || '').trim());
    let r;
    try { r = k.exec(cmd, '{}', cb); } catch (e) { fin(false, e); return; }
    if (r && r.then) r.then((v) => fin(true, typeof v === 'string' ? v.trim() : v === undefined ? '' : v),
                            (e) => fin(false, e));
    else if (r && typeof r === 'object' && 'errno' in r)
      fin(!r.errno, String(r.errno ? (r.stderr || 'errno ' + r.errno) : (r.stdout || '')).trim());
  });
}

/* ---------- 颜色 ---------- */
function val(v) { return v === null || v === undefined || v === '' || isNaN(+v) ? null : +v; }
const C = { good: '#35d07f', mid: '#f2c94c', bad: '#eb5757', accent: '#4c9aff', dim: '#7d8b9a' };
// RSRP → 颜色：-120 红 → -90 黄 → -70 绿（强=绿）
// 按钮图标用内联 SVG：个别 Unicode 符号（如 ⏻ ⌖ ⚑）在系统字体里缺字形会显示成空白
const ICONS = {
  rec: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="7"/></svg>',
  recOn: '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" stroke="none"><circle cx="12" cy="12" r="7"/></svg>',
};
const setIcon = (el, name) => { if (el) el.innerHTML = ICONS[name] || ''; };

function hue(n) { return 'hsl(' + Math.round(Math.min(Math.max(n, 0), 1) * 120) + ' 70% 55%)'; }
function rsrpColor(v) { const x = val(v); return x === null ? C.dim : hue((x + 120) / 50); }
function rsrpClass(v) { const x = val(v); return x === null ? '' : x >= -90 ? 'good' : x >= -105 ? 'mid' : 'bad'; }

/* ---------- 双卡卡片 ---------- */
function ensureCards(list) {
  const box = $('cards');
  if (box.dataset.n !== String(list.length)) {
    box.dataset.n = String(list.length);
    box.innerHTML = list.map((p, i) =>
      '<div class="card"><div class="sim">卡' + (i + 1) + '<span class="badge"></span></div>' +
      '<div class="rsrp">--</div><div class="sub"></div>' +
      '<canvas class="spark" height="34"></canvas></div>').join('');
  }
}

function spark(cv, vals) {
  const w = cv.clientWidth || 300; if (cv.width !== w * 2) cv.width = w * 2;
  const c = cv.getContext('2d'), W = cv.width, H = cv.height, lo = -140, hi = -60;
  c.clearRect(0, 0, W, H);
  if (!vals.length) return;
  c.lineWidth = 3; c.strokeStyle = rsrpColor(vals[vals.length - 1]);
  c.beginPath();
  vals.forEach((v, i) => {
    const x = vals.length === 1 ? W / 2 : (i / (vals.length - 1)) * (W - 6) + 3;
    const y = H - 4 - ((Math.min(Math.max(v, lo), hi) - lo) / (hi - lo)) * (H - 8);
    i ? c.lineTo(x, y) : c.moveTo(x, y);
  });
  c.stroke();
}

function render(pList) {
  ensureCards(pList);
  [...$('cards').children].forEach((el, i) => {
    const p = pList[i] || {};
    const v = val(p.rsrp) !== null ? val(p.rsrp) : val(p.lrsrp);
    el.querySelector('.badge').textContent = (p.rat || '无服务') + (p.band ? ' · ' + p.band : '');
    const num = el.querySelector('.rsrp');
    num.textContent = v === null ? '--' : v;
    num.style.color = rsrpColor(v);
    el.querySelector('.sub').textContent = (val(p.rsrp) !== null
      ? 'RSRQ ' + (p.rsrq ?? '--') + ' · SINR ' + (p.sinr ?? '--') + (p.lvl ? ' · 等级 ' + p.lvl : '')
      : 'LTE · SNR ' + (p.lsnr ?? '--')) + (p.reg === 0 ? '' : ' · 离线');
    const key = 'k' + i;
    hist[key] = (hist[key] || []).concat(v === null ? [] : [v]).slice(-40);
    spark(el.querySelector('.spark'), hist[key]);
  });
}

/* ---------- 地理 ---------- */
const R = 6371000;
const COMPASS = ['北', '东北', '东', '东南', '南', '西南', '西', '西北'];
function dist(a, b) {
  const rad = (x) => x * Math.PI / 180;
  const dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
function bearing(a, b) {
  const rad = (x) => x * Math.PI / 180, deg = (x) => x * 180 / Math.PI;
  const y = Math.sin(rad(b.lon - a.lon)) * Math.cos(rad(b.lat));
  const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lon - a.lon));
  return (deg(Math.atan2(y, x)) + 360) % 360;
}
function posText(p, here) {
  if (!p) return '无位置';
  if (!here) return '没有定位';
  const d = dist(here, p);
  const fk = floorOfPoint(p);
  const cur = curFloorKey();
  const fl = fk === null || fk === cur ? ''
    : absFloor() ? ' · ' + floorLabel(fk)
    : ' · ' + (fk > cur ? '上 ' : '下 ') + Math.abs(fk - cur) + ' 层';
  const bad = curAcc !== null && curAcc > 12;   // 精度比距离还差时不能说“51 m”
  if (d < Math.max(8, curAcc || 0)) return '就在你脚下' + fl;
  const g = COMPASS[Math.round(bearing(here, p) / 45) % 8];
  return '在我' + g + '方 ' + (bad ? '约 ' : '') + d.toFixed(0) + ' m' + fl;
}
// 层高随场景而变：住宅 2.9 / 写字楼 3.8 / 商场 4.5（nrctl.sh fh N 设定）
let FH = 3.0;
let fBase = { n: null, alt: null, p0: null };  // 手动指定：N 楼 = 海拔 alt / 气压 p0
let curAcc = null;     // 当前定位水平精度（米），null=无定位
let curHere = null;    // 本次渲染的当前位置
let pNow = null;       // 当前气压 hPa（系统气压计，App 在用才有新值）
let pAge = null;       // 气压数据年龄（秒）
let compassDeg = null; // 手机朝向（真实罗盘，0=北）
let scene = '';        // 场景/区域名
// 死区：GPS 海拔抖 ±1.5 m，不足 0.8 层不算换层
function floorIdx(alt, ref) {
  const rel = alt - ref;
  if (Math.abs(rel) < FH * 0.8) return 0;
  return Math.round(rel / FH);
}
// 气压换算高度：每 3m 约 0.36 hPa，这是室内唯一可靠的高度来源
function baroH(p, p0) { return 44330 * (1 - Math.pow(p / p0, 0.190295)); }
function hasFloorRef() { return fBase.alt !== null || fBase.p0 !== null; }
function canFloor() { return hasFloorRef() || !!(curHere && curHere.alt !== null); }
function floorOfPoint(p) {
  if (!p) return null;
  if (fBase.p0 !== null && p.pres !== null) return fBase.n + Math.round(baroH(p.pres, fBase.p0) / FH);
  return floorKey(p.alt, curHere);
}
function curFloorKey() {
  if (fBase.p0 !== null && pNow !== null && pAge !== null && pAge <= 90) {
    return fBase.n + Math.round(baroH(pNow, fBase.p0) / FH);
  }
  if (fBase.alt !== null && curHere && curHere.alt !== null) return fBase.n + floorIdx(curHere.alt, fBase.alt);
  if (curHere && curHere.alt !== null) return 0;
  return null;
}
// 楼层键：手动指定后是绝对楼层号，否则是相对本层的差值
function floorKey(alt, here) {
  if (alt === null) return null;
  if (fBase.alt !== null) return fBase.n + floorIdx(alt, fBase.alt);
  if (here && here.alt !== null) return floorIdx(alt, here.alt);
  return null;
}
function floorDiff(p, here) {
  if (!p || !here || p.alt === null || here.alt === null) return null;
  return floorIdx(p.alt, here.alt);
}
// 手机朝向：用系统罗盘（deviceorientation），拿不到时回落到 GPS 行进方位
function initCompass() {
  const on = (e) => {
    let h = null;
    if (typeof e.webkitCompassHeading === 'number') h = e.webkitCompassHeading;
    else if (e.alpha !== null && e.alpha !== undefined) h = 360 - e.alpha;
    if (h !== null && !isNaN(h)) compassDeg = (h % 360 + 360) % 360;
  };
  window.addEventListener('deviceorientationabsolute', on, true);
  window.addEventListener('deviceorientation', on, true);
}
// 行进方向：取近两点中距离 > 3 m 的一对，算出向
function headingDeg() {
  const g = tracks.filter((p) => p.lat !== null);
  for (let i = g.length - 1; i > 0 && i > g.length - 12; i--) {
    if (dist(g[i - 1], g[i]) >= 3) return bearing(g[i - 1], g[i]);
  }
  return null;
}
function headingLabel() {
  const d = headingDeg();
  return d === null ? (tracks.length ? '未移动' : '--') : COMPASS[Math.round(d / 45) % 8] + ' ' + d.toFixed(0) + '° · ' + arrow(d);
}
function arrow(deg) {
  const s = ['↑', '↗', '→', '↘', '↓', '↙', '←', '↖'];
  return s[Math.round(deg / 45) % 8];
}

/* ---------- 轨迹解析：ts,lat,lon,acc,alt,rsrp,sinr,reg,score（兼容旧 8 列） ---------- */
function parseTrack(text) {
  const out = [];
  (text || '').split('\n').forEach((line) => {
    const f = line.trim().split(',');
    if (f.length < 8) return;
    const nine = f.length >= 9;
    const p = {
      ts: f[0], lat: val(f[1]), lon: val(f[2]), acc: val(f[3]),
      alt: nine ? val(f[4]) : null,
      rsrp: val(f[nine ? 5 : 4]), sinr: val(f[nine ? 6 : 5]), reg: val(f[nine ? 7 : 6]),
      pres: f.length >= 10 ? val(f[9]) : null,
    };
    if (p.rsrp === null && p.lat === null) return;
    out.push(p);
  });
  return out;
}

/* ---------- 地图 ---------- */
function drawMap(pts, cur, here, statPts) {
  const cv = $('map');
  const W = cv.width, H = cv.height, c = cv.getContext('2d');
  c.fillStyle = '#0f151c'; c.fillRect(0, 0, W, H);
  c.strokeStyle = '#1b2530'; c.lineWidth = 1;
  for (let x = 0; x <= W; x += 40) { c.beginPath(); c.moveTo(x, 0); c.lineTo(x, H); c.stroke(); }
  for (let y = 0; y <= H; y += 40) { c.beginPath(); c.moveTo(0, y); c.lineTo(W, y); c.stroke(); }

  const geo = pts.filter((p) => p.lat !== null && p.lon !== null);
  const hasHere = !!(here && here.lat !== null && here.lon !== null);
  if (!geo.length && !hasHere) {
    c.fillStyle = '#e6edf3'; c.font = 'bold 22px sans-serif'; c.textAlign = 'center';
    c.fillText('没有位置数据', W / 2, H / 2 - 10);
    c.fillStyle = '#7d8b9a'; c.font = '18px sans-serif';
    c.fillText('先点精确定位，再点记录开始采样', W / 2, H / 2 + 26);
    return;
  }
  const pad = 54;
  // 把自己也算进包围盒，否则「你在这里」会跑到画布外
  const inView = here && here.lat !== null && here.lon !== null;
  const lats = geo.map((p) => p.lat).concat(inView ? [here.lat] : []);
  const lons = geo.map((p) => p.lon).concat(inView ? [here.lon] : []);
  const cLat = (Math.min(...lats) + Math.max(...lats)) / 2;
  const cLon = (Math.min(...lons) + Math.max(...lons)) / 2;
  // 以米为单位算跨度，至少 24 m 视野，避免 GPS 抖动被放大成假距离
  const mPerDegLat = 111320, mPerDegLon = 111320 * Math.cos(cLat * Math.PI / 180);
  const spanLat = Math.max(Math.max(...lats) - Math.min(...lats), 24 / mPerDegLat);
  const spanLon = Math.max(Math.max(...lons) - Math.min(...lons), 24 / mPerDegLon);
  const scale = Math.min((W - pad * 2) / spanLon, (H - pad * 2) / spanLat);
  const xy = (p) => ({
    x: (p.lon - cLon) * scale + W / 2,
    y: H / 2 - (p.lat - cLat) * scale,
  });

  // 路径（按时间顺序）
  c.strokeStyle = '#33414f'; c.lineWidth = 3; c.beginPath();
  geo.forEach((p, i) => { const q = xy(p); i ? c.lineTo(q.x, q.y) : c.moveTo(q.x, q.y); });
  c.stroke();

  // 每个采样点：颜色 = RSRP；异层点画空心环弱化（避免上下楼混在一起）
  const altRef = canFloor() ? 1 : null;   // 只要有楼层基准就区分实心/空心
  const curK = curFloorKey();
  geo.forEach((p) => {
    const q = xy(p);
    const pk = floorOfPoint(p);
    const other = altRef !== null && pk !== null && pk !== curK;
    c.fillStyle = rsrpColor(p.rsrp);
    c.beginPath(); c.arc(q.x, q.y, other ? 7 : 6, 0, 7);
    if (other) { c.save(); c.globalAlpha = 0.45; c.fill(); c.restore(); c.strokeStyle = rsrpColor(p.rsrp); c.lineWidth = 2; c.stroke(); }
    else c.fill();
  });

  const marked = [];
  const st = (statPts || geo).filter((p) => p.rsrp !== null);
  let b = st.reduce((a, x) => (!a || x.rsrp > a.rsrp ? x : a), null);
  let w = st.reduce((a, x) => (!a || x.rsrp < a.rsrp ? x : a), null);
  const lastPt = geo[geo.length - 1];
  const altTxt = (p) => {
    if (p.alt === null) return '';
    if (absFloor()) {
      const k = floorOfPoint(p);
      return k === null || k === curK ? '' : ' ' + floorLabel(k);
    }
    if (!here || here.alt === null) return '';
    const d = p.alt - here.alt;
    if (Math.abs(d) < 0.3) return '';
    return ' (' + (d > 0 ? '+' : '') + d.toFixed(1) + 'm)';
  };
  // 标签贴边时向内收，并用引线指回原点，避免文字被画布裁掉
  // 实时读数参与最强/最弱（与面板口径一致）
  if (cur !== null && here && here.lat !== null) {
    if (!b || cur > b.rsrp) b = { lat: here.lat, lon: here.lon, alt: here.alt, rsrp: cur };
    if (!w || cur < w.rsrp) w = { lat: here.lat, lon: here.lon, alt: here.alt, rsrp: cur };
  }
  const label = (p, text, dy, color) => {
    const q = xy(p);
    c.fillStyle = color; c.beginPath(); c.arc(q.x, q.y, 10, 0, 7); c.fill();
    c.strokeStyle = '#0f151c'; c.lineWidth = 2; c.stroke();
    c.font = 'bold 20px sans-serif'; c.textAlign = 'center';
    const half = c.measureText(text).width / 2 + 4;
    const x = Math.min(Math.max(q.x, half), W - half);
    const y = Math.min(Math.max(q.y + dy, 76), H - 12);
    if (Math.abs(x - q.x) > 2 || Math.abs(y - (q.y + dy)) > 2) {
      c.save(); c.strokeStyle = color; c.globalAlpha = 0.7; c.lineWidth = 1.5;
      c.beginPath(); c.moveTo(q.x, q.y); c.lineTo(x, y - 7); c.stroke(); c.restore();
    }
    c.fillStyle = '#e6edf3'; c.fillText(text, x, y);
    marked.push({ x, y });
  };
  // 三点重合时错开标签，避免“最强/最弱/现在”叠字
  const near = (a, b) => a && b && b !== a && Math.hypot(xy(a).x - xy(b).x, xy(a).y - xy(b).y) < 30;
  const dyB = -18, dyW = near(w, b) ? 34 : 34, dyN = near(lastPt, b) || near(lastPt, w) ? 62 : -18;
  if (b) label(b, '最强 ' + b.rsrp + altTxt(b), dyB, C.good);
  if (w && w !== b) label(w, '最弱 ' + w.rsrp + altTxt(w), dyW, C.bad);
  if (lastPt && lastPt !== b && lastPt !== w) label(lastPt, '现在 ' + (cur !== null ? cur : lastPt.rsrp ?? '--') + altTxt(lastPt), dyN, C.accent);

  // 你在这里：当前位置单独标出，并虚线连到最强/最弱点，距离写在线上
  if (here && here.lat !== null && here.lon !== null) {
    const q = xy(here);
    if (q.x > -40 && q.x < W + 40 && q.y > -40 && q.y < H + 40) {
      // 精度环：定位不准时让“可能在哪”直接可见，而不是只写一个 ±N 字
      if (here.acc !== null && here.acc > 0) {
        const r = Math.max(here.acc * (scale / mPerDegLon), 6);
        c.save(); c.globalAlpha = 0.15; c.fillStyle = C.accent;
        c.beginPath(); c.arc(q.x, q.y, r, 0, 7); c.fill(); c.restore();
      }
      c.strokeStyle = C.accent; c.lineWidth = 3;
      c.beginPath(); c.arc(q.x, q.y, 17, 0, 7); c.stroke();
      c.beginPath(); c.arc(q.x, q.y, 5, 0, 7); c.fillStyle = C.accent; c.fill();
      if (compassDeg !== null) {   // 手机朝向箭头：转动手机它就跟着转
        const r2 = (compassDeg - 90) * Math.PI / 180;
        c.strokeStyle = C.accent; c.lineWidth = 4;
        c.beginPath(); c.moveTo(q.x + Math.cos(r2) * 18, q.y + Math.sin(r2) * 18);
        c.lineTo(q.x + Math.cos(r2) * 46, q.y + Math.sin(r2) * 46); c.stroke();
      }
      c.font = 'bold 18px sans-serif'; c.textAlign = 'center'; c.fillStyle = C.accent;
      c.fillText('你在这里', Math.min(Math.max(q.x, 48), W - 48), Math.min(q.y + 42, H - 12));
      // 网络定位 30~125 m 时箭头方向就是噪声，不画
      if (here.acc === null || here.acc <= 20) [[b, C.good], [w, C.bad]].forEach(([t, col]) => {
        if (!t || (t.lat === here.lat && t.lon === here.lon)) return;
        const d = dist(here, t);
        if (d < 6) return;
        const t2 = xy(t);
        c.save(); c.setLineDash([8, 8]); c.strokeStyle = col; c.lineWidth = 2;
        c.beginPath(); c.moveTo(q.x, q.y); c.lineTo(t2.x, t2.y); c.stroke(); c.restore();
        c.font = 'bold 17px sans-serif'; c.fillStyle = col;
        c.fillText(d.toFixed(0) + 'm', (q.x + t2.x) / 2, (q.y + t2.y) / 2 - 6);
      });
    }
  }

  // 指北针（右上）：地图为北向上
  c.save();
  c.translate(W - 40, 52);
  c.fillStyle = '#e6edf3'; c.beginPath(); c.moveTo(0, -20); c.lineTo(8, 10); c.lineTo(0, 4); c.lineTo(-8, 10); c.closePath(); c.fill();
  c.font = 'bold 18px sans-serif'; c.textAlign = 'center'; c.fillStyle = '#7d8b9a'; c.fillText('N', 0, 32);
  c.restore();

  // 图例
  const legend = ['-120', '-110', '-100', '-90', '-80', '-70'];
  c.font = '16px sans-serif'; c.textAlign = 'left';
  legend.forEach((v, i) => {
    c.fillStyle = hue(i / (legend.length - 1));
    c.fillRect(14 + i * 46, 14, 40, 12);
    c.fillStyle = '#7d8b9a'; c.fillText(v, 14 + i * 46, 44);
  });

  // 比例尺（左下）：取 10/25/50/100/250 m 中最大能装下的
  const pxPerM = scale / mPerDegLon;
  const target = [10, 25, 50, 100, 250].find((m) => m * pxPerM < W - 40) || 250;
  c.strokeStyle = '#7d8b9a'; c.lineWidth = 2;
  c.beginPath(); c.moveTo(16, H - 16); c.lineTo(16 + target * pxPerM, H - 16); c.stroke();
  c.beginPath(); c.moveTo(16, H - 22); c.lineTo(16, H - 10); c.moveTo(16 + target * pxPerM, H - 22); c.lineTo(16 + target * pxPerM, H - 10); c.stroke();
  c.fillStyle = '#7d8b9a'; c.font = '15px sans-serif'; c.textAlign = 'left';
  c.fillText(target + ' m', 18, H - 24);

  if (!geo.length) {
    c.fillStyle = '#7d8b9a'; c.font = '16px sans-serif'; c.textAlign = 'left';
    c.fillText('尚未记录轨迹：点记录开始采样，走几步就有热区', 14, H - 40);
  }

  // 空心点说明：上下楼时同层实心、异层空心，避免误读
  if (altRef !== null && geo.some((p) => { const k = floorOfPoint(p); return k !== null && k !== curK; })) {
    c.fillStyle = '#7d8b9a'; c.font = '15px sans-serif'; c.textAlign = 'right';
    c.fillText('实心=本层 空心=其他楼层', W - 14, H - 16);
  }

  // 行进方向箭头（从最后一点出发）
  const hd = headingDeg();
  if (hd !== null && lastPt) {
    const q = xy(lastPt), len = 34, r = (hd - 90) * Math.PI / 180;
    c.strokeStyle = C.accent; c.lineWidth = 4;
    c.beginPath(); c.moveTo(q.x, q.y); c.lineTo(q.x + Math.cos(r) * len, q.y + Math.sin(r) * len); c.stroke();
  }
}

/* ---------- 楼层梯形表（最直观：哪层信号最好） ---------- */
const absFloor = () => fBase.alt !== null || fBase.p0 !== null;
// 楼层名：>0 是普通层，<=0 是地下层 B1/B2（场景不同楼层定义不同，编号由用户设定）
function floorLabel(k) { return k > 0 ? k + 'F' : 'B' + (1 - k); }
function floorName(f) {
  if (f === null) return '无海拔';
  if (absFloor()) return floorLabel(f);
  return f === 0 ? '本层' : (f > 0 ? '上 ' + f + ' 层' : '下 ' + (-f) + ' 层');
}
function floorBuckets(here) {
  const norm = canFloor();
  const cur = curFloorKey();
  const m = new Map();
  tracks.forEach((p) => {
    const f = norm ? floorOfPoint(p) : null;
    if (norm && f === null) return;   // 没有高度数据的行不参与分层
    const b = m.get(f) || { rs: [], alts: [], n: 0 };
    b.n++;
    if (p.rsrp !== null) b.rs.push(p.rsrp);
    if (p.alt !== null) b.alts.push(p.alt);
    m.set(f, b);
  });
  m.cur = cur;
  return m;
}
function renderFloors(here) {
  const box = $('floors');
  const m = floorBuckets(here);
  if (!m.size) {
    box.innerHTML = '<div class="hint">' + (tracks.length
      ? '有 ' + tracks.length + ' 个点位但都无高度数据（气压计空闲 / 无 GPS 海拔），暂不能按楼层分组'
      : '还没有轨迹：点记录按钮，边走边采样') + '</div>';
    return;
  }
  const hasAlt = (here && here.alt !== null) || absFloor();
  const keys = [...m.keys()].sort((x, y) => (y === null ? -1 : x === null ? 1 : y - x));
  box.innerHTML =
    '<div class="fl fh"><span class="fk">楼层</span><span class="fbar">楼层信号强弱</span>' +
    '<span class="fb">最强</span><span class="fn">点数</span></div>' +
    keys.map((f) => {
      const b = m.get(f);
      const hi = b.rs.length ? Math.max(...b.rs) : null;
      const lo = b.rs.length ? Math.min(...b.rs) : null;
      const t = hi === null ? 0 : Math.min(Math.max((hi + 120) / 50, 0.03), 1);
      const me = f === m.cur;
      return '<div class="fl' + (me ? ' here' : '') + '" title="' +
        (hi === null ? '无信号值' : '最强 ' + hi + ' / 最弱 ' + lo + ' dBm') + '">' +
        '<span class="fk">' + floorName(f) + '</span>' +
        '<span class="fbar"><i style="width:' + (t * 100).toFixed(0) + '%;background:' +
        (hi === null ? C.dim : rsrpColor(hi)) + '"></i></span>' +
        '<span class="fb" style="color:' + (hi === null ? C.dim : C.good) + '">' + (hi === null ? '--' : hi) + '</span>' +
        '<span class="fn">' + b.n + '点' + (me ? ' · 你在这' : '') + '</span>' +
        '</div>';
    }).join('') +
    (hasAlt ? '' : '<div class="hint">无 GPS 海拔：请到空旷处等待一次 GPS 定位</div>') +
    (absFloor() ? '' : (hasAlt && keys.length < 2 ? '<div class="hint">只有一层：上下楼（差 ' + FH + 'm）才会分层；也可手动指定楼层</div>' : ''));
}

/* ---------- 高度剖面图：横轴=水平距离，竖轴=海拔 ---------- */
function drawProfile(pts, here) {
  const cv = $('profile');
  const W = cv.width, H = cv.height, c = cv.getContext('2d');
  c.fillStyle = '#0f151c'; c.fillRect(0, 0, W, H);
  // 高度来源：GPS 海拔优先，没有就用气压换算（相对第一个点），室内也能量
  let pRef = null;
  for (const p of pts) { if (p.pres !== null) { pRef = p.pres; break; } }
  const altOf = (p) => p.alt !== null ? p.alt : (p.pres !== null && pRef !== null ? baroH(p.pres, pRef) : null);
  const g = pts.filter((p) => altOf(p) !== null && p.lat !== null);
  if (g.length < 2) {
    cv.style.display = 'none';   // 没有高度数据就整块收起，别留空盒子
    return;
  }
  cv.style.display = '';
  let d = 0; const xs = [0];
  for (let i = 1; i < g.length; i++) { d += dist(g[i - 1], g[i]); xs.push(d); }
  // 原地站着时距离几乎为 0，改用时间轴，否则整图挤成一条线
  const useTime = d < 5;
  if (useTime) g.forEach((p, i) => { xs[i] = i; });
  const maxX = useTime ? Math.max(g.length - 1, 1) : d;
  const alts = g.map(altOf);
  const ref = absFloor() ? fBase.alt : (here && here.alt !== null ? here.alt : alts[alts.length - 1]);
  const off = (k) => absFloor() ? floorLabel(fBase.n + k) : (k === 0 ? '0' : (k > 0 ? '+' + k : '' + k));
  // GPS 海拔抖 ±1.5 m：五点平滑后再画，否则剖面是一团毛刺
  const sm = alts.map((_, i) => {
    const w = alts.slice(Math.max(0, i - 2), i + 3);
    return w.reduce((x, y) => x + y, 0) / w.length;
  });
  let lo = Math.min(...sm), hi = Math.max(...sm);
  // 至少展开 2 层高，单层时不会把 ±1.5 m 拖满整轴
  const mid = (lo + hi) / 2, half = Math.max((hi - lo) * 0.6, FH);
  lo = mid - half; hi = mid + half;
  const pl = 52, pr = 12, pt = 26, pb = 26;
  const X = (x) => pl + (x / maxX) * (W - pl - pr);
  const Y = (a) => H - pb - ((a - lo) / (hi - lo)) * (H - pb - pt);

  for (let k = Math.ceil((lo - ref) / FH); k <= Math.floor((hi - ref) / FH); k++) {
    const y = Y(ref + k * FH);
    c.strokeStyle = k === 0 ? '#3a5470' : '#1b2530'; c.lineWidth = 1;
    c.beginPath(); c.moveTo(pl, y); c.lineTo(W - pr, y); c.stroke();
    c.fillStyle = k === 0 ? C.accent : '#7d8b9a'; c.font = '13px sans-serif'; c.textAlign = 'right';
    c.fillText(off(k), pl - 6, y + 4);
  }
  c.strokeStyle = '#3a4855'; c.lineWidth = 2; c.beginPath();
  g.forEach((p, i) => { const x = X(xs[i]), y = Y(sm[i]); i ? c.lineTo(x, y) : c.moveTo(x, y); });
  c.stroke();
  g.forEach((p, i) => { c.fillStyle = rsrpColor(p.rsrp); c.beginPath(); c.arc(X(xs[i]), Y(sm[i]), 5, 0, 7); c.fill(); });
  c.fillStyle = '#7d8b9a'; c.font = '13px sans-serif'; c.textAlign = 'left';
  c.fillText(useTime
    ? '高度剖面 · 原地未移动，横轴=采样序号（共 ' + g.length + ' 个） · 海拔 ' + lo.toFixed(1) + '~' + hi.toFixed(1) + ' m'
    : '高度剖面 · 走了 ' + d.toFixed(0) + ' m · 海拔 ' + lo.toFixed(1) + '~' + hi.toFixed(1) + ' m', 8, 15);
}

/* ---------- 信号强度面板 ---------- */
function renderHunt(s) {
  const hunt = !!s.hunt;
  $('btnHunt').className = 'toggle ' + (hunt ? 'on' : 'off');
  setIcon($('btnHunt'), hunt ? 'recOn' : 'rec');
  $('huntHint').textContent = hunt ? '记录中：走动可绘出信号热区' : '未开启，开启后边走边记，找最强/最弱点';

  const main = (s.p || [])[0] || {};
  const cur = val(main.rsrp) !== null ? val(main.rsrp) : val(main.lrsrp);
  const L = (s.loc || '').split(',');
  const here = val(L[0]) !== null && val(L[1]) !== null
    ? { lat: val(L[0]), lon: val(L[1]), acc: val(L[2]), alt: val(L[3]) } : null;

  // 手动指定楼层：fn = 所在层号，fa = 设定时的基准海拔
  // fn 有值而 fa 为空 = 设定时没有 GPS 海拔：只记住层号，暂时无法换算
  const fN = val(s.fn);
  fBase = { n: fN === null || fN === 0 ? null : fN, alt: val(s.fa), p0: val(s.fp) };
  pNow = val(s.pres); pAge = val(s.prage);
  curHere = here;
  const fh = val(s.fh);
  if (fh !== null && fh >= 1.5 && fh <= 9) FH = fh;
  curAcc = here && here.acc !== null ? here.acc : null;
  const accMark = curAcc === null ? '○' : curAcc <= 8 ? '●' : curAcc <= 20 ? '◆' : '○';
  $('locInfo').textContent = here
    ? '定位 ' + accMark + ' ±' + curAcc.toFixed(curAcc < 10 ? 1 : 0) + 'm · ' + here.lat.toFixed(5) + ', ' + here.lon.toFixed(5)
    : '定位 ○ 无 —— 点精确定位重取';
  $('locInfo').style.color = curAcc === null ? C.bad : curAcc <= 8 ? C.good : curAcc <= 20 ? C.mid : C.bad;
  $('btnFix').className = 'ghost' + (curAcc !== null && curAcc <= 8 ? ' on' : '');
  const absF = fBase.alt !== null;
  const curKey = curFloorKey();

  // 同层筛选：只对本层统计最强/最弱，避免上下楼混算
  const hasAlt = canFloor();
  const flat = floorOnly && hasAlt
    ? tracks.filter((p) => { const k = floorOfPoint(p); return k === null || k === curKey; })
    : tracks;

  const withR = flat.filter((p) => p.rsrp !== null);
  const best = withR.reduce((a, x) => (!a || x.rsrp > a.rsrp ? x : a), null);
  const worst = withR.reduce((a, x) => (!a || x.rsrp < a.rsrp ? x : a), null);

  // 高度只认真实数据：气压计（准，室内可用）> GPS 海拔（室外且见过天）> 无
  const pFresh = pNow !== null && pAge !== null && pAge <= 90;
  const hInfo = pFresh
    ? '气压 ' + pNow.toFixed(2) + ' hPa' + (fBase.p0 !== null ? ' · 基准 ' + fBase.p0.toFixed(2) : '') + (pAge > 20 ? '（' + pAge + 's 前）' : '')
    : here && here.alt !== null ? '海拔 ' + here.alt.toFixed(1) + ' m' : '无高度数据';
  $('floorInfo').textContent = hasAlt
    ? hInfo + (curKey !== null ? ' · 当前 ' + floorLabel(curKey) : '') + ' · 本层 ' + flat.length + '/' + tracks.length + ' 点'
    : hInfo + ' · 楼层不可用：按 + 设「我在几楼」并取一次气压/GPS';
  $('floorInfo').style.color = hasAlt ? '' : C.mid;

  // 手动楼层显示
  const showKey = curKey !== null ? curKey : (absF ? fBase.n : null);
  $('floorNo').textContent = showKey !== null ? floorLabel(showKey) : '--';
  $('floorTip').textContent = curKey !== null
    ? '层高 ' + FH.toFixed(1) + 'm · 基准 ' + (fBase.p0 !== null ? fBase.p0.toFixed(2) + ' hPa' : fBase.alt.toFixed(1) + ' m')
    : fBase.n !== null ? '已记 ' + floorLabel(fBase.n) + ' 作参考，但无高度数据：楼层号不会自动跟随'
    : '在几楼就按 + 设到几楼；需要气压计或 GPS 海拔才能自动换层';
  $('fhBtn').innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 4v16"/><path d="M6 10l-3-3M6 14l-3 3M18 10l3-3M18 14l3 3"/></svg><span class="t">' + FH.toFixed(1) + '</span>';
  scene = (s.scene || '').trim();
  $('sceneInfo').textContent = '场景 ' + (scene || '默认') + (pFresh ? ' · 气压计 ✓' : '');
  $('btnFloor').className = 'ghost' + (floorOnly && hasAlt ? ' on' : '');

  // 实时读数也要参与最强/最弱：只有几个旧点时，当前可能就是最强
  const curBest = cur !== null && (!best || cur > best.rsrp);
  const curWorst = cur !== null && (!worst || cur < worst.rsrp);
  const bestRsrp = curBest ? cur : (best ? best.rsrp : null);
  $('huntNow').textContent = '当前 ' + (cur === null ? '--' : cur + ' dBm');
  $('huntDrop').textContent = '落差 ' + (bestRsrp !== null && cur !== null ? Math.max(bestRsrp - cur, 0) + ' dB' : '-- dB');
  $('bestVal').textContent = bestRsrp !== null ? bestRsrp + ' dBm' : '--';
  $('bestVal').style.color = C.good;
  $('bestPos').textContent = curBest ? '就在你脚下（现在最强）' : best ? posText(best, here) : '无数据';
  $('worstVal').textContent = curWorst ? cur + ' dBm' : worst ? worst.rsrp + ' dBm' : '--';
  $('worstVal').style.color = C.bad;
  $('worstPos').textContent = curWorst ? '就在你脚下（现在最弱）' : worst ? posText(worst, here) : '无数据';
  $('trackInfo').textContent = '轨迹 ' + tracks.length + ' 点' + (best && worst ? ' · 跨度 ' + (best.rsrp - worst.rsrp) + ' dB' : '');
  const fmtDir = (d) => d === null ? '--' : COMPASS[Math.round(d / 45) % 8] + ' ' + d.toFixed(0) + '° ' + arrow(d);
  $('dirInfo').textContent = '朝向 ' + fmtDir(compassDeg) + ' · 行进 ' + fmtDir(headingDeg());
  renderFloors(here);

  // 单个绘图出错不能拖垮整块界面：把原因写到日志里
  try { drawMap(tracks, cur, here, flat); } catch (e) { $('log').textContent = '地图错误：' + e.message; }
  try { drawProfile(tracks, here); } catch (e) { $('log').textContent = '剖面错误：' + e.message; }
  if (cur !== null && best && cur !== prevRsrp && prevRsrp !== null) { /* 趋势由落差体现 */ }
  prevRsrp = cur;
}

/* ---------- 日志 ---------- */
function renderLog(s) {
  const jam = (s.jam || '').split(';').filter(Boolean).slice(-3);
  $('log').textContent =
    '模式 ' + s.mode + ' · 守护 ' + (s.run ? '运行中' : '未运行') + ' · 刷新 ' + (s.rate > 0 ? s.rate + 's' : '自适应') + ' · ' + s.ts +
    (jam.length ? '\n' + jam.join('\n') : '');
}

/* ---------- 采样 ---------- */
async function poll() {
  if (busy || document.hidden) return;
  busy = true;
  try {
    const s = JSON.parse(await sh('sh ' + CTL + ' status'));
    last = s;
    if (val(s.rate) !== null && !ratePicked) rate = val(s.rate);
    render(s.p || []);
    renderHunt(s);
    renderLog(s);
    markRateButton();
    $('dot').className = 'dot ' + (s.run ? 'on' : 'off');
    $('ts').textContent = (s.ts || '').split(' ')[1] || s.ts || '--:--:--';
    $('btnAuto').className = 'toggle ' + (s.auto ? 'on' : 'off');
    $('autoHint').textContent = s.auto ? '自动 · ' + s.mode + (s.why ? ' · ' + s.why : '') : '关闭';
  } catch (e) {
    $('log').textContent = '错误：' + e.message;
  } finally {
    busy = false;
  }
}

function markRateButton() {
  document.querySelectorAll('#rateRow button').forEach((b) => {
    b.classList.toggle('on', (b.dataset.rate === '0' && rate === 0) || +b.dataset.rate === rate);
  });
}

async function refreshTrack() {
  try {
    tracks = parseTrack(await sh('tail -n 400 ' + DIR + '/hunt.csv'));
    if (last) renderHunt(last);
  } catch (e) { /* 文件还没生成 */ }
}

function loop() {
  poll().then(() => { clearTimeout(timer); timer = setTimeout(loop, rate > 0 ? rate * 1000 : 1200); });
}

const run = async (cmd) => { $('log').textContent = '执行中…'; try { await sh(cmd); } catch (e) { $('log').textContent = '错误：' + e.message; return; } await poll(); if (last) refreshTrack(); };

document.querySelectorAll('#rateRow button').forEach((b) => b.addEventListener('click', async () => {
  rate = +b.dataset.rate; ratePicked = true;
  await run('sh ' + CTL + ' rate ' + rate);
  markRateButton();
  clearTimeout(timer); loop();
}));

$('btnHunt').addEventListener('click', () => run('sh ' + CTL + ' hunt ' + (last && last.hunt ? 'off' : 'on')));
$('btnAuto').addEventListener('click', () => run('sh ' + CTL + ' auto ' + (last && last.auto ? 'off' : 'on')));
$('btn5g').addEventListener('click', () => run('sh ' + CTL + ' set5g'));
$('btnLte').addEventListener('click', () => run('sh ' + CTL + ' setlte'));
$('btnMark').addEventListener('click', () => {
  const name = prompt('给这个位置起个名字', '位置' + (tracks.length || 1));
  if (name) run('sh ' + CTL + ' mark "' + name.replace(/"/g, '') + '"');
});
$('btnFloor').addEventListener('click', () => { floorOnly = !floorOnly; if (last) renderHunt(last); });
// 楼层：− / + 按层调整（未设定时以 1 楼为起点，基准取当前海拔）；点数字直接输入
function shiftFloor(d) {
  const n = fBase.n === null ? 1 : fBase.n + d;
  run('sh ' + CTL + ' floor ' + n);
}
$('btnFloorUp').addEventListener('click', () => shiftFloor(1));
$('btnFloorDown').addEventListener('click', () => shiftFloor(-1));
$('floorNo').addEventListener('click', () => {
  const v = prompt('你在几楼？（填数字，例如 3；填 off 取消）', fBase.n === null ? 1 : fBase.n);
  if (v === null) return;
  run('sh ' + CTL + ' floor ' + (v.trim() === '' ? 'off' : v.trim()));
});
$('btnExport').addEventListener('click', () => run('sh ' + CTL + ' export'));
// 精确定位：开定位开关 + 等一次更准的 fix（最多 6 s），客户端给 25 s 超时
$('btnFix').addEventListener('click', async () => {
  $('log').textContent = '正在定位…若没有 GPS 会拉起地图 App 唤醒卫星，再自动切回本页';
  try { await sh('sh ' + CTL + ' fix 8', 45000); } catch (e) { $('log').textContent = '错误：' + e.message; return; }
  await poll(); if (last) refreshTrack();
  // 结果必须说人话：拿到什么精度、拿不到怎么办
  $('log').textContent = curAcc === null
    ? '定位失败：没有可用位置（定位开关或 App 权限被关）'
    : curAcc <= 8 ? 'GPS 精定位 ±' + curAcc.toFixed(1) + 'm'
    : curAcc <= 20 ? '融合定位 ±' + curAcc.toFixed(0) + 'm'
    : '仍无 GPS：±' + curAcc.toFixed(0) + 'm 网络定位。手机只在有 App 请求定位时才开卫星——先打开地图/天气 App 停 3 秒，再点一次。';
});
// 层高：点一下在常见场景间循环，也可直接输入具体米数
const FH_PRESET = [3.0, 2.9, 3.8, 4.5, 5.0, 3.5];
$('fhBtn').addEventListener('click', () => {
  const i = FH_PRESET.findIndex((v) => Math.abs(v - FH) < 0.05);
  const next = FH_PRESET[(i + 1) % FH_PRESET.length];
  const v = prompt('层高（米）—— 点确定用 ' + next + 'm，也可直接输入\n住宅 2.9 / 写字楼 3.8 / 商场 4.5 / 地库 3.5', next);
  if (v === null) return;
  const x = parseFloat(v);
  if (!(x >= 1.5 && x <= 9)) { $('log').textContent = '层高需在 1.5~9 m 之间'; return; }
  run('sh ' + CTL + ' floorh ' + x);
});
$('btnReload').addEventListener('click', () => { refreshTrack(); poll(); });
$('btnScene').addEventListener('click', () => {
  const v = prompt('场景/区域名（切换会存档当前轨迹并重置楼层基准）\n例如：家 / 公司 / 商场A / 地库', scene || '默认');
  if (v === null) return;
  const name = v.trim();
  if (!name) { $('log').textContent = '场景名不能为空'; return; }
  run('sh ' + CTL + " scene '" + name.replace(/'/g, '') + "'").then(() => refreshTrack());
});
$('btnStop').addEventListener('click', async () => {
  if (!confirm('停用：关闭自动切网与轨迹记录，后台停止采样。确定？')) return;
  await run('sh ' + CTL + ' stop');
  $('log').textContent = '已停用：后台不再采样，网络掩码已还原。点自动或记录可重新开启。';
});

document.addEventListener('visibilitychange', () => { if (!document.hidden) { refreshTrack(); poll(); } });
initCompass();
refreshTrack();
loop();
setInterval(refreshTrack, 5000);