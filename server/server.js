import express from "express";
import http from "http";
import cors from "cors";
import { Server } from "socket.io";
import crypto from "crypto";
import { Readable } from "stream";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";

const PORT = process.env.PORT || 3001;
// Comma-separated list of allowed browser origins (Vercel production URL and/or
// local dev). Never use "*" — both Express CORS and Socket.IO must be explicit.
const CLIENT_ORIGINS = (process.env.CLIENT_ORIGIN || "http://localhost:5173")
  .split(",").map((s) => s.trim()).filter(Boolean);

/* Every Vercel deployment of this project has its own origin
   (https://mini-callflix-master-<hash>-<team>.vercel.app) next to the alias
   https://mini-callflix.vercel.app. CLIENT_ORIGIN can only hold exact values,
   so opening a deployment/preview URL was blocked by CORS. Accept the whole
   vercel.app family of this project as well (no cookies or credentials are
   used, so CORS is not a security boundary here). */
const VERCEL_PROJECT_ORIGIN = /^https:\/\/mini-callflix(?:-[a-z0-9-]+)*\.vercel\.app$/i;
function isAllowedOrigin(origin) {
  if (!origin) return true; // non-browser clients: curl, health checks, Node
  if (CLIENT_ORIGINS.includes(origin)) return true;
  return VERCEL_PROJECT_ORIGIN.test(origin);
}
const corsOrigin = (origin, callback) => callback(null, isAllowedOrigin(origin));

/* Lightweight .env loader (no dependency): fills process.env from the file next
   to the repo, but never overrides a variable already set by the host (Render
   dashboard vars win — they don't live in a file). */
try {
  const envLines = readFileSync(new URL("../.env", import.meta.url), "utf8").split(/\r?\n/);
  for (const line of envLines) {
    const m = /^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    const key = m[1];
    let value = m[2].trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    else if (value.startsWith("'") && value.endsWith("'")) value = value.slice(1, -1);
    if (process.env[key] === undefined) process.env[key] = value;
  }
} catch { /* no .env file — fine, pure env-var mode */ }

const app = express();
app.use(cors({ origin: corsOrigin }));

// Serve a movie placed in public/movie/ (README workflow) with Range support.
// If the file is absent, requests fall through to the remote proxy below.
app.use(
  "/movie",
  express.static(fileURLToPath(new URL("../public/movie/", import.meta.url)), {
    maxAge: "1h"
  })
);

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: corsOrigin, methods: ["GET", "POST"] }
});

const rooms = new Map();
const ROOM_IDLE_TTL_MS = Number(process.env.ROOM_IDLE_TTL_MS) || 30 * 60 * 1000;
// A dropped socket (refresh, Wi-Fi blip) usually comes back within seconds.
// Wait this long before telling the partner "left", so a quick rejoin is silent.
// An explicit Leave is still announced immediately.
const PARTNER_LEFT_GRACE_MS = Number(process.env.PARTNER_LEFT_GRACE_MS) || 15000;

const FILM_ACTION_TYPES = new Set(["play", "pause", "seek"]);

function cancelRoomCleanup(roomId) {
  const room = rooms.get(roomId);
  if (!room?.cleanupTimer) return;
  clearTimeout(room.cleanupTimer);
  room.cleanupTimer = null;
}

function scheduleRoomCleanup(roomId) {
  const room = rooms.get(roomId);
  if (!room || room.cleanupTimer) return;
  room.cleanupTimer = setTimeout(() => {
    rooms.delete(roomId);
    io.to(roomId).emit("room:expired", { roomId });
  }, ROOM_IDLE_TTL_MS);
  room.cleanupTimer.unref?.();
}

function createRoom() {
  let id;
  do {
    id = crypto.randomBytes(5).toString("base64url");
  } while (rooms.has(id));
  rooms.set(id, {
    host: null,
    guest: null,
    movieUrl: "",
    ready: {},
    leftTimers: {},
    movieStarted: false,
    seq: 0,
    playback: { playing: false, time: 0, updatedAt: Date.now() }
  });
  return id;
}

function sanitizeMovieUrl(value) {
  const url = String(value || "").trim().slice(0, 2000);
  if (!url) return "";
  if (url.startsWith("/")) return url;
  if (/^https?:\/\//i.test(url)) return url;
  return "";
}

function participantCount(room) {
  return Number(Boolean(room.host)) + Number(Boolean(room.guest));
}

function roleOf(room, socketId) {
  if (room.host?.socketId === socketId) return "host";
  if (room.guest?.socketId === socketId) return "guest";
  return null;
}

function readyFlags(room) {
  return {
    host: Boolean(room.host && room.ready[room.host.socketId]),
    guest: Boolean(room.guest && room.ready[room.guest.socketId])
  };
}

function publicState(room) {
  return {
    count: participantCount(room),
    host: room.host ? { name: room.host.name } : null,
    guest: room.guest ? { name: room.guest.name } : null,
    movieUrl: room.movieUrl,
    ready: readyFlags(room),
    movieStarted: room.movieStarted,
    playback: room.playback
  };
}

/* Dedicated Metered TURN account ("CallFlix relay"). It is always served in
   addition to whatever the legacy TURN_URLS / Twilio config provides, so WebRTC
   has a second relay when the first one is saturated. Override from the Render
   dashboard with METERED_TURN_URLS / METERED_TURN_USERNAME /
   METERED_TURN_CREDENTIAL (they are not secrets: the browser receives them). */
const METERED_TURN_URLS = (
  process.env.METERED_TURN_URLS ||
  "turn:global.relay.metered.ca:80,turn:global.relay.metered.ca:80?transport=tcp,turn:global.relay.metered.ca:443,turns:global.relay.metered.ca:443?transport=tcp"
).split(",").map((s) => s.trim()).filter(Boolean);
const METERED_TURN_USERNAME = (process.env.METERED_TURN_USERNAME || "728c78d141dea87d2dc25977").trim();
const METERED_TURN_CREDENTIAL = (process.env.METERED_TURN_CREDENTIAL || "SjTYHYulk5AjibG2").trim();
function meteredTurnConfig() {
  if (!METERED_TURN_USERNAME || !METERED_TURN_CREDENTIAL) return null;
  return { urls: METERED_TURN_URLS, username: METERED_TURN_USERNAME, credential: METERED_TURN_CREDENTIAL };
}

/* Twilio Network Traversal Service (NTS) support. Twilio TURN credentials are
   temporally-scoped: username = "<AccountSID>:<expiry-epoch>", password =
   Base64(HMAC-SHA1(AuthToken, username)). Generated fresh on every call, so
   they expire every TWILIO_TTL_SECONDS instead of being hardcoded forever.
   Free-trial cap: 500 MB of TURN relayed traffic per account per month — switch
   accounts by pointing TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN at the new one. */
const TWILIO_ACCOUNT_SID = (process.env.TWILIO_ACCOUNT_SID || "").trim();
const TWILIO_AUTH_TOKEN = (process.env.TWILIO_AUTH_TOKEN || "").trim();
const TWILIO_TTL_SECONDS = Number(process.env.TWILIO_TTL_SECONDS) || 3600;
const TWILIO_TURN_URLS = [
  "turn:global.turn.twilio.com:3478?transport=udp",
  "turn:global.turn.twilio.com:3478?transport=tcp",
  "turns:global.turn.twilio.com:443?transport=tcp",
  "turns:global.turn.twilio.com:5349?transport=tcp"
];

function twilioTurnConfig() {
  const expiry = Math.floor(Date.now() / 1000) + TWILIO_TTL_SECONDS;
  const username = `${TWILIO_ACCOUNT_SID}:${expiry}`;
  const credential = crypto.createHmac("sha1", TWILIO_AUTH_TOKEN).update(username).digest("base64");
  return { urls: TWILIO_TURN_URLS, username, credential };
}

app.get("/health", (_req, res) =>
  res.json({ ok: true, rooms: rooms.size, uptime: Math.round(process.uptime()) })
);

function withMeteredRelay(iceServers) {
  const metered = meteredTurnConfig();
  if (metered) iceServers.push(metered);
  return iceServers;
}

function buildIceConfig() {
  const stuns = (process.env.STUN_URLS || "stun:stun.l.google.com:19302,stun:stun1.l.google.com:19302,stun:stun.cloudflare.com:3478")
    .split(",").map((s) => s.trim()).filter(Boolean);
  const iceServers = [{ urls: stuns }];

  if (TWILIO_ACCOUNT_SID && TWILIO_AUTH_TOKEN) {
    iceServers.push(twilioTurnConfig());
    return withMeteredRelay(iceServers);
  }

  const turnUrls = (process.env.TURN_URLS || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (turnUrls.length) {
    if (!process.env.TURN_USERNAME || !process.env.TURN_CREDENTIAL) {
      for (const url of turnUrls) {
        const m = /^turns?:\/\/([^:@?]+):([^@?]+)@/.exec(url);
        if (m) {
          iceServers.push({ urls: url, username: decodeURIComponent(m[1]), credential: decodeURIComponent(m[2]) });
          continue;
        }
        iceServers.push({ urls: url, username: process.env.TURN_USERNAME || "", credential: process.env.TURN_CREDENTIAL || "" });
      }
    } else {
      iceServers.push({
        urls: turnUrls,
        username: process.env.TURN_USERNAME,
        credential: process.env.TURN_CREDENTIAL
      });
    }
  } else {
    // Public demo fallback (openrelayproject are shared demo creds, not secrets).
    iceServers.push(
      {
        urls: ["turn:openrelay.metered.ca:80?transport=udp", "turn:openrelay.metered.ca:80?transport=tcp", "turn:openrelay.metered.ca:443?transport=tcp"],
        username: "openrelayproject",
        credential: "openrelayproject"
      },
      { urls: "turns:openrelay.metered.ca:443", username: "openrelayproject", credential: "openrelayproject" }
    );
  }
  return withMeteredRelay(iceServers);
}

app.get("/api/ice-config", (_req, res) => {
  // Credentials are embedded in this payload — never cache it.
  res.set("Cache-Control", "no-store");
  res.json({ iceServers: buildIceConfig() });
});

if (TWILIO_ACCOUNT_SID && TWILIO_AUTH_TOKEN) {
  console.log(`[ice] Using Twilio NTS TURN with ephemeral credentials (TTL ${TWILIO_TTL_SECONDS}s).`);
} else if (process.env.TURN_URLS) {
  const count = process.env.TURN_URLS.split(",").filter((s) => s.trim()).length;
  console.log(`[ice] Using configured TURN servers (${count} URL(s)) from environment (credentials kept server-side).`);
} else {
  console.log("[ice] Using built-in demo TURN fallback (openrelay.metered.ca).");
}
if (meteredTurnConfig()) {
  console.log(`[ice] + Metered relay (${METERED_TURN_URLS.length} URL(s), user ${METERED_TURN_USERNAME.slice(0, 6)}…).`);
}

// Video proxy: re-serves a remote mp4 (MOVIE_SOURCE_URL) with video/mp4 MIME
// and Range support so the browser <video> can play/seek it directly.
// Default: "Elemental (2023)" uploaded on the callflix-movie releases.
const MOVIE_SOURCE_URL =
  process.env.MOVIE_SOURCE_URL ||
  "https://github.com/m4tl943379-glitch/callflix-movie/releases/download/elemental/movie.mp4";

async function proxyMovie(req, res) {
  try {
    const upstream = await fetch(MOVIE_SOURCE_URL, {
      headers: {
        "User-Agent": "Mozilla/5.0 (mini-callflix)",
        ...(req.headers.range ? { Range: req.headers.range } : {})
      },
      redirect: "follow"
    });
    if (!upstream.ok && upstream.status !== 206) {
      return res.status(upstream.status).end();
    }
    const h = upstream.headers;
    res.status(upstream.status === 206 ? 206 : 200);
    res.set("Content-Type", "video/mp4");
    res.set("Accept-Ranges", h.get("accept-ranges") || "bytes");
    res.set("Cache-Control", "public, max-age=3600");
    if (h.get("content-range")) res.set("Content-Range", h.get("content-range"));
    if (h.get("content-length")) res.set("Content-Length", h.get("content-length"));
    const stream = Readable.fromWeb(upstream.body);
    stream.on("error", () => res.destroy());
    stream.pipe(res);
  } catch (err) {
    if (!res.headersSent) res.status(502).end();
    else res.destroy(err);
  }
}

app.get("/movie/movie.mp4", proxyMovie);

io.on("connection", (socket) => {
  socket.on("room:create", ({ name, movieUrl }, ack) => {
    const cleanName = String(name || "Host").trim().slice(0, 30) || "Host";
    if (socket.data.roomId) handleDisconnect(socket, true); // leave any previous room first
    const roomId = createRoom();
    const room = rooms.get(roomId);

    room.host = { socketId: socket.id, name: cleanName };
    room.movieUrl = sanitizeMovieUrl(movieUrl);
    socket.join(roomId);
    socket.data.roomId = roomId;
    socket.data.role = "host";

    ack?.({ ok: true, roomId, role: "host", state: publicState(room) });
  });

  socket.on("room:join", ({ roomId, name, asHost }, ack) => {
    const id = String(roomId || "").trim();
    const room = rooms.get(id);

    if (!room) return ack?.({ ok: false, error: "ROOM_NOT_FOUND" });

    // Idempotent join: this socket already holds a seat (e.g. the client
    // re-emitted room:join right after room:create on the same connection).
    // Re-acking its existing role prevents it from stealing the other seat
    // and turning a fresh room into a phantom "2/2".
    const existingRole = roleOf(room, socket.id);
    if (existingRole) {
      socket.join(id);
      socket.data.roomId = id;
      socket.data.role = existingRole;
      cancelRoomCleanup(id);
      return ack?.({ ok: true, roomId: id, role: existingRole, state: publicState(room) });
    }
    if (socket.data.roomId && socket.data.roomId !== id) handleDisconnect(socket, true); // was in another room

    if (participantCount(room) >= 2) return ack?.({ ok: false, error: "ROOM_FULL" });

    const cleanName = String(name || "Guest").trim().slice(0, 30) || "Guest";

    // Seat choice: a returning host (asHost=true) gets the free host seat back.
    // Otherwise take the guest seat, or the host seat when the guest seat is
    // taken — never overwrite a member who is still in the room.
    let role;
    if (asHost === true && !room.host) role = "host";
    else if (!room.guest) role = "guest";
    else role = "host";
    room[role] = { socketId: socket.id, name: cleanName };
    cancelLeftNotice(room, role);

    socket.join(id);
    socket.data.roomId = id;
    socket.data.role = role;
    cancelRoomCleanup(id);

    ack?.({ ok: true, roomId: id, role, state: publicState(room) });
    socket.to(id).emit("room:participant-joined", {
      participant: { name: cleanName, role },
      state: publicState(room)
    });
  });

  socket.on("webrtc:offer", ({ roomId, offer }) => {
    if (socket.data.roomId === roomId) socket.to(roomId).emit("webrtc:offer", { offer });
  });

  socket.on("webrtc:answer", ({ roomId, answer }) => {
    if (socket.data.roomId === roomId) socket.to(roomId).emit("webrtc:answer", { answer });
  });

  socket.on("webrtc:ice", ({ roomId, candidate }) => {
    if (socket.data.roomId === roomId) socket.to(roomId).emit("webrtc:ice", { candidate });
  });

  socket.on("media:state", ({ roomId, cameraEnabled, micEnabled }) => {
    if (socket.data.roomId !== roomId) return;
    socket.to(roomId).emit("media:state", {
      cameraEnabled: Boolean(cameraEnabled),
      micEnabled: Boolean(micEnabled),
      role: socket.data.role
    });
  });

  // Ready gate (squad-style): each member toggles readiness. The server is the
  // single authority: it keeps both flags, rebroadcasts {host, guest} so both
  // clients converge, and when BOTH are ready it broadcasts the synchronized
  // movie-start event exactly once (guarded by room.movieStarted).
  socket.on("ready:set", ({ roomId, ready }) => {
    const room = rooms.get(roomId);
    if (!room || socket.data.roomId !== roomId) return;
    room.ready[socket.id] = Boolean(ready);
    io.to(roomId).emit("room:ready", { ready: readyFlags(room) });
    const r = readyFlags(room);
    if (r.host && r.guest && !room.movieStarted) {
      room.movieStarted = true;
      room.playback = { playing: true, time: 0, updatedAt: Date.now() };
      io.to(roomId).emit("movie:start");
    }
  });

  // Film sync: both participants are leaders. The server only relays the action
  // (stamped with the sender id for loop protection) and remembers the last state
  // so a late joiner can resume at the same time.
  socket.on("film:action", ({ roomId, type, currentTime, timestamp }) => {
    const room = rooms.get(roomId);
    if (!room || socket.data.roomId !== roomId) return;
    if (!FILM_ACTION_TYPES.has(type)) return;
    const time = Number(currentTime);
    if (!Number.isFinite(time) || time < 0) return;
    const ts = Number(timestamp);
    const tsValid = Number.isFinite(ts) && ts > 0;

    if (type === "seek") {
      room.playback = { ...room.playback, time, updatedAt: Date.now() };
    } else {
      room.playback = { playing: type === "play", time, updatedAt: Date.now() };
    }

    socket.to(roomId).emit("film:action", {
      type,
      currentTime: time,
      timestamp: tsValid ? ts : Date.now(),
      seq: ++room.seq,
      from: socket.id
    });
  });

  // Lightweight periodic beat so both leaders re-converge on drift.
  socket.on("film:sync", ({ roomId, currentTime, playing, timestamp }) => {
    const room = rooms.get(roomId);
    if (!room || socket.data.roomId !== roomId) return;
    const time = Number(currentTime);
    if (!Number.isFinite(time) || time < 0) return;
    const ts = Number(timestamp);
    const tsValid = Number.isFinite(ts) && ts > 0;

    room.playback = {
      ...room.playback,
      playing: Boolean(playing),
      time,
      updatedAt: tsValid ? ts : Date.now()
    };

    socket.to(roomId).emit("film:sync", {
      currentTime: time,
      playing: Boolean(playing),
      timestamp: tsValid ? ts : Date.now(),
      seq: ++room.seq,
      from: socket.id
    });
  });

  socket.on("movie:set", ({ roomId, movieUrl }) => {
    const room = rooms.get(roomId);
    if (!room || socket.data.roomId !== roomId || socket.data.role !== "host") return;

    room.movieUrl = sanitizeMovieUrl(movieUrl);
    room.playback = { playing: false, time: 0, updatedAt: Date.now() };
    room.ready = {};
    room.movieStarted = false;
    io.to(roomId).emit("movie:url", { movieUrl: room.movieUrl });
    io.to(roomId).emit("room:ready", { ready: readyFlags(room) });
  });

  socket.on("chat:message", ({ roomId, message }) => {
    if (socket.data.roomId !== roomId) return;
    const text = String(message || "").trim().slice(0, 500);
    if (!text) return;
    const room = rooms.get(roomId);
    const sender = roleOf(room, socket.id);
    const user = sender === "host" ? room.host?.name : room.guest?.name;
    io.to(roomId).emit("chat:message", {
      id: crypto.randomUUID(),
      user: user || "Guest",
      role: sender,
      message: text,
      createdAt: Date.now()
    });
  });

  socket.on("reaction:send", ({ roomId, reaction }) => {
    if (socket.data.roomId !== roomId) return;
    const allowed = new Set(["❤️", "😂", "😱", "🔥"]);
    if (!allowed.has(reaction)) return;
    socket.to(roomId).emit("reaction:show", { reaction, id: crypto.randomUUID(), from: socket.id, role: socket.data.role });
  });

  // Private "feeling" signal between the two members.
  socket.on("feel:send", ({ roomId, value }) => {
    if (socket.data.roomId !== roomId) return;
    const text = String(value || "").trim().slice(0, 120);
    if (!text) return;
    const room = rooms.get(roomId);
    const sender = roleOf(room, socket.id);
    const user = sender === "host" ? room.host?.name : room.guest?.name;
    socket.to(roomId).emit("feel:show", {
      value: text,
      user: user || "Partner",
      from: socket.id,
      timestamp: Date.now()
    });
  });

  socket.on("room:leave", () => handleDisconnect(socket, true));
  socket.on("disconnect", () => handleDisconnect(socket, false));
});

function handleDisconnect(socket, explicitLeave) {
  const roomId = socket.data.roomId;
  if (!roomId) return;
  const room = rooms.get(roomId);
  if (!room) return;

  const role = roleOf(room, socket.id);
  const name = role === "host" ? room.host?.name : room.guest?.name;

  if (role === "host") room.host = null;
  if (role === "guest") room.guest = null;
  room.ready = {};

  socket.leave(roomId);
  socket.data.roomId = null;
  socket.data.role = null;

  if (!room.host && !room.guest) {
    cancelLeftNotice(room, "host");
    cancelLeftNotice(room, "guest");
    cancelRoomCleanup(roomId);
    rooms.delete(roomId);
    return;
  }

  if (role) {
    cancelLeftNotice(room, role);
    const notify = () => {
      room.leftTimers[role] = null;
      if (rooms.get(roomId) !== room || room[role]) return; // seat refilled or room gone
      io.to(roomId).emit("room:participant-left", {
        name: name || "Participant",
        role,
        explicit: explicitLeave,
        state: publicState(room)
      });
    };
    if (explicitLeave) notify();
    else {
      room.leftTimers[role] = setTimeout(notify, PARTNER_LEFT_GRACE_MS);
      room.leftTimers[role].unref?.();
    }
  }

  scheduleRoomCleanup(roomId);
}

function cancelLeftNotice(room, role) {
  const t = room.leftTimers?.[role];
  if (!t) return;
  clearTimeout(t);
  room.leftTimers[role] = null;
}

server.listen(PORT, "0.0.0.0", () => {
  console.log(`MINI CALLFLIX signaling server listening on 0.0.0.0:${PORT}`);
  console.log(`[cors] Allowed origins: ${CLIENT_ORIGINS.join(", ")} (+ https://mini-callflix*.vercel.app)`);
});