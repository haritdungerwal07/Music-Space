# MusicSpace Usage Guide

A step-by-step guide to using **MusicSpace** as an individual musician, a band owner/administrator, or a band member.

---

## 1. Sign Up & Set Up Your Musician Profile

1. Open the app and click **Get started** (or **Sign in** → **Fill demo account (Static Bloom)** to explore with sample data: `demo@musicspace.local` / `musicspace123`).
2. Go to **Profile** and fill in:
   - **Display name**, **Experience level**, **Location**
   - **Instruments** (comma-separated, e.g. `Guitar, Vocals, Synth`)
   - **Genres** (comma-separated, e.g. `Indie Rock, Post-Punk`)
   - **Musical interests** & **Bio**
3. Leave **Open profile to other musicians (Discover)** checked if you want collaborators with matching tastes or complementary instruments to find and follow you.
4. Click **Save profile**.

---

## 2. Create a Band or Join One

- **Create a band:** On **Dashboard**, click **`+ Create band`**, enter name, description, and genres, and submit. You automatically become the band's **owner**.
- **Invite bandmates:** Inside your band → **Members** tab → **`+ Generate invite link`** (choose expiry days and optional max uses). Share the copied `/invite/<CODE>` link or code.
- **Join a band:** On **Dashboard**, click **`Join with code`** and paste either the code or full invite URL — or simply open the link directly.
- **Leave / Transfer ownership:** Members can click **Leave band** in **Members**. Owners must first click **Make owner** next to another member before leaving.

---

## 3. Search Online Songs, Play Previews & Share Streaming Links

1. Open your band workspace → **Rehearsals** (or **Songs** → **Search online**).
2. Make sure **Online catalog** is selected and search any song or artist (e.g. `Bohemian Rhapsody Queen`, `Yellow Coldplay`).
3. On any result:
   - Click **`▶ Preview`** to hear a 30-second clip with lyrics in the bottom player dock.
   - Click **Spotify**, **Apple Music ↗**, or **YT Music** to open the song in that streaming app.
   - Choose a rehearsal from the dropdown (or **Song library only**) and click **`+ Add`**.
4. **Adding exact Spotify / YouTube Music track URLs:** Click any song title (or **Details** / **Edit**) and paste the direct Spotify, Apple Music, or YouTube Music link. Those buttons automatically upgrade to direct track links (`↗`) for every bandmate.

---

## 4. Use Synced Lyrics While Playing

1. Click **`▶ Preview`** on any song in **Songs**, **Rehearsals**, **Online search**, or the **Song Details** modal.
2. The sticky **Now Playing & Lyrics** dock opens at the bottom and stays active even as you switch tabs.
3. **Aligning a 30-second preview:**
   - Click the lyric line you hear playing to align the highlight immediately.
   - Fine-tune timing with **`-1s`**, **`-0.5s`**, **`+0.5s`**, or **`+1s`**.
   - Click **`Save sync`** to save the offset in SQLite so every band member gets automatic sync on future plays.
   - Click **`Reset`** to clear the saved offset.
4. **Exact `0:00` full-song sync:**
   - Click **`Load full audio`** in the Lyrics header and select an `.mp3`, `.m4a`, `.wav`, or `.flac` file from your device.
   - The file plays privately in your browser (nothing is uploaded), lyrics auto-sync from `0:00`, and clicking any line **seeks** the song straight to that timestamp.
5. **Custom / original band song lyrics:**
   - Click **`Edit lyrics`** (or **`+ Add custom lyrics`**) to paste plain text or `[mm:ss.xx]` LRC timestamps into the song record. Band-saved lyrics always override online lookup.

---

## 5. Schedule Rehearsals & Record Attendance

- **Admins / Owners:** In **Rehearsals**, click **`+ Schedule rehearsal`**. Set title, start/end date & time, venue or online meeting link, notes, and optionally check songs from the library. You can also **Edit** or **Cancel** existing rehearsals.
- **All band members:** Click **`Attending`** or **`Unavailable`** (defaults to **`Pending`**) either from the **Dashboard** or inside the rehearsal card. Click the totals line (e.g. `2 attending · 0 unavailable · 1 pending ▾`) to expand member-by-member responses.

---

## 6. Band Team Chat & Notifications

- Open your band → **Chat** tab to message your bandmates privately.
- Automatic update pills appear in the chat whenever someone **joins**, **adds a song**, **adds a song to a rehearsal**, or **schedules/cancels a rehearsal**.
- Unread messages and updates show in:
  - The topbar **Notification Bell** (click any item to jump straight to that tab, or click **Mark all read**)
  - Dashboard band cards (`X new`)
  - The band's **Chat** tab badge
- Updates refresh automatically every **5 seconds** while the tab is open.

---

## 7. Discover Musicians, Follow Requests & Direct Messages

1. Open **Discover** in the topbar (or bottom nav bar on mobile).
2. Browse **Suggested for you** — players are ranked by shared genres, your band's songs, complementary instruments, and city. Use search or the **Instruments** / **Genres** dropdowns to filter.
3. Click **`+ Follow`** to send a follow request. The other musician receives a notification (`"<Name> requested to follow you"`).
   - Button changes to **`Requested`** (click again to cancel).
4. **Accepting requests:** Open **Messages → Follow requests** (or click the notification) and tap **`Accept`** or **`Decline`**.
5. **Messaging connected musicians:** Once connected, open **Messages → Conversations** (or tap **`Message`** on their Discover card/profile). Pick a topic chip before sending:
   - **`General`**
   - **`Gig / Performance`**
   - **`Practice`**
   Your connection gets a notification showing the message preview and topic tag.

---

## 8. Use on Your Phone & Install as an App (PWA)

- **Try on your local Wi-Fi:**
  1. Start the server on all interfaces: `HOST=0.0.0.0 PORT=3000 npm start`
  2. Connect your phone to the same Wi-Fi network as your computer.
  3. Open `http://<YOUR_COMPUTER_IP>:3000` in your phone browser (macOS firewall should allow incoming connections for `node`).
- **Install as an app:**
  - **Desktop Chrome / Edge:** Click **Install** in the topbar (or the address-bar install icon).
  - **Android Chrome:** Open the site → **⋮ → Install app / Add to Home screen**. *(Requires HTTPS or `localhost` for automatic install prompt.)*
  - **iPhone / iPad Safari:** Open the site → **Share → Add to Home Screen**.
