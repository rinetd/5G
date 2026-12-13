// 5G 信号台 WebUI：SukiSU/KernelSU 回调式桥（ksu.exec(cmd, opts, 回调名)）
const DIR = '/data/adb/nrsignal/data';
const CTL = '/data/adb/modules/nr_signal_monitor/bin/nrctl.sh';

const $ = (id) => document.getElementById(id);
let hist = {};          // 每卡 RSRP 走势
let tracks = [];        // hunt.csv → {ts,lat,lon,acc,alt,rsrp,sinr,reg,pres}
let last = null;        // 最近一次 status
let busy = false;
let rate = 0;           // 0 = 自适应
let ratePicked = false; // 用户手动选过刷新率后不再被 status 覆盖
let timer = 0;
let prevRsrp = null;
let floorOnly = true;    // 只看本层（需高度/气压）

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
const ICONS = {
  rec: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 3a9 9 0 1 0 9 9"/><path d="M12 7a5 5 0 1 0 5 5"/><circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none"/></svg>',
  recOn: '<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" stroke="none"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>',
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
const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

/* ---------- 楼层：高度与去漂移 ---------- */
let FH = 3.0;
let fBase = { n: null, alt: null, p0: null };  // 手动指定：N 楼 = 海拔 alt / 气压 p0
let curAcc = null;     // 当前定位水平精度（米），null=无定位
let curHere = null;    // 本次渲染的当前位置
let calibPin = null;   // 本次会话校准落点（优先作为“你在这里”）
let curRaw = null;     // 原始 GPS（未校正），用于校准偏移判定
let panE = 0, panN = 0;      // 普通模式手动平移（东/北，米）；0=自动跟随视角
let autoView = true;         // 自动视角：跟随当前位置
let pxPerM = 1;              // 当前比例尺：像素/米
let pNow = null;       // 当前气压 hPa
let pAge = null;       // 气压数据年龄（秒）
let compassDeg = null; // 手机朝向（真实罗盘，0=北）
let mapUp = 'S';        // 地图固定朝向：'S'=南上（默认），'N'=北上；点击指北针切换
let amapTok = '';       // 高德瓦片 key（在设置里填入后开启底图）
let mapBg = null;       // 高德底图图层容器
let mapZoom = 1;        // 地图手动缩放倍数（1=自动适配）
let mapLayer = 'road';  // 底图图层：'road' 路网 / 'sat' 卫星影像
let view = null;        // 最近一次地图视图参数（点击反算经纬度用）
let pickMode = false;   // 校准位置模式（拖动地图、中央图钉对准真实位置）
let panLat = 0, panLon = 0;   // 手动平移（校准模式下的地图中心偏移，度）
let compassAt = 0;     // 最近一次收到真实罗盘事件的时间
let scene = '';        // 场景/区域名
let FL = { key: () => null, cur: null, has: false };  // 本次渲染的楼层映射

function baroH(p, p0) { return 44330 * (1 - Math.pow(p / p0, 0.190295)); }  // 相对 p0 的高度差（米）
// 死区：GPS 海拔抖 ±1.5 m，不足 0.8 层不算换层
function floorIdx(alt, ref) {
  const rel = alt - ref;
  if (Math.abs(rel) < FH * 0.8) return 0;
  return Math.round(rel / FH);
}
const hasAltBase = () => fBase.alt !== null;
const hasPressBase = () => fBase.p0 !== null;
const absFloor = () => hasAltBase() || hasPressBase();   // 绝对楼层号（而非相对本层）
const pressFresh = () => pNow !== null && pAge !== null && pAge <= 90;
function canFloor() {
  if (hasPressBase()) return true;
  if (hasAltBase()) return !!(curHere && curHere.alt !== null);
  return !!(curHere && curHere.alt !== null);
}
// 楼层名：绝对模式 n>0 是普通层、<=0 是地下层 B1/B2
function floorLabel(k) { return k > 0 ? k + 'F' : 'B' + (1 - k); }
function floorName(f) {
  if (f === null) return '无高度';
  if (absFloor()) return floorLabel(f);
  return f === 0 ? '本层' : (f > 0 ? '上 ' + f + ' 层' : '下 ' + (-f) + ' 层');
}
/* 核心：把每个点映射到楼层。
   气压随天气缓慢漂移（半小时能飘好几层），若直接用绝对差会“坐到 25 楼”。
   做法：对气压高度做“线性去趋势”——扣掉随时间缓慢变化的漂移，只保留真实的
   上下楼台阶，再把台阶按层高归并成楼层。当前楼层用最近若干点的中位数同样去趋势。 */
function computeFloors() {
  // 有 GPS 海拔基准：直接用海拔，最稳
  if (hasAltBase() && curHere && curHere.alt !== null) {
    const key = (p) => (p.alt === null ? null : fBase.n + floorIdx(p.alt, fBase.alt));
    return { key, cur: fBase.n + floorIdx(curHere.alt, fBase.alt), has: true };
  }
  if (hasPressBase()) {
    const pts = tracks.filter((p) => p.pres !== null && p.pres !== undefined);
    // 顺序阈值跟踪：每点先按“相对当前楼层基准”的高度判定是否真的升降了整层（需超 0.6FH 且确认）；
    // 没跨层时基准慢慢跟随天气漂移（防止缓慢漂移被当成楼层）；一旦确认换层则基准直接跳到新高度
    // （避免把真实爬升再慢慢吸收掉）。这样 4F→5F→6F 能得到正确的绝对楼层。
    const DEAD = FH * 0.6, CONFIRM = FH * 0.45;
    let base = null, curF = fBase.n, lastH = null;
    const keyMap = new Map();
    for (const p of pts) {
      const h = baroH(p.pres, fBase.p0);           // 相对基准点的绝对高度（米）
      if (base === null) { base = h; lastH = h; }
      else {
        const d = h - lastH;
        if (Math.abs(d) < DEAD) base += d * 0.12;   // 没跨层：基准慢慢跟（消天气漂移）
        else if (Math.abs(h - base) >= FH - CONFIRM && Math.abs(d) >= DEAD * 0.5) {
          curF = curF + Math.round((h - base) / FH); base = h;   // 确认换层：在当前楼层上累加
        }
        lastH = h;
      }
      keyMap.set(p, curF);
    }
    // 当前楼层：以最后确认的楼层为准（实时轻微变化不跳层，避免抖动）
    const cur = curF;
    const key = (p) => { if (p.pres === null || p.pres === undefined) return null; return keyMap.has(p) ? keyMap.get(p) : curF; };
    return { key, cur, has: true };
  }
  // 无基准：只能拿 GPS 海拔做相对本层（0 = 本层）
  if (curHere && curHere.alt !== null) {
    const key = (p) => (p.alt === null ? null : floorIdx(p.alt, curHere.alt));
    return { key, cur: 0, has: true };
  }
  return { key: () => null, cur: null, has: false };
}

/* ---------- 定位校正 ---------- */
/* 把系统定位纠正到米级：
   1) anchor 人工基准点：服务端已算好“真值−系统定位”的固定偏移(dx,dy)，所有定位加偏移
   2) Wi-Fi 指纹：同地指纹匹配度高（≥0.6）时，坐标直接吸附到已知点（精度更好） */
function applyCalib(here, cal) {
  if (!here || !cal) return here;
  try {
    const a = cal.anchor, w = cal.wifi, wm = val(cal.wifiMatch);
    // 校准优先级：最后一次校准坐标 > Wi-Fi 指纹命中 > 锚点平移
    // 1) 校准点（坐标以最后一次校准为准；同场景多次校准只是累积指纹，不改坐标）
    const pin = calibPin && val(calibPin.lat) !== null ? calibPin
              : (w && val(w.lat) !== null ? { lat: val(w.lat), lon: val(w.lon) } : null);
    if (pin) {
      // 相对原始 GPS 的位移：用于“走动后仍带偏移”跟随，而不是死钉在校准点
      const dLat = here.lat - (calibPin ? calibPin.rawLat : here.lat);
      const dLon = here.lon - (calibPin ? calibPin.rawLon : here.lon);
      const move = Math.hypot(dLat * 111320, dLon * 111320 * Math.cos(here.lat * Math.PI / 180));
      // 原地（<60m）：精确落在校准点；走远了：按 GPS 位移平移（保持校准偏差）
      const lat = move < 60 ? pin.lat : pin.lat + dLat;
      const lon = move < 60 ? pin.lon : pin.lon + dLon;
      return { lat: lat, lon: lon, acc: Math.min(here.acc || 99, val(cal.accWifi) || 5),
               alt: here.alt, src: 'wifi', mv: move };
    }
    // 2) 锚点平移
    if (a && val(a.lat) !== null) {
      const dx = val(a.dx) || 0, dy = val(a.dy) || 0;
      return { lat: here.lat + dx, lon: here.lon + dy,
               acc: Math.min(here.acc || 99, val(cal.accAnchor) || 4), alt: here.alt, src: 'anchor' };
    }
  } catch (e) {}
  return here;
}

/* ---------- 坐标转换：WGS-84 ↔ GCJ-02（高德瓦片用 GCJ-02） ---------- */
const _PI = Math.PI, _a = 6378245.0, _ee = 0.00669342162296594323;
function _outOfChina(lat, lon) { return lon < 72.004 || lon > 137.8347 || lat < 0.8293 || lat > 55.8271; }
function _tLat(x, y) {
  let r = -100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
  r += (20 * Math.sin(6 * x * _PI) + 20 * Math.sin(2 * x * _PI)) * 2 / 3;
  r += (20 * Math.sin(y * _PI) + 40 * Math.sin(y / 3 * _PI)) * 2 / 3;
  r += (160 * Math.sin(y / 12 * _PI) + 320 * Math.sin(y * _PI / 30)) * 2 / 3;
  return r;
}
function _tLon(x, y) {
  let r = 300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
  r += (20 * Math.sin(6 * x * _PI) + 20 * Math.sin(2 * x * _PI)) * 2 / 3;
  r += (20 * Math.sin(x * _PI) + 40 * Math.sin(x / 3 * _PI)) * 2 / 3;
  r += (150 * Math.sin(x / 12 * _PI) + 300 * Math.sin(x / 30 * _PI)) * 2 / 3;
  return r;
}
function wgs2gcj(lat, lon) {
  if (_outOfChina(lat, lon)) return [lat, lon];
  let dLat = _tLat(lon - 105, lat - 35), dLon = _tLon(lon - 105, lat - 35);
  const radLat = lat / 180 * _PI; let magic = Math.sin(radLat); magic = 1 - _ee * magic * magic;
  const sm = Math.sqrt(magic);
  dLat = (dLat * 180) / ((_a * (1 - _ee)) / (magic * sm) * _PI);
  dLon = (dLon * 180) / (_a / sm * Math.cos(radLat) * _PI);
  return [lat + dLat, lon + dLon];
}
function wgs2webm(lat, lon) {   // WGS-84 → Web Mercator 归一化 [0,1]
  const x = (lon + 180) / 360;
  const s = Math.sin(lat * _PI / 180);
  const y = 0.5 - Math.log((1 + s) / (1 - s)) / (4 * _PI);
  return [x, y];
}

/* ---------- 高德底图（GCJ-02 瓦片，叠加在轨迹层下；南上时整组旋转） ---------- */
function tileUrl(z, x, y) {
  const n = Math.pow(2, z);
  const xx = ((x % n) + n) % n;
  if (mapLayer === 'esri') {
    // Esri 全球卫星影像（最高 z=19，比高德更深一级；无偏移，直接 WGS-84）
    return 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/' + z + '/' + y + '/' + xx;
  }
  if (mapLayer === 'sat') {
    // 高德卫星影像（GCJ-02，最高 z=18）
    return 'https://webst0' + (1 + (xx % 4)) + '.is.autonavi.com/appmaptile?style=6&x=' + xx + '&y=' + y + '&z=' + z;
  }
  // 高德路网图（含道路/建筑/标注，GCJ-02，最高 z=18）
  return 'https://webrd0' + (1 + (xx % 4)) + '.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x=' + xx + '&y=' + y + '&z=' + z;
}
// 瓦片池：DOM 只建一次，拖动/平移时只改 transform（GPU 合成，不重排、不重载图）
const _bgPool = { sig: '', imgs: [], grid: new Map(), layer: '' };
function renderMapBg(cLat, cLon, scale, W, H) {
  const bg = $('mapbg'); if (!bg) return;
  if (!amapTok) { bg.style.display = 'none'; $('map').style.background = '#0f151c'; return; }
  bg.style.display = ''; $('map').style.background = 'transparent';
  const cvEl = $('map');
  const rect = cvEl.getBoundingClientRect();
  const Wd = Math.round(rect.width), Hd = Math.round(rect.height);
  if (!Wd || !Hd) { bg.style.display = 'none'; return; }
  const mPerDegLon = 111320 * Math.cos(cLat * Math.PI / 180);
  const mPerPx = (mPerDegLon / scale) * (W / Wd);
  const coslat = Math.cos(cLat * Math.PI / 180);
  let z = Math.round(Math.log2(156543.03392 * coslat / mPerPx));
  const zMax = mapLayer === 'esri' ? 19 : 18;
  z = Math.max(3, Math.min(zMax, z));
  // 瓦片被放大超过 1.6 倍会发虚：若还有更高级别就升一级
  let mpp = 156543.03392 * coslat / Math.pow(2, z);
  while (z < zMax && 256 * mpp / mPerPx > 410) { z++; mpp = 156543.03392 * coslat / Math.pow(2, z); }
  const tileSize = Math.max(64, 256 * mpp / mPerPx);
  const [gla, glo] = mapLayer === 'esri' ? [cLat, cLon] : wgs2gcj(cLat, cLon);
  const [cw, ch] = wgs2webm(gla, glo);
  const n = Math.pow(2, z);
  const tx = cw * n, ty = ch * n;
  const halfW = Wd / 2, halfH = Hd / 2;
  const diag = Math.ceil(Math.max(halfW, halfH) / tileSize) + 1;
  const cols = diag * 2 + 1;

  // 网格结构（z/瓦片像素/画布尺寸/图层/朝向）变化时才重建 DOM
  const sig = z + '|' + Math.round(tileSize) + '|' + Wd + 'x' + Hd + '|' + mapUp + '|' + mapLayer + '|' + cols;
  const pool = _bgPool;
  if (pool.sig !== sig) {
    const wrap = document.createElement('div');
    wrap.className = 'mapinner';
    wrap.style.transform = 'rotate(' + (mapUp === 'S' ? '180deg' : '0deg') + ')';
    const frag = document.createDocumentFragment();
    pool.imgs = []; pool.grid.clear();
    const sz = (tileSize + 1).toFixed(1) + 'px';
    for (let dy = -diag; dy <= diag; dy++) {
      for (let dx = -diag; dx <= diag; dx++) {
        const im = document.createElement('img');
        im.draggable = false;
        im.referrerPolicy = 'no-referrer-when-downgrade';
        im.style.cssText = 'position:absolute;left:0;top:0;width:' + sz + ';height:' + sz +
                           ';will-change:transform;image-rendering:auto';
        im.dataset.t = '';
        pool.imgs.push({ el: im, dx: dx, dy: dy });
        frag.appendChild(im);
      }
    }
    wrap.appendChild(frag);
    bg.textContent = '';
    bg.appendChild(wrap);
    pool.sig = sig;
  }

  // 每帧只更新 transform 与必要时的 src（拖动丝滑的关键）
  const baseX = Math.floor(tx), baseY = Math.floor(ty);
  let changed = 0;
  for (const it of pool.imgs) {
    const txi = baseX + it.dx, tyi = baseY + it.dy;
    const sx = halfW + (txi - tx) * tileSize;
    const sy = halfH + (tyi - ty) * tileSize;
    it.el.style.transform = 'translate3d(' + sx.toFixed(1) + 'px,' + sy.toFixed(1) + 'px,0)';
    const valid = tyi >= 0 && tyi < n && txi >= 0 && txi < n;
    const t = valid ? (z + '/' + txi + '/' + tyi) : '';
    if (t !== it.el.dataset.t) {
      it.el.dataset.t = t;
      if (valid) { it.el.src = tileUrl(z, txi, tyi); it.el.style.visibility = ''; }
      else it.el.style.visibility = 'hidden';
      changed++;
    }
  }
}

function posText(p, here) {
  if (!p) return '无位置';
  if (!here) return '没有定位';
  const d = dist(here, p);
  const fk = FL.key(p);
  const cur = FL.cur;
  const fl = fk === null || fk === cur ? ''
    : absFloor() ? ' · ' + floorLabel(fk)
    : ' · ' + (fk > cur ? '上 ' : '下 ') + Math.abs(fk - cur) + ' 层';
  const bad = curAcc !== null && curAcc > 12;
  if (d < Math.max(8, curAcc || 0)) return '就在你脚下' + fl;
  const g = COMPASS[Math.round(bearing(here, p) / 45) % 8];
  return '在我' + g + '方 ' + (bad ? '约 ' : '') + d.toFixed(0) + ' m' + fl;
}

/* ---------- 手机朝向：系统罗盘 ---------- */
function initCompass() {
  const on = (e) => {
    let h = null;
    if (typeof e.webkitCompassHeading === 'number' && !isNaN(e.webkitCompassHeading)) {
      h = e.webkitCompassHeading;                 // iOS：已是顺时针方位角
    } else if (e.absolute === true && e.alpha !== null && e.alpha !== undefined) {
      h = 360 - e.alpha;                          // 绝对方向：alpha 逆时针，转成顺时针
    }
    // 非绝对事件（alpha 相对任意基准）不可信——忽略，避免指北针乱转
    if (h === null || isNaN(h)) return;
    compassDeg = ((h % 360) + 360) % 360; compassAt = Date.now();
  };
  window.addEventListener('deviceorientationabsolute', on, true);
  window.addEventListener('deviceorientation', on, true);
}
function headingDeg() {
  const g = tracks.filter((p) => p.lat !== null);
  for (let i = g.length - 1; i > 0 && i > g.length - 12; i--) {
    if (dist(g[i - 1], g[i]) >= 3) return bearing(g[i - 1], g[i]);
  }
  return null;
}
function arrow(deg) {
  const s = ['↑', '↗', '→', '↘', '↓', '↙', '←', '↖'];
  return s[Math.round(deg / 45) % 8];
}

/* ---------- 轨迹解析：ts,lat,lon,acc,alt,rsrp,sinr,reg,score,pres ---------- */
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
  if (amapTok) { c.clearRect(0, 0, W, H); }   // 有底图时画布透明，露出瓦片
  else { c.fillStyle = '#0f151c'; c.fillRect(0, 0, W, H); }
  c.strokeStyle = '#1b2530'; c.lineWidth = 1;
  for (let x = 0; x <= W; x += 40) { c.beginPath(); c.moveTo(x, 0); c.lineTo(x, H); c.stroke(); }
  for (let y = 0; y <= H; y += 40) { c.beginPath(); c.moveTo(0, y); c.lineTo(W, y); c.stroke(); }

  const geo = pts.filter((p) => p.lat !== null && p.lon !== null);
  const hasHere = !!(here && here.lat !== null && here.lon !== null);
  if (!geo.length && !hasHere) {
    // 没有任何坐标时：若在校位模式，仍以中心为默认点建立视图，保证拖动/图钉可用
    // 无定位/无轨迹：用上次已知中心，避免请求赤道 (0,0) 的瓦片
    const cLat0 = panLat || 35.0, cLon0 = panLon || 118.4;
    panLat = cLat0; panLon = cLon0;
    const pad0 = 40, span0 = 60 / 111320;
    const scale0 = Math.min((W - pad0 * 2) / span0, (H - pad0 * 2) / span0) * mapZoom;
    const yaw0 = mapUp === 'S' ? Math.PI : 0;
    view = { W, H, cLat: cLat0, cLon: cLon0, scale: scale0, yaw: yaw0,
             cY: Math.cos(yaw0), sY: Math.sin(yaw0) };
    try { renderMapBg(cLat0, cLon0, scale0, W, H); } catch (e) {}
    c.fillStyle = '#e6edf3'; c.font = 'bold 22px sans-serif'; c.textAlign = 'center';
    c.fillText(pickMode ? '拖动地图对准你的真实位置' : '没有位置数据', W / 2, H / 2 - 10);
    c.fillStyle = '#7d8b9a'; c.font = '18px sans-serif';
    c.fillText(pickMode ? '然后点下方「校准」' : '先点精确定位，再点记录开始采样', W / 2, H / 2 + 26);
    drawRose(W, H, c);
    return;
  }
  const pad = 40;
  const acc = hasHere && here.acc !== null ? here.acc : 0;
  const lats = geo.map((p) => p.lat).concat(hasHere ? [here.lat] : []);
  const lons = geo.map((p) => p.lon).concat(hasHere ? [here.lon] : []);
  let cLat, cLon;
  if (pickMode) {
    // 校准模式：视图中心就是准星位置（panLat/panLon 为绝对坐标），缩放锚定在准星
    cLat = panLat; cLon = panLon;
  } else if (hasHere) {
    // 跟随视角：以“你在这里”为中心，视野跟随走动（不会因轨迹变大而缩得很小）
    cLat = here.lat; cLon = here.lon;
    if (!autoView) {   // 手动拖动过：叠加平移量（米 → 度）
      cLat += panN / 111320;
      cLon += panE / (111320 * Math.cos(cLat * Math.PI / 180));
    }
  } else {
    cLat = (Math.min(...lats) + Math.max(...lats)) / 2;
    cLon = (Math.min(...lons) + Math.max(...lons)) / 2;
  }
  const mPerDegLat = 111320, mPerDegLon = 111320 * Math.cos(cLat * Math.PI / 180);
  // 视野：至少装下定位精度的 2.4 倍（否则所有点挤成一团、精度圈铺满整屏），也不小于 24 m
  // 视野：跟随模式下以当前位置为中心、固定半径；否则按轨迹包围盒
  const follow = !pickMode && hasHere;
  // 视野下限：至少 240m（对应高德 z=18 上限，再小瓦片会变成模糊色块）
  // 视野下限 240m：低于此值时瓦片需放大 2 倍以上（高德 z 上限 18），会明显发虚
  const minSpan = Math.max(240, acc * 3);
  const spanLat = follow ? minSpan / mPerDegLat
    : Math.max(Math.max(...lats) - Math.min(...lats), minSpan / mPerDegLat);
  const spanLon = follow ? minSpan / mPerDegLon
    : Math.max(Math.max(...lons) - Math.min(...lons), minSpan / mPerDegLon);
  const fitScale = Math.min((W - pad * 2) / spanLon, (H - pad * 2) / spanLat);
  const scale = fitScale * mapZoom;   // 手动缩放
  // 航向朝上（heading-up）：按手机朝向旋转坐标系，使“你面向的方向”永远指向屏幕上方。
  // 无罗盘时退回北向上。这样朝南时，朝南的那一侧就在屏幕上方。
  const yaw = mapUp === 'S' ? Math.PI : 0;   // 固定朝向：南上=整图旋转180°（东左·北下）
  const cY = Math.cos(yaw), sY = Math.sin(yaw);
  const xy = (p) => {
    const e = (p.lon - cLon) * scale, n = (p.lat - cLat) * scale;
    return { x: W / 2 + (e * cY - n * sY), y: H / 2 - (e * sY + n * cY) };
  };
  pxPerM = scale / mPerDegLon;   // 同步全局（供拖拽换算）
  view = { W, H, cLat, cLon, scale, yaw, cY, sY, mPerDegLat, mPerDegLon, pxPerM };   // 供手势/点击反算

  // 路径（按时间顺序）；校准模式下淡显，作为参照
  c.save();
  if (pickMode) { c.globalAlpha = 0.45; }
  c.strokeStyle = '#33414f'; c.lineWidth = 3; c.beginPath();
  geo.forEach((p, i) => { const q = xy(p); i ? c.lineTo(q.x, q.y) : c.moveTo(q.x, q.y); });
  c.stroke();
  c.restore();

  // 采样点：颜色=RSRP；异层点画空心环弱化
  const curK = FL.cur;
  geo.forEach((p) => {
    const q = xy(p);
    const pk = FL.key(p);
    const other = pk !== null && curK !== null && pk !== curK;
    c.fillStyle = rsrpColor(p.rsrp);
    c.beginPath(); c.arc(q.x, q.y, other ? 7 : 6, 0, 7);
    if (other) { c.save(); c.globalAlpha = 0.4; c.fill(); c.restore(); c.strokeStyle = rsrpColor(p.rsrp); c.lineWidth = 2; c.stroke(); }
    else c.fill();
  });

  // 最强/最弱（含实时读数）
  const st = (statPts || geo).filter((p) => p.rsrp !== null);
  let b = st.reduce((a, x) => (!a || x.rsrp > a.rsrp ? x : a), null);
  let w = st.reduce((a, x) => (!a || x.rsrp < a.rsrp ? x : a), null);
  if (cur !== null && hasHere) {
    if (!b || cur > b.rsrp) b = { lat: here.lat, lon: here.lon, alt: here.alt, rsrp: cur };
    if (!w || cur < w.rsrp) w = { lat: here.lat, lon: here.lon, alt: here.alt, rsrp: cur };
  }
  const lastPt = geo[geo.length - 1];
  const sameSpot = (p) => hasHere && p && p.lat !== null && Math.abs(p.lat - here.lat) < 1.2e-6 && Math.abs(p.lon - here.lon) < 1.2e-6;
  const bAtHere = sameSpot(b), wAtHere = sameSpot(w);
  const altTxt = (p) => {
    if (p.alt === null || p.alt === undefined || !absFloor()) return '';
    const k = FL.key(p);
    return k === null || k === curK ? '' : ' ' + floorLabel(k);
  };

  // —— 标签防重叠：先画标记点，再把文字排到最近的空旷位置并用引线指回 ——
  const taken = [];
  const boxHit = (r) => taken.some((t) => !(r.x + r.w < t.x || r.x > t.x + t.w || r.y + r.h < t.y || r.y > t.y + t.h));
  const place = (ax, ay, text, color) => {
    c.font = 'bold 16px sans-serif'; c.textAlign = 'center';
    const tw = c.measureText(text).width, th = 18;
    const offs = [[0, -20], [0, 24], [Math.round(tw / 2) + 18, -14], [-Math.round(tw / 2) - 18, -14],
                  [Math.round(tw / 2) + 18, 16], [-Math.round(tw / 2) - 18, 16], [0, -44], [0, 48]];
    let bx = ax, by = ay - 20, best = false;
    for (const [dx, dy] of offs) {
      const x = Math.min(Math.max(ax + dx, tw / 2 + 6), W - tw / 2 - 6);
      const y = Math.min(Math.max(ay + dy, 70), H - 8);
      const r = { x: x - tw / 2 - 4, y: y - th + 2, w: tw + 8, h: th + 2 };
      if (!boxHit(r)) { bx = x; by = y; best = true; taken.push(r); break; }
    }
    if (!best) { bx = Math.min(Math.max(ax, tw / 2 + 6), W - tw / 2 - 6); by = Math.min(Math.max(ay - 20, 70), H - 8); taken.push({ x: bx - tw / 2 - 4, y: by - th, w: tw + 8, h: th }); }
    if (Math.abs(bx - ax) > 2 || Math.abs(by - ay) > 2) {
      c.save(); c.strokeStyle = color; c.globalAlpha = 0.55; c.lineWidth = 1.5;
      c.beginPath(); c.moveTo(ax, ay); c.lineTo(bx, by - 6); c.stroke(); c.restore();
    }
    c.fillStyle = '#e6edf3'; c.textAlign = 'center'; c.fillText(text, bx, by);
    return { x: bx, y: by };
  };
  const near = (a, b) => a && b && b !== a && Math.hypot(xy(a).x - xy(b).x, xy(a).y - xy(b).y) < 26;
  // 标记点（彩色圆点）
  const dot = (p, color) => { const q = xy(p); c.fillStyle = color; c.beginPath(); c.arc(q.x, q.y, 8, 0, 7); c.fill(); c.strokeStyle = '#0f151c'; c.lineWidth = 2; c.stroke(); return q; };
  const showNow = lastPt && !near(lastPt, b) && !near(lastPt, w) && !(hasHere && Math.hypot(xy(lastPt).x - xy(here).x, xy(lastPt).y - xy(here).y) < 22);
  if (!pickMode) {
    if (b && !bAtHere) dot(b, C.good);
    if (w && w !== b && !wAtHere) dot(w, C.bad);
    if (showNow) dot(lastPt, C.accent);
  }

  // 你在这里（先占位，避免标签压住它）
  let hereQ = null;
  if (hasHere) {
    // 校准模式：绿点必须是“原始 GPS”坐标（未校正），才能看出与准星的真实偏差
    const gpsPt = (pickMode && curRaw) ? { lat: curRaw.lat, lon: curRaw.lon } : here;
    const q = xy(gpsPt); hereQ = q;
    if (q.x > -40 && q.x < W + 40 && q.y > -40 && q.y < H + 40) {
      if (pickMode) {
        // 校准模式：画出真实定位点（绿点）与准星的偏差，便于判断拖到哪
        const cx = W / 2, cy = H / 2;
        c.save(); c.setLineDash([5, 5]); c.strokeStyle = 'rgba(53,208,127,.85)'; c.lineWidth = 1.5;
        c.beginPath(); c.moveTo(cx, cy); c.lineTo(q.x, q.y); c.stroke(); c.restore();
        const dm = Math.hypot((q.x - cx) / pxPerM, (q.y - cy) / pxPerM);
        if (dm > 0.5) {
          c.font = 'bold 14px sans-serif'; c.textAlign = 'center'; c.fillStyle = 'rgba(53,208,127,.95)';
          c.fillText(dm.toFixed(0) + 'm', (cx + q.x) / 2, (cy + q.y) / 2 - 6);
        }
        // 真实定位点：绿点 + 小圈
        c.fillStyle = '#35d07f'; c.beginPath(); c.arc(q.x, q.y, 7, 0, 7); c.fill();
        c.strokeStyle = '#0b0f14'; c.lineWidth = 2; c.stroke();
        c.font = 'bold 13px sans-serif'; c.textAlign = 'center'; c.fillStyle = '#35d07f';
        c.fillText('GPS', q.x, Math.min(q.y + 22, H - 6));
        taken.push({ x: q.x - 20, y: q.y + 8, w: 40, h: 18 });
      } else {   // 正常模式：精度圈 + 指针 + 标签
        if (here.acc !== null && here.acc > 0) {
          const r = Math.min(Math.max(here.acc * pxPerM, 8), Math.min(W, H) * 0.42);
          c.save(); c.globalAlpha = 0.12; c.fillStyle = C.accent;
          c.beginPath(); c.arc(q.x, q.y, r, 0, 7); c.fill(); c.restore();
          c.save(); c.globalAlpha = 0.5; c.strokeStyle = C.accent; c.lineWidth = 1.5; c.setLineDash([6, 6]);
          c.beginPath(); c.arc(q.x, q.y, r, 0, 7); c.stroke(); c.restore();
        }
        c.strokeStyle = C.accent; c.lineWidth = 2.5;
        c.beginPath(); c.arc(q.x, q.y, 16, 0, 7); c.stroke();
        // 指针：按罗盘角实时旋转（地图固定南上时：朝南→上、朝东→左、朝西→右、朝北→下）
        const phi = ((compassDeg === null ? 0 : compassDeg) + (mapUp === 'S' ? 180 : 0)) * Math.PI / 180;
        const dx = Math.sin(phi), dy = -Math.cos(phi), px = -dy, py = dx;
        c.fillStyle = C.accent;
        c.beginPath();
        c.moveTo(q.x + dx * 13, q.y + dy * 13);
        c.lineTo(q.x - dx * 7 + px * 7, q.y - dy * 7 + py * 7);
        c.lineTo(q.x - dx * 4, q.y - dy * 4);
        c.lineTo(q.x - dx * 7 - px * 7, q.y - dy * 7 - py * 7);
        c.closePath(); c.fill();
        c.strokeStyle = '#0f151c'; c.lineWidth = 1.5; c.stroke();
        taken.push({ x: q.x - 34, y: q.y + 22, w: 68, h: 20 });
        c.font = 'bold 16px sans-serif'; c.textAlign = 'center'; c.fillStyle = C.accent;
        c.fillText('你在这里', Math.min(Math.max(q.x, 44), W - 44), Math.min(q.y + 38, H - 10));
      }
    }
  }

  // 文字标签（校准模式下全部隐藏，只留底图 + 中央准星，方便对准）
  if (!pickMode) {
    if (b && !bAtHere) place(xy(b).x, xy(b).y, '最强 ' + b.rsrp + altTxt(b), C.good);
    if (w && w !== b && !wAtHere) place(xy(w).x, xy(w).y, '最弱 ' + w.rsrp + altTxt(w), C.bad);
    if (showNow) place(xy(lastPt).x, xy(lastPt).y, '现在 ' + (cur !== null ? cur : (lastPt.rsrp ?? '--')), C.accent);
  }

  // 从“你在这里”到最强/最弱的虚线 + 距离（精度太差时不画，方向就是噪声）
  if (hasHere && hereQ && hereQ.x > -40 && hereQ.x < W + 40 && (here.acc === null || here.acc <= 20)) {
    [[b, C.good], [w, C.bad]].forEach(([t, col]) => {
      if (!t || (t.lat === here.lat && t.lon === here.lon)) return;
      const d = dist(here, t);
      if (d < 6) return;
      const t2 = xy(t);
      c.save(); c.setLineDash([8, 8]); c.strokeStyle = col; c.lineWidth = 2;
      c.beginPath(); c.moveTo(hereQ.x, hereQ.y); c.lineTo(t2.x, t2.y); c.stroke(); c.restore();
      c.font = 'bold 15px sans-serif'; c.fillStyle = col; c.textAlign = 'center';
      c.fillText(d.toFixed(0) + 'm', (hereQ.x + t2.x) / 2, (hereQ.y + t2.y) / 2 - 6);
    });
  }

  // 指北针花（右上）
  drawRose(W, H, c);
  // 高德底图（叠加在画布下方，方向与当前朝向一致）
  try { renderMapBg(cLat, cLon, scale, W, H); } catch (e) { /* 底图失败不影响主逻辑 */ }

  // 图例（校准模式隐藏）
  if (pickMode) return;   // 只画底图+准星，其余全部省略
  const legend = ['-120', '-110', '-100', '-90', '-80', '-70'];
  c.font = '15px sans-serif'; c.textAlign = 'left';
  legend.forEach((v, i) => {
    c.fillStyle = hue(i / (legend.length - 1));
    c.fillRect(14 + i * 44, 14, 38, 12);
    c.fillStyle = '#7d8b9a'; c.fillText(v, 14 + i * 44, 42);
  });

  // 比例尺（左下）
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
  if (canFloor() && geo.some((p) => { const k = FL.key(p); return k !== null && k !== curK; })) {
    c.fillStyle = '#7d8b9a'; c.font = '15px sans-serif'; c.textAlign = 'right';
    c.fillText('实心=本层 空心=其他楼层', W - 14, H - 16);
  }

  // 高德底图版权标注（合规）
  if (amapTok) {
    c.font = '11px sans-serif'; c.textAlign = 'right'; c.fillStyle = 'rgba(60,60,60,0.85)';
    c.fillText('© 高德地图', W - 10, H - 8);
  }
  // 行进方向箭头（从最后一点出发）——按地图固定朝向换算到屏幕方向
  const hd = headingDeg();
  if (hd !== null && lastPt) {
    const yawDeg = mapUp === 'S' ? 180 : 0;
    const q = xy(lastPt), len = 34;
    const phi = (hd - yawDeg) * Math.PI / 180;
    const ex = Math.sin(phi), ey = -Math.cos(phi);
    c.strokeStyle = C.accent; c.lineWidth = 4;
    c.beginPath(); c.moveTo(q.x, q.y); c.lineTo(q.x + ex * len, q.y + ey * len); c.stroke();
  }
}

/* 指北针玫瑰：固定显示（不随实时罗盘漂移），指向地图的“北”。
   南上时北在下方（N 在底部）；北上时 N 在上方。点击切换朝向。 */
function drawRose(W, H, c) {
  const cx = W - 44, cy = 52, rr = 22;
  const rot = mapUp === 'S' ? Math.PI : 0;   // 北箭头相对正上方的角度
  c.save();
  c.globalAlpha = 0.9; c.strokeStyle = '#2a3947'; c.lineWidth = 2;
  c.beginPath(); c.arc(cx, cy, rr + 4, 0, 7); c.stroke();
  c.translate(cx, cy); c.rotate(rot);
  c.fillStyle = '#55636f';
  c.beginPath(); c.moveTo(0, rr); c.lineTo(6, 0); c.lineTo(0, 3); c.lineTo(-6, 0); c.closePath(); c.fill();
  c.fillStyle = '#eb5757';
  c.beginPath(); c.moveTo(0, -rr); c.lineTo(6, 0); c.lineTo(0, -3); c.lineTo(-6, 0); c.closePath(); c.fill();
  c.restore();
  const lr = rr + 13;
  const nx = cx + Math.sin(rot) * lr, ny = cy - Math.cos(rot) * lr;
  c.font = 'bold 15px sans-serif'; c.textAlign = 'center'; c.textBaseline = 'middle';
  c.fillStyle = '#eb5757'; c.fillText('N', nx, ny);
  c.textBaseline = 'alphabetic';
  // 朝向提示（点击切换）——放在玫瑰上方，避开 N 字
  c.fillStyle = '#7d8b9a'; c.font = '11px sans-serif'; c.textAlign = 'center';
  c.fillText(mapUp === 'S' ? '南上' : '北上', cx, cy - rr - 8);
}

/* ---------- 楼层表（哪层信号最好） ---------- */
function floorBuckets() {
  const m = new Map();
  tracks.forEach((p) => {
    const f = FL.key(p);
    if (FL.has && f === null) return;   // 有楼层能力但该点无高度数据，跳过
    const b = m.get(f) || { rs: [], n: 0 };
    b.n++;
    if (p.rsrp !== null) b.rs.push(p.rsrp);
    m.set(f, b);
  });
  return m;
}
function renderFloors() {
  const box = $('floors');
  const m = floorBuckets();
  if (!FL.has || !m.size) {
    box.innerHTML = '<div class="hint">' + (tracks.length
      ? '有 ' + tracks.length + ' 个点位但都无高度数据（气压计空闲 / 无 GPS 海拔），暂不能按楼层分组'
      : '还没有轨迹：点记录按钮，边走边采样') + '</div>';
    return;
  }
  const cur = FL.cur;
  const keys = [...m.keys()].sort((x, y) => (y === null ? -1 : x === null ? 1 : y - x));
  box.innerHTML =
    '<div class="fl fh"><span class="fk">楼层</span><span class="fbar">信号强弱</span>' +
    '<span class="fb">最强</span><span class="fn">点数</span></div>' +
    keys.map((f) => {
      const bk = m.get(f);
      const hi = bk.rs.length ? Math.max(...bk.rs) : null;
      const lo = bk.rs.length ? Math.min(...bk.rs) : null;
      const t = hi === null ? 0 : Math.min(Math.max((hi + 120) / 50, 0.04), 1);
      const me = f === cur;
      return '<div class="fl' + (me ? ' here' : '') + '" title="' +
        (hi === null ? '无信号值' : '最强 ' + hi + ' / 最弱 ' + lo + ' dBm') + '">' +
        '<span class="fk">' + floorName(f) + '</span>' +
        '<span class="fbar"><i style="width:' + (t * 100).toFixed(0) + '%;background:' +
        (hi === null ? C.dim : rsrpColor(hi)) + '"></i></span>' +
        '<span class="fb" style="color:' + (hi === null ? C.dim : C.good) + '">' + (hi === null ? '--' : hi) + '</span>' +
        '<span class="fn">' + bk.n + ' 点' + (me ? ' · 你在这' : '') + '</span>' +
        '</div>';
    }).join('') +
    (hasAltBase() || hasPressBase() ? '' : '<div class="hint">请先设「我在几楼」并取到 GPS 海拔 / 气压</div>');
}

/* ---------- 高度剖面图：横轴=水平距离，竖轴=海拔（米） ---------- */
function drawProfile(pts, here) {
  const cv = $('profile');
  const W = cv.width, H = cv.height, c = cv.getContext('2d');
  c.fillStyle = '#0f151c'; c.fillRect(0, 0, W, H);
  let pRef = null;
  for (const p of pts) { if (p.pres !== null) { pRef = p.pres; break; } }
  // 高度只能来自一种源，绝不混用：优先进气压（室内准、无跳变），无气压再用 GPS 海拔
  const withAlt = pts.filter((p) => p.alt !== null && p.lat !== null).length;
  const withLat = pts.filter((p) => p.lat !== null).length;
  const useAlt = withLat > 0 && withAlt >= withLat * 0.5 && withAlt >= 2;
  const canPress = withLat > 0 && pRef !== null && pts.filter((p) => p.pres !== null && p.lat !== null).length >= withLat * 0.5;
  const valOf = (p) => {
    if (canPress) return (p.pres !== null && pRef !== null) ? baroH(p.pres, pRef) : null;  // 相对高度（米，上为正）
    if (useAlt) return p.alt;
    return null;
  };
  const g = pts.filter((p) => valOf(p) !== null && p.lat !== null);
  if (g.length < 2) { cv.style.display = 'none'; return; }
  cv.style.display = '';
  let d = 0; const xs = [0];
  for (let i = 1; i < g.length; i++) { d += dist(g[i - 1], g[i]); xs.push(d); }
  const useTime = d < 5;
  if (useTime) g.forEach((p, i) => { xs[i] = i; });
  const maxX = useTime ? Math.max(g.length - 1, 1) : d;
  const vals = g.map(valOf);
  // 平滑：室内海拔/气压都有噪声，七点平滑后再画，否则整图是一团毛刺
  const sm = vals.map((_, i) => { const w = vals.slice(Math.max(0, i - 3), i + 4); return w.reduce((x, y) => x + y, 0) / w.length; });
  let lo = Math.min(...sm), hi = Math.max(...sm);
  const mid = (lo + hi) / 2, half = Math.max((hi - lo) * 0.6, canPress ? 1.0 : Math.min(FH * 0.9, 1.8));
  lo = mid - half; hi = mid + half;
  const pl = 44, pr = 44, pt = 26, pb = 24;
  const X = (x) => pl + (x / maxX) * (W - pl - pr);
  const Y = (a) => H - pb - ((a - lo) / (hi - lo)) * (H - pb - pt);
  // 楼层刻度：以「当前位置楼层」为锚点（避免天气漂移把基准弄偏）；左=楼层、右=米
  const abs = absFloor();
  const baselineMeter = sm[sm.length - 1];
  const baseFloor = (FL.cur !== null && FL.cur !== undefined) ? FL.cur : (abs ? fBase.n : 0);
  // 米刻度（右侧，相对当前楼层基准）：自动选步长
  const mstep = (hi - lo) > 24 ? 5 : (hi - lo) > 8 ? 2 : 1;
  c.textAlign = 'left';
  for (let k = Math.ceil((lo - baselineMeter) / mstep); k <= Math.floor((hi - baselineMeter) / mstep); k++) {
    const y = Y(baselineMeter + k * mstep);
    if (y < pt || y > H - pb) continue;
    c.strokeStyle = '#1b2530'; c.lineWidth = 1;
    c.beginPath(); c.moveTo(pl, y); c.lineTo(W - pr, y); c.stroke();
    c.fillStyle = '#7d8b9a'; c.font = '11px sans-serif'; c.textAlign = 'left';
    c.fillText((k >= 0 ? '+' : '') + (k * mstep) + 'm', W - pr + 6, y + 4);
  }
  // 楼层刻度（左侧）：以 baselineMeter(FH 的整数倍网格) 画线，标楼层号
  c.textAlign = 'right';
  for (let k = Math.ceil((lo - baselineMeter) / FH); k <= Math.floor((hi - baselineMeter) / FH); k++) {
    const a = baselineMeter + k * FH, y = Y(a);
    if (y < pt || y > H - pb) continue;
    const fnum = baseFloor + k;
    c.strokeStyle = k === 0 ? '#33506b' : '#243140'; c.lineWidth = k === 0 ? 1.5 : 1;
    c.beginPath(); c.moveTo(pl, y); c.lineTo(W - pr, y); c.stroke();
    c.fillStyle = k === 0 ? C.accent : '#9aa7b4'; c.font = 'bold 12px sans-serif'; c.textAlign = 'right';
    c.fillText(abs ? floorLabel(fnum) : (k === 0 ? '本层' : (k > 0 ? '+' + k : k + '')), pl - 6, y + 4);
  }
  c.strokeStyle = '#3a4855'; c.lineWidth = 2; c.beginPath();
  g.forEach((p, i) => { const x = X(xs[i]), y = Y(sm[i]); i ? c.lineTo(x, y) : c.moveTo(x, y); });
  c.stroke();
  g.forEach((p, i) => { c.fillStyle = rsrpColor(p.rsrp); c.beginPath(); c.arc(X(xs[i]), Y(sm[i]), 5, 0, 7); c.fill(); });
  c.fillStyle = '#7d8b9a'; c.font = '13px sans-serif'; c.textAlign = 'left';
  c.fillText(useTime
    ? '高度剖面 · 原地未移动，横轴=采样序号（共 ' + g.length + ' 个）'
    : '高度剖面 · 走了 ' + d.toFixed(0) + ' m', 8, 15);
}

/* ---------- 信号强度面板 ---------- */
function renderHunt(s) {
  const hunt = !!s.hunt;
  $('btnHunt').className = 'toggle ' + (hunt ? 'on' : 'off');
  const _hi = $('btnHunt').querySelector('.ico'); if (_hi) _hi.innerHTML = ICONS[hunt ? 'recOn' : 'rec'];
  $('huntHint').textContent = hunt ? '记录中 · 走动绘出信号热区' : '未开启 · 边走边记找强弱点';

  const main = (s.p || [])[0] || {};
  const cur = val(main.rsrp) !== null ? val(main.rsrp) : val(main.lrsrp);
  const L = (s.loc || '').split(',');
  let here = val(L[0]) !== null && val(L[1]) !== null
    ? { lat: val(L[0]), lon: val(L[1]), acc: val(L[2]), alt: val(L[3]) } : null;
  curRaw = here ? { lat: here.lat, lon: here.lon } : null;   // 原始 GPS（校准判定用）
  // 定位校正：anchor 人工基准点偏移 + Wi-Fi 指纹匹配，把网络定位纠到米级
  here = applyCalib(here, (s.cal && typeof s.cal === 'object') ? s.cal : null);

  const fN = val(s.fn);
  fBase = { n: fN === null || fN === 0 ? null : fN, alt: val(s.fa), p0: val(s.fp) };
  pNow = val(s.pres); pAge = val(s.prage);
  curHere = here;
  const fh = val(s.fh);
  if (fh !== null && fh >= 1.5 && fh <= 9) FH = fh;
  curAcc = here && here.acc !== null ? here.acc : null;

  // 楼层映射（含去漂移）——每次渲染算一次
  FL = computeFloors();
  const curKey = FL.cur;
  const hasAlt = FL.has;

  const accMark = curAcc === null ? '○' : curAcc <= 8 ? '●' : curAcc <= 20 ? '◆' : '○';
  $('locInfo').textContent = here
    ? '定位 ' + accMark + '±' + curAcc.toFixed(curAcc < 10 ? 1 : 0) + 'm' + (here.src === 'wifi' ? ' WiFi✓' : here.src === 'anchor' ? ' 已校正' : '') + ' · ' + here.lat.toFixed(5) + ',' + here.lon.toFixed(5)
    : '定位 ○ 无 · 点◎重取';
  $('locInfo').style.color = curAcc === null ? C.bad : curAcc <= 8 ? C.good : curAcc <= 20 ? C.mid : C.bad;
  $('btnFix').className = 'ghost' + (curAcc !== null && curAcc <= 8 ? ' on' : '');

  // 同层筛选
  const flat = floorOnly && hasAlt
    ? tracks.filter((p) => { const k = FL.key(p); return k === null || k === curKey; })
    : tracks;

  const withR = flat.filter((p) => p.rsrp !== null);
  const best = withR.reduce((a, x) => (!a || x.rsrp > a.rsrp ? x : a), null);
  const worst = withR.reduce((a, x) => (!a || x.rsrp < a.rsrp ? x : a), null);

  const pFresh = pNow !== null && pAge !== null && pAge <= 90;
  // C：底部信息行精简，只留一行“气压/海拔 · 本层点数”
  const hInfo = pFresh
    ? '气压 ' + pNow.toFixed(2) + ' hPa'
    : here && here.alt !== null ? '海拔 ' + here.alt.toFixed(0) + ' m'
    : (hasPressBase() ? '气压已过期' : '无高度数据');
  $('floorInfo').textContent = hasAlt
    ? hInfo + ' · 本层 ' + flat.length + '/' + tracks.length + ' 点'
    : hInfo + ' · 点 + 设楼层';
  $('floorInfo').style.color = hasAlt ? '' : C.mid;

  const showKey = curKey !== null ? curKey : (absFloor() ? fBase.n : null);
  $('floorNo').textContent = showKey !== null ? floorLabel(showKey) : '--';
  $('floorTip').textContent = '';
  $('fhBtn').innerHTML = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="8" width="19" height="8" rx="1.5"/><path d="M6.5 8v3M10 8v4M13.5 8v3M17 8v4"/></svg><i>' + FH.toFixed(1) + 'm</i>';
  scene = (s.scene || '').trim();
  $('sceneInfo').textContent = '场景 ' + (scene || '默认') + (pFresh ? ' ·气压✓' : '');
  $('btnFloor').className = 'ghost' + (floorOnly && hasAlt ? ' on' : '');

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
  $('dirInfo').textContent = '朝向 ' + (compassDeg === null ? '--（无罗盘）' : fmtDir(compassDeg)) + ' · 行进 ' + fmtDir(headingDeg());
  renderFloors();

  try { drawMap(tracks, cur, here, flat); } catch (e) { $('log').textContent = '地图错误：' + e.message; }
  try { drawProfile(tracks, here); } catch (e) { $('log').textContent = '剖面错误：' + e.message; }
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
    // 罗盘：若页面自身收不到 deviceorientation，就用 shell 读到的方位角兜底
    if (val(s.azim) !== null && Date.now() - compassAt > 3000) compassDeg = ((val(s.azim) % 360) + 360) % 360;
    if (val(s.rate) !== null && !ratePicked) rate = val(s.rate);
    render(s.p || []);
    renderHunt(s);
    renderLog(s);
    markRateButton();
    $('dot').className = 'dot ' + (s.run ? 'on' : 'off');
    $('ts').textContent = (s.ts || '').split(' ')[1] || s.ts || '--:--:--';
    $('btnAuto').className = 'toggle ' + (s.auto ? 'on' : 'off');
    $('autoHint').textContent = s.auto ? '自动 · ' + s.mode + (s.why ? ' · ' + s.why : '') : '关闭';
    const active = !!(s.auto || s.hunt || s.run);
    const mb = $('btnMaster');
    if (mb) { mb.className = 'master ic ' + (active ? 'on' : 'off'); mb.title = active ? '总开关：已开启（点按停用）' : '总开关：已停用（点按开启）'; }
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
function shiftFloor(d) {
  const n = fBase.n === null ? 1 : fBase.n + d;
  run('sh ' + CTL + ' floor ' + n);
}
$('btnFloorUp').addEventListener('click', () => shiftFloor(1));
$('btnFloorDown').addEventListener('click', () => shiftFloor(-1));
$('floorNo').addEventListener('click', () => {
  const v = prompt('你在几楼？（填数字，例如 3；B1 填 -1；填 off 取消）', fBase.n === null ? 1 : fBase.n);
  if (v === null) return;
  run('sh ' + CTL + ' floor ' + (v.trim() === '' ? 'off' : v.trim()));
});
$('btnExport').addEventListener('click', () => run('sh ' + CTL + ' export'));
$('btnFix').addEventListener('click', async () => {
  $('log').textContent = '正在定位…若没有 GPS 会拉起地图 App 唤醒卫星，再自动切回本页';
  try { await sh('sh ' + CTL + ' fix 8', 45000); } catch (e) { $('log').textContent = '错误：' + e.message; return; }
  await poll(); if (last) refreshTrack();
  $('log').textContent = curAcc === null
    ? '定位失败：没有可用位置（定位开关或 App 权限被关）'
    : curAcc <= 8 ? 'GPS 精定位 ±' + curAcc.toFixed(1) + 'm'
    : curAcc <= 20 ? '融合定位 ±' + curAcc.toFixed(0) + 'm'
    : '仍无 GPS：±' + curAcc.toFixed(0) + 'm 网络定位。手机只在有 App 请求定位时才开卫星——先打开地图/天气 App 停 3 秒，再点一次。';
});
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
// Wi-Fi 校准：在已知坐标处建立指纹，回到同地自动纠偏到米级
$('btnCal').addEventListener('click', async () => {
  const cur = curHere;
  const def = cur ? cur.lat.toFixed(6) + ',' + cur.lon.toFixed(6) : '35.000000,118.000000';
  const v = prompt('Wi-Fi 校准：输入此处的真实坐标（lat,lon）\n之后回到这里会自动吸附到该点\n（清空则取消）', def);
  if (v === null) return;
  const m = v.split(/[,，\s]+/).map((x) => parseFloat(x)).filter((x) => !isNaN(x));
  if (m.length < 2) { $('log').textContent = '坐标格式应为 lat,lon'; return; }
  await run('sh ' + CTL + ' calib ' + m[0] + ' ' + m[1]);
  $('log').textContent = '已建立 Wi-Fi 校准：' + m[0] + ', ' + m[1] + '（同地自动纠偏）';
});
$('btnScene').addEventListener('click', () => {
  const v = prompt('场景/区域名（切换会存档当前轨迹并重置楼层基准）\n例如：家 / 公司 / 商场A / 地库', scene || '默认');
  if (v === null) return;
  const name = v.trim();
  if (!name) { $('log').textContent = '场景名不能为空'; return; }
  run('sh ' + CTL + " scene '" + name.replace(/'/g, '') + "'").then(() => refreshTrack());
});
// 总开关（右上角）：开=启动记录；关=停用后台采样并还原网络
$('btnMaster').addEventListener('click', async () => {
  const active = last && (last.auto || last.hunt || last.run);
  if (active) {
    if (!confirm('停用：关闭自动切网与轨迹记录，后台停止采样。确定？')) return;
    await run('sh ' + CTL + ' stop');
    $('log').textContent = '已停用：后台不再采样，网络掩码已还原。点总开关可重新开启。';
  } else {
    await run('sh ' + CTL + ' hunt on');
    $('log').textContent = '已开启：正在记录信号轨迹。';
  }
});

document.addEventListener('visibilitychange', () => { if (!document.hidden) { refreshTrack(); poll(); } });
// 高德底图开关：首次需填 Web端(key)；填了就持久保存并开启，之后点一下开/关
amapTok = localStorage.getItem('amapTok') || '';
mapLayer = localStorage.getItem('mapLayer') || 'road';
function syncMapBtn() {
  const b = $('btnMap'); if (!b) return;
  b.className = 'ghost ic' + (amapTok ? ' on' : '');
  const t = b.querySelector('i');
  if (t) t.textContent = !amapTok ? '底图' : mapLayer === 'esri' ? 'Esri' : mapLayer === 'sat' ? '卫星' : '路网';
}
syncMapBtn();
// 底图按钮：循环 关闭 → 高德路网 → 高德卫星 → Esri卫星(更深) → 关闭
$('btnMap').addEventListener('click', () => {
  if (!amapTok) { amapTok = 'on'; mapLayer = 'road'; }
  else if (mapLayer === 'road') { mapLayer = 'sat'; }
  else if (mapLayer === 'sat') { mapLayer = 'esri'; }
  else { amapTok = ''; mapLayer = 'road'; }
  if (amapTok) { localStorage.setItem('amapTok', amapTok); localStorage.setItem('mapLayer', mapLayer); }
  else { localStorage.removeItem('amapTok'); localStorage.setItem('mapLayer', 'road'); }
  syncMapBtn();
  if (last) renderHunt(last);
  $('log').textContent = !amapTok ? '底图已关闭'
    : mapLayer === 'esri' ? '底图：Esri 卫星（可放大到 z19）'
    : mapLayer === 'sat' ? '底图：高德卫星' : '底图：高德路网';
});
// 地图缩放（双指捏合）
function setZoom(z) {
  mapZoom = Math.max(0.05, Math.min(40, z));
  if (last) renderHunt(last);
}
// 校位模式 UI 同步
function syncPickBtn() {
  const b = $('btnPick');
  if (b) b.className = 'mapbtn mapbtn-pick' + (pickMode ? ' on' : '');
  const pb = $('pickbar'), pn = $('pin');
  if (pb) pb.className = 'pickbar' + (pickMode ? ' show' : '');
  if (pn) pn.className = 'pin' + (pickMode ? ' show' : '');
  const mv = $('map'); if (mv) mv.className = pickMode ? 'picking' : '';
  const pz = $('pickz'); if (pz) pz.textContent = mapZoom.toFixed(1) + '×';
  const pt2 = $('pickTxt'); if (pt2) pt2.textContent = '';
  $('log').textContent = pickMode ? '校准：拖动地图，让准星对准你真实所在的位置' : '';
}
// 回到自动视角：清空手动平移与缩放，重新以当前位置为中心
function resetView() {
  panE = 0; panN = 0; mapZoom = 1; autoView = true;
}
const syncViewBtn = () => {};   // 兼容旧调用（按钮已移除）
$('btnPick').addEventListener('click', () => {
  if (pickMode) { pickMode = false; resetView(); syncPickBtn(); if (last) renderHunt(last); return; }
  // 以当前“你在这里”为初始中心；没有定位则用轨迹中心
  let c0 = curHere;
  if (!c0 || c0.lat === null) {
    const g = tracks.filter((t) => t.lat !== null && t.lon !== null);
    if (g.length) {
      c0 = {
        lat: g.reduce((a, t) => a + t.lat, 0) / g.length,
        lon: g.reduce((a, t) => a + t.lon, 0) / g.length,
      };
    }
  }
  if (!c0 || c0.lat === null) { $('log').textContent = '还没有位置数据，先点「定位」获取一次位置'; return; }
  panLat = c0.lat; panLon = c0.lon;
  panE = 0; panN = 0; autoView = true;
  pickMode = true; syncPickBtn();
  if (last) renderHunt(last);
});

// 地图交互：双指捏合缩放；校准模式下单指拖动平移（图钉固定中央）；点击右上角指北针切换朝向
(function mapGestures() {
  const cv = $('map');
  let dragging = false, sx = 0, sy = 0, ox = 0, oy = 0, moved = 0, pinch = 0, zoom0 = 1, dragRaf = 0;
  const pt = (e) => (e.touches && e.touches[0]) || e;
  const dist = (e) => Math.hypot(
    e.touches[0].clientX - e.touches[1].clientX,
    e.touches[0].clientY - e.touches[1].clientY);

  cv.addEventListener('touchstart', (e) => {
    if (e.touches.length === 2) {          // 双指：缩放（任何模式都可用）
      pinch = dist(e); zoom0 = mapZoom; dragging = false; moved = 99;
      return;
    }
    if (!view) return;
    const p = pt(e); dragging = true; moved = 0;
    sx = p.clientX; sy = p.clientY;
    ox = pickMode ? panLon : panE; oy = pickMode ? panLat : panN;
  }, { passive: true });

  cv.addEventListener('touchmove', (e) => {
    if (e.touches.length === 2) {          // 双指缩放
      const d = dist(e);
      if (pinch > 0 && d > 0) { setZoom(zoom0 * (d / pinch)); }
      e.preventDefault();
      return;
    }
    if (!dragging || !view) return;
    const p = pt(e);
    const rect = cv.getBoundingClientRect();
    const kx = view.scale * (view.W / rect.width), ky = view.scale * (view.H / rect.height);
    const dx = p.clientX - sx, dy = p.clientY - sy;
    moved = Math.abs(dx) + Math.abs(dy);
    const dLon = (-view.cY * dx + view.sY * dy) / kx;   // 屏幕像素 → 经度增量
    const dLat = (view.sY * dx + view.cY * dy) / ky;    // 屏幕像素 → 纬度增量
    if (pickMode) {
      panLon = ox + dLon; panLat = oy + dLat;
    } else {
      const cosL = Math.cos(view.cLat * Math.PI / 180);
      panE = ox + dLon * 111320 * cosL; panN = oy + dLat * 111320;
      autoView = false; syncViewBtn();
    }
    // rAF 节流：一帧最多重绘一次（原先每个 touchmove 都全量重绘 → 卡顿）
    if (last && !dragRaf) {
      dragRaf = requestAnimationFrame(() => { dragRaf = 0; if (last) renderHunt(last); });
    }
    e.preventDefault();
  }, { passive: false });

  cv.addEventListener('touchend', (e) => {
    if (e.touches.length === 0) {
      dragging = false; pinch = 0;
      if (dragRaf) { cancelAnimationFrame(dragRaf); dragRaf = 0; }
      if (last) renderHunt(last);
    }
  });
  // 单击=切指北针；双击=缩放（放大，到 6 倍以上回到全览）
  let tapT = 0, tapX = 0, tapY = 0;
  cv.addEventListener('click', (e) => {
    if (moved > 10) { moved = 0; return; }
    const rect = cv.getBoundingClientRect();
    const x = (e.clientX - rect.left) / rect.width * cv.width;
    const y = (e.clientY - rect.top) / rect.height * cv.height;
    if (pickMode) return;
    if (Math.hypot(x - (cv.width - 44), y - 52) <= 40) {
      mapUp = mapUp === 'S' ? 'N' : 'S';
      if (last) renderHunt(last);
      return;
    }
    const now = Date.now();
    if (now - tapT < 320 && Math.hypot(e.clientX - tapX, e.clientY - tapY) < 40) {
      tapT = 0;
      setZoom(mapZoom > 6 ? 1 : mapZoom * 1.9);   // 双击放大，过大时回到全览
    } else { tapT = now; tapX = e.clientX; tapY = e.clientY; }
  });
})();
// 确认校准：准星处坐标 → 同时写入 Wi-Fi 指纹 + 锚点平移，保证立刻落在校准点
$('pickOk').addEventListener('click', async () => {
  const lat = panLat, lon = panLon;
  if (!lat || !lon) return;
  // 先退出校准模式（否则 run→poll→renderHunt 会把 pickbar 重新显示出来）
  const raw = curRaw || {};
  calibPin = { lat: lat, lon: lon, rawLat: raw.lat ?? lat, rawLon: raw.lon ?? lon };   // 立即生效：“你在这里”落到校准点
  pickMode = false; resetView(); syncPickBtn();
  if (last) renderHunt(last);          // 立刻用本地落点重绘，不等 shell
  $('log').textContent = '正在校准…';
  await run('sh ' + CTL + ' calib ' + lat.toFixed(7) + ' ' + lon.toFixed(7));
  await run('sh ' + CTL + ' anchor ' + lat.toFixed(7) + ' ' + lon.toFixed(7));
  $('log').textContent = '已校准 → ' + lat.toFixed(5) + ', ' + lon.toFixed(5);
  await refreshTrack();
  await poll();
  if (last) renderHunt(last);
});
// 校位模式下的缩放按钮（以中心为准星，放大后对得更准）
['pzIn', 'pzOut'].forEach((id) => $(id).addEventListener('click', () => {
  setZoom(id === 'pzIn' ? mapZoom * 1.8 : mapZoom / 1.8);
  const t = $('pickz'); if (t) t.textContent = mapZoom.toFixed(1) + '×';
}));
$('pickCancel').addEventListener('click', () => {
  pickMode = false; resetView(); syncPickBtn();
  if (last) renderHunt(last);
});
initCompass();
refreshTrack();
loop();
setInterval(refreshTrack, 5000);
