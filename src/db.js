import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateId, hashPassword } from "./auth.js";
import { safeJsonArray } from "./validate.js";
import { createPostgresAdapter, createSqliteAdapter } from "./db-adapter.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_DB_PATH = path.join(__dirname, "..", "data", "musicspace.db");
const PG_SCHEMA_PATH = path.join(__dirname, "..", "supabase", "schema.sql");

function shouldUseSsl(connectionString) {
  if (process.env.DATABASE_SSL === "false") return false;
  if (process.env.DATABASE_SSL === "true") return { rejectUnauthorized: false };
  try {
    const u = new URL(connectionString);
    if (["localhost", "127.0.0.1", "::1"].includes(u.hostname)) return false;
  } catch {}
  return { rejectUnauthorized: false };
}

export async function openDatabase(explicitPath = null) {
  const databaseUrl = !explicitPath ? String(process.env.DATABASE_URL || "").trim() : "";

  // Supabase / PostgreSQL mode when DATABASE_URL is configured
  if (databaseUrl && /^postgres(ql)?:\/\//i.test(databaseUrl)) {
    const pgMod = await import("pg");
    const pg = pgMod.default || pgMod;
    // Parse BIGINT (OID 20, e.g. COUNT(*)) as JS numbers to match SQLite behavior
    pg.types.setTypeParser(20, (val) => (val === null ? null : Number(val)));

    const pool = new pg.Pool({
      connectionString: databaseUrl,
      ssl: shouldUseSsl(databaseUrl),
      max: Number(process.env.PG_POOL_MAX || 10),
      idleTimeoutMillis: 60000,
      connectionTimeoutMillis: 15000,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10000,
    });
    const db = createPostgresAdapter(pool);
    await migratePostgres(db);
    return db;
  }

  // Local SQLite fallback (used for local development & fast in-memory tests)
  const dbPath = explicitPath || process.env.DATABASE_PATH || DEFAULT_DB_PATH;
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const rawDb = new DatabaseSync(dbPath);
  rawDb.exec("PRAGMA foreign_keys = ON;");
  if (dbPath !== ":memory:") {
    rawDb.exec("PRAGMA journal_mode = WAL;");
  }
  rawDb.exec("PRAGMA busy_timeout = 5000;");
  migrateSqlite(rawDb);
  return createSqliteAdapter(rawDb);
}

export async function migratePostgres(db) {
  const schemaSql = fs.readFileSync(PG_SCHEMA_PATH, "utf8");
  await db.exec(schemaSql);
}

export function migrateSqlite(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT NOT NULL,
      display_name TEXT NOT NULL,
      bio TEXT NOT NULL DEFAULT '',
      instruments TEXT NOT NULL DEFAULT '[]',
      genres TEXT NOT NULL DEFAULT '[]',
      experience_level TEXT NOT NULL DEFAULT '',
      location TEXT NOT NULL DEFAULT '',
      interests TEXT NOT NULL DEFAULT '[]',
      is_discoverable INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

    CREATE TABLE IF NOT EXISTS bands (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      genres TEXT NOT NULL DEFAULT '[]',
      created_by TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE RESTRICT
    );

    CREATE TABLE IF NOT EXISTS band_memberships (
      id TEXT PRIMARY KEY,
      band_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'removed')),
      joined_at TEXT NOT NULL,
      UNIQUE (band_id, user_id),
      FOREIGN KEY (band_id) REFERENCES bands(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_memberships_user ON band_memberships(user_id, status);
    CREATE INDEX IF NOT EXISTS idx_memberships_band ON band_memberships(band_id, status);

    CREATE TABLE IF NOT EXISTS invitations (
      id TEXT PRIMARY KEY,
      band_id TEXT NOT NULL,
      code TEXT NOT NULL UNIQUE,
      created_by TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      revoked_at TEXT,
      max_uses INTEGER,
      used_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      FOREIGN KEY (band_id) REFERENCES bands(id) ON DELETE CASCADE,
      FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_invitations_band ON invitations(band_id);

    CREATE TABLE IF NOT EXISTS songs (
      id TEXT PRIMARY KEY,
      band_id TEXT NOT NULL,
      title TEXT NOT NULL,
      artist TEXT NOT NULL DEFAULT '',
      album TEXT NOT NULL DEFAULT '',
      song_key TEXT NOT NULL DEFAULT '',
      bpm INTEGER,
      genre TEXT NOT NULL DEFAULT '',
      difficulty TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      reference_url TEXT NOT NULL DEFAULT '',
      apple_music_url TEXT NOT NULL DEFAULT '',
      spotify_url TEXT NOT NULL DEFAULT '',
      youtube_music_url TEXT NOT NULL DEFAULT '',
      artwork_url TEXT NOT NULL DEFAULT '',
      preview_url TEXT NOT NULL DEFAULT '',
      lyrics TEXT NOT NULL DEFAULT '',
      lyrics_offset REAL,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (band_id) REFERENCES bands(id) ON DELETE CASCADE,
      FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE RESTRICT
    );
    CREATE INDEX IF NOT EXISTS idx_songs_band ON songs(band_id);

    CREATE TABLE IF NOT EXISTS rehearsals (
      id TEXT PRIMARY KEY,
      band_id TEXT NOT NULL,
      title TEXT NOT NULL,
      starts_at TEXT NOT NULL,
      ends_at TEXT,
      location TEXT NOT NULL,
      notes TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'cancelled')),
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (band_id) REFERENCES bands(id) ON DELETE CASCADE,
      FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE RESTRICT
    );
    CREATE INDEX IF NOT EXISTS idx_rehearsals_band_start ON rehearsals(band_id, starts_at);

    CREATE TABLE IF NOT EXISTS rehearsal_songs (
      rehearsal_id TEXT NOT NULL,
      song_id TEXT NOT NULL,
      PRIMARY KEY (rehearsal_id, song_id),
      FOREIGN KEY (rehearsal_id) REFERENCES rehearsals(id) ON DELETE CASCADE,
      FOREIGN KEY (song_id) REFERENCES songs(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS attendance (
      id TEXT PRIMARY KEY,
      rehearsal_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      response TEXT NOT NULL CHECK (response IN ('attending', 'unavailable', 'pending')),
      updated_at TEXT NOT NULL,
      UNIQUE (rehearsal_id, user_id),
      FOREIGN KEY (rehearsal_id) REFERENCES rehearsals(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_attendance_rehearsal ON attendance(rehearsal_id);

    CREATE TABLE IF NOT EXISTS follows (
      follower_id TEXT NOT NULL,
      following_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted')),
      created_at TEXT NOT NULL,
      PRIMARY KEY (follower_id, following_id),
      FOREIGN KEY (follower_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (following_id) REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_follows_following ON follows(following_id);

    CREATE TABLE IF NOT EXISTS direct_messages (
      id TEXT PRIMARY KEY,
      sender_id TEXT NOT NULL,
      recipient_id TEXT NOT NULL,
      topic TEXT NOT NULL DEFAULT 'general' CHECK (topic IN ('general', 'gig', 'practice')),
      body TEXT NOT NULL,
      read_at TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (sender_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (recipient_id) REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_dm_pair_time ON direct_messages(sender_id, recipient_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_dm_recipient_unread ON direct_messages(recipient_id, read_at);

    CREATE TABLE IF NOT EXISTS band_messages (
      id TEXT PRIMARY KEY,
      band_id TEXT NOT NULL,
      sender_id TEXT,
      kind TEXT NOT NULL DEFAULT 'message' CHECK (kind IN ('message', 'system')),
      body TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (band_id) REFERENCES bands(id) ON DELETE CASCADE,
      FOREIGN KEY (sender_id) REFERENCES users(id) ON DELETE SET NULL
    );
    CREATE INDEX IF NOT EXISTS idx_band_messages_band_time ON band_messages(band_id, created_at);

    CREATE TABLE IF NOT EXISTS notifications (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      actor_id TEXT,
      band_id TEXT,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      link TEXT NOT NULL DEFAULT '',
      read_at TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (actor_id) REFERENCES users(id) ON DELETE SET NULL,
      FOREIGN KEY (band_id) REFERENCES bands(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_notifications_user_unread ON notifications(user_id, read_at, created_at);
  `);

  // Safe incremental column migrations for existing local SQLite databases
  const userCols = new Set(
    db.prepare("PRAGMA table_info(users)").all().map((c) => c.name)
  );
  if (!userCols.has("is_discoverable")) {
    db.exec("ALTER TABLE users ADD COLUMN is_discoverable INTEGER NOT NULL DEFAULT 1;");
  }

  const followCols = new Set(
    db.prepare("PRAGMA table_info(follows)").all().map((c) => c.name)
  );
  if (!followCols.has("status")) {
    db.exec("ALTER TABLE follows ADD COLUMN status TEXT NOT NULL DEFAULT 'accepted';");
  }

  const songCols = new Set(
    db.prepare("PRAGMA table_info(songs)").all().map((c) => c.name)
  );
  const extraSongCols = [
    ["album", "TEXT NOT NULL DEFAULT ''"],
    ["apple_music_url", "TEXT NOT NULL DEFAULT ''"],
    ["spotify_url", "TEXT NOT NULL DEFAULT ''"],
    ["youtube_music_url", "TEXT NOT NULL DEFAULT ''"],
    ["artwork_url", "TEXT NOT NULL DEFAULT ''"],
    ["preview_url", "TEXT NOT NULL DEFAULT ''"],
    ["lyrics", "TEXT NOT NULL DEFAULT ''"],
    ["lyrics_offset", "REAL"],
  ];
  for (const [col, def] of extraSongCols) {
    if (!songCols.has(col)) {
      db.exec(`ALTER TABLE songs ADD COLUMN ${col} ${def};`);
    }
  }
}

export function serializeUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    bio: row.bio,
    instruments: safeJsonArray(row.instruments),
    genres: safeJsonArray(row.genres),
    experienceLevel: row.experience_level,
    location: row.location,
    interests: safeJsonArray(row.interests),
    isDiscoverable: row.is_discoverable === undefined ? true : Boolean(row.is_discoverable),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function serializePublicMusician(row) {
  if (!row) return null;
  return {
    id: row.id,
    displayName: row.display_name,
    bio: row.bio,
    instruments: safeJsonArray(row.instruments),
    genres: safeJsonArray(row.genres),
    experienceLevel: row.experience_level,
    location: row.location,
    interests: safeJsonArray(row.interests),
    isDiscoverable: row.is_discoverable === undefined ? true : Boolean(row.is_discoverable),
  };
}

export function serializeBand(row, role = null, memberCount = null) {
  if (!row) return null;
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    genres: safeJsonArray(row.genres),
    createdBy: row.created_by,
    status: row.status,
    role: role ?? row.role ?? null,
    memberCount: memberCount ?? row.member_count ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function serializeSong(row) {
  if (!row) return null;
  return {
    id: row.id,
    bandId: row.band_id,
    title: row.title,
    artist: row.artist,
    album: row.album || "",
    key: row.song_key,
    bpm: row.bpm,
    genre: row.genre,
    difficulty: row.difficulty,
    notes: row.notes,
    referenceUrl: row.reference_url,
    appleMusicUrl: row.apple_music_url || "",
    spotifyUrl: row.spotify_url || "",
    youtubeMusicUrl: row.youtube_music_url || "",
    artworkUrl: row.artwork_url || "",
    previewUrl: row.preview_url || "",
    lyrics: row.lyrics || "",
    lyricsOffset:
      row.lyrics_offset === null || row.lyrics_offset === undefined
        ? null
        : Number(row.lyrics_offset),
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function seedDemoData(db) {
  const existing = await db.get("SELECT id FROM users WHERE LOWER(email) = LOWER(?)", "demo@musicspace.local");
  if (existing) return false;

  const now = new Date();
  const iso = (offsetHours = 0) => new Date(now.getTime() + offsetHours * 3600 * 1000).toISOString();

  const mayaId = generateId();
  const arjunId = generateId();
  const zoeId = generateId();

  const insertUserSql = `
    INSERT INTO users (id, email, password_hash, display_name, bio, instruments, genres, experience_level, location, interests, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `;

  await db.run(
    insertUserSql,
    mayaId,
    "demo@musicspace.local",
    hashPassword("musicspace123"),
    "Maya Sen",
    "Rhythm guitarist and songwriter keeping our rehearsal charts tight.",
    JSON.stringify(["Guitar", "Vocals", "Synth"]),
    JSON.stringify(["Indie Rock", "Post-Punk", "Alt"]),
    "Intermediate",
    "Bengaluru",
    JSON.stringify(["Songwriting", "Live Recording", "Tone Shaping"]),
    iso(-240),
    iso(-24)
  );
  await db.run(
    insertUserSql,
    arjunId,
    "arjun@musicspace.local",
    hashPassword("musicspace123"),
    "Arjun Rao",
    "Pocket drummer obsessed with odd meters and tight tempo maps.",
    JSON.stringify(["Drums", "Percussion"]),
    JSON.stringify(["Alt Rock", "Math Rock", "Funk"]),
    "Advanced",
    "Bengaluru",
    JSON.stringify(["Click Tracks", "Live Mixing"]),
    iso(-220),
    iso(-48)
  );
  await db.run(
    insertUserSql,
    zoeId,
    "zoe@musicspace.local",
    hashPassword("musicspace123"),
    "Zoe Nair",
    "Bass player and backing vocalist.",
    JSON.stringify(["Bass", "Backing Vocals"]),
    JSON.stringify(["Indie Rock", "Dream Pop"]),
    "Intermediate",
    "Bengaluru",
    JSON.stringify(["Arrangements", "Harmony"]),
    iso(-200),
    iso(-48)
  );

  const bandId = generateId();
  await db.run(
    `
    INSERT INTO bands (id, slug, name, description, genres, created_by, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)
  `,
    bandId,
    "static-bloom",
    "Static Bloom",
    "Four-piece late-night rehearsal project blending crisp post-punk grooves with moody guitar textures.",
    JSON.stringify(["Indie Rock", "Post-Punk"]),
    mayaId,
    iso(-180),
    iso(-12)
  );

  const insertMemberSql = `
    INSERT INTO band_memberships (id, band_id, user_id, role, status, joined_at)
    VALUES (?, ?, ?, ?, 'active', ?)
  `;
  await db.run(insertMemberSql, generateId(), bandId, mayaId, "owner", iso(-180));
  await db.run(insertMemberSql, generateId(), bandId, arjunId, "member", iso(-160));
  await db.run(insertMemberSql, generateId(), bandId, zoeId, "member", iso(-150));

  await db.run(
    `
    INSERT INTO invitations (id, band_id, code, created_by, expires_at, revoked_at, max_uses, used_count, created_at)
    VALUES (?, ?, ?, ?, ?, NULL, NULL, 0, ?)
  `,
    generateId(),
    bandId,
    "STATIC-BLOOM-DEMO",
    mayaId,
    iso(24 * 14),
    iso(-24)
  );

  const insertSongSql = `
    INSERT INTO songs (id, band_id, title, artist, song_key, bpm, genre, difficulty, notes, reference_url, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `;
  const s1 = generateId();
  const s2 = generateId();
  const s3 = generateId();
  const s4 = generateId();

  await db.run(
    insertSongSql,
    s1, bandId, "Midnight Drive", "Static Bloom", "Am", 118, "Indie Rock", "Medium",
    "Tighten the bridge cut-off before chorus 3. Count 2 bars of hi-hat.",
    "https://example.com/midnight-drive-demo", mayaId, iso(-120), iso(-12)
  );
  await db.run(
    insertSongSql,
    s2, bandId, "Echoes in Concrete", "Static Bloom", "F#m", 96, "Post-Punk", "Hard",
    "Bass enters on bar 5 with chorus pedal. Keep reverb tail short.",
    "", zoeId, iso(-100), iso(-30)
  );
  await db.run(
    insertSongSql,
    s3, bandId, "Glass Horizon", "Cover — Interpol-inspired", "Dm", 132, "Post-Punk", "Medium",
    "Double-time outro; watch Arjun's snare fill cue.",
    "", arjunId, iso(-80), iso(-20)
  );
  await db.run(
    insertSongSql,
    s4, bandId, "Paper Lanterns", "Static Bloom", "Em", 104, "Alt Rock", "Easy",
    "Acoustic intro option for small venue sets.",
    "", mayaId, iso(-40), iso(-10)
  );

  const insertRehSql = `
    INSERT INTO rehearsals (id, band_id, title, starts_at, ends_at, location, notes, status, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `;
  const r1 = generateId();
  const r2 = generateId();
  const r3 = generateId();

  await db.run(
    insertRehSql,
    r1, bandId, "Full Band Run-Through", iso(50), iso(52.5), "Studio B — Indiranagar",
    "Bring spare 9V batteries and printed lyric sheets for Paper Lanterns.",
    "scheduled", mayaId, iso(-60), iso(-6)
  );
  await db.run(
    insertRehSql,
    r2, bandId, "Rhythm Section Lock-In", iso(170), iso(172), "Arjun's Garage",
    "Focus strictly on tempo consistency at 118 and 132 BPM.",
    "scheduled", mayaId, iso(-40), iso(-4)
  );
  await db.run(
    insertRehSql,
    r3, bandId, "Songwriting Jam", iso(-120), iso(-118), "Studio B — Indiranagar",
    "Completed — drafted structure for Paper Lanterns.",
    "scheduled", mayaId, iso(-180), iso(-118)
  );

  const linkSongSql =
    "INSERT INTO rehearsal_songs (rehearsal_id, song_id) VALUES (?, ?) ON CONFLICT (rehearsal_id, song_id) DO NOTHING";
  await db.run(linkSongSql, r1, s1);
  await db.run(linkSongSql, r1, s2);
  await db.run(linkSongSql, r1, s4);
  await db.run(linkSongSql, r2, s1);
  await db.run(linkSongSql, r2, s3);

  const insertAttSql = `
    INSERT INTO attendance (id, rehearsal_id, user_id, response, updated_at)
    VALUES (?, ?, ?, ?, ?)
  `;
  await db.run(insertAttSql, generateId(), r1, mayaId, "attending", iso(-6));
  await db.run(insertAttSql, generateId(), r1, arjunId, "attending", iso(-5));
  await db.run(insertAttSql, generateId(), r2, mayaId, "attending", iso(-4));
  await db.run(insertAttSql, generateId(), r2, zoeId, "unavailable", iso(-3));
  await db.run(insertAttSql, generateId(), r3, mayaId, "attending", iso(-125));
  await db.run(insertAttSql, generateId(), r3, arjunId, "attending", iso(-124));
  await db.run(insertAttSql, generateId(), r3, zoeId, "attending", iso(-123));

  await seedCommunityData(db);
  return true;
}

export async function seedCommunityData(db) {
  const now = new Date();
  const iso = (offsetHours = 0) => new Date(now.getTime() + offsetHours * 3600 * 1000).toISOString();

  const extraMusicians = [
    {
      email: "kabir@musicspace.local",
      name: "Kabir Verma",
      bio: "Analog synth and keys player looking for indie rock and dream pop collaborations.",
      instruments: ["Keys", "Synth", "Piano"],
      genres: ["Indie Rock", "Dream Pop", "Post-Punk"],
      level: "Advanced",
      location: "Bengaluru",
      interests: ["Sound Design", "Live Sets", "Songwriting"],
    },
    {
      email: "rhea@musicspace.local",
      name: "Rhea Kapoor",
      bio: "Lead vocalist and acoustic guitarist. Love tight vocal harmonies and late-night jams.",
      instruments: ["Vocals", "Acoustic Guitar"],
      genres: ["Indie Rock", "Alt Rock", "Pop"],
      level: "Intermediate",
      location: "Mumbai",
      interests: ["Harmonies", "Covers", "Songwriting"],
    },
    {
      email: "dev@musicspace.local",
      name: "Dev Patel",
      bio: "Groove-focused bassist and bedroom producer blending post-punk lines with funk.",
      instruments: ["Bass", "Production", "Drums"],
      genres: ["Post-Punk", "Funk", "Rock"],
      level: "Advanced",
      location: "Pune",
      interests: ["Recording", "Mixing", "Live Shows"],
    },
    {
      email: "tanya@musicspace.local",
      name: "Tanya Gill",
      bio: "Session violinist and backing vocalist exploring atmospheric rock arrangements.",
      instruments: ["Violin", "Backing Vocals"],
      genres: ["Alt Rock", "Bollywood", "Indie Rock"],
      level: "Professional",
      location: "Bengaluru",
      interests: ["String Arrangements", "Recording"],
    },
  ];

  const insertUserSql = `
    INSERT INTO users (id, email, password_hash, display_name, bio, instruments, genres, experience_level, location, interests, is_discoverable, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
  `;
  const demoPw = hashPassword("musicspace123");
  let seededAny = false;
  for (const m of extraMusicians) {
    if (!(await db.get("SELECT id FROM users WHERE LOWER(email) = LOWER(?)", m.email))) {
      await db.run(
        insertUserSql,
        generateId(),
        m.email,
        demoPw,
        m.name,
        m.bio,
        JSON.stringify(m.instruments),
        JSON.stringify(m.genres),
        m.level,
        m.location,
        JSON.stringify(m.interests),
        iso(-120),
        iso(-10)
      );
      seededAny = true;
    }
  }

  const band = await db.get("SELECT id FROM bands WHERE slug = 'static-bloom'");
  if (band) {
    const msgCount = (await db.get("SELECT COUNT(*) AS c FROM band_messages WHERE band_id = ?", band.id)).c;
    if (msgCount === 0) {
      const arjun = await db.get("SELECT id FROM users WHERE LOWER(email) = LOWER('arjun@musicspace.local')");
      const zoe = await db.get("SELECT id FROM users WHERE LOWER(email) = LOWER('zoe@musicspace.local')");
      const maya = await db.get("SELECT id FROM users WHERE LOWER(email) = LOWER('demo@musicspace.local')");
      const insMsgSql = `
        INSERT INTO band_messages (id, band_id, sender_id, kind, body, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `;
      await db.run(insMsgSql, generateId(), band.id, null, "system", "Welcome to Static Bloom team chat! Song and rehearsal updates appear here automatically.", iso(-12));
      if (arjun) await db.run(insMsgSql, generateId(), band.id, arjun.id, "message", "Checked the click track for Midnight Drive — 118 BPM feels locked in.", iso(-4));
      if (zoe) await db.run(insMsgSql, generateId(), band.id, zoe.id, "message", "I'll bring the chorus pedal Thursday. Let's run Paper Lanterns too!", iso(-2));
      if (maya && zoe) {
        await db.run(
          `
          INSERT INTO notifications (id, user_id, actor_id, band_id, kind, title, body, link, read_at, created_at)
          VALUES (?, ?, ?, ?, 'message', ?, ?, ?, NULL, ?)
        `,
          generateId(),
          maya.id,
          zoe.id,
          band.id,
          "Zoe Nair in Static Bloom",
          "I'll bring the chorus pedal Thursday. Let's run Paper Lanterns too!",
          `/bands/${band.id}?tab=chat`,
          iso(-2)
        );
      }
      seededAny = true;
    }
  }

  const maya = await db.get("SELECT id FROM users WHERE LOWER(email) = LOWER('demo@musicspace.local')");
  const dev = await db.get("SELECT id FROM users WHERE LOWER(email) = LOWER('dev@musicspace.local')");
  if (maya && dev) {
    const rel = await db.get(
      "SELECT 1 FROM follows WHERE (follower_id = ? AND following_id = ?) OR (follower_id = ? AND following_id = ?)",
      dev.id,
      maya.id,
      maya.id,
      dev.id
    );
    if (!rel) {
      await db.run(
        "INSERT INTO follows (follower_id, following_id, status, created_at) VALUES (?, ?, 'pending', ?)",
        dev.id,
        maya.id,
        iso(-1)
      );
      await db.run(
        `
        INSERT INTO notifications (id, user_id, actor_id, band_id, kind, title, body, link, read_at, created_at)
        VALUES (?, ?, ?, NULL, 'follow_request', ?, ?, ?, NULL, ?)
      `,
        generateId(),
        maya.id,
        dev.id,
        "Dev Patel requested to follow you",
        "Plays Bass, Production, Drums · Post-Punk, Funk, Rock",
        "/messages?tab=requests",
        iso(-1)
      );
      seededAny = true;
    }
  }

  const kabir = await db.get("SELECT id FROM users WHERE LOWER(email) = LOWER('kabir@musicspace.local')");
  if (maya && kabir) {
    const connected = await db.get(
      "SELECT 1 FROM follows WHERE status = 'accepted' AND ((follower_id = ? AND following_id = ?) OR (follower_id = ? AND following_id = ?))",
      maya.id,
      kabir.id,
      kabir.id,
      maya.id
    );
    const dmCount = (
      await db.get(
        "SELECT COUNT(*) AS c FROM direct_messages WHERE (sender_id = ? AND recipient_id = ?) OR (sender_id = ? AND recipient_id = ?)",
        maya.id,
        kabir.id,
        kabir.id,
        maya.id
      )
    ).c;
    if (connected && dmCount === 0) {
      await db.run(
        `
        INSERT INTO direct_messages (id, sender_id, recipient_id, topic, body, read_at, created_at)
        VALUES (?, ?, ?, 'gig', ?, NULL, ?)
      `,
        generateId(),
        kabir.id,
        maya.id,
        "Hey Maya! Free for a Friday night indie rock gig warm-up practice on keys & synth?",
        iso(-0.5)
      );
      await db.run(
        `
        INSERT INTO notifications (id, user_id, actor_id, band_id, kind, title, body, link, read_at, created_at)
        VALUES (?, ?, ?, NULL, 'direct_message', ?, ?, ?, NULL, ?)
      `,
        generateId(),
        maya.id,
        kabir.id,
        "New message from Kabir Verma (Gig / Performance)",
        "Hey Maya! Free for a Friday night indie rock gig warm-up practice on keys & synth?",
        `/messages?user=${kabir.id}`,
        iso(-0.5)
      );
      seededAny = true;
    }
  }
  return seededAny;
}
