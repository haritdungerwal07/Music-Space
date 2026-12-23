import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import {
  SESSION_COOKIE,
  SESSION_TTL_MS,
  buildSessionCookie,
  clearSessionCookie,
  generateId,
  generateInviteCode,
  generateToken,
  hashPassword,
  hashToken,
  parseCookies,
  verifyPassword,
} from "./auth.js";
import { serializeBand, serializePublicMusician, serializeSong, serializeUser } from "./db.js";
import {
  HttpError,
  cleanHttpUrl,
  cleanString,
  cleanStringList,
  isValidEmail,
  parseIsoDate,
  safeJsonArray,
  slugify,
} from "./validate.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, "..", "public");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".otf": "font/otf",
  ".ttf": "font/ttf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

const COMPRESSIBLE_EXTS = new Set([".html", ".css", ".js", ".mjs", ".json", ".webmanifest", ".svg"]);
const STATIC_CACHE = new Map(); // filepath -> { mtimeMs, etag, raw, gz }

function sendJson(res, status, data, headers = {}) {
  const payload = JSON.stringify(data);
  const req = res.req;
  const acceptGz = String(req?.headers?.["accept-encoding"] || "").includes("gzip");
  const baseHeaders = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "same-origin",
    Vary: "Accept-Encoding",
    ...headers,
  };
  if (acceptGz && payload.length >= 1024) {
    const gz = zlib.gzipSync(payload, { level: 5 });
    res.writeHead(status, {
      ...baseHeaders,
      "Content-Encoding": "gzip",
      "Content-Length": gz.length,
    });
    res.end(gz);
    return;
  }
  const buf = Buffer.from(payload, "utf8");
  res.writeHead(status, { ...baseHeaders, "Content-Length": buf.length });
  res.end(buf);
}

async function readJsonBody(req, maxBytes = 1024 * 256) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new HttpError(413, "Request payload is too large."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) return resolve({});
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new HttpError(400, "Invalid JSON request body."));
      }
    });
    req.on("error", () => reject(new HttpError(400, "Failed to read request body.")));
  });
}

async function getAuthContext(db, req) {
  const cookies = parseCookies(req.headers.cookie);
  const rawToken = cookies[SESSION_COOKIE];
  if (!rawToken) return null;
  const tokenHash = hashToken(rawToken);
  const row = await db.get(
      `
      SELECT s.id AS session_id, s.expires_at, u.*
      FROM sessions s
      JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ?
    `
    , tokenHash);
  if (!row) return null;
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    await db.run("DELETE FROM sessions WHERE id = ?", row.session_id);
    return null;
  }
  return { sessionId: row.session_id, user: row };
}

async function createSession(db, userId) {
  const token = generateToken(32);
  const tokenHash = hashToken(token);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_MS).toISOString();
  await db.run(
    "INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)"
  , generateId(), userId, tokenHash, expiresAt, now.toISOString());
  return token;
}

async function requireAuth(db, req) {
  const ctx = await getAuthContext(db, req);
  if (!ctx) {
    throw new HttpError(401, "Please sign in to continue.");
  }
  return ctx;
}

async function requireBandMember(db, userId, bandId) {
  const [band, membership] = await Promise.all([
    db.get("SELECT * FROM bands WHERE id = ?", bandId),
    db.get(
      "SELECT * FROM band_memberships WHERE band_id = ? AND user_id = ? AND status = 'active'",
      bandId,
      userId
    ),
  ]);
  if (!band) {
    throw new HttpError(404, "Band not found.");
  }
  if (!membership) {
    throw new HttpError(403, "You do not have access to this band workspace.");
  }
  return { band, membership };
}

function isAdminRole(role) {
  return role === "owner" || role === "admin";
}

async function requireBandAdmin(db, userId, bandId) {
  const { band, membership } = await requireBandMember(db, userId, bandId);
  if (!isAdminRole(membership.role)) {
    throw new HttpError(403, "Only band administrators can perform this action.");
  }
  return { band, membership };
}

async function notifyUser(db, userId, actorId, bandId, kind, title, body, link) {
  if (!userId || userId === actorId) return;
  await db.run(
    `
    INSERT INTO notifications (id, user_id, actor_id, band_id, kind, title, body, link, read_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
  `
  , generateId(), userId, actorId || null, bandId || null, kind, title, body || "", link || "", new Date().toISOString());
}

async function notifyBandMembers(db, bandId, actorId, kind, title, body, link) {
  const members = await db.all("SELECT user_id FROM band_memberships WHERE band_id = ? AND status = 'active'", bandId);
  for (const m of members) {
    if (m.user_id !== actorId) {
      await notifyUser(db, m.user_id, actorId, bandId, kind, title, body, link);
    }
  }
}

async function postSystemMessage(db, bandId, actorId, text, notifyTitle, link) {
  const now = new Date().toISOString();
  await db.run(
    `
    INSERT INTO band_messages (id, band_id, sender_id, kind, body, created_at)
    VALUES (?, ?, ?, 'system', ?, ?)
  `
  , generateId(), bandId, actorId || null, text, now);
  await notifyBandMembers(db, bandId, actorId, "band_update", notifyTitle, text, link || `/bands/${bandId}?tab=chat`);
}

async function getBandUnreadChatMap(db, userId) {
  const rows = await db.all(
      `
      SELECT band_id, COUNT(*) AS c
      FROM notifications
      WHERE user_id = ? AND read_at IS NULL AND kind IN ('message', 'band_update') AND band_id IS NOT NULL
      GROUP BY band_id
    `
    , userId);
  const out = {};
  for (const r of rows) out[r.band_id] = r.c;
  return out;
}

async function getConnectionState(db, meId, otherId) {
  const rows = await db.all(
    `
      SELECT follower_id, following_id, status FROM follows
      WHERE (follower_id = ? AND following_id = ?) OR (follower_id = ? AND following_id = ?)
    `,
    meId, otherId, otherId, meId
  );
  if (rows.some((r) => r.status === "accepted")) return "connected";
  if (rows.some((r) => r.follower_id === meId && r.status === "pending")) return "requested";
  if (rows.some((r) => r.follower_id === otherId && r.status === "pending")) return "incoming";
  return "none";
}

async function areConnected(db, userA, userB) {
  return await getConnectionState(db, userA, userB) === "connected";
}

async function getDmSummaryCounts(db, userId) {
  const [dmRow, reqRow] = await Promise.all([
    db.get("SELECT COUNT(*) AS c FROM direct_messages WHERE recipient_id = ? AND read_at IS NULL", userId),
    db.get("SELECT COUNT(*) AS c FROM follows WHERE following_id = ? AND status = 'pending'", userId),
  ]);
  return { dmUnread: dmRow.c, pendingRequests: reqRow.c };
}

function topicDisplayLabel(topic) {
  if (topic === "gig") return "Gig / Performance";
  if (topic === "practice") return "Practice";
  return "";
}

function serializeDirectMessage(row) {
  return {
    id: row.id,
    senderId: row.sender_id,
    recipientId: row.recipient_id,
    topic: row.topic || "general",
    body: row.body,
    readAt: row.read_at,
    createdAt: row.created_at,
  };
}

function computeMatchScore(me, meSongGenres, candidate) {
  const reasons = [];
  let score = 0;

  const myGenres = new Set(safeJsonArray(me.genres).map((g) => g.toLowerCase()));
  const mySongG = new Set(meSongGenres.map((g) => g.toLowerCase()));
  const myInst = new Set(safeJsonArray(me.instruments).map((i) => i.toLowerCase()));

  const candGenres = safeJsonArray(candidate.genres);
  const candInst = safeJsonArray(candidate.instruments);

  const sharedGenres = candGenres.filter((g) => myGenres.has(g.toLowerCase()));
  const sharedSongGenres = candGenres.filter(
    (g) => !myGenres.has(g.toLowerCase()) && mySongG.has(g.toLowerCase())
  );
  if (sharedGenres.length) {
    score += sharedGenres.length * 4;
    reasons.push(`Shared genre: ${sharedGenres.slice(0, 2).join(", ")}`);
  }
  if (sharedSongGenres.length) {
    score += sharedSongGenres.length * 3;
    reasons.push(`Matches your songs: ${sharedSongGenres.slice(0, 2).join(", ")}`);
  }

  const sameInst = candInst.filter((i) => myInst.has(i.toLowerCase()));
  const compInst = candInst.filter((i) => !myInst.has(i.toLowerCase()));

  // Complementary instruments are huge for band collaboration!
  if ((sharedGenres.length || sharedSongGenres.length) && compInst.length) {
    score += 3;
    reasons.push(`Plays ${compInst.slice(0, 2).join(" & ")}`);
  } else if (sameInst.length) {
    score += sameInst.length * 2;
    reasons.push(`Same instrument: ${sameInst.slice(0, 2).join(", ")}`);
  }

  if (
    me.location &&
    candidate.location &&
    me.location.trim().toLowerCase() === candidate.location.trim().toLowerCase()
  ) {
    score += 2;
    reasons.push(`Nearby (${candidate.location})`);
  }

  return { score, reasons: reasons.slice(0, 3) };
}

async function getUserSongGenres(db, userId) {
  return (await db.all(
      `
      SELECT DISTINCT s.genre
      FROM songs s
      JOIN band_memberships bm ON bm.band_id = s.band_id
      WHERE bm.user_id = ? AND bm.status = 'active' AND s.genre != ''
    `
    , userId))
    .map((r) => r.genre);
}

function serializeBandMessage(row) {
  return {
    id: row.id,
    bandId: row.band_id,
    senderId: row.sender_id,
    senderName: row.sender_name || "MusicSpace",
    senderRole: row.sender_role || null,
    kind: row.kind,
    body: row.body,
    createdAt: row.created_at,
  };
}

async function buildRehearsalPayload(db, rehearsalRow, currentUserId) {
  const linkedSongs = (await db.all(
      `
      SELECT s.*
      FROM rehearsal_songs rs
      JOIN songs s ON s.id = rs.song_id
      WHERE rs.rehearsal_id = ?
      ORDER BY s.title ASC
    `
    , rehearsalRow.id))
    .map(serializeSong);

  const members = await db.all(
      `
      SELECT u.id, u.display_name, u.instruments, bm.role,
             COALESCE(a.response, 'pending') AS response,
             a.updated_at AS responded_at
      FROM band_memberships bm
      JOIN users u ON u.id = bm.user_id
      LEFT JOIN attendance a ON a.rehearsal_id = ? AND a.user_id = bm.user_id
      WHERE bm.band_id = ? AND bm.status = 'active'
      ORDER BY
        CASE bm.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END,
        u.display_name ASC
    `
    , rehearsalRow.id, rehearsalRow.band_id);

  const totals = { attending: 0, unavailable: 0, pending: 0 };
  let myResponse = "pending";
  const responses = members.map((m) => {
    const r = m.response || "pending";
    if (r === "attending") totals.attending += 1;
    else if (r === "unavailable") totals.unavailable += 1;
    else totals.pending += 1;
    if (m.id === currentUserId) myResponse = r;
    let instruments = [];
    try {
      instruments = JSON.parse(m.instruments || "[]");
    } catch {
      instruments = [];
    }
    return {
      userId: m.id,
      displayName: m.display_name,
      role: m.role,
      instruments,
      response: r,
      respondedAt: m.responded_at || null,
    };
  });

  return {
    id: rehearsalRow.id,
    bandId: rehearsalRow.band_id,
    title: rehearsalRow.title,
    startsAt: rehearsalRow.starts_at,
    endsAt: rehearsalRow.ends_at,
    location: rehearsalRow.location,
    notes: rehearsalRow.notes,
    status: rehearsalRow.status,
    createdBy: rehearsalRow.created_by,
    createdAt: rehearsalRow.created_at,
    updatedAt: rehearsalRow.updated_at,
    songs: linkedSongs,
    myResponse,
    totals,
    responses,
  };
}

function getInvitationState(inv) {
  if (!inv) return { valid: false, reason: "This invitation code does not exist." };
  if (inv.revoked_at) return { valid: false, reason: "This invitation has been revoked by a band administrator." };
  if (new Date(inv.expires_at).getTime() <= Date.now()) {
    return { valid: false, reason: "This invitation has expired." };
  }
  if (inv.max_uses !== null && inv.used_count >= inv.max_uses) {
    return { valid: false, reason: "This invitation has reached its maximum number of uses." };
  }
  return { valid: true, reason: null };
}

async function uniqueBandSlug(db, name) {
  const base = slugify(name);
  let candidate = base;
  let n = 2;
  while (await db.get("SELECT 1 FROM bands WHERE slug = ?", candidate)) {
    candidate = `${base}-${n}`;
    n += 1;
  }
  return candidate;
}

function checkSameOrigin(req) {
  const method = req.method || "GET";
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return;
  const origin = req.headers.origin;
  if (!origin) return;
  const rawHost = req.headers["x-forwarded-host"] || req.headers.host;
  if (!rawHost) return;
  const host = String(rawHost).split(",")[0].trim();
  try {
    const o = new URL(origin);
    if (o.host !== host && o.host !== req.headers.host) {
      throw new HttpError(403, "Cross-origin request rejected.");
    }
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(403, "Invalid request origin.");
  }
}

export function createApp(db) {
  const server = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
      const pathname = decodeURIComponent(reqUrl.pathname);
      const method = req.method || "GET";

      if (pathname.startsWith("/api/")) {
        checkSameOrigin(req);
        await handleApi(db, req, res, method, pathname, reqUrl.searchParams);
        return;
      }

      serveStatic(req, res, pathname);
    } catch (err) {
      if (err instanceof HttpError) {
        sendJson(res, err.status, {
          error: err.message,
          ...(err.fieldErrors ? { fieldErrors: err.fieldErrors } : {}),
        });
        return;
      }
      console.error("Unhandled server error:", err);
      sendJson(res, 500, { error: "An unexpected server error occurred. Please try again." });
    }
  });
  return server;
}

function serveStatic(req, res, pathname) {
  // Normalize and prevent directory traversal
  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const fullPath = path.resolve(PUBLIC_DIR, rel);
  if (!fullPath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Forbidden");
    return;
  }

  let target = fullPath;
  if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
    // Only fall back to SPA shell for non-asset routes
    if (path.extname(rel)) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return;
    }
    target = path.join(PUBLIC_DIR, "index.html");
  }

  const stat = fs.statSync(target);
  const ext = path.extname(target).toLowerCase();
  const mime = MIME_TYPES[ext] || "application/octet-stream";
  const isSw = path.basename(target) === "sw.js";
  const cacheControl =
    ext === ".html" || ext === ".js" || ext === ".css" || ext === ".webmanifest"
      ? "no-cache"
      : "public, max-age=86400";
  const etag = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;

  const headers = {
    "Content-Type": mime,
    "Cache-Control": cacheControl,
    ETag: etag,
    "X-Content-Type-Options": "nosniff",
    ...(isSw ? { "Service-Worker-Allowed": "/" } : {}),
  };

  if (req.headers["if-none-match"] === etag) {
    res.writeHead(304, headers);
    res.end();
    return;
  }

  // In-memory gzip + raw cache for compressible assets (zero repeated CPU cost)
  if (COMPRESSIBLE_EXTS.has(ext) && stat.size <= 512 * 1024) {
    let entry = STATIC_CACHE.get(target);
    if (!entry || entry.mtimeMs !== stat.mtimeMs) {
      const raw = fs.readFileSync(target);
      const gz = raw.length >= 1024 ? zlib.gzipSync(raw, { level: 6 }) : null;
      entry = { mtimeMs: stat.mtimeMs, etag, raw, gz };
      STATIC_CACHE.set(target, entry);
    }
    const acceptGz = String(req.headers["accept-encoding"] || "").includes("gzip");
    if (entry.gz && acceptGz) {
      res.writeHead(200, {
        ...headers,
        "Content-Encoding": "gzip",
        "Content-Length": entry.gz.length,
        Vary: "Accept-Encoding",
      });
      res.end(entry.gz);
      return;
    }
    res.writeHead(200, {
      ...headers,
      "Content-Length": entry.raw.length,
      Vary: "Accept-Encoding",
    });
    res.end(entry.raw);
    return;
  }

  res.writeHead(200, { ...headers, "Content-Length": stat.size });
  fs.createReadStream(target).pipe(res);
}

function matchRoute(pattern, pathname) {
  const pParts = pattern.split("/");
  const uParts = pathname.split("/");
  if (pParts.length !== uParts.length) return null;
  const params = {};
  for (let i = 0; i < pParts.length; i++) {
    if (pParts[i].startsWith(":")) {
      params[pParts[i].slice(1)] = uParts[i];
    } else if (pParts[i] !== uParts[i]) {
      return null;
    }
  }
  return params;
}

const MUSIC_CACHE = new Map();
const MUSIC_CACHE_TTL_MS = 5 * 60 * 1000;
const LYRICS_CACHE = new Map();
const LYRICS_CACHE_TTL_MS = 15 * 60 * 1000;

function parseSongInput(body) {
  const title = cleanString(body.title, 140);
  if (!title) {
    throw new HttpError(400, "Song title is required.", { title: "Enter a song title." });
  }
  const artist = cleanString(body.artist, 140);
  const album = cleanString(body.album, 140);
  const songKey = cleanString(body.key, 24);
  let bpm = null;
  if (body.bpm !== "" && body.bpm !== null && body.bpm !== undefined) {
    const parsedBpm = Number(body.bpm);
    if (!Number.isFinite(parsedBpm) || parsedBpm < 20 || parsedBpm > 400) {
      throw new HttpError(400, "BPM must be between 20 and 400.", {
        bpm: "Enter a tempo between 20 and 400.",
      });
    }
    bpm = Math.round(parsedBpm);
  }
  const genre = cleanString(body.genre, 50);
  const difficulty = cleanString(body.difficulty, 20);
  const notes = cleanString(body.notes, 1000);
  const referenceUrl = cleanHttpUrl(body.referenceUrl, "referenceUrl");
  const appleMusicUrl = cleanHttpUrl(body.appleMusicUrl, "appleMusicUrl");
  const spotifyUrl = cleanHttpUrl(body.spotifyUrl, "spotifyUrl");
  const youtubeMusicUrl = cleanHttpUrl(body.youtubeMusicUrl, "youtubeMusicUrl");
  const artworkUrl = cleanHttpUrl(body.artworkUrl, "artworkUrl");
  const previewUrl = cleanHttpUrl(body.previewUrl, "previewUrl");
  const lyrics = cleanString(body.lyrics, 15000);
  let lyricsOffset = null;
  if (body.lyricsOffset !== null && body.lyricsOffset !== undefined && body.lyricsOffset !== "") {
    const off = Number(body.lyricsOffset);
    if (Number.isFinite(off)) {
      lyricsOffset = Math.max(-600, Math.min(1800, Math.round(off * 100) / 100));
    }
  }

  return {
    title,
    artist,
    album,
    songKey,
    bpm,
    genre,
    difficulty,
    notes,
    referenceUrl,
    appleMusicUrl,
    spotifyUrl,
    youtubeMusicUrl,
    artworkUrl,
    previewUrl,
    lyrics,
    lyricsOffset,
  };
}

async function insertSongRecord(db, bandId, userId, s) {
  const id = generateId();
  const now = new Date().toISOString();
  await db.run(
    `
    INSERT INTO songs (
      id, band_id, title, artist, album, song_key, bpm, genre, difficulty, notes,
      reference_url, apple_music_url, spotify_url, youtube_music_url, artwork_url, preview_url, lyrics, lyrics_offset,
      created_by, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `
  , id,
    bandId,
    s.title,
    s.artist,
    s.album,
    s.songKey,
    s.bpm,
    s.genre,
    s.difficulty,
    s.notes,
    s.referenceUrl,
    s.appleMusicUrl,
    s.spotifyUrl,
    s.youtubeMusicUrl,
    s.artworkUrl,
    s.previewUrl,
    s.lyrics,
    s.lyricsOffset,
    userId,
    now,
    now);
  await db.run("UPDATE bands SET updated_at = ? WHERE id = ?", now, bandId);
  return await db.get("SELECT * FROM songs WHERE id = ?", id);
}

async function searchInternetSongs(term) {
  const cacheKey = term.toLowerCase();
  const cached = MUSIC_CACHE.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.results;
  }
  const url = `https://itunes.apple.com/search?${new URLSearchParams({
    term,
    entity: "song",
    limit: "12",
  }).toString()}`;
  const resp = await fetch(url, {
    signal: AbortSignal.timeout(8000),
    headers: { Accept: "application/json" },
  });
  if (!resp.ok) {
    throw new HttpError(502, "Online music search is temporarily unavailable. Please try again.");
  }
  const payload = await resp.json();
  const results = (Array.isArray(payload.results) ? payload.results : [])
    .filter((t) => t && t.trackName)
    .map((t) => {
      const title = String(t.trackName || "").trim();
      const artist = String(t.artistName || "").trim();
      const query = encodeURIComponent([title, artist].filter(Boolean).join(" "));
      return {
        externalId: String(t.trackId || `${title}-${artist}`),
        title,
        artist,
        album: String(t.collectionName || "").trim(),
        genre: String(t.primaryGenreName || "").trim(),
        durationMs: Number.isFinite(t.trackTimeMillis) ? t.trackTimeMillis : null,
        artworkUrl: String(t.artworkUrl100 || "").replace("100x100bb", "200x200bb"),
        previewUrl: String(t.previewUrl || ""),
        appleMusicUrl:
          String(t.trackViewUrl || "") || `https://music.apple.com/search?term=${query}`,
        spotifyUrl: `https://open.spotify.com/search/${query}`,
        youtubeMusicUrl: `https://music.youtube.com/search?q=${query}`,
      };
    });

  if (MUSIC_CACHE.size > 100) MUSIC_CACHE.clear();
  MUSIC_CACHE.set(cacheKey, { results, expiresAt: Date.now() + MUSIC_CACHE_TTL_MS });
  return results;
}

async function fetchOnlineLyrics(title, artist, album) {
  const cleanTitle = title.trim();
  const cleanArtist = artist.replace(/^cover\s*[—–-]\s*/i, "").trim();
  const cacheKey = `${cleanTitle.toLowerCase()}||${cleanArtist.toLowerCase()}`;
  const cached = LYRICS_CACHE.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }

  const headers = {
    Accept: "application/json",
    "User-Agent": "MusicSpace-MVP/1.0",
  };

  let match = null;
  if (cleanTitle && cleanArtist) {
    const params = new URLSearchParams({ track_name: cleanTitle, artist_name: cleanArtist });
    if (album) params.set("album_name", album);
    const resp = await fetch(`https://lrclib.net/api/get?${params.toString()}`, {
      signal: AbortSignal.timeout(8000),
      headers,
    });
    if (resp.ok) {
      match = await resp.json();
    } else if (resp.status !== 404 && resp.status !== 400) {
      // Fall through to search
      match = null;
    }
  }

  if (!match || (!match.plainLyrics && !match.syncedLyrics && !match.instrumental)) {
    const q = [cleanTitle, cleanArtist].filter(Boolean).join(" ");
    const sResp = await fetch(
      `https://lrclib.net/api/search?${new URLSearchParams({ q }).toString()}`,
      { signal: AbortSignal.timeout(8000), headers }
    );
    if (sResp.ok) {
      const list = await sResp.json();
      if (Array.isArray(list) && list.length > 0) {
        match =
          list.find((item) => item.syncedLyrics) ||
          list.find((item) => item.plainLyrics) ||
          list.find((item) => item.instrumental) ||
          null;
      }
    }
  }

  const data = match
    ? {
        found: Boolean(match.plainLyrics || match.syncedLyrics || match.instrumental),
        instrumental: Boolean(match.instrumental),
        plainLyrics: String(match.plainLyrics || ""),
        syncedLyrics: String(match.syncedLyrics || ""),
        trackName: String(match.trackName || cleanTitle),
        artistName: String(match.artistName || cleanArtist),
        source: "lrclib",
      }
    : {
        found: false,
        instrumental: false,
        plainLyrics: "",
        syncedLyrics: "",
        source: "lrclib",
      };

  if (LYRICS_CACHE.size > 150) LYRICS_CACHE.clear();
  LYRICS_CACHE.set(cacheKey, { data, expiresAt: Date.now() + LYRICS_CACHE_TTL_MS });
  return data;
}

async function handleApi(db, req, res, method, pathname, query) {
  let params;
  // Health check
  if (method === "GET" && pathname === "/api/health") {
    return sendJson(res, 200, { ok: true, db: db.dialect });
  }

  // --- ONLINE MUSIC CATALOG SEARCH (iTunes Search API proxy) ---
  if (method === "GET" && pathname === "/api/music/search") {
    await requireAuth(db, req);
    const q = cleanString(query.get("q"), 120);
    if (q.length < 2) {
      throw new HttpError(400, "Enter at least 2 characters to search songs online.");
    }
    try {
      const results = await searchInternetSongs(q);
      return sendJson(res, 200, { query: q, results });
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw new HttpError(502, "Could not reach the online music catalog. Check your internet connection and try again.");
    }
  }

  // --- ONLINE LYRICS LOOKUP (LRCLIB proxy) ---
  if (method === "GET" && pathname === "/api/music/lyrics") {
    await requireAuth(db, req);
    const title = cleanString(query.get("title"), 140);
    const artist = cleanString(query.get("artist"), 140);
    const album = cleanString(query.get("album"), 140);
    if (!title) {
      throw new HttpError(400, "Song title is required to fetch lyrics.");
    }
    try {
      const lyrics = await fetchOnlineLyrics(title, artist, album);
      return sendJson(res, 200, lyrics);
    } catch {
      return sendJson(res, 200, {
        found: false,
        instrumental: false,
        plainLyrics: "",
        syncedLyrics: "",
        error: "Could not reach lyrics service right now.",
      });
    }
  }

  // --- AUTH ---
  if (method === "POST" && pathname === "/api/auth/register") {
    const body = await readJsonBody(req);
    const email = cleanString(body.email, 160).toLowerCase();
    const password = typeof body.password === "string" ? body.password : "";
    const displayName = cleanString(body.displayName, 80);

    const fieldErrors = {};
    if (!displayName || displayName.length < 2) {
      fieldErrors.displayName = "Display name must be at least 2 characters.";
    }
    if (!isValidEmail(email)) {
      fieldErrors.email = "Please enter a valid email address.";
    }
    if (password.length < 8) {
      fieldErrors.password = "Password must be at least 8 characters.";
    }
    if (Object.keys(fieldErrors).length > 0) {
      throw new HttpError(400, "Please check the highlighted fields.", fieldErrors);
    }

    const exists = await db.get("SELECT id FROM users WHERE LOWER(email) = LOWER(?)", email);
    if (exists) {
      throw new HttpError(409, "An account with this email already exists.", {
        email: "Email is already registered.",
      });
    }

    const userId = generateId();
    const now = new Date().toISOString();
    const instruments = cleanStringList(body.instruments, 10, 32);
    const genres = cleanStringList(body.genres, 10, 32);

    await db.run(
      `
      INSERT INTO users (id, email, password_hash, display_name, bio, instruments, genres, experience_level, location, interests, created_at, updated_at)
      VALUES (?, ?, ?, ?, '', ?, ?, '', '', '[]', ?, ?)
    `
    , userId,
      email,
      hashPassword(password),
      displayName,
      JSON.stringify(instruments),
      JSON.stringify(genres),
      now,
      now);

    const token = await createSession(db, userId);
    const userRow = await db.get("SELECT * FROM users WHERE id = ?", userId);
    return sendJson(
      res,
      201,
      { user: serializeUser(userRow) },
      { "Set-Cookie": buildSessionCookie(token) }
    );
  }

  if (method === "POST" && pathname === "/api/auth/login") {
    const body = await readJsonBody(req);
    const email = cleanString(body.email, 160).toLowerCase();
    const password = typeof body.password === "string" ? body.password : "";

    const fieldErrors = {};
    if (!isValidEmail(email)) fieldErrors.email = "Enter your email address.";
    if (!password) fieldErrors.password = "Enter your password.";
    if (Object.keys(fieldErrors).length > 0) {
      throw new HttpError(400, "Please enter your email and password.", fieldErrors);
    }

    const userRow = await db.get("SELECT * FROM users WHERE LOWER(email) = LOWER(?)", email);
    if (!userRow || !verifyPassword(password, userRow.password_hash)) {
      throw new HttpError(401, "Invalid email or password.");
    }

    const token = await createSession(db, userRow.id);
    return sendJson(
      res,
      200,
      { user: serializeUser(userRow) },
      { "Set-Cookie": buildSessionCookie(token) }
    );
  }

  if (method === "POST" && pathname === "/api/auth/logout") {
    const ctx = await getAuthContext(db, req);
    if (ctx) {
      await db.run("DELETE FROM sessions WHERE id = ?", ctx.sessionId);
    }
    return sendJson(res, 200, { ok: true }, { "Set-Cookie": clearSessionCookie() });
  }

  if (method === "GET" && pathname === "/api/auth/me") {
    const ctx = await getAuthContext(db, req);
    if (!ctx) return sendJson(res, 200, { user: null });
    return sendJson(res, 200, { user: serializeUser(ctx.user) });
  }

  // --- PROFILE ---
  if (method === "PUT" && pathname === "/api/profile") {
    const { user } = await requireAuth(db, req);
    const body = await readJsonBody(req);

    const displayName = cleanString(body.displayName, 80);
    if (!displayName || displayName.length < 2) {
      throw new HttpError(400, "Display name must be at least 2 characters.", {
        displayName: "Enter at least 2 characters.",
      });
    }
    const bio = cleanString(body.bio, 600);
    const instruments = cleanStringList(body.instruments, 15, 40);
    const genres = cleanStringList(body.genres, 15, 40);
    const experienceLevel = cleanString(body.experienceLevel, 40);
    const allowedLevels = new Set(["", "Beginner", "Intermediate", "Advanced", "Professional"]);
    if (!allowedLevels.has(experienceLevel)) {
      throw new HttpError(400, "Invalid experience level.", {
        experienceLevel: "Select a valid experience level.",
      });
    }
    const location = cleanString(body.location, 100);
    const interests = cleanStringList(body.interests, 15, 40);
    const isDiscoverable = body.isDiscoverable === undefined ? (user.is_discoverable === undefined ? 1 : user.is_discoverable) : body.isDiscoverable ? 1 : 0;
    const now = new Date().toISOString();

    await db.run(
      `
      UPDATE users
      SET display_name = ?, bio = ?, instruments = ?, genres = ?, experience_level = ?, location = ?, interests = ?, is_discoverable = ?, updated_at = ?
      WHERE id = ?
    `
    , displayName,
      bio,
      JSON.stringify(instruments),
      JSON.stringify(genres),
      experienceLevel,
      location,
      JSON.stringify(interests),
      isDiscoverable,
      now,
      user.id);
    const updated = await db.get("SELECT * FROM users WHERE id = ?", user.id);
    return sendJson(res, 200, { user: serializeUser(updated) });
  }

  // --- DISCOVER MUSICIANS & FOLLOWS ---
  if (method === "GET" && pathname === "/api/musicians") {
    const { user } = await requireAuth(db, req);
    const q = cleanString(query.get("q"), 100).toLowerCase();
    const instFilter = cleanString(query.get("instrument"), 50).toLowerCase();
    const genreFilter = cleanString(query.get("genre"), 50).toLowerCase();

    const [meSongGenres, followerRows, followingRows, rows, myFollowRows] = await Promise.all([
      getUserSongGenres(db, user.id),
      db.all("SELECT following_id, COUNT(*) AS c FROM follows WHERE status = 'accepted' GROUP BY following_id"),
      db.all("SELECT follower_id, COUNT(*) AS c FROM follows WHERE status = 'accepted' GROUP BY follower_id"),
      db.all("SELECT * FROM users WHERE id != ? AND is_discoverable = 1 ORDER BY display_name ASC", user.id),
      db.all("SELECT follower_id, following_id, status FROM follows WHERE follower_id = ? OR following_id = ?", user.id, user.id),
    ]);

    const followerCounts = new Map(followerRows.map((r) => [r.following_id, r.c]));
    const followingCounts = new Map(followingRows.map((r) => [r.follower_id, r.c]));

    const connStateMap = new Map();
    for (const f of myFollowRows) {
      const otherId = f.follower_id === user.id ? f.following_id : f.follower_id;
      const prev = connStateMap.get(otherId);
      if (f.status === "accepted") {
        connStateMap.set(otherId, "connected");
      } else if (prev !== "connected") {
        connStateMap.set(otherId, f.follower_id === user.id ? "requested" : "incoming");
      }
    }

    let musicians = rows.map((row) => {
      const m = serializePublicMusician(row);
      const { score, reasons } = computeMatchScore(user, meSongGenres, row);
      const connectionState = connStateMap.get(row.id) || "none";
      return {
        ...m,
        followerCount: followerCounts.get(row.id) || 0,
        followingCount: followingCounts.get(row.id) || 0,
        connectionState,
        isFollowing: connectionState === "connected",
        matchScore: score,
        matchReasons: reasons,
      };
    });

    if (q) {
      musicians = musicians.filter(
        (m) =>
          m.displayName.toLowerCase().includes(q) ||
          m.bio.toLowerCase().includes(q) ||
          m.location.toLowerCase().includes(q) ||
          m.instruments.some((i) => i.toLowerCase().includes(q)) ||
          m.genres.some((g) => g.toLowerCase().includes(q))
      );
    }
    if (instFilter) {
      musicians = musicians.filter((m) =>
        m.instruments.some((i) => i.toLowerCase() === instFilter)
      );
    }
    if (genreFilter) {
      musicians = musicians.filter((m) =>
        m.genres.some((g) => g.toLowerCase() === genreFilter)
      );
    }

    musicians.sort((a, b) => b.matchScore - a.matchScore || a.displayName.localeCompare(b.displayName));

    // Also return available instrument/genre filter options across discoverable users
    const allInstruments = new Set();
    const allGenres = new Set();
    for (const r of rows) {
      for (const i of safeJsonArray(r.instruments)) allInstruments.add(i);
      for (const g of safeJsonArray(r.genres)) allGenres.add(g);
    }

    const myStats = {
      followerCount: followerCounts.get(user.id) || 0,
      followingCount: followingCounts.get(user.id) || 0,
    };

    return sendJson(res, 200, {
      musicians,
      myStats,
      facets: {
        instruments: [...allInstruments].sort(),
        genres: [...allGenres].sort(),
      },
    });
  }

  if ((params = matchRoute("/api/musicians/:userId", pathname)) && method === "GET") {
    const { user } = await requireAuth(db, req);
    const target = await db.get("SELECT * FROM users WHERE id = ?", params.userId);
    if (!target) throw new HttpError(404, "Musician profile not found.");

    const isSelf = target.id === user.id;
    const isBandmate = Boolean(
      await db.get(
          `
          SELECT 1
          FROM band_memberships a
          JOIN band_memberships b ON a.band_id = b.band_id
          WHERE a.user_id = ? AND b.user_id = ? AND a.status = 'active' AND b.status = 'active'
          LIMIT 1
        `
        , user.id, target.id)
    );
    if (!isSelf && !isBandmate && !target.is_discoverable) {
      throw new HttpError(403, "This musician profile is private.");
    }

    const followerCount = (await db.get("SELECT COUNT(*) AS c FROM follows WHERE following_id = ? AND status = 'accepted'", target.id)).c;
    const followingCount = (await db.get("SELECT COUNT(*) AS c FROM follows WHERE follower_id = ? AND status = 'accepted'", target.id)).c;
    const connectionState = isSelf ? "self" : await getConnectionState(db, user.id, target.id);
    const isFollowing = connectionState === "connected";
    const meSongGenres = await getUserSongGenres(db, user.id);
    const { score, reasons } = isSelf
      ? { score: 0, reasons: [] }
      : computeMatchScore(user, meSongGenres, target);

    return sendJson(res, 200, {
      musician: {
        ...serializePublicMusician(target),
        followerCount,
        followingCount,
        connectionState,
        isFollowing,
        isSelf,
        matchScore: score,
        matchReasons: reasons,
      },
    });
  }

  // Send a follow request (or auto-accept if the other user already requested to follow me)
  if ((params = matchRoute("/api/musicians/:userId/follow", pathname)) && method === "POST") {
    const { user } = await requireAuth(db, req);
    const target = await db.get("SELECT * FROM users WHERE id = ?", params.userId);
    if (!target) throw new HttpError(404, "Musician not found.");
    if (target.id === user.id) throw new HttpError(400, "You cannot follow yourself.");

    const cur = await getConnectionState(db, user.id, target.id);
    const now = new Date().toISOString();
    let nextState = cur;

    if (cur === "none") {
      await db.run("INSERT INTO follows (follower_id, following_id, status, created_at) VALUES (?, ?, 'pending', ?)", user.id,
        target.id,
        now);
      nextState = "requested";
      const inst = safeJsonArray(user.instruments);
      const gen = safeJsonArray(user.genres);
      const detail = [inst.length ? `Plays ${inst.slice(0, 3).join(", ")}` : "", gen.length ? gen.slice(0, 3).join(", ") : ""]
        .filter(Boolean)
        .join(" · ");
      await notifyUser(
        db,
        target.id,
        user.id,
        null,
        "follow_request",
        `${user.display_name} requested to follow you`,
        detail || "Accept to connect and message about gigs & practice.",
        "/messages?tab=requests"
      );
    } else if (cur === "incoming") {
      // Mutual intent: accept their incoming request immediately!
      await db.run(
        "UPDATE follows SET status = 'accepted' WHERE follower_id = ? AND following_id = ?"
      , target.id, user.id);
      nextState = "connected";
      await notifyUser(
        db,
        target.id,
        user.id,
        null,
        "follow_accepted",
        `${user.display_name} accepted your follow request`,
        "You're connected! Message each other about gigs, performances, and practice.",
        `/messages?user=${user.id}`
      );
    }

    const followerCount = (await db.get("SELECT COUNT(*) AS c FROM follows WHERE following_id = ? AND status = 'accepted'", target.id)).c;
    return sendJson(res, 200, {
      ok: true,
      connectionState: nextState,
      isFollowing: nextState === "connected",
      followerCount,
    });
  }

  // Cancel outgoing follow request OR disconnect/unfollow
  if ((params = matchRoute("/api/musicians/:userId/follow", pathname)) && method === "DELETE") {
    const { user } = await requireAuth(db, req);
    await db.run(
      "DELETE FROM follows WHERE (follower_id = ? AND following_id = ?) OR (follower_id = ? AND following_id = ? AND status = 'accepted')"
    , user.id, params.userId, params.userId, user.id);
    const followerCount = (await db.get("SELECT COUNT(*) AS c FROM follows WHERE following_id = ? AND status = 'accepted'", params.userId)).c;
    const connectionState = await getConnectionState(db, user.id, params.userId);
    return sendJson(res, 200, {
      ok: true,
      connectionState,
      isFollowing: connectionState === "connected",
      followerCount,
    });
  }

  // --- FOLLOW REQUESTS ---
  if (method === "GET" && pathname === "/api/follow-requests") {
    const { user } = await requireAuth(db, req);
    const incoming = (await db.all(
        `
        SELECT u.*, f.created_at AS requested_at
        FROM follows f
        JOIN users u ON u.id = f.follower_id
        WHERE f.following_id = ? AND f.status = 'pending'
        ORDER BY f.created_at DESC
      `
      , user.id))
      .map((r) => ({ ...serializePublicMusician(r), requestedAt: r.requested_at }));

    const outgoing = (await db.all(
        `
        SELECT u.*, f.created_at AS requested_at
        FROM follows f
        JOIN users u ON u.id = f.following_id
        WHERE f.follower_id = ? AND f.status = 'pending'
        ORDER BY f.created_at DESC
      `
      , user.id))
      .map((r) => ({ ...serializePublicMusician(r), requestedAt: r.requested_at }));

    return sendJson(res, 200, { incoming, outgoing });
  }

  if ((params = matchRoute("/api/follow-requests/:followerId/accept", pathname)) && method === "POST") {
    const { user } = await requireAuth(db, req);
    const followerId = params.followerId;
    const reqRow = await db.get("SELECT * FROM follows WHERE follower_id = ? AND following_id = ? AND status = 'pending'", followerId, user.id);
    if (!reqRow) throw new HttpError(404, "Pending follow request not found.");

    await db.run("UPDATE follows SET status = 'accepted' WHERE follower_id = ? AND following_id = ?", followerId,
      user.id);
    // Mark matching follow_request notification read
    await db.run(
      "UPDATE notifications SET read_at = ? WHERE user_id = ? AND actor_id = ? AND kind = 'follow_request' AND read_at IS NULL"
    , new Date().toISOString(), user.id, followerId);

    await notifyUser(
      db,
      followerId,
      user.id,
      null,
      "follow_accepted",
      `${user.display_name} accepted your follow request`,
      "You're connected! Message each other about gigs, performances, and practice.",
      `/messages?user=${user.id}`
    );

    const peer = await db.get("SELECT * FROM users WHERE id = ?", followerId);
    return sendJson(res, 200, {
      ok: true,
      connectionState: "connected",
      peer: serializePublicMusician(peer),
    });
  }

  if ((params = matchRoute("/api/follow-requests/:followerId/decline", pathname)) && method === "POST") {
    const { user } = await requireAuth(db, req);
    const followerId = params.followerId;
    await db.run("DELETE FROM follows WHERE follower_id = ? AND following_id = ? AND status = 'pending'", followerId,
      user.id);
    await db.run(
      "UPDATE notifications SET read_at = ? WHERE user_id = ? AND actor_id = ? AND kind = 'follow_request' AND read_at IS NULL"
    , new Date().toISOString(), user.id, followerId);
    return sendJson(res, 200, { ok: true });
  }

  // --- DIRECT MESSAGES (Connected musicians only) ---
  if (method === "GET" && pathname === "/api/messages/conversations") {
    const { user } = await requireAuth(db, req);
    const [peerRows, recentDms, unreadRows, dmSummary] = await Promise.all([
      db.all(
        `
        SELECT DISTINCT u.*
        FROM follows f
        JOIN users u ON u.id = CASE WHEN f.follower_id = ? THEN f.following_id ELSE f.follower_id END
        WHERE f.status = 'accepted' AND (f.follower_id = ? OR f.following_id = ?)
        ORDER BY u.display_name ASC
      `,
        user.id, user.id, user.id
      ),
      db.all(
        `
        SELECT * FROM direct_messages
        WHERE sender_id = ? OR recipient_id = ?
        ORDER BY created_at DESC
      `,
        user.id, user.id
      ),
      db.all(
        `
        SELECT sender_id, COUNT(*) AS c
        FROM direct_messages
        WHERE recipient_id = ? AND read_at IS NULL
        GROUP BY sender_id
      `,
        user.id
      ),
      getDmSummaryCounts(db, user.id),
    ]);

    const lastByPeer = new Map();
    for (const msg of recentDms) {
      const otherId = msg.sender_id === user.id ? msg.recipient_id : msg.sender_id;
      if (!lastByPeer.has(otherId)) lastByPeer.set(otherId, msg);
    }
    const unreadBySender = new Map(unreadRows.map((r) => [r.sender_id, r.c]));

    const conversations = peerRows
      .map((peer) => {
        const last = lastByPeer.get(peer.id) || null;
        return {
          peer: serializePublicMusician(peer),
          lastMessage: last ? serializeDirectMessage(last) : null,
          unreadCount: unreadBySender.get(peer.id) || 0,
        };
      })
      .sort((a, b) => {
        const ta = a.lastMessage ? new Date(a.lastMessage.createdAt).getTime() : 0;
        const tb = b.lastMessage ? new Date(b.lastMessage.createdAt).getTime() : 0;
        return tb - ta || a.peer.displayName.localeCompare(b.peer.displayName);
      });

    return sendJson(res, 200, { conversations, dmUnread: dmSummary.dmUnread, pendingRequests: dmSummary.pendingRequests });
  }

  if ((params = matchRoute("/api/direct-messages/:userId", pathname)) && method === "GET") {
    const { user } = await requireAuth(db, req);
    const peerId = params.userId;
    const peer = await db.get("SELECT * FROM users WHERE id = ?", peerId);
    if (!peer) throw new HttpError(404, "Musician not found.");
    if (!(await areConnected(db, user.id, peerId))) {
      throw new HttpError(403, "You can only message musicians you are connected with.");
    }

    if (query.get("markRead") === "1") {
      const now = new Date().toISOString();
      await db.run(
        "UPDATE direct_messages SET read_at = ? WHERE sender_id = ? AND recipient_id = ? AND read_at IS NULL"
      , now, peerId, user.id);
      await db.run(
        "UPDATE notifications SET read_at = ? WHERE user_id = ? AND actor_id = ? AND kind IN ('direct_message', 'follow_accepted') AND read_at IS NULL"
      , now, user.id, peerId);
    }

    const rows = await db.all(
        `
        SELECT * FROM direct_messages
        WHERE (sender_id = ? AND recipient_id = ?) OR (sender_id = ? AND recipient_id = ?)
        ORDER BY created_at ASC
        LIMIT 200
      `
      , user.id, peerId, peerId, user.id);

    return sendJson(res, 200, {
      peer: serializePublicMusician(peer),
      messages: rows.map(serializeDirectMessage),
    });
  }

  if ((params = matchRoute("/api/direct-messages/:userId", pathname)) && method === "POST") {
    const { user } = await requireAuth(db, req);
    const peerId = params.userId;
    const peer = await db.get("SELECT * FROM users WHERE id = ?", peerId);
    if (!peer) throw new HttpError(404, "Musician not found.");
    if (!(await areConnected(db, user.id, peerId))) {
      throw new HttpError(403, "Connect with this musician before sending a direct message.");
    }

    const body = await readJsonBody(req);
    const text = cleanString(body.body, 2000);
    if (!text) {
      throw new HttpError(400, "Message cannot be empty.", { body: "Write a message first." });
    }
    const rawTopic = cleanString(body.topic, 20).toLowerCase();
    const topic = ["general", "gig", "practice"].includes(rawTopic) ? rawTopic : "general";

    const id = generateId();
    const now = new Date().toISOString();
    await db.run(
      `
      INSERT INTO direct_messages (id, sender_id, recipient_id, topic, body, read_at, created_at)
      VALUES (?, ?, ?, ?, ?, NULL, ?)
    `
    , id, user.id, peerId, topic, text, now);

    const tLabel = topicDisplayLabel(topic);
    const preview = text.length > 110 ? `${text.slice(0, 107)}...` : text;
    await notifyUser(
      db,
      peerId,
      user.id,
      null,
      "direct_message",
      `New message from ${user.display_name}${tLabel ? ` (${tLabel})` : ""}`,
      preview,
      `/messages?user=${user.id}`
    );

    const row = await db.get("SELECT * FROM direct_messages WHERE id = ?", id);
    return sendJson(res, 201, { message: serializeDirectMessage(row) });
  }

  // --- NOTIFICATIONS ---
  if (method === "GET" && pathname === "/api/notifications") {
    const { user } = await requireAuth(db, req);
    const [rawItems, unreadRow, bandUnread, dmSummary] = await Promise.all([
      db.all(
        `
        SELECT n.*, u.display_name AS actor_name, b.name AS band_name
        FROM notifications n
        LEFT JOIN users u ON u.id = n.actor_id
        LEFT JOIN bands b ON b.id = n.band_id
        WHERE n.user_id = ?
        ORDER BY n.created_at DESC
        LIMIT 40
      `,
        user.id
      ),
      db.get("SELECT COUNT(*) AS c FROM notifications WHERE user_id = ? AND read_at IS NULL", user.id),
      getBandUnreadChatMap(db, user.id),
      getDmSummaryCounts(db, user.id),
    ]);
    const items = rawItems.map((n) => ({
      id: n.id,
      kind: n.kind,
      bandId: n.band_id,
      bandName: n.band_name || null,
      actorId: n.actor_id,
      actorName: n.actor_name || null,
      title: n.title,
      body: n.body,
      link: n.link,
      readAt: n.read_at,
      createdAt: n.created_at,
    }));
    return sendJson(res, 200, {
      notifications: items,
      unreadCount: unreadRow.c,
      bandUnread,
      dmUnread: dmSummary.dmUnread,
      pendingRequests: dmSummary.pendingRequests,
    });
  }

  if (method === "POST" && pathname === "/api/notifications/read-all") {
    const { user } = await requireAuth(db, req);
    await db.run("UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL", new Date().toISOString(),
      user.id);
    return sendJson(res, 200, { ok: true });
  }

  if ((params = matchRoute("/api/notifications/:notifId/read", pathname)) && method === "POST") {
    const { user } = await requireAuth(db, req);
    await db.run("UPDATE notifications SET read_at = ? WHERE id = ? AND user_id = ?", new Date().toISOString(),
      params.notifId,
      user.id);
    return sendJson(res, 200, { ok: true });
  }

  // --- DASHBOARD ---
  if (method === "GET" && pathname === "/api/dashboard") {
    const { user } = await requireAuth(db, req);
    const nowIso = new Date().toISOString();
    const [unreadMap, bandRows, unreadNotifRow, upcomingRows] = await Promise.all([
      getBandUnreadChatMap(db, user.id),
      db.all(
        `
        SELECT b.*, bm.role,
               (SELECT COUNT(*) FROM band_memberships m WHERE m.band_id = b.id AND m.status = 'active') AS member_count,
               (SELECT COUNT(*) FROM songs s WHERE s.band_id = b.id) AS song_count
        FROM band_memberships bm
        JOIN bands b ON b.id = bm.band_id
        WHERE bm.user_id = ? AND bm.status = 'active'
        ORDER BY b.updated_at DESC
      `,
        user.id
      ),
      db.get("SELECT COUNT(*) AS c FROM notifications WHERE user_id = ? AND read_at IS NULL", user.id),
      db.all(
        `
        SELECT r.*, b.name AS band_name,
               COALESCE(a.response, 'pending') AS my_response
        FROM rehearsals r
        JOIN band_memberships bm ON bm.band_id = r.band_id AND bm.user_id = ? AND bm.status = 'active'
        JOIN bands b ON b.id = r.band_id
        LEFT JOIN attendance a ON a.rehearsal_id = r.id AND a.user_id = ?
        WHERE r.status = 'scheduled' AND r.starts_at >= ?
        ORDER BY r.starts_at ASC
        LIMIT 8
      `,
        user.id, user.id, nowIso
      ),
    ]);
    const bands = bandRows.map((r) => ({ ...serializeBand(r), songCount: r.song_count, unreadCount: unreadMap[r.id] || 0 }));
    const unreadNotifications = unreadNotifRow.c;

    const upcomingRehearsals = upcomingRows.map((r) => ({
      id: r.id,
      bandId: r.band_id,
      bandName: r.band_name,
      title: r.title,
      startsAt: r.starts_at,
      endsAt: r.ends_at,
      location: r.location,
      myResponse: r.my_response,
    }));

    return sendJson(res, 200, {
      user: serializeUser(user),
      bands,
      upcomingRehearsals,
      unreadNotifications,
    });
  }

  // --- BANDS ---
  if (method === "GET" && pathname === "/api/bands") {
    const { user } = await requireAuth(db, req);
    const [unreadMap, bandRows] = await Promise.all([
      getBandUnreadChatMap(db, user.id),
      db.all(
        `
        SELECT b.*, bm.role,
               (SELECT COUNT(*) FROM band_memberships m WHERE m.band_id = b.id AND m.status = 'active') AS member_count,
               (SELECT COUNT(*) FROM songs s WHERE s.band_id = b.id) AS song_count
        FROM band_memberships bm
        JOIN bands b ON b.id = bm.band_id
        WHERE bm.user_id = ? AND bm.status = 'active'
        ORDER BY b.updated_at DESC
      `,
        user.id
      ),
    ]);
    const bands = bandRows.map((r) => ({ ...serializeBand(r), songCount: r.song_count, unreadCount: unreadMap[r.id] || 0 }));
    return sendJson(res, 200, { bands });
  }

  if (method === "POST" && pathname === "/api/bands") {
    const { user } = await requireAuth(db, req);
    const body = await readJsonBody(req);
    const name = cleanString(body.name, 80);
    if (!name || name.length < 2) {
      throw new HttpError(400, "Band name must be at least 2 characters.", {
        name: "Enter a band name (at least 2 characters).",
      });
    }
    const description = cleanString(body.description, 600);
    const genres = cleanStringList(body.genres, 10, 40);
    const bandId = generateId();
    const slug = await uniqueBandSlug(db, name);
    const now = new Date().toISOString();

    await db.tx(async (tx) => {
      await tx.run(
        `
        INSERT INTO bands (id, slug, name, description, genres, created_by, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)
      `,
        bandId, slug, name, description, JSON.stringify(genres), user.id, now, now
      );

      await tx.run(
        `
        INSERT INTO band_memberships (id, band_id, user_id, role, status, joined_at)
        VALUES (?, ?, ?, 'owner', 'active', ?)
      `,
        generateId(), bandId, user.id, now
      );
    });

    const row = await db.get("SELECT * FROM bands WHERE id = ?", bandId);
    return sendJson(res, 201, { band: serializeBand(row, "owner", 1) });
  }

  // GET /api/bands/:bandId
  if ((params = matchRoute("/api/bands/:bandId", pathname)) && method === "GET") {
    const { user } = await requireAuth(db, req);
    const { band, membership } = await requireBandMember(db, user.id, params.bandId);

    const [memberRows, songRows, rehearsalRows, linkRows, attendanceRows, invRows, unreadChatRow] = await Promise.all([
      db.all(
        `
        SELECT u.id, u.display_name, u.bio, u.instruments, u.genres, u.experience_level, u.location,
               bm.role, bm.joined_at
        FROM band_memberships bm
        JOIN users u ON u.id = bm.user_id
        WHERE bm.band_id = ? AND bm.status = 'active'
        ORDER BY
          CASE bm.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END,
          u.display_name ASC
      `,
        band.id
      ),
      db.all("SELECT * FROM songs WHERE band_id = ? ORDER BY updated_at DESC, title ASC", band.id),
      db.all("SELECT * FROM rehearsals WHERE band_id = ? ORDER BY starts_at ASC", band.id),
      db.all(
        `
        SELECT rs.rehearsal_id, rs.song_id
        FROM rehearsal_songs rs
        JOIN rehearsals r ON r.id = rs.rehearsal_id
        WHERE r.band_id = ?
      `,
        band.id
      ),
      db.all(
        `
        SELECT a.rehearsal_id, a.user_id, a.response, a.updated_at
        FROM attendance a
        JOIN rehearsals r ON r.id = a.rehearsal_id
        WHERE r.band_id = ?
      `,
        band.id
      ),
      isAdminRole(membership.role)
        ? db.all("SELECT * FROM invitations WHERE band_id = ? ORDER BY created_at DESC LIMIT 20", band.id)
        : Promise.resolve([]),
      db.get(
        "SELECT COUNT(*) AS c FROM notifications WHERE user_id = ? AND band_id = ? AND read_at IS NULL AND kind IN ('message', 'band_update')",
        user.id, band.id
      ),
    ]);

    const members = memberRows.map((m) => ({
      userId: m.id,
      displayName: m.display_name,
      bio: m.bio,
      instruments: JSON.parse(m.instruments || "[]"),
      genres: JSON.parse(m.genres || "[]"),
      experienceLevel: m.experience_level,
      location: m.location,
      role: m.role,
      joinedAt: m.joined_at,
    }));

    const songs = songRows.map(serializeSong);
    const songsById = new Map(songs.map((s) => [s.id, s]));

    const songIdsByRehearsal = new Map();
    for (const l of linkRows) {
      if (!songIdsByRehearsal.has(l.rehearsal_id)) songIdsByRehearsal.set(l.rehearsal_id, []);
      songIdsByRehearsal.get(l.rehearsal_id).push(l.song_id);
    }

    const attByRehearsalUser = new Map();
    for (const a of attendanceRows) {
      attByRehearsalUser.set(`${a.rehearsal_id}:${a.user_id}`, a);
    }

    const rehearsals = rehearsalRows.map((r) => {
      const linkedSongs = (songIdsByRehearsal.get(r.id) || [])
        .map((sid) => songsById.get(sid))
        .filter(Boolean)
        .sort((a, b) => a.title.localeCompare(b.title));

      const totals = { attending: 0, unavailable: 0, pending: 0 };
      let myResponse = "pending";
      const responses = members.map((m) => {
        const a = attByRehearsalUser.get(`${r.id}:${m.userId}`);
        const resp = a?.response || "pending";
        if (resp === "attending") totals.attending += 1;
        else if (resp === "unavailable") totals.unavailable += 1;
        else totals.pending += 1;
        if (m.userId === user.id) myResponse = resp;
        return {
          userId: m.userId,
          displayName: m.displayName,
          role: m.role,
          instruments: m.instruments,
          response: resp,
          respondedAt: a?.updated_at || null,
        };
      });

      return {
        id: r.id,
        bandId: r.band_id,
        title: r.title,
        startsAt: r.starts_at,
        endsAt: r.ends_at,
        location: r.location,
        notes: r.notes,
        status: r.status,
        createdBy: r.created_by,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        songs: linkedSongs,
        myResponse,
        totals,
        responses,
      };
    });

    const invitations = invRows.map((inv) => {
      const st = getInvitationState(inv);
      return {
        id: inv.id,
        code: inv.code,
        expiresAt: inv.expires_at,
        revokedAt: inv.revoked_at,
        usedCount: inv.used_count,
        maxUses: inv.max_uses,
        createdAt: inv.created_at,
        valid: st.valid,
      };
    });

    const unreadChatCount = unreadChatRow.c;

    return sendJson(res, 200, {
      band: serializeBand(band, membership.role, members.length),
      members,
      songs,
      rehearsals,
      invitations,
      unreadChatCount,
    });
  }

  // PUT /api/bands/:bandId
  if ((params = matchRoute("/api/bands/:bandId", pathname)) && method === "PUT") {
    const { user } = await requireAuth(db, req);
    const { band, membership } = await requireBandAdmin(db, user.id, params.bandId);
    const body = await readJsonBody(req);
    const name = cleanString(body.name, 80);
    if (!name || name.length < 2) {
      throw new HttpError(400, "Band name must be at least 2 characters.", {
        name: "Enter a band name (at least 2 characters).",
      });
    }
    const description = cleanString(body.description, 600);
    const genres = cleanStringList(body.genres, 10, 40);
    const now = new Date().toISOString();

    await db.run("UPDATE bands SET name = ?, description = ?, genres = ?, updated_at = ? WHERE id = ?", name,
      description,
      JSON.stringify(genres),
      now,
      band.id);
    const updated = await db.get("SELECT * FROM bands WHERE id = ?", band.id);
    const count = (await db.get("SELECT COUNT(*) AS c FROM band_memberships WHERE band_id = ? AND status = 'active'", band.id)).c;
    return sendJson(res, 200, { band: serializeBand(updated, membership.role, count) });
  }

  // --- INVITATIONS ---
  if ((params = matchRoute("/api/bands/:bandId/invitations", pathname)) && method === "POST") {
    const { user } = await requireAuth(db, req);
    const { band } = await requireBandAdmin(db, user.id, params.bandId);
    const body = await readJsonBody(req);

    const daysRaw = Number(body.expiresInDays);
    const days = Number.isFinite(daysRaw) ? Math.min(Math.max(Math.round(daysRaw), 1), 90) : 7;
    const maxUsesRaw = body.maxUses === "" || body.maxUses === null || body.maxUses === undefined ? null : Number(body.maxUses);
    const maxUses = maxUsesRaw !== null && Number.isFinite(maxUsesRaw) && maxUsesRaw >= 1 ? Math.round(maxUsesRaw) : null;

    const now = new Date();
    const expiresAt = new Date(now.getTime() + days * 24 * 3600 * 1000).toISOString();
    const id = generateId();
    const code = generateInviteCode();

    await db.run(
      `
      INSERT INTO invitations (id, band_id, code, created_by, expires_at, revoked_at, max_uses, used_count, created_at)
      VALUES (?, ?, ?, ?, ?, NULL, ?, 0, ?)
    `
    , id, band.id, code, user.id, expiresAt, maxUses, now.toISOString());

    return sendJson(res, 201, {
      invitation: {
        id,
        code,
        expiresAt,
        revokedAt: null,
        maxUses,
        usedCount: 0,
        createdAt: now.toISOString(),
        valid: true,
      },
    });
  }

  if (
    (params = matchRoute("/api/bands/:bandId/invitations/:inviteId/revoke", pathname)) &&
    method === "POST"
  ) {
    const { user } = await requireAuth(db, req);
    const { band } = await requireBandAdmin(db, user.id, params.bandId);
    const inv = await db.get("SELECT * FROM invitations WHERE id = ? AND band_id = ?", params.inviteId, band.id);
    if (!inv) throw new HttpError(404, "Invitation not found.");
    const now = new Date().toISOString();
    await db.run("UPDATE invitations SET revoked_at = ? WHERE id = ?", now, inv.id);
    return sendJson(res, 200, { ok: true, revokedAt: now });
  }

  // Public preview of invite code (returns band name + validity only — no private data)
  if ((params = matchRoute("/api/invitations/:code", pathname)) && method === "GET") {
    const code = cleanString(params.code, 100);
    const inv = await db.get(
        `
        SELECT i.*, b.name AS band_name, b.description AS band_description
        FROM invitations i
        JOIN bands b ON b.id = i.band_id
        WHERE i.code = ?
      `
      , code);
    const st = getInvitationState(inv);
    if (!st.valid) {
      return sendJson(res, 200, { valid: false, reason: st.reason });
    }
    return sendJson(res, 200, {
      valid: true,
      code: inv.code,
      bandName: inv.band_name,
      bandDescription: inv.band_description,
      expiresAt: inv.expires_at,
    });
  }

  // Join a band using invite code
  if ((params = matchRoute("/api/invitations/:code/accept", pathname)) && method === "POST") {
    const { user } = await requireAuth(db, req);
    const code = cleanString(params.code, 100);

    let targetBandId;
    let alreadyMember = false;
    await db.tx(async (tx) => {
      const inv = await tx.get("SELECT * FROM invitations WHERE code = ?", code);
      const st = getInvitationState(inv);
      if (!st.valid) {
        throw new HttpError(400, st.reason);
      }
      targetBandId = inv.band_id;
      const existing = await tx.get(
        "SELECT * FROM band_memberships WHERE band_id = ? AND user_id = ?",
        targetBandId,
        user.id
      );

      const now = new Date().toISOString();
      if (existing && existing.status === "active") {
        alreadyMember = true;
      } else if (existing) {
        await tx.run(
          "UPDATE band_memberships SET status = 'active', role = 'member', joined_at = ? WHERE id = ?",
          now,
          existing.id
        );
        await tx.run("UPDATE invitations SET used_count = used_count + 1 WHERE id = ?", inv.id);
      } else {
        await tx.run(
          `
          INSERT INTO band_memberships (id, band_id, user_id, role, status, joined_at)
          VALUES (?, ?, ?, 'member', 'active', ?)
        `,
          generateId(), targetBandId, user.id, now
        );
        await tx.run("UPDATE invitations SET used_count = used_count + 1 WHERE id = ?", inv.id);
      }
    });

    const band = await db.get("SELECT * FROM bands WHERE id = ?", targetBandId);
    if (!alreadyMember && band) {
      await postSystemMessage(
        db,
        band.id,
        user.id,
        `${user.display_name} joined ${band.name}.`,
        `New member in ${band.name}`,
        `/bands/${band.id}?tab=members`
      );
    }
    return sendJson(res, 200, {
      band: serializeBand(band),
      alreadyMember,
    });
  }

  // --- MEMBERS ---
  if (
    (params = matchRoute("/api/bands/:bandId/members/:userId", pathname)) &&
    method === "DELETE"
  ) {
    const { user } = await requireAuth(db, req);
    const { band, membership } = await requireBandMember(db, user.id, params.bandId);
    const targetUserId = params.userId;

    const target = await db.get(
        "SELECT * FROM band_memberships WHERE band_id = ? AND user_id = ? AND status = 'active'"
      , band.id, targetUserId);
    if (!target) throw new HttpError(404, "Member not found in this band.");

    const isSelf = targetUserId === user.id;
    if (!isSelf && !isAdminRole(membership.role)) {
      throw new HttpError(403, "Only band administrators can remove other members.");
    }
    if (target.role === "owner") {
      throw new HttpError(
        400,
        "The band owner must transfer ownership before leaving or being removed."
      );
    }

    await db.run("UPDATE band_memberships SET status = 'removed' WHERE id = ?", target.id);
    return sendJson(res, 200, { ok: true });
  }

  // Transfer ownership (OD-05)
  if (
    (params = matchRoute("/api/bands/:bandId/transfer-ownership", pathname)) &&
    method === "POST"
  ) {
    const { user } = await requireAuth(db, req);
    const { band, membership } = await requireBandMember(db, user.id, params.bandId);
    if (membership.role !== "owner") {
      throw new HttpError(403, "Only the current band owner can transfer ownership.");
    }
    const body = await readJsonBody(req);
    const newOwnerId = cleanString(body.newOwnerId, 80);
    if (newOwnerId === user.id) {
      throw new HttpError(400, "You already own this band.");
    }
    const target = await db.get(
        "SELECT * FROM band_memberships WHERE band_id = ? AND user_id = ? AND status = 'active'"
      , band.id, newOwnerId);
    if (!target) {
      throw new HttpError(404, "Target member not found in this band.");
    }

    await db.tx(async (tx) => {
      await tx.run("UPDATE band_memberships SET role = 'member' WHERE id = ?", membership.id);
      await tx.run("UPDATE band_memberships SET role = 'owner' WHERE id = ?", target.id);
    });
    return sendJson(res, 200, { ok: true });
  }

  // --- SONGS ---
  if ((params = matchRoute("/api/bands/:bandId/songs", pathname)) && method === "GET") {
    const { user } = await requireAuth(db, req);
    const { band } = await requireBandMember(db, user.id, params.bandId);
    const q = cleanString(query.get("q"), 100).toLowerCase();
    const genre = cleanString(query.get("genre"), 40).toLowerCase();

    let rows = await db.all("SELECT * FROM songs WHERE band_id = ? ORDER BY updated_at DESC, title ASC", band.id);

    if (q) {
      rows = rows.filter(
        (s) =>
          s.title.toLowerCase().includes(q) ||
          s.artist.toLowerCase().includes(q) ||
          s.genre.toLowerCase().includes(q)
      );
    }
    if (genre) {
      rows = rows.filter((s) => s.genre.toLowerCase() === genre);
    }
    return sendJson(res, 200, { songs: rows.map(serializeSong) });
  }

  if ((params = matchRoute("/api/bands/:bandId/songs", pathname)) && method === "POST") {
    const { user } = await requireAuth(db, req);
    const { band } = await requireBandMember(db, user.id, params.bandId);
    const body = await readJsonBody(req);
    const parsed = parseSongInput(body);
    const row = await insertSongRecord(db, band.id, user.id, parsed);
    await postSystemMessage(
      db,
      band.id,
      user.id,
      `${user.display_name} added "${parsed.title}"${parsed.artist ? ` by ${parsed.artist}` : ""} to the song library.`,
      `New song in ${band.name}`,
      `/bands/${band.id}?tab=songs`
    );
    return sendJson(res, 201, { song: serializeSong(row) });
  }

  if ((params = matchRoute("/api/bands/:bandId/songs/:songId", pathname)) && method === "PUT") {
    const { user } = await requireAuth(db, req);
    const { band } = await requireBandMember(db, user.id, params.bandId);
    const existing = await db.get("SELECT * FROM songs WHERE id = ? AND band_id = ?", params.songId, band.id);
    if (!existing) throw new HttpError(404, "Song not found.");

    const body = await readJsonBody(req);
    const s = parseSongInput(body);
    const now = new Date().toISOString();

    await db.run(
      `
      UPDATE songs
      SET title = ?, artist = ?, album = ?, song_key = ?, bpm = ?, genre = ?, difficulty = ?, notes = ?,
          reference_url = ?, apple_music_url = ?, spotify_url = ?, youtube_music_url = ?, artwork_url = ?, preview_url = ?, lyrics = ?, lyrics_offset = ?,
          updated_at = ?
      WHERE id = ? AND band_id = ?
    `
    , s.title,
      s.artist,
      s.album,
      s.songKey,
      s.bpm,
      s.genre,
      s.difficulty,
      s.notes,
      s.referenceUrl,
      s.appleMusicUrl,
      s.spotifyUrl,
      s.youtubeMusicUrl,
      s.artworkUrl,
      s.previewUrl,
      s.lyrics,
      s.lyricsOffset !== null ? s.lyricsOffset : existing.lyrics_offset,
      now,
      existing.id,
      band.id);

    const row = await db.get("SELECT * FROM songs WHERE id = ?", existing.id);
    return sendJson(res, 200, { song: serializeSong(row) });
  }

  // Save/reset persistent lyrics sync offset for a band song
  if (
    (params = matchRoute("/api/bands/:bandId/songs/:songId/lyrics-sync", pathname)) &&
    method === "PATCH"
  ) {
    const { user } = await requireAuth(db, req);
    const { band } = await requireBandMember(db, user.id, params.bandId);
    const existing = await db.get("SELECT id FROM songs WHERE id = ? AND band_id = ?", params.songId, band.id);
    if (!existing) throw new HttpError(404, "Song not found.");

    const body = await readJsonBody(req);
    let lyricsOffset = null;
    if (body.lyricsOffset !== null && body.lyricsOffset !== undefined && body.lyricsOffset !== "") {
      const off = Number(body.lyricsOffset);
      if (!Number.isFinite(off)) {
        throw new HttpError(400, "Invalid sync offset.");
      }
      lyricsOffset = Math.max(-600, Math.min(1800, Math.round(off * 100) / 100));
    }
    const now = new Date().toISOString();
    await db.run("UPDATE songs SET lyrics_offset = ?, updated_at = ? WHERE id = ? AND band_id = ?", lyricsOffset,
      now,
      existing.id,
      band.id);
    const updated = await db.get("SELECT * FROM songs WHERE id = ?", existing.id);
    return sendJson(res, 200, { song: serializeSong(updated) });
  }

  if ((params = matchRoute("/api/bands/:bandId/songs/:songId", pathname)) && method === "DELETE") {
    const { user } = await requireAuth(db, req);
    // OD-01: Reserve song deletion for administrators
    const { band } = await requireBandAdmin(db, user.id, params.bandId);
    const existing = await db.get("SELECT id FROM songs WHERE id = ? AND band_id = ?", params.songId, band.id);
    if (!existing) throw new HttpError(404, "Song not found.");
    await db.run("DELETE FROM songs WHERE id = ? AND band_id = ?", existing.id, band.id);
    return sendJson(res, 200, { ok: true });
  }

  // --- REHEARSALS ---
  if ((params = matchRoute("/api/bands/:bandId/rehearsals", pathname)) && method === "POST") {
    const { user } = await requireAuth(db, req);
    const { band } = await requireBandAdmin(db, user.id, params.bandId);
    const body = await readJsonBody(req);

    const title = cleanString(body.title, 120);
    const startsAt = parseIsoDate(body.startsAt, "start time");
    const endsAt = body.endsAt ? parseIsoDate(body.endsAt, "end time") : null;
    const location = cleanString(body.location, 200);
    const notes = cleanString(body.notes, 1000);

    const fieldErrors = {};
    if (!title) fieldErrors.title = "Enter a rehearsal title.";
    if (!startsAt) fieldErrors.startsAt = "Choose a start date and time.";
    if (!location) fieldErrors.location = "Enter a venue or online meeting link.";
    if (startsAt && endsAt && new Date(endsAt).getTime() <= new Date(startsAt).getTime()) {
      fieldErrors.endsAt = "End time must be after start time.";
    }
    if (Object.keys(fieldErrors).length > 0) {
      throw new HttpError(400, "Please check the rehearsal details.", fieldErrors);
    }

    const id = generateId();
    const now = new Date().toISOString();
    const songIds = Array.isArray(body.songIds) ? body.songIds.slice(0, 50) : [];

    await db.tx(async (tx) => {
      await tx.run(
        `
        INSERT INTO rehearsals (id, band_id, title, starts_at, ends_at, location, notes, status, created_by, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'scheduled', ?, ?, ?)
      `,
        id, band.id, title, startsAt, endsAt, location, notes, user.id, now, now
      );

      for (const sid of songIds) {
        if (await tx.get("SELECT id FROM songs WHERE id = ? AND band_id = ?", String(sid), band.id)) {
          await tx.run(
            "INSERT INTO rehearsal_songs (rehearsal_id, song_id) VALUES (?, ?) ON CONFLICT (rehearsal_id, song_id) DO NOTHING",
            id,
            String(sid)
          );
        }
      }
      await tx.run("UPDATE bands SET updated_at = ? WHERE id = ?", now, band.id);
    });

    const row = await db.get("SELECT * FROM rehearsals WHERE id = ?", id);
    await postSystemMessage(
      db,
      band.id,
      user.id,
      `${user.display_name} scheduled rehearsal "${title}" at ${location}.`,
      `New rehearsal in ${band.name}`,
      `/bands/${band.id}?tab=rehearsals`
    );
    return sendJson(res, 201, { rehearsal: await buildRehearsalPayload(db, row, user.id) });
  }

  if (
    (params = matchRoute("/api/bands/:bandId/rehearsals/:rehearsalId", pathname)) &&
    method === "PUT"
  ) {
    const { user } = await requireAuth(db, req);
    const { band } = await requireBandAdmin(db, user.id, params.bandId);
    const existing = await db.get("SELECT * FROM rehearsals WHERE id = ? AND band_id = ?", params.rehearsalId, band.id);
    if (!existing) throw new HttpError(404, "Rehearsal not found.");

    const body = await readJsonBody(req);
    const title = cleanString(body.title, 120);
    const startsAt = parseIsoDate(body.startsAt, "start time");
    const endsAt = body.endsAt ? parseIsoDate(body.endsAt, "end time") : null;
    const location = cleanString(body.location, 200);
    const notes = cleanString(body.notes, 1000);

    const fieldErrors = {};
    if (!title) fieldErrors.title = "Enter a rehearsal title.";
    if (!startsAt) fieldErrors.startsAt = "Choose a start date and time.";
    if (!location) fieldErrors.location = "Enter a venue or online meeting link.";
    if (startsAt && endsAt && new Date(endsAt).getTime() <= new Date(startsAt).getTime()) {
      fieldErrors.endsAt = "End time must be after start time.";
    }
    if (Object.keys(fieldErrors).length > 0) {
      throw new HttpError(400, "Please check the rehearsal details.", fieldErrors);
    }

    const now = new Date().toISOString();
    const songIds = Array.isArray(body.songIds) ? body.songIds.slice(0, 50) : null;

    await db.tx(async (tx) => {
      await tx.run(
        `
        UPDATE rehearsals
        SET title = ?, starts_at = ?, ends_at = ?, location = ?, notes = ?, updated_at = ?
        WHERE id = ? AND band_id = ?
      `,
        title, startsAt, endsAt, location, notes, now, existing.id, band.id
      );

      if (songIds !== null) {
        await tx.run("DELETE FROM rehearsal_songs WHERE rehearsal_id = ?", existing.id);
        for (const sid of songIds) {
          if (await tx.get("SELECT id FROM songs WHERE id = ? AND band_id = ?", String(sid), band.id)) {
            await tx.run(
              "INSERT INTO rehearsal_songs (rehearsal_id, song_id) VALUES (?, ?) ON CONFLICT (rehearsal_id, song_id) DO NOTHING",
              existing.id,
              String(sid)
            );
          }
        }
      }
    });

    const row = await db.get("SELECT * FROM rehearsals WHERE id = ?", existing.id);
    await postSystemMessage(
      db,
      band.id,
      user.id,
      `${user.display_name} cancelled rehearsal "${existing.title}".`,
      `Rehearsal cancelled in ${band.name}`,
      `/bands/${band.id}?tab=rehearsals`
    );
    return sendJson(res, 200, { rehearsal: await buildRehearsalPayload(db, row, user.id) });
  }

  if (
    (params = matchRoute("/api/bands/:bandId/rehearsals/:rehearsalId/cancel", pathname)) &&
    method === "POST"
  ) {
    const { user } = await requireAuth(db, req);
    const { band } = await requireBandAdmin(db, user.id, params.bandId);
    const existing = await db.get("SELECT * FROM rehearsals WHERE id = ? AND band_id = ?", params.rehearsalId, band.id);
    if (!existing) throw new HttpError(404, "Rehearsal not found.");
    const now = new Date().toISOString();
    await db.run("UPDATE rehearsals SET status = 'cancelled', updated_at = ? WHERE id = ?", now,
      existing.id);
    const row = await db.get("SELECT * FROM rehearsals WHERE id = ?", existing.id);
    await postSystemMessage(
      db,
      band.id,
      user.id,
      `${user.display_name} cancelled rehearsal "${existing.title}".`,
      `Rehearsal cancelled in ${band.name}`,
      `/bands/${band.id}?tab=rehearsals`
    );
    return sendJson(res, 200, { rehearsal: await buildRehearsalPayload(db, row, user.id) });
  }

  // Link an existing song OR create a new song (e.g. from online search) and link to a rehearsal
  if (
    (params = matchRoute("/api/bands/:bandId/rehearsals/:rehearsalId/songs", pathname)) &&
    method === "POST"
  ) {
    const { user } = await requireAuth(db, req);
    const { band } = await requireBandMember(db, user.id, params.bandId);
    const rehearsal = await db.get("SELECT * FROM rehearsals WHERE id = ? AND band_id = ?", params.rehearsalId, band.id);
    if (!rehearsal) throw new HttpError(404, "Rehearsal not found.");

    const body = await readJsonBody(req);
    let songRow = null;

    if (body.songId) {
      songRow = await db.get("SELECT * FROM songs WHERE id = ? AND band_id = ?", cleanString(body.songId, 80), band.id);
      if (!songRow) throw new HttpError(404, "Song not found in this band library.");
      await db.run("INSERT INTO rehearsal_songs (rehearsal_id, song_id) VALUES (?, ?) ON CONFLICT (rehearsal_id, song_id) DO NOTHING", rehearsal.id,
        songRow.id);
    } else if (body.song && typeof body.song === "object") {
      const parsed = parseSongInput(body.song);
      // Avoid duplicate library song if exact title + artist already exists in this band
      songRow = await db.get(
          "SELECT * FROM songs WHERE band_id = ? AND lower(title) = lower(?) AND lower(artist) = lower(?)"
        , band.id, parsed.title, parsed.artist);
      if (!songRow) {
        songRow = await insertSongRecord(db, band.id, user.id, parsed);
      }
      await db.run("INSERT INTO rehearsal_songs (rehearsal_id, song_id) VALUES (?, ?) ON CONFLICT (rehearsal_id, song_id) DO NOTHING", rehearsal.id,
        songRow.id);
    } else {
      throw new HttpError(400, "Provide a songId or song object to add to this rehearsal.");
    }

    const updatedReh = await db.get("SELECT * FROM rehearsals WHERE id = ?", rehearsal.id);
    await postSystemMessage(
      db,
      band.id,
      user.id,
      `${user.display_name} added "${songRow.title}" to rehearsal "${rehearsal.title}".`,
      `Rehearsal updated in ${band.name}`,
      `/bands/${band.id}?tab=rehearsals`
    );
    return sendJson(res, 201, {
      song: serializeSong(songRow),
      rehearsal: await buildRehearsalPayload(db, updatedReh, user.id),
    });
  }

  // Unlink a song from a rehearsal (admin only)
  if (
    (params = matchRoute("/api/bands/:bandId/rehearsals/:rehearsalId/songs/:songId", pathname)) &&
    method === "DELETE"
  ) {
    const { user } = await requireAuth(db, req);
    const { band } = await requireBandAdmin(db, user.id, params.bandId);
    const rehearsal = await db.get("SELECT * FROM rehearsals WHERE id = ? AND band_id = ?", params.rehearsalId, band.id);
    if (!rehearsal) throw new HttpError(404, "Rehearsal not found.");
    await db.run("DELETE FROM rehearsal_songs WHERE rehearsal_id = ? AND song_id = ?", rehearsal.id,
      params.songId);
    const updatedReh = await db.get("SELECT * FROM rehearsals WHERE id = ?", rehearsal.id);
    return sendJson(res, 200, { rehearsal: await buildRehearsalPayload(db, updatedReh, user.id) });
  }

  // --- BAND TEAM CHAT ---
  if ((params = matchRoute("/api/bands/:bandId/messages", pathname)) && method === "GET") {
    const { user } = await requireAuth(db, req);
    const { band } = await requireBandMember(db, user.id, params.bandId);
    if (query.get("markRead") === "1") {
      await db.run(
        "UPDATE notifications SET read_at = ? WHERE user_id = ? AND band_id = ? AND read_at IS NULL AND kind IN ('message', 'band_update')"
      , new Date().toISOString(), user.id, band.id);
    }
    const rows = await db.all(
        `
        SELECT m.*, u.display_name AS sender_name, bm.role AS sender_role
        FROM band_messages m
        LEFT JOIN users u ON u.id = m.sender_id
        LEFT JOIN band_memberships bm ON bm.band_id = m.band_id AND bm.user_id = m.sender_id
        WHERE m.band_id = ?
        ORDER BY m.created_at ASC
        LIMIT 200
      `
      , band.id);
    return sendJson(res, 200, { messages: rows.map(serializeBandMessage) });
  }

  if ((params = matchRoute("/api/bands/:bandId/messages", pathname)) && method === "POST") {
    const { user } = await requireAuth(db, req);
    const { band } = await requireBandMember(db, user.id, params.bandId);
    const body = await readJsonBody(req);
    const text = cleanString(body.body, 2000);
    if (!text) {
      throw new HttpError(400, "Message cannot be empty.", { body: "Write a message first." });
    }
    const id = generateId();
    const now = new Date().toISOString();
    await db.run(
      `
      INSERT INTO band_messages (id, band_id, sender_id, kind, body, created_at)
      VALUES (?, ?, ?, 'message', ?, ?)
    `
    , id, band.id, user.id, text, now);

    const preview = text.length > 110 ? `${text.slice(0, 107)}...` : text;
    await notifyBandMembers(
      db,
      band.id,
      user.id,
      "message",
      `${user.display_name} in ${band.name}`,
      preview,
      `/bands/${band.id}?tab=chat`
    );

    const row = await db.get(
        `
        SELECT m.*, u.display_name AS sender_name, bm.role AS sender_role
        FROM band_messages m
        LEFT JOIN users u ON u.id = m.sender_id
        LEFT JOIN band_memberships bm ON bm.band_id = m.band_id AND bm.user_id = m.sender_id
        WHERE m.id = ?
      `
      , id);
    return sendJson(res, 201, { message: serializeBandMessage(row) });
  }

  if ((params = matchRoute("/api/bands/:bandId/messages/read", pathname)) && method === "POST") {
    const { user } = await requireAuth(db, req);
    const { band } = await requireBandMember(db, user.id, params.bandId);
    await db.run(
      "UPDATE notifications SET read_at = ? WHERE user_id = ? AND band_id = ? AND read_at IS NULL AND kind IN ('message', 'band_update')"
    , new Date().toISOString(), user.id, band.id);
    return sendJson(res, 200, { ok: true });
  }

  // --- ATTENDANCE ---
  if (
    (params = matchRoute("/api/bands/:bandId/rehearsals/:rehearsalId/attendance", pathname)) &&
    method === "PUT"
  ) {
    const { user } = await requireAuth(db, req);
    const { band } = await requireBandMember(db, user.id, params.bandId);
    const rehearsal = await db.get("SELECT * FROM rehearsals WHERE id = ? AND band_id = ?", params.rehearsalId, band.id);
    if (!rehearsal) throw new HttpError(404, "Rehearsal not found.");
    if (rehearsal.status === "cancelled") {
      throw new HttpError(400, "Cannot update attendance for a cancelled rehearsal.");
    }

    const body = await readJsonBody(req);
    const response = cleanString(body.response, 20).toLowerCase();
    if (!["attending", "unavailable"].includes(response)) {
      throw new HttpError(400, "Response must be 'attending' or 'unavailable'.");
    }

    const now = new Date().toISOString();
    await db.run(
      `
      INSERT INTO attendance (id, rehearsal_id, user_id, response, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(rehearsal_id, user_id)
      DO UPDATE SET response = excluded.response, updated_at = excluded.updated_at
    `
    , generateId(), rehearsal.id, user.id, response, now);

    return sendJson(res, 200, { rehearsal: await buildRehearsalPayload(db, rehearsal, user.id) });
  }

  throw new HttpError(404, "API endpoint not found.");
}
