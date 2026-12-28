// LOVEWATCH web: iki kişilik izleme odası
// Yerelde:  npm install && npm start
// Görüntülü aramayı güçlendirmek için (isteğe bağlı): TURN_URLS, TURN_USERNAME, TURN_PASSWORD
const crypto = require("crypto");
const express = require("express");
const http = require("http");
const path = require("path");
const { Server } = require("socket.io");

const PORT = process.env.PORT || 3000;
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const EMPTY_ROOM_MS = 6 * 3600 * 1000; // Boş oda 6 saat sonra silinir
const MAX_ROOMS = 5000;

const list = (v) => (v || "").split(",").map((s) => s.trim()).filter(Boolean);
const iceServers = [{ urls: "stun:stun.l.google.com:19302" }];
if (list(process.env.TURN_URLS).length)
  iceServers.push({ urls: list(process.env.TURN_URLS), username: process.env.TURN_USERNAME, credential: process.env.TURN_PASSWORD });

const app = express();
app.disable("x-powered-by");
app.get("/", (req, res) => {
  res.set({ "Referrer-Policy": "strict-origin-when-cross-origin", "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Cache-Control": "no-cache" });
  res.sendFile(path.join(__dirname, "index.html"));
});
app.get("/icon.png", (req, res) => res.sendFile(path.join(__dirname, "icon.png"), { maxAge: "7d" }));
for (const f of ["silk.webp", "cover.webp", "share.jpg"]) app.get("/" + f, (req, res) => res.sendFile(path.join(__dirname, f), { maxAge: "7d" }));
app.get("/hls.js", (req, res) => res.sendFile(path.join(path.dirname(require.resolve("hls.js")), "hls.min.js"), { maxAge: "7d" }));
app.get("/manifest.webmanifest", (req, res) => res.type("application/manifest+json").send(JSON.stringify({
  name: "LOVEWATCH", short_name: "LOVEWATCH", lang: "tr", start_url: "/", display: "standalone", background_color: "#060a12", theme_color: "#060a12",
  icons: [{ src: "/icon.png", sizes: "512x512", type: "image/png" }]
})));
app.get("/health", (req, res) => res.json({ ok: true, version: (process.env.RENDER_GIT_COMMIT || "yerel").slice(0, 7) }));
require("./films")(app);
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 100000 });

const rooms = new Map(); // kod -> oda

class UserError extends Error {}
const fail = (msg) => { throw new UserError(msg); };
const text = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const newCode = () => Array.from({ length: 10 }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join("");
const publicId = (secret) => crypto.createHash("sha256").update(secret).digest("hex").slice(0, 16);

function seconds(v) {
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 86400) fail("Geçersiz süre.");
  return v;
}
const positionNow = (p) => (p.playing ? p.position + (Date.now() - p.at) / 1000 : p.position);

function parseFilm(input) {
  const url = text(input && input.url, 500), title = text(input && input.title, 120);
  let provider = "other", videoId = null;
  if (url) {
    let u;
    try { u = new URL(url); } catch { fail("Link https:// ile başlayan geçerli bir adres olmalı."); }
    if (u.protocol !== "https:") fail("Link https:// ile başlayan geçerli bir adres olmalı.");
    const host = u.hostname.replace(/^(www|m|music)\./, "");
    if (host === "youtu.be") videoId = u.pathname.split("/")[1];
    else if (host === "youtube.com") videoId = u.searchParams.get("v") || (u.pathname.match(/^\/(?:shorts|live|embed)\/([^/]+)/) || [])[1];
    else if (host === "netflix.com") provider = "netflix";
    if (videoId && /^[\w-]{11}$/.test(videoId)) provider = "youtube"; else videoId = null;
    // Kendi oynatıcımızda açılanlar: HLS yayını, mp4 dosyası, İnternet Arşivi filmi
    if (!videoId && (/\.(m3u8|mp4)$/i.test(u.pathname) || (host === "archive.org" && /^\/(details|embed)\/[^/]+/.test(u.pathname)))) provider = "video";
  }
  if (!title && provider !== "youtube") fail("Filmin adını yaz.");
  return { title: title || "YouTube videosu", url: url || null, provider, videoId };
}

function broadcast(room) {
  io.to(room.code).emit("state", {
    code: room.code, owner: room.owner, film: room.film, playback: room.playback, reports: room.reports,
    members: [...room.members].map(([id, m]) => ({ id, name: m.name, online: !!m.sid, ready: room.ready.has(id) })),
    countdown: room.countdown && { startsAt: room.countdown.startsAt },
    inCall: [...room.call.keys()]
  });
}
function cancelCountdown(room) {
  if (room.countdown) clearTimeout(room.countdown.timer);
  room.countdown = null;
}
function setPlayback(room, playing, position) {
  cancelCountdown(room);
  room.playback = { playing, position, at: Date.now() };
  room.reports = {};
  room.ready.clear();
  broadcast(room);
}
function startCountdown(room, ms, position) {
  cancelCountdown(room);
  room.countdown = { startsAt: Date.now() + ms, timer: setTimeout(() => setPlayback(room, true, position), ms) };
}
function leaveCall(room, id) {
  if (!room.call.delete(id)) return;
  room.callId++;
  for (const sid of room.call.values()) io.to(sid).emit("call:left");
}
function goOffline(room, id) {
  const m = room.members.get(id);
  if (m) m.sid = null;
  room.ready.delete(id);
  delete room.reports[id];
  leaveCall(room, id);
  cancelCountdown(room);
  if (![...room.members.values()].some((x) => x.sid)) room.emptySince = Date.now();
}
function removeMember(room, id) {
  goOffline(room, id);
  room.members.delete(id);
  if (!room.members.size) return rooms.delete(room.code);
  if (room.owner === id) room.owner = room.members.keys().next().value;
}

io.on("connection", (socket) => {
  let room = null, id = null;
  const buckets = {};

  function on(event, max, handler) {
    socket.on(event, (data, ack) => {
      const reply = typeof ack === "function" ? ack : () => {};
      try {
        const now = Date.now();
        if (!buckets[event] || now - buckets[event].start > 10000) buckets[event] = { start: now, n: 0 };
        if (++buckets[event].n > max) fail("Biraz yavaşla.");
        reply({ ok: true, data: handler(data || {}) });
      } catch (e) {
        if (!(e instanceof UserError)) console.error(event, e);
        reply({ ok: false, error: e instanceof UserError ? e.message : "Sunucuda bir hata oluştu." });
      }
    });
  }
  function inRoom() {
    if (!room || !rooms.has(room.code) || !room.members.has(id) || room.members.get(id).sid !== socket.id) fail("Önce odaya gir.");
    return room;
  }
  function identify(data) {
    if (typeof data.secret !== "string" || data.secret.length < 32 || data.secret.length > 100) fail("Sayfayı yenileyip tekrar dene.");
    const name = text(data.name, 24);
    if (!name) fail("Adını yaz.");
    return { name, uid: publicId(data.secret) };
  }
  function sit(next, uid, name) {
    if (room && (room !== next || id !== uid)) exit();
    const old = next.members.get(uid);
    if (old && old.sid && old.sid !== socket.id) { // Aynı kişi başka sekmede açtı
      const other = io.sockets.sockets.get(old.sid);
      goOffline(next, uid);
      if (other) { other.emit("closed", { reason: "replaced" }); other.leave(next.code); }
    }
    next.members.set(uid, { name, sid: socket.id });
    next.emptySince = null;
    room = next; id = uid;
    socket.join(next.code);
    broadcast(next);
    return { code: next.code, me: uid, messages: next.messages, iceServers };
  }
  function exit() {
    if (room && room.members.get(id) && room.members.get(id).sid === socket.id) {
      goOffline(room, id);
      broadcast(room);
    }
    if (room) socket.leave(room.code);
    room = id = null;
  }

  on("time", 20, () => Date.now());

  on("create", 5, (data) => {
    const { uid, name } = identify(data);
    if (rooms.size >= MAX_ROOMS) fail("Şu an yeni oda açılamıyor. Biraz sonra tekrar dene.");
    const film = data.film ? parseFilm(data.film) : null;
    const code = newCode();
    rooms.set(code, {
      code, owner: uid, members: new Map(), film, playback: { playing: false, position: 0, at: Date.now() }, reports: {},
      ready: new Set(), countdown: null, call: new Map(), callId: 0, messages: [], emptySince: null
    });
    return sit(rooms.get(code), uid, name);
  });

  on("enter", 10, (data) => {
    const { uid, name } = identify(data);
    const next = rooms.get(text(data.code, 20).toUpperCase().replace(/[^A-Z0-9]/g, ""));
    if (!next) fail("Bu kodla açık bir oda yok.");
    if (!next.members.has(uid) && next.members.size >= 2) {
      // Partner başka tarayıcıdan döndüyse çevrimdışı kalan eski yeri devralır
      const gone = [...next.members].find(([, m]) => !m.sid);
      if (!gone) fail("Oda dolu.");
      removeMember(next, gone[0]);
    }
    return sit(next, uid, name);
  });

  on("leave", 5, () => {
    const r = inRoom();
    socket.leave(r.code);
    removeMember(r, id);
    if (rooms.has(r.code)) broadcast(r);
    room = id = null;
  });

  // Çıkarılan kişi eski kodla dönemesin diye kod yenilenir
  on("kick", 5, () => {
    const r = inRoom();
    if (r.owner !== id) fail("Bunu yalnızca odayı kuran yapabilir.");
    const other = [...r.members].find(([x]) => x !== id);
    if (!other) return;
    const s = io.sockets.sockets.get(other[1].sid);
    removeMember(r, other[0]);
    if (s) { s.leave(r.code); s.emit("closed", { reason: "kicked" }); }
    rooms.delete(r.code);
    socket.leave(r.code);
    r.code = newCode();
    rooms.set(r.code, r);
    socket.join(r.code);
    broadcast(r);
  });

  on("film", 10, (data) => {
    const r = inRoom();
    r.film = parseFilm(data);
    setPlayback(r, false, 0);
  });

  on("ready", 20, ({ ready }) => {
    const r = inRoom();
    if (!r.film) fail("Önce bir film seçin.");
    if (ready) r.ready.add(id); else { r.ready.delete(id); cancelCountdown(r); }
    if (r.members.size === 2 && r.ready.size === 2) startCountdown(r, 5000, positionNow(r.playback));
    broadcast(r);
  });

  on("playback", 40, ({ action, position }) => {
    const r = inRoom();
    if (!r.film) fail("Önce bir film seçin.");
    const pos = seconds(position);
    if (action === "pause") setPlayback(r, false, pos);
    else if (action === "seek") setPlayback(r, r.playback.playing, pos);
    else if (action !== "play") fail("Geçersiz komut.");
    else if (r.film.provider === "youtube" || r.film.provider === "video") setPlayback(r, true, pos);
    else { startCountdown(r, 3000, pos); broadcast(r); }
  });

  on("report", 20, ({ position }) => {
    const r = inRoom();
    r.reports[id] = { playing: r.playback.playing, position: seconds(position), at: Date.now() };
    broadcast(r);
  });

  on("chat", 15, (data) => {
    const r = inRoom(), body = text(data.text, 500);
    if (!body) fail("Mesaj boş.");
    const msg = { id: crypto.randomUUID(), from: id, text: body, at: Date.now() };
    r.messages.push(msg);
    if (r.messages.length > 200) r.messages.shift();
    io.to(r.code).emit("chat", msg);
  });

  on("call:join", 10, () => {
    const r = inRoom();
    r.call.delete(id);
    r.call.set(id, socket.id);
    r.callId++;
    if (r.call.size === 2) [...r.call.values()].forEach((sid, i) => io.to(sid).emit("call:ready", { callId: r.callId, offer: i === 0 }));
    broadcast(r);
  });
  on("call:leave", 20, () => { const r = inRoom(); leaveCall(r, id); broadcast(r); });
  on("call:signal", 200, ({ callId, description, candidate }) => {
    const r = inRoom();
    if (r.call.get(id) !== socket.id || callId !== r.callId) return;
    for (const [other, sid] of r.call) if (other !== id) io.to(sid).emit("call:signal", { callId, description, candidate });
  });

  socket.on("disconnect", exit);
});

setInterval(() => {
  for (const [code, r] of rooms) if (r.emptySince && Date.now() - r.emptySince > EMPTY_ROOM_MS) rooms.delete(code);
}, 60000).unref();

server.listen(PORT, () => console.log("LOVEWATCH çalışıyor. Port: " + PORT));
