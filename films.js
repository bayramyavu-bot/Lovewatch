// Güncel film bilgisi: TMDB (ücretsiz anahtar, TMDB_TOKEN) ve isteğe bağlı IMDb puanı: OMDb (OMDB_KEY)
const TOKEN = (process.env.TMDB_TOKEN || "").trim(), OMDB = (process.env.OMDB_KEY || "").trim();
const BASE = process.env.TMDB_BASE || "https://api.themoviedb.org/3", OMDB_BASE = process.env.OMDB_BASE || "https://www.omdbapi.com/", IMG = "https://image.tmdb.org/t/p/";
const GENRE = { aksiyon: 28, bilim: 878, gerilim: 53, macera: 12, komedi: 35, dram: 18, korku: 27, romantik: 10749, polisiye: 80, fantastik: 14, animasyon: 16, belgesel: 99 };
const BY_ID = Object.fromEntries(Object.entries(GENRE).map(([k, v]) => [v, k]));
const NETFLIX = [8, 1796];
const cache = new Map(); // yol -> {at, data}

async function get(path, params) {
  const u = new URL(BASE + path), v3 = /^[a-f0-9]{32}$/i.test(TOKEN);
  for (const [k, v] of Object.entries({ language: "tr-TR", ...params })) u.searchParams.set(k, v);
  const key = u.pathname + u.search, old = cache.get(key);
  if (old && Date.now() - old.at < 6 * 3600e3) return old.data;
  if (v3) u.searchParams.set("api_key", TOKEN);
  const r = await fetch(u, { headers: v3 ? {} : { Authorization: "Bearer " + TOKEN }, signal: AbortSignal.timeout(8000) });
  if (!r.ok) { if (old) return old.data; throw new Error("TMDB " + r.status); }
  const data = await r.json();
  if (cache.size > 400) cache.delete(cache.keys().next().value);
  cache.set(key, { at: Date.now(), data });
  return data;
}
const img = (p, w) => (p ? IMG + w + p : undefined);
const day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
function small(m) {
  const ids = m.genre_ids || (m.genres || []).map((g) => g.id);
  return {
    tmdb: m.id, title: m.title, year: Number((m.release_date || "").slice(0, 4)) || undefined, poster: img(m.poster_path, "w342"), back: img(m.backdrop_path, "w780"), about: m.overview || undefined,
    score: m.vote_count > 20 ? m.vote_average.toFixed(1) : undefined, cats: [m.original_language === "tr" ? "yerli" : "yabanci", ...ids.map((i) => BY_ID[i]).filter(Boolean)]
  };
}
const list = (d) => d.results.filter((m) => m.poster_path && !m.adult).map(small);

async function category(k) {
  const p = { sort_by: "popularity.desc", include_adult: "false", "vote_count.gte": 100, "primary_release_date.lte": day(0), "primary_release_date.gte": "1995-01-01" };
  if (k === "yeni") Object.assign(p, { "primary_release_date.gte": day(-240), "vote_count.gte": 20 });
  else if (k === "yerli") Object.assign(p, { with_original_language: "tr", "vote_count.gte": 5, "primary_release_date.gte": "2000-01-01" });
  else if (k === "yabanci") p.without_original_language = "tr";
  else if (GENRE[k]) p.with_genres = GENRE[k];
  else return null;
  return list(await get("/discover/movie", p)).filter((f) => k !== "yabanci" || f.cats[0] === "yabanci");
}
async function imdb(id) {
  if (!OMDB || !id) return;
  const old = cache.get("o" + id);
  if (old && Date.now() - old.at < 864e5) return old.data;
  try {
    const d = await (await fetch(`${OMDB_BASE}?i=${id}&apikey=${encodeURIComponent(OMDB)}`, { signal: AbortSignal.timeout(5000) })).json();
    const data = /^\d/.test(d.imdbRating || "") ? d.imdbRating : undefined;
    cache.set("o" + id, { at: Date.now(), data }); return data;
  } catch {}
}
async function one(id) {
  if (/^tt\d+$/.test(id)) { const f = await get("/find/" + id, { external_source: "imdb_id" }); if (!f.movie_results.length) return null; id = f.movie_results[0].id; }
  const m = await get("/movie/" + id, { append_to_response: "credits,videos,watch/providers", include_video_language: "tr,en" });
  const where = ((m["watch/providers"] || {}).results || {}).TR || {}, subs = where.flatrate || [], vids = m.videos.results.filter((v) => v.site === "YouTube" && v.type === "Trailer");
  const names = new Intl.DisplayNames("tr", { type: "language" });
  return {
    ...small(m), min: m.runtime || undefined, imdb: m.imdb_id, imdbScore: await imdb(m.imdb_id), back: img(m.backdrop_path, "w1280"), poster: img(m.poster_path, "w500"),
    dir: m.credits.crew.filter((c) => c.job === "Director").map((c) => c.name).join(", ") || undefined, cast: m.credits.cast.slice(0, 5).map((c) => c.name).join(", ") || undefined,
    trailer: (vids.find((v) => v.iso_639_1 === "tr") || vids[0] || {}).key, audio: (m.spoken_languages || []).map((l) => names.of(l.iso_639_1)).join(", ") || undefined,
    where: [...new Set([...subs, ...(where.rent || []), ...(where.buy || [])].map((x) => x.provider_name))].slice(0, 6),
    url: subs.some((x) => NETFLIX.includes(x.provider_id)) ? "https://www.netflix.com/search?q=" + encodeURIComponent(m.title) : where.link || `https://www.themoviedb.org/movie/${m.id}/watch?locale=TR`
  };
}

module.exports = (app) => {
  const hits = new Map(); // Anahtarın kotası bitmesin: kişi başı dakikada 90 istek
  setInterval(() => hits.clear(), 60000).unref();
  app.get("/api/config", (req, res) => res.json({ tmdb: !!TOKEN }));
  const route = (path, fn) => app.get(path, async (req, res) => {
    const who = (req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0], n = (hits.get(who) || 0) + 1; hits.set(who, n);
    if (!TOKEN) return res.status(404).json({ error: "kapalı" });
    if (n > 90) return res.status(429).json({ error: "çok istek" });
    try { const d = await fn(req); d ? res.set("Cache-Control", "public, max-age=3600").json(d) : res.status(404).json({ error: "yok" }); }
    catch (e) { console.warn("Film bilgisi:", e.message); res.status(502).json({ error: "Film bilgisi alınamadı." }); }
  });
  route("/api/list/:k", (req) => category(req.params.k));
  route("/api/film/:id([0-9]{1,9}|tt[0-9]{5,10})", (req) => one(req.params.id));
  route("/api/search", async (req) => { const q = String(req.query.q || "").trim().slice(0, 80); return q ? list(await get("/search/movie", { query: q, include_adult: "false" })) : []; });
};
