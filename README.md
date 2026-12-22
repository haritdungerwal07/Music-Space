# MusicSpace

**A calm, monochrome-light collaborative workspace for musicians and bands** — built with **Node.js**, **SQLite**, and zero external npm dependencies, packaged as an **installable Progressive Web App (PWA)** for phone, tablet, and desktop.

![MusicSpace Monochrome Light Theme and Dark Logo](docs/brand-board.png)

---

## Key Features

- **Accounts & Musician Profiles** — Secure `scrypt` password auth, session cookies, instruments, genres, experience level, location, interests, bio, and a privacy toggle (`isDiscoverable`).
- **Private Band Workspaces** — Create multiple bands with per-band roles (`owner` / `admin` / `member`), share expiring/revocable invite links, manage members, and transfer ownership.
- **Shared Song Library + Global Online Search** — Search any song worldwide via the iTunes Search API (no API keys required), preview 30-second audio clips, view album artwork, track Key / BPM / Difficulty / Notes, and open on **Spotify**, **Apple Music**, and **YouTube Music**.
- **60fps Synced Lyrics Engine** — Automatically loads time-synced LRC or plain lyrics via **LRCLIB** (with custom band-saved lyrics taking priority). Includes a karaoke progress sweep, click-to-sync alignment, **`±0.5s` / `±1s`** nudge controls, persistent **`Save sync`** in SQLite for the whole band, and **`Load full audio`** for exact `0:00` auto-sync with local audio files.
- **Rehearsal Scheduling & Attendance** — Schedule, edit, or cancel rehearsals, link songs directly, add online songs straight into a rehearsal, and collect `Attending` / `Unavailable` / `Pending` RSVPs with live totals.
- **Discover, Follow Requests & Collaborator Matching** — Find musicians ranked by shared genres, band-song genres, complementary/same instruments, and city. Send follow requests that notify the other musician to **Accept** or **Decline**.
- **Private Band Chat & Topic-Tagged Direct Messages** — Real-time polling (`5s`) band team chat with automatic system updates (joins, new songs, rehearsals), topbar notification bell with unread badges, and private 1-to-1 DMs strictly for connected musicians tagged by **`General`**, **`Gig / Performance`**, or **`Practice`**.
- **Installable PWA & Responsive UI** — Web app manifest, service worker offline shell, adaptive desktop topbar, fixed mobile bottom navigation bar (`<= 720px`), safe-area insets, and zero horizontal overflow across phone, tablet, and desktop viewports.

---

## Quick Start

### Prerequisites
- **Node.js `>= 22.5`** (uses built-in `node:sqlite`, `node:http`, `node:crypto`, and `node:test`)

### 1. Clone & run
```bash
git clone https://github.com/haritdungerwal07/Music-Space.git
cd Music-Space
npm start
```

Open **http://127.0.0.1:3000** in your browser.

### 2. Try the demo account (auto-seeded on first start)
| Field | Value |
|---|---|
| Email | `demo@musicspace.local` |
| Password | `musicspace123` |
| Sample band | **Static Bloom** (with seeded songs, rehearsals, team chat, follow request & gig DM) |
| Sample invite code | `STATIC-BLOOM-DEMO` |

*(Set `SEED_DEMO=false` to start with a clean empty database.)*

### 3. Run on your phone over Wi-Fi
```bash
HOST=0.0.0.0 PORT=3000 npm start
```
Find your computer's LAN IP (e.g. `ipconfig getifaddr en0` on macOS) and open `http://<YOUR_LAN_IP>:3000` on your phone connected to the same Wi-Fi network.

### 4. Run tests
```bash
npm test
```

---

## Architecture

```mermaid
flowchart LR
  subgraph Client["Client (Installable PWA)"]
    UI["Responsive SPA<br/>(Desktop Topbar + Mobile Bottom Nav)"]
    SW["Service Worker (sw.js)<br/>Offline App Shell"]
    Audio["Audio Preview &<br/>Local File Sync Engine"]
  end

  subgraph Server["Node.js 24 Server (Zero Dependencies)"]
    HTTP["HTTP Router + Static Server<br/>(src/app.js)"]
    Auth["Auth & RBAC<br/>(scrypt + SHA-256 Sessions)"]
    Proxy["External API Proxies<br/>(Cached Search & Lyrics)"]
  end

  subgraph Storage["Database"]
    DB["SQLite (data/musicspace.db)<br/>WAL + Foreign Keys ON"]
  end

  subgraph External["Free Public APIs (No Keys)"]
    iTunes["iTunes Search API<br/>(Songs, Art, 30s Previews, Apple Music URL)"]
    LRCLIB["LRCLIB API<br/>(Plain & Synced LRC Lyrics)"]
  end

  UI --> SW
  SW --> HTTP
  UI --> Audio
  HTTP --> Auth
  Auth --> DB
  HTTP --> Proxy
  Proxy --> iTunes
  Proxy --> LRCLIB
```

---

## Database Schema (13 SQLite Tables)

```mermaid
erDiagram
  USERS ||--o{ SESSIONS : has
  USERS ||--o{ BAND_MEMBERSHIPS : joins
  BANDS ||--o{ BAND_MEMBERSHIPS : contains
  BANDS ||--o{ INVITATIONS : issues
  BANDS ||--o{ SONGS : stores
  BANDS ||--o{ REHEARSALS : schedules
  REHEARSALS ||--o{ REHEARSAL_SONGS : links
  SONGS ||--o{ REHEARSAL_SONGS : included_in
  REHEARSALS ||--o{ ATTENDANCE : tracks
  USERS ||--o{ ATTENDANCE : submits
  BANDS ||--o{ BAND_MESSAGES : hosts
  USERS ||--o{ BAND_MESSAGES : sends
  USERS ||--o{ FOLLOWS : requests
  USERS ||--o{ DIRECT_MESSAGES : exchanges
  USERS ||--o{ NOTIFICATIONS : receives
```

For full table notes, security rules, matching weights, and caching behavior, see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

---

## Core Workflows

### Follow Request & Direct Messaging
```mermaid
sequenceDiagram
  actor A as Musician A
  participant API as MusicSpace Server
  participant DB as SQLite
  actor B as Musician B

  A->>API: POST /api/musicians/:B/follow
  API->>DB: Insert follows (status = pending)
  API->>DB: Notify B (follow_request)
  B->>API: GET /api/follow-requests
  B->>API: POST /api/follow-requests/:A/accept
  API->>DB: Update follows (status = accepted)
  API->>DB: Notify A (follow_accepted)
  A->>API: POST /api/direct-messages/:B (topic: gig or practice)
  API->>DB: Insert direct_messages + notify B
  B->>API: GET /api/direct-messages/:A?markRead=1
```

### Online Song Search → Rehearsal → Synced Lyrics
```mermaid
flowchart TD
  Start["Open Band → Rehearsals Tab"] --> Search["Search any song in Online catalog"]
  Search --> Results["iTunes Search API returns artwork,<br/>30s preview, Apple Music URL,<br/>plus Spotify & YT Music links"]
  Results --> Preview["Click ▶ Preview"]
  Preview --> Lyrics["Bottom player fetches LRCLIB<br/>synced LRC lyrics (or band-saved lyrics)"]
  Lyrics --> Sync["Align line / nudge ±0.5s or ±1s<br/>→ Save sync to SQLite for the whole band"]
  Results --> Add["Select rehearsal → Click + Add"]
  Add --> Saved["Song saved in library + linked to rehearsal<br/>+ system update posted to band Chat"]
```

---

## How to Use MusicSpace

Full step-by-step instructions live in [docs/USAGE_GUIDE.md](docs/USAGE_GUIDE.md). Here's the quick overview:

1. **Create an account & complete your profile (`/profile`)** — Add your instruments, genres, experience level, location, and bio. Keep **Open profile to other musicians (Discover)** enabled so others can find and collaborate with you.
2. **Create or join a band (`/dashboard`)** — Click **`+ Create band`** (you become `owner`), or paste an invite link/code via **`Join with code`**.
3. **Add & play songs (`Band → Songs` or `Rehearsals`)** — Use **Online catalog** to search worldwide songs, preview 30 seconds, open on **Spotify / Apple Music / YT Music**, and click **`+ Add`**. Click any song chip or title to view full details, edit metadata/direct track links, or add custom lyrics.
4. **Sync lyrics while playing** — Click **`▶ Preview`** on any song to open the bottom **Now Playing & Lyrics** dock. Click the line you hear (or tap **`-1s` / `-0.5s` / `+0.5s` / `+1s`**) and click **`Save sync`** to save the offset for the whole band. Or click **`Load full audio`** to load a local `.mp3` / `.m4a` / `.wav` file for exact `0:00` auto-sync (click any line to seek!).
5. **Schedule rehearsals & track attendance (`Band → Rehearsals`)** — Admins schedule sessions with venue/online links and linked songs; members click **`Attending`** or **`Unavailable`** and expand the response breakdown.
6. **Collaborate with musicians (`Discover` & `Messages`)** — Browse **Suggested for you**, send a follow request (**`+ Follow`**), accept incoming requests in **`Messages → Follow requests`**, and message connected musicians tagged with **`General`**, **`Gig / Performance`**, or **`Practice`**.
7. **Chat with your band (`Band → Chat`)** — Send messages to your bandmates and track automatic updates whenever someone joins, adds a song, or schedules/cancels a rehearsal. Unread alerts appear in the topbar **Notification Bell**.
8. **Install as a PWA** — On Desktop Chrome/Edge or Android Chrome, tap **Install** in the topbar (or browser menu → *Install app*). On iPhone/iPad Safari, tap **Share → Add to Home Screen**.

---

## Permissions Summary

| Action | Guest | Musician | Band Member | Band Admin / Owner |
|---|:---:|:---:|:---:|:---:|
| Landing page & sign-up/in | Yes | Yes | Yes | Yes |
| Edit own profile & Discover toggle | No | Yes | Yes | Yes |
| Discover musicians & send follow requests | No | Yes | Yes | Yes |
| Direct message connected musicians | No | Yes | Yes | Yes |
| View band workspace, songs, rehearsals, chat | No | No | Yes | Yes |
| Add/edit songs, link online songs, save lyric sync | No | No | Yes | Yes |
| Delete songs & unlink songs from rehearsals | No | No | No | Yes |
| Create/edit/cancel rehearsals | No | No | No | Yes |
| Invite/remove members & edit band profile | No | No | No | Yes |
| Transfer ownership | No | No | No | Owner only |

---

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | HTTP server port |
| `HOST` | `127.0.0.1` | Bind host (`0.0.0.0` to allow Wi-Fi LAN access) |
| `DATABASE_PATH` | `data/musicspace.db` | Path to SQLite database file |
| `SEED_DEMO` | `true` | Set to `false` to skip demo accounts/band/musicians |
| `NODE_ENV` | *(unset)* | When `production`, sets the `Secure` attribute on session cookies |

---

## Project Structure

```text
Music-Space/
├── docs/
│   ├── ARCHITECTURE.md       # Technical design, schema, security & PWA notes
│   ├── USAGE_GUIDE.md        # Step-by-step guide for musicians & bands
│   └── brand-board.png       # Monochrome light theme & dark logo board
├── public/
│   ├── assets/               # Icons, PWA sizes, original streaming SVGs
│   ├── app.js                # SPA client, player, lyrics sync, chat & Discover
│   ├── index.html            # Semantic HTML shell + PWA meta tags
│   ├── manifest.webmanifest  # Installable PWA manifest
│   ├── styles.css            # Monochrome light responsive styles
│   ├── sw.js                 # Service worker (offline shell, live APIs)
│   └── tokens.css            # Design tokens & @font-face definition
├── src/
│   ├── app.js                # REST API router, authz, proxies & static server
│   ├── auth.js               # scrypt hashing, sessions & cookie helpers
│   ├── db.js                 # SQLite schema, safe migrations & seed data
│   ├── seed.js               # Standalone demo seed script
│   ├── server.js             # Entry point
│   └── validate.js           # Input & URL sanitization helpers
├── tests/
│   └── api.test.js           # End-to-end SQLite API & security test suite
├── .gitignore
├── package.json
└── README.md
```

---

## Scripts

| Command | Purpose |
|---|---|
| `npm start` | Start the production-style server (`node --no-warnings src/server.js`) |
| `npm run dev` | Start with `--watch` auto-reload during development |
| `npm test` | Run automated API, SQLite, auth & cross-band security tests |
| `npm run seed` | Manually run the idempotent demo seed script |

---

## Font & Licensing Notice

- The monochrome brand wordmark in `docs/brand-board.png` and `public/assets/logo-dark.png` uses **Deaths Hallows** (*Yumnacreative / Dhabee Studio © 2025*).
- Raw font binaries (`DeathsHallows.otf`, `DeathsHallows.ttf`) are **intentionally excluded from this repository** via `.gitignore` to respect the **1001Fonts Free For Personal Use (FFP) License** clause restricting publication of font files.
- If you have your own licensed copy, place `DeathsHallows.otf` and/or `DeathsHallows.ttf` in `public/assets/` — otherwise the app gracefully falls back to `Georgia, serif` while displaying the included PNG icon marks.
