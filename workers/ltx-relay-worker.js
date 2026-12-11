// ltx-relay v1.1.20 — Jasna-LTX catalog relay for Rex module
// Data: qun950303/jasna-ltx mirror (data/movies.json), refreshed hourly.
// v1.1.0: slim cache + stale-while-revalidate + precomputed sorts + edge-cached /items,
// so cold isolates answer fast instead of re-fetching/parsing the 13MB source per request.
const SRC = "https://raw.githubusercontent.com/qun950303/jasna-ltx/main/data/movies.json";
const TREND_SRC = "https://raw.githubusercontent.com/xhs134/rex-modules/main/data/ltx-trending.json";
const TTL = 3600 * 1000;
const SLIM_KEY = "https://ltx-relay.cache/slim-v9";
let MEM = null; // {at, data}

function dmmCover(code) {
  const m = /^([A-Z]+)-(\d+)$/i.exec(code || "");
  if (!m) return "";
  const cid = "1" + m[1].toLowerCase() + m[2].padStart(5, "0");
  return "https://pics.dmm.co.jp/digital/video/" + cid + "/" + cid + "pl.jpg";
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
  // Overlay the site's live trending order when a fresh scrape exists:
  // scraped codes lead in site order, everything else keeps the window order.
  if (trend && trend.updated_at && Date.now() - trend.updated_at < 12 * 3600e3) {
    const byCodeSet = new Set(visible.map(it => it.code));
    const overlay = { hotday: trend.day, hotweek: trend.week, hotmonth: trend.month, score: trend.score, rec: trend.rec, new: trend.newest, date: trend.date };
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
        const cKey = req.url + "&cv=5cv=6";
        const cHit = await caches.default.match(cKey);
        if (cHit) return cHit;
        const code = u.searchParams.get("code") || "";
        const tries = [];
        const m = /^([A-Z]+)-(\d+)$/i.exec(code || "");
        // Front-cover portrait crop of the jdbstatic spread first (matches
        // the site's cards); full spread and DMM variants are fallbacks.
        try {
          const tu0 = new URL(target);
          if (tu0.hostname.endsWith("jdbstatic.com")) {
            tries.push("https://wsrv.nl/?url=" + encodeURIComponent(tu0.hostname + tu0.pathname) + "&w=600&h=800&fit=cover&a=right");
          }
        } catch (e) {}
        if (m) {
          const s = m[1].toLowerCase(), n = m[2].padStart(5, "0");
          for (const pre of ["", "1", "118"]) {
            const cid = pre + s + n;
            tries.push("https://pics.dmm.co.jp/digital/video/" + cid + "/" + cid + "pl.jpg");
          }
        }
        if (!tries.includes(target)) tries.push(target);
        try {
          const tu = new URL(target);
          if (tu.hostname.endsWith("jdbstatic.com")) tries.push("https://wsrv.nl/?url=" + encodeURIComponent(tu.hostname + tu.pathname));
        } catch (e) {}
        if (m) {
          const s = m[1].toLowerCase(), n = m[2].padStart(5, "0");
          for (const pre of ["", "1", "118"]) {
            const cid = pre + s + n;
            tries.push("https://pics.dmm.co.jp/digital/video/" + cid + "/" + cid + "ps.jpg");
          }
        }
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
            if (!best || buf.byteLength > bestBody.byteLength) { best = rr; bestBody = buf; }
            if (buf.byteLength > 4000) { r = rr; rBody = buf; break; }
          } catch (e) {}
        }
        if (!r && best) { r = best; rBody = bestBody; }
        if (!r) return json({ error: "upstream failed" }, 502);
        // Worker-side weserv fetch is unreliable; if we fell back to a full
        // spread but a jdbstatic source exists, redirect the phone to the
        // front-cover crop instead.
        const weservTry = tries.find(x => x.includes("wsrv.nl") && x.includes("fit=cover"));
        const gotCrop = r && (r.url || "").includes("wsrv.nl");
        if (weservTry && !gotCrop) {
          return new Response(null, { status: 302, headers: { Location: weservTry, "Cache-Control": "max-age=3600" } });
        }
        const out = new Response(rBody, { headers: { "Content-Type": r.headers.get("Content-Type") || "image/jpeg", "Cache-Control": "max-age=86400" } });
        if (ctx) ctx.waitUntil(caches.default.put(cKey, out.clone()));
        return out;
      }
      const data = await loadData(ctx);
      if (u.pathname === "/health") return json({ ok: true, version: "1.1.20", total: data.items.length, updated_at: data.updated_at });
      if (u.pathname === "/items") {
        const p = u.searchParams;
        const sort = SORTS[p.get("sort")] ? p.get("sort") : "score";
        const page = Math.max(1, parseInt(p.get("page") || "1"));
        const per = Math.min(100, Math.max(1, parseInt(p.get("per") || "60")));
        const genre = p.get("genre"), maker = p.get("maker"), actor = p.get("actor"), q = p.get("q"), type = p.get("type"), sub = p.get("sub");
        let list = (data.sorted[sort] || []).map(code => data.byCode[code]).filter(Boolean);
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
        return json({
          item: { ...it, genreNames: (it.genres || []).map(g => (data.genres[g] || [g])[0]) },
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
