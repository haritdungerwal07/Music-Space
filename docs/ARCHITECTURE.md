# MusicSpace Architecture

This document explains the technical architecture, security model, data model, collaborator matching, synced-lyrics engine, and PWA caching strategy behind **MusicSpace**.

---

## 1. High-Level Design

MusicSpace intentionally uses **zero third-party runtime dependencies** and requires **Node.js `>= 22.5`**:
- **HTTP & Static Server:** `node:http`, `node:fs`, `node:path`
- **Database:** `node:sqlite` (`DatabaseSync`) with `PRAGMA foreign_keys = ON`, `PRAGMA journal_mode = WAL`, and `PRAGMA busy_timeout = 5000`
- **Cryptography & Sessions:** `node:crypto` (`scryptSync`, `timingSafeEqual`, `randomBytes`, `createHash('sha256')`, `randomUUID`)
- **Automated Tests:** `node:test` + `node:assert/strict` running against `:memory:` SQLite
- **Frontend:** Vanilla ES modules (`public/app.js`), CSS custom properties (`public/tokens.css`, `public/styles.css`), semantic HTML, and a Service Worker (`public/sw.js`)

```mermaid
flowchart TB
  subgraph Browser
    SPA["public/app.js<br/>Router + Views + Live Polling (5s)"]
    Lyrics["requestAnimationFrame<br/>Lyrics Sync Engine"]
    SW["public/sw.js<br/>App Shell Cache"]
  end

  subgraph Node["src/server.js → src/app.js"]
    Origin["Same-Origin CSRF Check"]
    AuthMW["Session Lookup (SHA-256 cookie)"]
    RBAC["Centralised Authz<br/>requireBandMember / requireBandAdmin / areConnected"]
    API["REST Handlers"]
    Static["Safe Static File Server<br/>(path traversal protected)"]
  end

  SQLite[("SQLite (WAL)<br/>13 relational tables")]

  SPA --> SW
  SPA --> Lyrics
  SW --> Origin --> AuthMW --> RBAC --> API --> SQLite
  SW --> Static
```

---

## 2. Authentication & Security Model

- **Passwords:** Salted per-user with 16 random bytes via `crypto.scryptSync(password, salt, 64)`, verified with `crypto.timingSafeEqual`. Raw passwords are never stored.
- **Sessions:** 32-byte random base64url tokens returned in `HttpOnly; SameSite=Lax` cookies (`Secure` when `NODE_ENV=production`). Only the **SHA-256 hash** of the token is stored in the `sessions` table. Sessions expire after 14 days and are deleted on sign-out.
- **CSRF Protection:** State-changing API requests (`POST`, `PUT`, `PATCH`, `DELETE`) verify the `Origin` header matches `Host` when present.
- **Authorisation (Application Layer instead of Postgres RLS):**
  - Every `/api/bands/:bandId/...` endpoint checks active membership in `band_memberships` (`requireBandMember`). Non-members receive `403`.
  - Admin actions (editing band details, generating/revoking invites, removing members, deleting songs, creating/editing/cancelling rehearsals, unlinking rehearsal songs) enforce `role IN ('owner', 'admin')` (`requireBandAdmin`).
  - Ownership transfer and owner-departure rules (`OD-05`) require an explicit owner transfer before an owner can leave.
  - Direct messages (`/api/direct-messages/:userId`) strictly enforce `areConnected(db, me, other)` — an `'accepted'` follow relationship must exist in either direction, otherwise `403`.
- **Input & Output Safety:**
  - All SQL uses parameterized `?` placeholders (zero SQL string interpolation).
  - External URLs (`referenceUrl`, `spotifyUrl`, `appleMusicUrl`, `youtubeMusicUrl`, `artworkUrl`, `previewUrl`) are validated to permit only `http://` and `https://` schemes (blocks `javascript:` URIs).
  - All user-supplied text rendered into HTML passes through `esc()` escaping.
  - Static file serving resolves paths against `PUBLIC_DIR` and rejects directory traversal with `403`.

---

## 3. Data Model Summary

| Table | Purpose |
|---|---|
| `users` | Account credentials, musician profile fields (`instruments`, `genres`, `experience_level`, `location`, `interests`, `bio`), and `is_discoverable` flag |
| `sessions` | Hashed active session tokens with expiry |
| `bands` | Band workspaces with unique slug, description, genres, and creator |
| `band_memberships` | Many-to-many join with per-band `role` (`owner`/`admin`/`member`) and `status` (`active`/`removed`) |
| `invitations` | High-entropy invite tokens with expiry, optional `max_uses`, `used_count`, and `revoked_at` |
| `songs` | Band song library including metadata, streaming URLs, `artwork_url`, `preview_url`, `lyrics`, and `lyrics_offset` |
| `rehearsals` | Scheduled or cancelled rehearsals with ISO UTC `starts_at`/`ends_at`, venue/link, and notes |
| `rehearsal_songs` | Join table linking songs to rehearsals |
| `attendance` | One current RSVP per `(rehearsal_id, user_id)` (`attending` / `unavailable` / `pending`) |
| `band_messages` | Private band team chat + automatic `'system'` update messages |
| `follows` | Follow requests (`status`: `'pending'` / `'accepted'`) connecting musicians |
| `direct_messages` | Private 1-to-1 messages between connected musicians with `topic` (`general`/`gig`/`practice`) and `read_at` |
| `notifications` | Per-user unread alerts for `message`, `band_update`, `follow_request`, `follow_accepted`, and `direct_message` |

Schema upgrades run safely and idempotently on startup via `PRAGMA table_info(...)` + `ALTER TABLE`, preserving existing rows.

---

## 4. Collaborator Matching Algorithm (`/api/musicians`)

Each discoverable musician (excluding the signed-in user) receives a `matchScore` and up to 3 human-readable `matchReasons`:
- **+4 per shared profile genre** (`Shared genre: ...`)
- **+3 per genre matching songs in the user's bands** (`Matches your songs: ...`)
- **+3 for complementary instruments** when a genre/song overlaps (`Plays Drums & Bass`)
- **+2 per shared instrument** if no genre overlap exists (`Same instrument: ...`)
- **+2 for matching city/location** (`Nearby (City)`)

Results sort descending by `matchScore`, then alphabetically.

---

## 5. Synced Lyrics Engine

```mermaid
flowchart LR
  Play["Play Audio"] --> Check{"Track Source"}
  Check -->|"Online 30s Preview"| Off["effectiveTime = audio.currentTime + savedOffset"]
  Check -->|"Local Audio File"| Zero["effectiveTime = audio.currentTime<br/>(0:00 exact auto-sync)"]
  Off --> RAF["60fps requestAnimationFrame Loop"]
  Zero --> RAF
  RAF --> Highlight["Highlight Active LRC Line +<br/>Progress Sweep Bar + Auto-Scroll"]
```

- **Priority:** Band-saved `lyrics` in SQLite always override online lookup. Otherwise `/api/music/lyrics` queries LRCLIB (`/api/get`, falling back to `/api/search`) with a 15-minute in-memory cache.
- **Persistent Sync Offset:** Because iTunes 30-second previews begin mid-track without exposing their start timestamp, clicking a lyric line or nudging `±0.5s` / `±1s` computes `offset = lineTime - audio.currentTime`. Clicking **Save sync** persists `lyrics_offset` via `PATCH /api/bands/:bandId/songs/:songId/lyrics-sync` for every member of that band.
- **Local Full Audio:** Loading an audio file via `URL.createObjectURL(file)` stays strictly inside the browser (zero upload), starts at `0:00`, and makes clicking any lyric line **seek** the audio directly.

---

## 6. Streaming Links & Proxies

- `GET /api/music/search?q=...` proxies **iTunes Search API** (5-min in-memory cache, 8s timeout), returning real track metadata, artwork, 30s `previewUrl`, direct **Apple Music** `trackViewUrl`, and exact search URLs for **Spotify** and **YouTube Music**.
- Users can also paste direct Spotify, Apple Music, or YouTube Music track URLs inside **Edit details & links** — the UI automatically switches from search link to direct track link (`↗`).

---

## 7. PWA & Responsive Strategy

- **Caching (`public/sw.js`):**
  - `/api/*`: **Network-only** (returns clean `503` JSON when offline).
  - Navigation / `.js` / `.css`: **Network-first** with cache fallback so updates always appear right away when online.
  - Fonts, icons, SVGs: **Cache-first**.
- **Responsive Breakpoints (`public/styles.css`):**
  - `> 720px` — Desktop top navigation bar, multi-column grids, 2-column DM layout.
  - `<= 960px` — Fluid spacing, full-width online search action rows.
  - `<= 720px` — Fixed bottom tab bar with `env(safe-area-inset-bottom)`, compact topbar (logo + Bell + Sign out), viewport-clamped notification popover, `16px` inputs (prevents iOS zoom), `dvh` modals/chat drawers, and player dock positioned cleanly above the bottom nav bar.
