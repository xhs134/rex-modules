// ltx-relay v1.1.28 — Jasna-LTX catalog relay for Rex module
// Data: qun950303/jasna-ltx mirror (data/movies.json), refreshed hourly.
// v1.1.0: slim cache + stale-while-revalidate + precomputed sorts + edge-cached /items,
// so cold isolates answer fast instead of re-fetching/parsing the 13MB source per request.
const SRC = "https://raw.githubusercontent.com/qun950303/jasna-ltx/main/data/movies.json";
const TREND_SRC = "https://raw.githubusercontent.com/xhs134/rex-modules/main/data/ltx-trending.json";
const TTL = 3600 * 1000;
const SLIM_KEY = "https://ltx-relay.cache/slim-v10"; // bump on sort-shape changes so new code never serves old-shape cached data
let MEM = null; // {at, data}

function dmmCover(code) {
  const m = /^([A-Z]+)-(\d+)$/i.exec(code || "");
  if (!m) return "";
  const cid = "1" + m[1].toLowerCase() + m[2].padStart(5, "0");
  return "https://pics.dmm.co.jp/digital/video/" + cid + "/" + cid + "pl.jpg";
}

function jpegSize(buf) {
  const b = new Uint8Array(buf);
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) { i++; continue; }
    const marker = b[i + 1];
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { h: (b[i + 5] << 8) | b[i + 6], w: (b[i + 7] << 8) | b[i + 8] };
    }
    const len = (b[i + 2] << 8) | b[i + 3];
    if (len < 2) return null;
    i += 2 + len;
  }
  return null;
}
function frontCrop(url) {
  const t = new URL(url);
  return "https://wsrv.nl/?url=" + encodeURIComponent(t.hostname + t.pathname) + "&w=570&h=800&fit=cover&a=right&output=jpg";
}

async function stillsFor(code) {
  const m = /^([A-Z]+)-(\d+)$/i.exec(code || "");
  if (!m) return [];
  const plain = m[1].toLowerCase() + m[2].padStart(5, "0");
  const cacheKey = "https://ltx-relay.cache/stills/" + plain;
  try { const hit = await caches.default.match(cacheKey); if (hit) return await hit.json(); } catch (e) {}
  const head = async (url) => { try { const r = await fetch(url, { method: "HEAD", redirect: "manual" }); return r.status === 200; } catch (e) { return false; } };
  let cid = "";
  for (const cand of [plain, "1" + plain]) {
    if (await head("https://pics.dmm.co.jp/digital/video/" + cand + "/" + cand + "jp-1.jpg")) { cid = cand; break; }
  }
  let stills = [];
  if (cid) {
    const urls = [];
    for (let n = 1; n <= 12; n++) urls.push("https://pics.dmm.co.jp/digital/video/" + cid + "/" + cid + "jp-" + n + ".jpg");
    const oks = await Promise.all(urls.map(head));
    stills = urls.filter((_, i) => oks[i]);
  }
  try { await caches.default.put(cacheKey, new Response(JSON.stringify(stills), { headers: { "Cache-Control": "max-age=2592000", "Content-Type": "application/json" } })); } catch (e) {}
  return stills;
}

function slimItem(it) {
  const resources = (it.resources || []).map(r => ({ link: r.link, type: r.type, size: r.size, added_at: r.added_at, pending: !!r.pending }));
  const seen = new Set(resources.map(r => r.link));
  for (const l of it.links || []) {
    if (!l || seen.has(l)) continue;
    seen.add(l);
    resources.push({ link: l, type: l.startsWith("magnet:") ? "magnet" : "ed2k", size: it.size || 0, added_at: it.added_at, pending: false });
  }
  if (!resources.length && it.link) {
    resources.push({ link: it.link, type: it.linkType || (it.link.startsWith("magnet:") ? "magnet" : "ed2k"), size: it.size || 0, added_at: it.added_at, pending: false });
  }
  return {
    code: it.code, title: it.title, title_zh: it.title_zh, actors: it.actors || [],
    date: it.date, maker: it.maker, director: it.director, cover: it.cover || dmmCover(it.code),
    score: it.score, rawScore: it.rawScore, votes: it.votes, comments: it.comments,
    genres: it.genres || [], subtitle: it.subtitle || "", url: it.url || "", shot: it.shot || "",
    size: it.size, added_at: it.added_at, linkType: it.linkType,
    resources,
    pending: !!it.pending, missing: !!it.missing, waiting: !!it.waiting,
    people: it.people || 0, lists: it.lists || 0
  };
}

function hotScore(it) { return (it.votes || 0) + (it.comments || 0) * 50; }
const SORTS = {
  score: (a, b) => (b.score || 0) - (a.score || 0) || (b.votes || 0) - (a.votes || 0),
  hot: (a, b) => hotScore(b) - hotScore(a),
  // Window sorts are built in build() (recent additions first, by score).
  hotday: (a, b) => hotScore(b) - hotScore(a),
  hotweek: (a, b) => hotScore(b) - hotScore(a),
  hotmonth: (a, b) => hotScore(b) - hotScore(a),
  rec: (a, b) => (b.lists || 0) - (a.lists || 0) || (b.score || 0) - (a.score || 0),
  scoreday: (a, b) => (b.score || 0) - (a.score || 0) || (b.votes || 0) - (a.votes || 0),
  scoreweek: (a, b) => (b.score || 0) - (a.score || 0) || (b.votes || 0) - (a.votes || 0),
  scoremonth: (a, b) => (b.score || 0) - (a.score || 0) || (b.votes || 0) - (a.votes || 0),
  new: (a, b) => (b.added_at || 0) - (a.added_at || 0),
  date: (a, b) => String(b.date || "").localeCompare(String(a.date || "")),
  size: (a, b) => (b.size || 0) - (a.size || 0)
};

function build(raw, trend) {
  const items = (raw.items || []).map(slimItem);
  const buzz = raw.buzz || {};
  for (const it of items) it.buzz = buzz[it.code] || [0, 0, 0];
  const visible = items.filter(it => !it.missing);
  const sorted = {};
  // Store sorted orders as code lists; full objects would blow the cache
  // string limit once several sorts exist.
  for (const k of Object.keys(SORTS)) sorted[k] = visible.slice().sort(SORTS[k]).map(it => it.code);
  // Site's 今日/本周/本月 rank recent community interaction; the mirror has
  // no live interaction feed, so approximate: items added inside the window
  // first (buzz desc, then score desc), the rest by overall hot score.
  const nowMs = Date.now();
  const windows = { hotday: [48 * 3600e3, 2], hotweek: [7 * 86400e3, 1], hotmonth: [30 * 86400e3, 0] };
  for (const k of Object.keys(windows)) {
    const [win, bi] = windows[k];
    const inWin = visible.filter(it => nowMs - (it.added_at || 0) < win)
      .sort((a, b) => ((b.buzz || [])[bi] || 0) - ((a.buzz || [])[bi] || 0) || (b.score || 0) - (a.score || 0) || (b.votes || 0) - (a.votes || 0));
    const inSet = new Set(inWin.map(it => it.code));
    const rest = visible.filter(it => !inSet.has(it.code)).sort(SORTS.hot);
    sorted[k] = inWin.concat(rest).map(it => it.code);
  }
  // Site score windows rank recent additions by score first (今日 = 近24h 入库高分优先).
  const scoreWindows = { scoreday: 48 * 3600e3, scoreweek: 7 * 86400e3, scoremonth: 30 * 86400e3 };
  for (const k of Object.keys(scoreWindows)) {
    const inWin = visible.filter(it => nowMs - (it.added_at || 0) < scoreWindows[k]).sort(SORTS.score);
    const inSet = new Set(inWin.map(it => it.code));
    const rest = visible.filter(it => !inSet.has(it.code)).sort(SORTS.score);
    sorted[k] = inWin.concat(rest).map(it => it.code);
  }
  // Overlay the site's live trending order when a fresh scrape exists:
  // scraped codes lead in site order, everything else keeps the window order.
  if (trend && trend.updated_at && Date.now() - trend.updated_at < 12 * 3600e3) {
    const byCodeSet = new Set(visible.map(it => it.code));
    const overlay = { hotday: trend.day, hotweek: trend.week, hotmonth: trend.month, score: trend.scoreDay || trend.score, scoreday: trend.scoreDay || trend.score, scoreweek: trend.scoreWeek, scoremonth: trend.scoreMonth, rec: trend.rec, new: trend.newest, date: trend.date };
    for (const k of Object.keys(overlay)) {
      const codes = (overlay[k] || []).filter(c => byCodeSet.has(c));
      if (!codes.length) continue;
      const seen = new Set(codes);
      sorted[k] = codes.concat(sorted[k].filter(c => !seen.has(c)));
    }
  }
  const byCode = {};
  for (const it of items) byCode[it.code] = it;
  const makers = {};
  for (const it of items) if (it.maker) makers[it.maker] = (makers[it.maker] || 0) + 1;
  return {
    builtAt: Date.now(), updated_at: raw.updated_at, items, sorted, byCode, makers,
    actors: raw.actors || [], avatars: raw.avatars || {}, genres: raw.genres || {}
  };
}

async function fetchAndBuild() {
  const r = await fetch(SRC, { headers: { "User-Agent": "ltx-relay/1.1" } });
  if (!r.ok) throw new Error("src " + r.status);
  const raw = await r.json();
  let trend = null;
  try {
    const tr = await fetch(TREND_SRC, { headers: { "User-Agent": "ltx-relay/1.1" } });
    if (tr.ok) trend = await tr.json();
  } catch (e) { trend = null; }
  return build(raw, trend);
}

async function loadData(ctx) {
  if (MEM && Date.now() - MEM.at < TTL) return MEM.data;
  const cache = caches.default;
  const hit = await cache.match(SLIM_KEY);
  if (hit) {
    const data = await hit.json();
    MEM = { at: Date.now(), data };
    if (Date.now() - (data.builtAt || 0) > TTL && ctx) {
      ctx.waitUntil((async () => {
        try {
          const fresh = await fetchAndBuild();
          await cache.put(SLIM_KEY, new Response(JSON.stringify(fresh), { headers: { "Cache-Control": "max-age=86400", "Content-Type": "application/json" } }));
          MEM = { at: Date.now(), data: fresh };
        } catch (e) {}
      })());
    }
    return data;
  }
  const data = await fetchAndBuild();
  MEM = { at: Date.now(), data };
  if (ctx) ctx.waitUntil(cache.put(SLIM_KEY, new Response(JSON.stringify(data), { headers: { "Cache-Control": "max-age=86400", "Content-Type": "application/json" } })));
  return data;
}

function trim(it) {
  return {
    code: it.code, title: it.title, title_zh: it.title_zh, actors: it.actors,
    date: it.date, maker: it.maker, cover: it.cover, score: it.score,
    rawScore: it.rawScore, votes: it.votes, comments: it.comments,
    size: it.size, linkType: it.linkType, added_at: it.added_at,
    subtitle: !!it.subtitle, lists: it.lists, people: it.people,
    pending: !!it.pending, resCount: (it.resources || []).filter(r => !r.pending).length
  };
}

function norm(s) { return String(s || "").toLowerCase().replace(/[-_\s]/g, ""); }

function matches(it, q, genreNames) {
  const nq = norm(q);
  if (norm(it.code).includes(nq)) return true;
  const hay = [it.title, it.title_zh, it.maker, ...(it.actors || [])].join(" ").toLowerCase();
  if (hay.includes(q.toLowerCase())) return true;
  for (const g of it.genres || []) {
    const names = genreNames[g] || [];
    if (names.some(n => n.toLowerCase().includes(q.toLowerCase()))) return true;
  }
  return false;
}


const AUTH115_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>115 扫码登录</title>
<style>body{font-family:-apple-system,sans-serif;background:#f4f5f7;color:#1c1e21;margin:0;padding:20px}h1{font-size:26px;margin:8px 0 4px}.sub{color:#6b7280;font-size:14px;line-height:1.6}.card{background:#fff;border-radius:16px;padding:16px;margin-top:16px;box-shadow:0 1px 4px rgba(0,0,0,.06)}.opt{display:flex;justify-content:space-between;align-items:center;padding:14px 4px;border-bottom:1px solid #eef0f2;font-size:16px;cursor:pointer}.opt:last-child{border-bottom:none}.rec{color:#7c5cff;font-size:12px;border:1px solid #7c5cff;border-radius:8px;padding:2px 6px}#qrwrap{text-align:center;display:none}#qr{width:240px;height:240px}#st{font-size:15px;margin-top:10px}.hint{color:#6b7280;font-size:13px;line-height:1.7;margin-top:12px}button{background:#7c5cff;color:#fff;border:none;border-radius:10px;padding:12px 22px;font-size:16px;margin-top:14px}textarea{width:100%;height:80px;font-size:12px;margin-top:10px}</style></head>
<body><h1>115 扫码登录</h1><div class="sub">选择客户端后，用 115 App 扫码确认。建议选不常用的客户端，登录可能使同账号的同类设备下线。</div>
<div class="card" id="pick">
<div class="opt" data-app="alipaymini"><span>115生活（支付宝小程序）</span><span class="rec">推荐</span></div>
<div class="opt" data-app="wechatmini"><span>115生活（微信小程序）</span><span>›</span></div>
<div class="opt" data-app="android"><span>115生活（Android端）</span><span>›</span></div>
<div class="opt" data-app="115android"><span>115（Android端）</span><span>›</span></div>
<div class="opt" data-app="ios"><span>115生活（iOS端）</span><span>›</span></div>
<div class="opt" data-app="115ios"><span>115（iOS端）</span><span>›</span></div>
<div class="opt" data-app="115ipad"><span>115（iPad端）</span><span>›</span></div>
<div class="opt" data-app="qandroid"><span>115管理（Android端）</span><span>›</span></div>
<div class="opt" data-app="qios"><span>115管理（iOS端）</span><span>›</span></div>
</div>
<div class="card" id="qrwrap"><img id="qr" alt="登录二维码"><div id="st">正在生成二维码…</div>
<div class="hint">同一台手机：先截图保存二维码，再打开 115 App「扫一扫」从相册选择截图；或用另一台设备扫码。</div>
<button id="again" style="display:none">重新生成二维码</button>
<div id="done" style="display:none"><div class="hint">登录成功。点下面按钮返回 Rex，Cookie 会自动填入模块设置；若仍未自动填入，可复制 Cookie 手动填：</div><button id="back" style="display:block;width:100%">返回 Rex 自动填入</button><textarea id="ck" readonly></textarea><button id="copy">复制 Cookie</button></div>
</div>
<script>
var app="alipaymini",tok=null,timer=null;
function $(id){return document.getElementById(id)}
document.querySelectorAll(".opt").forEach(function(el){el.onclick=function(){app=el.getAttribute("data-app");$("pick").style.display="none";$("qrwrap").style.display="block";start()}});
$("again").onclick=function(){$("again").style.display="none";start()};
$("copy").onclick=function(){$("ck").select();document.execCommand("copy");$("copy").textContent="已复制"};
async function start(){
 $("st").textContent="正在生成二维码…";
 try{tok=await (await fetch("/qr/token")).json()}catch(e){$("st").textContent="生成失败，请重试";$("again").style.display="inline-block";return}
 if(!tok.uid){$("st").textContent="生成失败，请重试";$("again").style.display="inline-block";return}
 $("qr").src="https://qrcodeapi.115.com/api/1.0/web/1.0/qrcode?qrfrom=1&client=0d&uid="+encodeURIComponent(tok.uid);
 $("st").textContent="等待扫码…";
 poll();
}
async function poll(){
 clearTimeout(timer);
 var j=null;
 try{j=await (await fetch("/qr/status?uid="+encodeURIComponent(tok.uid)+"&time="+encodeURIComponent(tok.time)+"&sign="+encodeURIComponent(tok.sign))).json()}catch(e){}
 var st=j&&j.data?j.data.status:0;
 if(st===1){$("st").textContent="已扫码，请在 115 App 里确认登录";timer=setTimeout(poll,1500);return}
 if(st===2){$("st").textContent="已确认，正在登录…";login();return}
 if(st===-1){$("st").textContent="已取消登录";$("again").style.display="inline-block";return}
 if(st===-2){$("st").textContent="二维码已过期";$("again").style.display="inline-block";return}
 timer=setTimeout(poll,1500);
}
async function login(){
 var j=null;
 try{j=await (await fetch("/qr/login",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({uid:tok.uid,app:app})})).json()}catch(e){}
 if(!j||!j.cookie){$("st").textContent="登录失败："+((j&&j.error)||"请重试");$("again").style.display="inline-block";return}
 $("st").textContent="登录成功，正在返回 Rex…";
 $("ck").value=j.cookie;$("done").style.display="block";
 var cb=new URLSearchParams(location.search).get("callback");
 function goBack(){if(!cb)return;var t=new URL(cb);t.searchParams.set("cookie",j.cookie);location.href=t.toString()}
 $("back").onclick=goBack;
 if(cb){setTimeout(goBack,600)}
}
</script></body></html>`;

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "max-age=300" } });
}

export default {
  async fetch(req, env, ctx) {
    const u = new URL(req.url);
    try {
      if (u.pathname === "/items") {
        const cHit = await caches.default.match(req.url);
        if (cHit) return cHit;
      }
      if (u.pathname === "/cover") {
        const target = u.searchParams.get("u") || "";
        let th;
        try { th = new URL(target).host; } catch (e) { return json({ error: "bad u" }, 400); }
        if (!(th.endsWith(".jdbstatic.com") || th === "jdbstatic.com" || th === "pics.dmm.co.jp")) return json({ error: "host not allowed" }, 403);
        const cKey = req.url + "&cv=8";
        const cHit = await caches.default.match(cKey);
        if (cHit) return cHit;
        const code = u.searchParams.get("code") || "";
        const tries = [];
        const m = /^([A-Z]+)-([0-9]+)$/i.exec(code || "");
        // Front-cover only, for every source shape (jdbstatic spread, DMM pl
        // spread, future hosts): crop the right-hand front cover first.
        // Landscape results are rejected below, so a full DVD spread can
        // never reach the list/detail cards from any entry point.
        // DMM target: wsrv.nl blocks pics.dmm.co.jp by policy (400), so the
        // crop tries are dead for this host. The real cid (with maker prefix
        // like 53) is in the target path; its ps.jpg is the portrait front.
        let dmmPs = "";
        try {
          const dm = /^\/digital\/video\/([a-z0-9_]+)\/\1(?:pl|ps|pt)\.jpg$/i.exec(new URL(target).pathname);
          if (dm) dmmPs = "https://pics.dmm.co.jp/digital/video/" + dm[1] + "/" + dm[1] + "ps.jpg";
        } catch (e) {}
        if (dmmPs) tries.push(dmmPs);
        else { try { tries.push(frontCrop(target)); } catch (e) {} }
        if (m) {
          const s = m[1].toLowerCase(), n = m[2].padStart(5, "0");
          for (const pre of ["", "1", "118"]) {
            const cid = pre + s + n;
            tries.push("https://pics.dmm.co.jp/digital/video/" + cid + "/" + cid + "ps.jpg");
          }
        }
        if (!tries.includes(target)) tries.push(target);
        const PLACEHOLDER = { 19378: 1, 3424: 1 };
        let r = null, rBody = null, best = null, bestBody = null;
        for (const tUrl of tries) {
          try {
            const hdrs = tUrl.includes("weserv") || tUrl.includes("wsrv.nl")
              ? { "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15" }
              : { "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15", Referer: "https://javdb.com/" };
            const rr = await fetch(tUrl, { headers: hdrs });
            if (!rr.ok) continue;
            const buf = await rr.arrayBuffer();
            const ct = rr.headers.get("Content-Type") || "";
            if (!ct.startsWith("image/")) continue;
            const isDmm = tUrl.includes("pics.dmm.co.jp");
            const isPlaceholder = isDmm && ((rr.url || "").includes("now_printing") || PLACEHOLDER[buf.byteLength]);
            if (isPlaceholder) continue;
            const dim = jpegSize(buf);
            if (dim && dim.w > dim.h * 1.05) continue; // full spread: never serve
            if (!best || buf.byteLength > bestBody.byteLength) { best = rr; bestBody = buf; }
            if (buf.byteLength > 4000) { r = rr; rBody = buf; break; }
          } catch (e) {}
        }
        if (!r && best) { r = best; rBody = bestBody; }
        if (!r) return new Response(null, { status: 302, headers: { Location: dmmPs || tries[0], "Cache-Control": "max-age=600" } }); // last resort: DMM ps front, else phone-side front crop; never a spread
        // Worker-side weserv fetch is unreliable; if we fell back to a full
        // spread but a jdbstatic source exists, redirect the phone to the
        // front-cover crop instead.
        // No redirect fallback: r is already verified portrait (crop or ps).
        const out = new Response(rBody, { headers: { "Content-Type": r.headers.get("Content-Type") || "image/jpeg", "Cache-Control": "max-age=86400" } });
        if (ctx) ctx.waitUntil(caches.default.put(cKey, out.clone()));
        return out;
      }

      if (u.pathname === "/auth115") {
        return new Response(AUTH115_HTML, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
      }
      if (u.pathname === "/qr/token") {
        const r = await fetch("https://qrcodeapi.115.com/api/1.0/web/1.0/token/", { headers: { "User-Agent": "Mozilla/5.0" } });
        const j = await r.json().catch(() => null);
        if (!j || !j.data) return json({ error: "token failed" }, 502);
        return json({ uid: j.data.uid, time: j.data.time, sign: j.data.sign, qrcode: j.data.qrcode });
      }
      if (u.pathname === "/qr/status") {
        const q = new URLSearchParams({ uid: u.searchParams.get("uid") || "", time: u.searchParams.get("time") || "", sign: u.searchParams.get("sign") || "" });
        const r = await fetch("https://qrcodeapi.115.com/get/status/?" + q.toString(), { headers: { "User-Agent": "Mozilla/5.0" } });
        const j = await r.json().catch(() => null);
        if (!j) return json({ error: "status failed" }, 502);
        return json(j);
      }
      if (u.pathname === "/qr/login" && req.method === "POST") {
        const body = await req.json().catch(() => ({}));
        const uid = String(body.uid || "");
        let app = String(body.app || "alipaymini");
        const UA = { ios: "UPhone/1.0.0", qios: "OfficePhone/1.0.0", ipad: "UPad/1.0.0", qipad: "OfficePad/1.0.0" };
        const headers = { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": UA[app] || "Mozilla/5.0" };
        if (UA[app]) app = "ios";
        const r = await fetch("https://qrcodeapi.115.com/app/1.0/" + app + "/1.0/login/qrcode/", { method: "POST", headers, body: "account=" + encodeURIComponent(uid) });
        const j = await r.json().catch(() => null);
        if (!j) return json({ error: "login failed" }, 502);
        const ck = (j.data && j.data.cookie) || {};
        const cookie = Object.keys(ck).map(k => k.toUpperCase() + "=" + ck[k]).join("; ");
        return json({ state: j.state, error: j.error || "", cookie, user_name: (j.data && j.data.user_name) || "" });
      }
      const data = await loadData(ctx);
      if (u.pathname === "/health") return json({ ok: true, version: "1.1.29", total: data.items.length, updated_at: data.updated_at });
      if (u.pathname === "/items") {
        const p = u.searchParams;
        const sort = SORTS[p.get("sort")] ? p.get("sort") : "score";
        const page = Math.max(1, parseInt(p.get("page") || "1"));
        const per = Math.min(100, Math.max(1, parseInt(p.get("per") || "60")));
        const genre = p.get("genre"), maker = p.get("maker"), actor = p.get("actor"), q = p.get("q"), type = p.get("type"), sub = p.get("sub");
        let list = (data.sorted[sort] || data.sorted.score || []).map(code => data.byCode[code]).filter(Boolean);
        if (genre) list = list.filter(it => (it.genres || []).includes(genre));
        if (maker) list = list.filter(it => it.maker === maker);
        if (actor) list = list.filter(it => (it.actors || []).includes(actor));
        if (type) list = list.filter(it => (it.resources || []).some(r => !r.pending && r.type === type));
        if (sub) list = list.filter(it => !!it.subtitle);
        if (q) list = list.filter(it => matches(it, q, data.genres));
        const total = list.length;
        const slice = list.slice((page - 1) * per, page * per).map(trim);
        const out = json({ items: slice, total, page, per, hasMore: page * per < total, updated_at: data.updated_at });
        if (ctx) ctx.waitUntil(caches.default.put(req.url, out.clone()));
        return out;
      }
      if (u.pathname === "/item") {
        const code = u.searchParams.get("code");
        const it = data.byCode[code];
        if (!it) return json({ error: "not found" }, 404);
        const similar = (data.sorted.score || []).map(cd => data.byCode[cd]).filter(Boolean).filter(x => x.code !== code &&
          ((x.actors || []).some(a => (it.actors || []).includes(a)) || (it.maker && x.maker === it.maker)))
          .slice(0, 8).map(trim);
        const stills = await stillsFor(code);
        return json({
          item: { ...it, genreNames: (it.genres || []).map(g => (data.genres[g] || [g])[0]), stills },
          similar
        });
      }
      if (u.pathname === "/meta") {
        const makers = Object.entries(data.makers).sort((a, b) => b[1] - a[1]).slice(0, 60).map(([name, count]) => ({ name, count }));
        const actors = (data.actors || []).slice(0, 60).map(([name, count]) => ({ name, count, avatar: (data.avatars || {})[name] || "" }));
        const genres = Object.entries(data.genres).map(([code, names]) => ({ code, name: names[0], group: code.split("=")[0] }));
        return json({ makers, actors, genres, total: data.items.length, updated_at: data.updated_at });
      }
      return json({ error: "unknown path" }, 404);
    } catch (e) {
      return json({ error: String(e && e.message || e) }, 502);
    }
  }
};
