// MusicSpace SPA — Monochrome Light App + Monochrome Dark Deaths Hallows Logo

const state = {
  user: null,
  loaded: false,
  bandData: null, // { band, members, songs, rehearsals, invitations }
  activeTab: "overview",
  songSearch: "",
  songGenre: "",
  rehearsalSongSearch: "",
  rehearsalSearchMode: "online", // "online" | "library"
  onlineResults: [],
  onlineQuery: "",
  onlineLoading: false,
  onlineError: "",
  selectedRehearsalTarget: "",
  pendingInvite: null,
  expandedAttendance: new Set(),
  // Discover & Notifications & Band Chat
  notifications: [],
  unreadCount: 0,
  bandUnread: {},
  dmUnread: 0,
  pendingRequests: 0,
  notifOpen: false,
  discoverSearch: "",
  discoverInstrument: "",
  discoverGenre: "",
  discoverData: null,
  chatMessages: [],
  chatLoading: false,
  // Direct messages & follow requests
  messagesTab: "conversations", // "conversations" | "requests"
  dmConversations: [],
  dmRequests: { incoming: [], outgoing: [] },
  activeDmPeerId: "",
  activeDmPeer: null,
  activeDmMessages: [],
  dmTopic: "general", // "general" | "gig" | "practice"
  dmChatOpen: false, // WhatsApp-style full chat view on mobile (and toggleable close on desktop)
  soundEnabled: (() => {
    try { return localStorage.getItem("ms_sound_enabled") !== "0"; } catch { return true; }
  })(),
  notifInitialized: false,
  seenNotifIds: new Set(),
  pollTimer: null,
};

// --- NOTIFICATION SOUND (Web Audio API — zero external MP3 needed) ---
let notifAudioCtx = null;
function unlockNotifAudio() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    if (!notifAudioCtx) notifAudioCtx = new AudioCtx();
    if (notifAudioCtx.state === "suspended") notifAudioCtx.resume().catch(() => {});
  } catch {}
}
document.addEventListener("pointerdown", unlockNotifAudio, { passive: true });
document.addEventListener("keydown", unlockNotifAudio, { passive: true });

function playNotificationSound(force = false) {
  if (!force && !state.soundEnabled) return;
  try {
    unlockNotifAudio();
    if (!notifAudioCtx) return;
    const now = notifAudioCtx.currentTime;
    const notes = [
      { freq: 880, start: 0, dur: 0.14, gain: 0.08 },   // A5
      { freq: 1174.66, start: 0.11, dur: 0.22, gain: 0.07 }, // D6
    ];
    for (const n of notes) {
      const osc = notifAudioCtx.createOscillator();
      const g = notifAudioCtx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(n.freq, now + n.start);
      g.gain.setValueAtTime(0.0001, now + n.start);
      g.gain.exponentialRampToValueAtTime(n.gain, now + n.start + 0.015);
      g.gain.exponentialRampToValueAtTime(0.0001, now + n.start + n.dur);
      osc.connect(g);
      g.connect(notifAudioCtx.destination);
      osc.start(now + n.start);
      osc.stop(now + n.start + n.dur + 0.02);
    }
  } catch {}
}

const appEl = document.getElementById("app");
const topbarEl = document.getElementById("topbar");
const playerRoot = document.getElementById("player-root");
const modalRoot = document.getElementById("modal-root");
const toastRoot = document.getElementById("toast-root");

// --- PERSISTENT NOW PLAYING & LYRICS PLAYER ---
let activeAudio = null;
let activePreviewUrl = "";
let activeObjectUrl = "";
let syncRafId = null;
let userScrolledUntil = 0;

const playerState = {
  track: null,
  playing: false,
  currentTime: 0,
  duration: 30,
  sourceMode: "preview", // "preview" | "local"
  localFileName: "",
  lyricsOpen: true,
  lyricsLoading: false,
  lyricsSource: "",
  plainLyrics: "",
  syncedLines: [],
  instrumental: false,
  lyricsError: "",
  syncOffset: 0,
  savedOffset: null,
  dirtyOffset: false,
  lastActiveIdx: -1,
};

function startSyncLoop() {
  stopSyncLoop();
  let lastTick = 0;
  const tick = (ts) => {
    if (!activeAudio || activeAudio.paused) {
      syncRafId = null;
      return;
    }
    // Throttle to ~30fps for smooth progress & lyrics tracking
    if (ts - lastTick >= 33) {
      lastTick = ts;
      playerState.currentTime = activeAudio.currentTime;
      updatePlayerProgress();
    }
    syncRafId = requestAnimationFrame(tick);
  };
  syncRafId = requestAnimationFrame(tick);
}

function stopSyncLoop() {
  if (syncRafId !== null) {
    cancelAnimationFrame(syncRafId);
    syncRafId = null;
  }
}

function parseLrcLines(raw) {
  if (!raw || typeof raw !== "string") return [];
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    const m = line.match(/^\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]\s*(.*)$/);
    if (!m) continue;
    const min = Number(m[1]);
    const sec = Number(m[2]);
    const frac = m[3] ? Number(m[3].padEnd(3, "0")) / 1000 : 0;
    const text = m[4].trim();
    if (!text) continue;
    out.push({ time: min * 60 + sec + frac, text });
  }
  return out;
}

function fmtSec(sec) {
  if (!Number.isFinite(sec) || sec < 0) return "0:00";
  const s = Math.floor(sec);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function fmtOffset(off) {
  const n = Number(off) || 0;
  const sign = n > 0 ? "+" : n < 0 ? "-" : "";
  return `${sign}${Math.abs(n).toFixed(1)}s`;
}

function syncPreviewButtons() {
  document.querySelectorAll("[data-preview-url]").forEach((el) => {
    const isThis =
      playerState.sourceMode === "preview" &&
      activePreviewUrl &&
      el.dataset.previewUrl === activePreviewUrl &&
      playerState.playing;
    el.classList.toggle("playing", Boolean(isThis));
    const isLong = el.dataset.previewLabel === "long";
    el.textContent = isThis ? "■ Stop" : isLong ? "▶ Preview 30s" : "▶ Preview";
  });
}

function cleanupObjectUrl() {
  if (activeObjectUrl) {
    try { URL.revokeObjectURL(activeObjectUrl); } catch {}
    activeObjectUrl = "";
  }
}

function closePlayer() {
  stopSyncLoop();
  if (activeAudio) {
    activeAudio.pause();
    activeAudio = null;
  }
  cleanupObjectUrl();
  activePreviewUrl = "";
  playerState.track = null;
  playerState.playing = false;
  playerState.currentTime = 0;
  playerState.syncOffset = 0;
  playerState.savedOffset = null;
  playerState.dirtyOffset = false;
  playerState.sourceMode = "preview";
  playerState.localFileName = "";
  playerState.lastActiveIdx = -1;
  document.body.classList.remove("has-player");
  playerRoot.innerHTML = "";
  syncPreviewButtons();
}

function updatePlayerProgress() {
  const bar = document.getElementById("player-seek");
  const timeEl = document.getElementById("player-time");
  const dur = playerState.duration || 30;
  if (bar) {
    bar.max = String(dur);
    bar.value = String(Math.min(playerState.currentTime, dur));
  }
  if (timeEl) {
    timeEl.textContent = `${fmtSec(playerState.currentTime)} / ${fmtSec(dur)}`;
  }

  const posEl = document.getElementById("sync-track-pos");
  if (posEl) {
    const eff = Math.max(0, playerState.currentTime + playerState.syncOffset);
    posEl.textContent = `Lyric ${fmtSec(eff)}`;
  }

  if (playerState.lyricsOpen && playerState.syncedLines.length > 0) {
    const pos = playerState.currentTime + playerState.syncOffset;
    let activeIdx = -1;
    for (let i = 0; i < playerState.syncedLines.length; i++) {
      if (playerState.syncedLines[i].time <= pos) activeIdx = i;
      else break;
    }

    const scroller = document.getElementById("lyrics-scroll");
    if (scroller) {
      if (activeIdx !== playerState.lastActiveIdx) {
        playerState.lastActiveIdx = activeIdx;
        scroller.querySelectorAll(".lyric-line").forEach((el, idx) => {
          el.classList.toggle("active", idx === activeIdx);
          el.classList.toggle("past", activeIdx >= 0 && idx < activeIdx);
          if (idx !== activeIdx) el.style.setProperty("--line-progress", "0%");
        });
        if (activeIdx >= 0 && Date.now() > userScrolledUntil) {
          const activeEl = scroller.querySelector(`[data-lyric-idx="${activeIdx}"]`);
          if (activeEl) activeEl.scrollIntoView({ block: "center", behavior: "smooth" });
        }
      }

      // Smooth progress sweep inside the active lyric line
      if (activeIdx >= 0) {
        const curStart = playerState.syncedLines[activeIdx].time;
        const nextStart =
          activeIdx + 1 < playerState.syncedLines.length
            ? playerState.syncedLines[activeIdx + 1].time
            : curStart + 4;
        const span = Math.max(0.25, nextStart - curStart);
        const pct = Math.max(0, Math.min(100, ((pos - curStart) / span) * 100));
        const activeEl = scroller.querySelector(`[data-lyric-idx="${activeIdx}"]`);
        if (activeEl) activeEl.style.setProperty("--line-progress", `${pct.toFixed(1)}%`);
      }
    }
  }
}

async function loadLyricsForTrack(track) {
  playerState.plainLyrics = "";
  playerState.syncedLines = [];
  playerState.instrumental = false;
  playerState.lyricsError = "";
  playerState.lyricsSource = "";
  playerState.savedOffset =
    track.lyricsOffset === null || track.lyricsOffset === undefined
      ? null
      : Number(track.lyricsOffset);
  playerState.syncOffset =
    playerState.sourceMode === "local"
      ? 0
      : playerState.savedOffset !== null
      ? playerState.savedOffset
      : 0;
  playerState.dirtyOffset = false;
  playerState.lastActiveIdx = -1;

  if (track.lyrics && track.lyrics.trim()) {
    const parsed = parseLrcLines(track.lyrics);
    if (parsed.length >= 2) {
      playerState.syncedLines = parsed;
    } else {
      playerState.plainLyrics = track.lyrics.trim();
    }
    playerState.lyricsSource = "band";
    playerState.lyricsLoading = false;
    renderPlayerDock();
    updatePlayerProgress();
    return;
  }

  playerState.lyricsLoading = true;
  renderPlayerDock();
  try {
    const qs = new URLSearchParams({
      title: track.title || "",
      artist: track.artist || "",
      album: track.album || "",
    });
    const data = await api(`/api/music/lyrics?${qs.toString()}`);
    if (playerState.track !== track) return;
    playerState.instrumental = Boolean(data.instrumental);
    playerState.plainLyrics = data.plainLyrics || "";
    playerState.syncedLines = parseLrcLines(data.syncedLyrics);
    playerState.lyricsSource = data.found ? "lrclib" : "";
    if (data.error) playerState.lyricsError = data.error;
  } catch {
    if (playerState.track !== track) return;
    playerState.lyricsError = "Could not load lyrics right now.";
  } finally {
    if (playerState.track === track) {
      playerState.lyricsLoading = false;
      renderPlayerDock();
      updatePlayerProgress();
    }
  }
}

function applyOffsetChange(nextOffset) {
  const clamped = Math.max(-600, Math.min(1800, Math.round(nextOffset * 100) / 100));
  playerState.syncOffset = clamped;
  playerState.dirtyOffset =
    playerState.sourceMode === "preview" &&
    (playerState.savedOffset === null ? clamped !== 0 : Math.abs(clamped - playerState.savedOffset) >= 0.05);
  playerState.lastActiveIdx = -1;
  renderPlayerDock();
  updatePlayerProgress();
}

function updateCachedSongOffset(songId, offset) {
  if (!state.bandData) return;
  for (const s of state.bandData.songs || []) {
    if (s.id === songId) s.lyricsOffset = offset;
  }
  for (const r of state.bandData.rehearsals || []) {
    for (const s of r.songs || []) {
      if (s.id === songId) s.lyricsOffset = offset;
    }
  }
}

function renderPlayerDock() {
  const t = playerState.track;
  if (!t) {
    document.body.classList.remove("has-player");
    playerRoot.innerHTML = "";
    return;
  }
  document.body.classList.add("has-player");
  const links = getStreamingLinks(t);
  const canEditSong = Boolean(t.id && t.bandId && state.bandData?.band?.id === t.bandId);
  const hasSynced = playerState.syncedLines.length > 0;
  const isLocal = playerState.sourceMode === "local";

  let lyricsBodyHtml = "";
  if (playerState.lyricsLoading) {
    lyricsBodyHtml = `<div class="hint" style="padding:12px 0;text-align:center;">Loading lyrics...</div>`;
  } else if (playerState.instrumental) {
    lyricsBodyHtml = `<div class="hint" style="padding:12px 0;text-align:center;">This track is instrumental — no vocals/lyrics.</div>`;
  } else if (hasSynced) {
    const pos = playerState.currentTime + playerState.syncOffset;
    lyricsBodyHtml = playerState.syncedLines
      .map((ln, i) => {
        const isActive = i === playerState.lastActiveIdx;
        const isPast = playerState.lastActiveIdx >= 0 && i < playerState.lastActiveIdx;
        const tip = isLocal
          ? "Click to jump audio to this line"
          : "Click to sync highlight with what you hear";
        return `<p class="lyric-line lyric-line--synced ${isActive ? "active" : ""} ${isPast ? "past" : ""}" data-lyric-idx="${i}" data-lyric-time="${ln.time}" title="${tip}"><span class="lyric-ts">${esc(fmtSec(ln.time))}</span><span>${esc(ln.text)}</span></p>`;
      })
      .join("");
  } else if (playerState.plainLyrics) {
    lyricsBodyHtml = playerState.plainLyrics
      .split(/\r?\n/)
      .map((ln) =>
        ln.trim()
          ? `<p class="lyric-line"><span>${esc(ln)}</span></p>`
          : `<div style="height:8px;"></div>`
      )
      .join("");
  } else {
    lyricsBodyHtml = `
      <div style="text-align:center;padding:14px 8px;">
        <div class="hint">${esc(playerState.lyricsError || "No online lyrics found for this song yet.")}</div>
        ${
          canEditSong
            ? `<button class="btn btn--secondary btn--sm" id="player-add-lyrics-btn" type="button" style="margin-top:10px;">+ Add custom lyrics</button>`
            : ""
        }
      </div>
    `;
  }

  playerRoot.innerHTML = `
    <div class="player-dock" role="region" aria-label="Now playing and lyrics">
      <div class="player-shell">
        ${
          playerState.lyricsOpen
            ? `<div class="lyrics-drawer">
                <div class="lyrics-header">
                  <div class="row" style="gap:8px;">
                    <strong style="font-size:13px;color:var(--logo);">Lyrics</strong>
                    ${
                      isLocal
                        ? `<span class="badge badge--dark">Full audio · Auto-synced</span>`
                        : playerState.savedOffset !== null && !playerState.dirtyOffset
                        ? `<span class="badge badge--dark">Synced (${esc(fmtOffset(playerState.savedOffset))})</span>`
                        : playerState.lyricsSource === "band"
                        ? `<span class="badge badge--outline">Saved by band</span>`
                        : hasSynced
                        ? `<span class="badge badge--outline">Synced</span>`
                        : playerState.lyricsSource === "lrclib"
                        ? `<span class="badge">LRCLIB</span>`
                        : ""
                    }
                  </div>
                  <div class="row" style="gap:6px;">
                    <input type="file" id="player-local-file" accept="audio/*" class="sr-only" />
                    <button class="btn btn--secondary btn--sm" id="player-load-local" type="button" title="Load a full MP3/M4A/WAV file from your device for exact 0:00 auto-sync">
                      ${isLocal ? "Change audio" : "Load full audio"}
                    </button>
                    ${
                      canEditSong
                        ? `<button class="btn btn--secondary btn--sm" id="player-edit-lyrics" type="button">Edit lyrics</button>`
                        : ""
                    }
                    <button class="btn btn--ghost btn--sm" id="player-hide-lyrics" type="button">Hide ▾</button>
                  </div>
                </div>
                ${
                  hasSynced
                    ? `<div class="sync-toolbar">
                        <div class="row" style="gap:6px;">
                          <span class="sync-readout" id="sync-track-pos">Lyric ${esc(fmtSec(Math.max(0, playerState.currentTime + playerState.syncOffset)))}</span>
                          <span class="hint">·</span>
                          <span class="sync-readout">Offset ${esc(fmtOffset(playerState.syncOffset))}</span>
                          ${
                            !isLocal
                              ? `<span class="hint hide-mobile">${playerState.savedOffset === null && !playerState.dirtyOffset ? "Click the line you hear to lock preview sync" : ""}</span>`
                              : `<span class="hint hide-mobile">Click any line to seek song</span>`
                          }
                        </div>
                        <div class="row" style="gap:5px;">
                          <button class="sync-btn" type="button" data-nudge="-1">-1s</button>
                          <button class="sync-btn" type="button" data-nudge="-0.5">-0.5s</button>
                          <button class="sync-btn" type="button" data-nudge="0.5">+0.5s</button>
                          <button class="sync-btn" type="button" data-nudge="1">+1s</button>
                          ${
                            playerState.syncOffset !== 0 || playerState.savedOffset !== null
                              ? `<button class="sync-btn" type="button" id="player-reset-sync">Reset</button>`
                              : ""
                          }
                          ${
                            canEditSong && !isLocal && playerState.dirtyOffset
                              ? `<button class="sync-btn sync-btn--save" type="button" id="player-save-sync">Save sync</button>`
                              : ""
                          }
                        </div>
                      </div>`
                    : ""
                }
                <div class="lyrics-scroll" id="lyrics-scroll">
                  ${lyricsBodyHtml}
                </div>
              </div>`
            : ""
        }
        <div class="player-bar">
          <div class="player-track">
            ${t.artworkUrl ? `<img class="player-art" src="${esc(t.artworkUrl)}" alt="" />` : `<div class="player-art"></div>`}
            <div style="min-width:0;">
              <div style="font-weight:700;font-size:13.5px;color:var(--logo);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:220px;">${esc(t.title)}</div>
              <div class="hint" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:220px;">
                ${isLocal ? `Local: ${esc(playerState.localFileName)}` : esc(t.artist || "Unknown artist")}
              </div>
            </div>
          </div>

          <div class="player-controls">
            <button class="player-play-btn" id="player-toggle-play" type="button" aria-label="${playerState.playing ? "Pause" : "Play"}">
              ${playerState.playing ? "❚❚" : "▶"}
            </button>
            <input class="player-seek" id="player-seek" type="range" min="0" max="${playerState.duration || 30}" step="0.1" value="${playerState.currentTime}" aria-label="Seek audio" />
            <span class="player-time" id="player-time">${fmtSec(playerState.currentTime)} / ${fmtSec(playerState.duration || 30)}</span>
          </div>

          <div class="player-actions">
            <button class="btn ${playerState.lyricsOpen ? "btn--primary" : "btn--secondary"} btn--sm" id="player-toggle-lyrics" type="button">Lyrics</button>
            <a class="play-link-sm" href="${esc(links.spotify.url)}" target="_blank" rel="noopener noreferrer" title="Open on Spotify">${STREAM_ICONS.spotify}</a>
            <a class="play-link-sm" href="${esc(links.apple.url)}" target="_blank" rel="noopener noreferrer" title="Open on Apple Music">${STREAM_ICONS.apple}</a>
            <a class="play-link-sm" href="${esc(links.youtube.url)}" target="_blank" rel="noopener noreferrer" title="Open on YouTube Music">${STREAM_ICONS.youtube}</a>
            <button class="btn btn--ghost btn--sm" id="player-close" type="button" aria-label="Close player">✕</button>
          </div>
        </div>
      </div>
    </div>
  `;

  const scroller = playerRoot.querySelector("#lyrics-scroll");
  if (scroller) {
    scroller.addEventListener("wheel", () => { userScrolledUntil = Date.now() + 2500; }, { passive: true });
    scroller.addEventListener("touchmove", () => { userScrolledUntil = Date.now() + 2500; }, { passive: true });
  }

  playerRoot.querySelector("#player-toggle-play").onclick = () => {
    if (!activeAudio) {
      if (t.previewUrl) playTrackWithLyrics(t);
      return;
    }
    if (activeAudio.paused) {
      activeAudio.play().catch(() => toast("Could not resume audio.", true));
    } else {
      activeAudio.pause();
    }
  };
  playerRoot.querySelector("#player-seek").oninput = (e) => {
    if (!activeAudio) return;
    const val = Number(e.target.value);
    activeAudio.currentTime = val;
    playerState.currentTime = val;
    playerState.lastActiveIdx = -1;
    updatePlayerProgress();
  };
  playerRoot.querySelector("#player-toggle-lyrics").onclick = () => {
    playerState.lyricsOpen = !playerState.lyricsOpen;
    renderPlayerDock();
    updatePlayerProgress();
  };
  const hideBtn = playerRoot.querySelector("#player-hide-lyrics");
  if (hideBtn) {
    hideBtn.onclick = () => {
      playerState.lyricsOpen = false;
      renderPlayerDock();
    };
  }

  // Load full local audio file for automatic 0:00 exact sync
  const loadLocalBtn = playerRoot.querySelector("#player-load-local");
  const localInput = playerRoot.querySelector("#player-local-file");
  if (loadLocalBtn && localInput) {
    loadLocalBtn.onclick = () => localInput.click();
    localInput.onchange = () => {
      const file = localInput.files?.[0];
      if (!file) return;
      loadLocalAudioForTrack(t, file);
    };
  }

  // Nudge buttons
  playerRoot.querySelectorAll("[data-nudge]").forEach((btn) => {
    btn.onclick = () => {
      const delta = Number(btn.dataset.nudge);
      applyOffsetChange(playerState.syncOffset + delta);
    };
  });

  const resetBtn = playerRoot.querySelector("#player-reset-sync");
  if (resetBtn) {
    resetBtn.onclick = async () => {
      playerState.syncOffset = 0;
      playerState.lastActiveIdx = -1;
      if (canEditSong && !isLocal && playerState.savedOffset !== null) {
        try {
          await api(
            `/api/bands/${encodeURIComponent(t.bandId)}/songs/${encodeURIComponent(t.id)}/lyrics-sync`,
            { method: "PATCH", body: JSON.stringify({ lyricsOffset: null }) }
          );
          playerState.savedOffset = null;
          updateCachedSongOffset(t.id, null);
          toast("Sync reset.");
        } catch (err) {
          toast(err.message, true);
        }
      }
      playerState.dirtyOffset = false;
      renderPlayerDock();
      updatePlayerProgress();
    };
  }

  const saveSyncBtn = playerRoot.querySelector("#player-save-sync");
  if (saveSyncBtn) {
    saveSyncBtn.onclick = async () => {
      saveSyncBtn.disabled = true;
      try {
        const res = await api(
          `/api/bands/${encodeURIComponent(t.bandId)}/songs/${encodeURIComponent(t.id)}/lyrics-sync`,
          { method: "PATCH", body: JSON.stringify({ lyricsOffset: playerState.syncOffset }) }
        );
        playerState.savedOffset = res.song.lyricsOffset;
        playerState.dirtyOffset = false;
        updateCachedSongOffset(t.id, res.song.lyricsOffset);
        toast(`Saved sync (${fmtOffset(res.song.lyricsOffset)}) for the whole band.`);
        renderPlayerDock();
      } catch (err) {
        toast(err.message, true);
        saveSyncBtn.disabled = false;
      }
    };
  }

  playerRoot.querySelector("#player-close").onclick = closePlayer;

  const editLyricsFn = () => {
    const liveSong = state.bandData?.songs?.find((x) => x.id === t.id) || t;
    openSongModal(t.bandId, liveSong, "s-lyrics");
  };
  const elBtn = playerRoot.querySelector("#player-edit-lyrics");
  if (elBtn) elBtn.onclick = editLyricsFn;
  const alBtn = playerRoot.querySelector("#player-add-lyrics-btn");
  if (alBtn) alBtn.onclick = editLyricsFn;

  // Clicking a lyric line: SEEK when playing full local audio; ALIGN offset when playing 30s preview
  playerRoot.querySelectorAll("[data-lyric-time]").forEach((lineEl) => {
    lineEl.onclick = () => {
      const targetTime = Number(lineEl.dataset.lyricTime);
      userScrolledUntil = 0;
      if (isLocal && activeAudio) {
        const seekTo = Math.max(0, Math.min(playerState.duration || targetTime, targetTime - playerState.syncOffset));
        activeAudio.currentTime = seekTo;
        playerState.currentTime = seekTo;
        playerState.lastActiveIdx = -1;
        updatePlayerProgress();
        return;
      }
      applyOffsetChange(targetTime - playerState.currentTime);
      toast(`Aligned to ${fmtSec(targetTime)}${canEditSong ? " — click Save sync to remember." : "."}`);
    };
  });
}

function attachAudioEvents(audio) {
  audio.onloadedmetadata = () => {
    if (activeAudio === audio && Number.isFinite(audio.duration)) {
      playerState.duration = audio.duration;
      updatePlayerProgress();
    }
  };
  audio.ontimeupdate = () => {
    if (activeAudio !== audio) return;
    playerState.currentTime = audio.currentTime;
    updatePlayerProgress();
  };
  audio.onplay = () => {
    if (activeAudio !== audio) return;
    playerState.playing = true;
    const btn = document.getElementById("player-toggle-play");
    if (btn) btn.textContent = "❚❚";
    syncPreviewButtons();
    startSyncLoop();
  };
  audio.onpause = () => {
    if (activeAudio !== audio) return;
    playerState.playing = false;
    stopSyncLoop();
    const btn = document.getElementById("player-toggle-play");
    if (btn) btn.textContent = "▶";
    syncPreviewButtons();
  };
  audio.onended = () => {
    if (activeAudio !== audio) return;
    playerState.playing = false;
    stopSyncLoop();
    playerState.currentTime = 0;
    playerState.lastActiveIdx = -1;
    const btn = document.getElementById("player-toggle-play");
    if (btn) btn.textContent = "▶";
    updatePlayerProgress();
    syncPreviewButtons();
  };
  audio.onerror = () => {
    toast("Audio playback failed for this track.", true);
    playerState.playing = false;
    stopSyncLoop();
    syncPreviewButtons();
  };
}

function loadLocalAudioForTrack(track, file) {
  stopSyncLoop();
  if (activeAudio) activeAudio.pause();
  cleanupObjectUrl();
  activeObjectUrl = URL.createObjectURL(file);
  activePreviewUrl = "";

  const audio = new Audio(activeObjectUrl);
  activeAudio = audio;
  playerState.track = track;
  playerState.sourceMode = "local";
  playerState.localFileName = file.name;
  playerState.currentTime = 0;
  playerState.duration = 0;
  playerState.syncOffset = 0;
  playerState.dirtyOffset = false;
  playerState.lastActiveIdx = -1;
  playerState.lyricsOpen = true;
  attachAudioEvents(audio);

  if (playerState.lyricsSource === "" && !playerState.lyricsLoading) {
    loadLyricsForTrack(track);
  } else {
    renderPlayerDock();
  }
  syncPreviewButtons();
  audio.play().catch(() => {
    toast("Press Play to start your loaded audio file.");
  });
}

function playTrackWithLyrics(track) {
  const url = track?.previewUrl;
  if (!url) return;

  if (playerState.sourceMode === "preview" && activeAudio && activePreviewUrl === url) {
    if (activeAudio.paused) {
      activeAudio.play().catch(() => toast("Could not start preview.", true));
    } else {
      activeAudio.pause();
    }
    return;
  }

  stopSyncLoop();
  if (activeAudio) activeAudio.pause();
  cleanupObjectUrl();

  const audio = new Audio(url);
  activeAudio = audio;
  activePreviewUrl = url;
  playerState.track = track;
  playerState.sourceMode = "preview";
  playerState.localFileName = "";
  playerState.playing = true;
  playerState.currentTime = 0;
  playerState.duration = 30;
  playerState.lyricsOpen = true;
  attachAudioEvents(audio);

  loadLyricsForTrack(track);
  syncPreviewButtons();
  audio.play().catch(() => {
    toast("Could not start preview playback — press Play in the bottom player.", true);
    playerState.playing = false;
    const btn = document.getElementById("player-toggle-play");
    if (btn) btn.textContent = "▶";
    syncPreviewButtons();
  });
}

function toggleAudioPreview(url, _btn, track = null) {
  if (track) return playTrackWithLyrics(track);
  return playTrackWithLyrics({ title: "Song preview", artist: "", previewUrl: url });
}

function fmtDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const totalSec = Math.round(ms / 1000);
  const m = Math.floor(totalSec / 60);
  const s = String(totalSec % 60).padStart(2, "0");
  return `${m}:${s}`;
}

// --- HELPERS ---
function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function initials(name) {
  const parts = String(name || "?").trim().split(/\s+/);
  return ((parts[0]?.[0] || "") + (parts[1]?.[0] || parts[0]?.[1] || "")).toUpperCase() || "?";
}

function fmtDateTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(d);
}

function fmtTimeOnly(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(d);
}

function fmtShortDate(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" }).format(d);
}

function toLocalInputValue(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function soundwaveHtml() {
  const heights = [6, 10, 14, 18, 12, 22, 28, 18, 28, 22, 12, 18, 14, 10, 6];
  return `<div class="soundwave" aria-hidden="true">${heights
    .map((h) => `<span style="height:${h}px"></span>`)
    .join("")}</div>`;
}

function toast(message, isError = false) {
  const el = document.createElement("div");
  el.className = `toast${isError ? " toast--error" : ""}`;
  el.textContent = message;
  toastRoot.appendChild(el);
  setTimeout(() => el.remove(), 3400);
}

async function api(url, opts = {}) {
  const res = await fetch(url, {
    credentials: "same-origin",
    headers: {
      "Content-Type": "application/json",
      ...(opts.headers || {}),
    },
    ...opts,
  });
  let data = {};
  try {
    data = await res.json();
  } catch {
    data = {};
  }
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    err.fieldErrors = data.fieldErrors || null;
    throw err;
  }
  return data;
}

function navigate(path, replace = false) {
  if (replace) history.replaceState({}, "", path);
  else history.pushState({}, "", path);
  function bindInstallButton() {
  const btn = document.getElementById("install-app-btn");
  if (!btn || !deferredInstallPrompt) return;
  btn.onclick = async () => {
    try {
      deferredInstallPrompt.prompt();
      await deferredInstallPrompt.userChoice;
    } catch {}
    deferredInstallPrompt = null;
    renderTopbar(window.location.pathname);
  };
}

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  });
}

renderRoute();
}

function statusBadge(response) {
  if (response === "attending") {
    return `<span class="badge badge--dark"><span class="dot dot--attending"></span>Attending</span>`;
  }
  if (response === "unavailable") {
    return `<span class="badge badge--outline"><span class="dot dot--unavailable"></span>Unavailable</span>`;
  }
  return `<span class="badge badge--dashed"><span class="dot dot--pending"></span>Pending</span>`;
}

function isAdmin(role) {
  return role === "owner" || role === "admin";
}

// --- STREAMING LINKS & SONG DETAILS ---
const STREAM_ICONS = {
  spotify: `<img class="stream-icon" src="/assets/spotify.svg" alt="Spotify" />`,
  apple: `<img class="stream-icon" src="/assets/apple-music.svg" alt="Apple Music" />`,
  youtube: `<img class="stream-icon" src="/assets/yt-music.svg" alt="YouTube Music" />`,
};

function getStreamingQuery(song) {
  const title = String(song?.title || "").trim();
  const rawArtist = String(song?.artist || "").replace(/^cover\s*[—–-]\s*/i, "").trim();
  return [title, rawArtist].filter(Boolean).join(" ");
}

function getStreamingLinks(song) {
  const q = encodeURIComponent(getStreamingQuery(song));
  const ref = String(song?.referenceUrl || "").trim();
  let refHost = "";
  try {
    if (ref) refHost = new URL(ref).hostname.toLowerCase();
  } catch {
    refHost = "";
  }
  const isSpotifyRef = refHost.includes("spotify.com");
  const isAppleRef = refHost.includes("music.apple.com");
  const isYtMusicRef = refHost.includes("music.youtube.com");

  const savedSpotify = String(song?.spotifyUrl || "").trim();
  const savedApple = String(song?.appleMusicUrl || "").trim();
  const savedYt = String(song?.youtubeMusicUrl || "").trim();

  const spotifyUrl = savedSpotify || (isSpotifyRef ? ref : `https://open.spotify.com/search/${q}`);
  const appleUrl = savedApple || (isAppleRef ? ref : `https://music.apple.com/search?term=${q}`);
  const ytUrl = savedYt || (isYtMusicRef ? ref : `https://music.youtube.com/search?q=${q}`);

  return {
    spotify: {
      url: spotifyUrl,
      direct: Boolean(savedSpotify || isSpotifyRef) && !spotifyUrl.includes("/search/"),
      label: "Spotify",
    },
    apple: {
      url: appleUrl,
      direct: Boolean(savedApple || isAppleRef) && !appleUrl.includes("/search?"),
      label: "Apple Music",
    },
    youtube: {
      url: ytUrl,
      direct: Boolean(savedYt || isYtMusicRef) && !ytUrl.includes("/search?"),
      label: "YT Music",
    },
    customRef: ref && !isSpotifyRef && !isAppleRef && !isYtMusicRef ? ref : "",
  };
}

function renderInlinePlayLinks(song) {
  const links = getStreamingLinks(song);
  const isPlaying = activePreviewUrl && activePreviewUrl === song.previewUrl;
  return `
    <div class="play-links-row">
      ${
        song.previewUrl
          ? `<button class="preview-btn ${isPlaying ? "playing" : ""}" type="button" data-preview-url="${esc(song.previewUrl)}">${isPlaying ? "■ Stop" : "▶ Preview"}</button>`
          : ""
      }
      <a class="play-link-sm" href="${esc(links.spotify.url)}" target="_blank" rel="noopener noreferrer" title="${links.spotify.direct ? "Open direct Spotify track" : "Search & play on Spotify"}">
        ${STREAM_ICONS.spotify}<span>Spotify${links.spotify.direct ? " ↗" : ""}</span>
      </a>
      <a class="play-link-sm" href="${esc(links.apple.url)}" target="_blank" rel="noopener noreferrer" title="${links.apple.direct ? "Open direct Apple Music track" : "Search & play on Apple Music"}">
        ${STREAM_ICONS.apple}<span>Apple Music${links.apple.direct ? " ↗" : ""}</span>
      </a>
      <a class="play-link-sm" href="${esc(links.youtube.url)}" target="_blank" rel="noopener noreferrer" title="${links.youtube.direct ? "Open direct YouTube Music track" : "Search & play on YouTube Music"}">
        ${STREAM_ICONS.youtube}<span>YT Music${links.youtube.direct ? " ↗" : ""}</span>
      </a>
      ${
        links.customRef
          ? `<a class="play-link-sm" href="${esc(links.customRef)}" target="_blank" rel="noopener noreferrer">Ref ↗</a>`
          : ""
      }
    </div>
  `;
}

function bindPreviewButtons(container, trackLookup = null) {
  container.querySelectorAll("[data-preview-url]").forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      const url = btn.dataset.previewUrl;
      const track = trackLookup ? trackLookup(btn) : null;
      if (track) playTrackWithLyrics(track);
      else toggleAudioPreview(url, btn);
    };
  });
}

function findTrackByPreviewUrl(url) {
  if (state.bandData) {
    const lib = (state.bandData.songs || []).find((s) => s.previewUrl === url);
    if (lib) return lib;
    const rehSong = (state.bandData.rehearsals || [])
      .flatMap((r) => r.songs || [])
      .find((s) => s.previewUrl === url);
    if (rehSong) return rehSong;
  }
  const online = (state.onlineResults || []).find((t) => t.previewUrl === url);
  if (online) return online;
  return null;
}

function openSongDetailsModal(song, bandId, admin, rehearsalContext = null) {
  const links = getStreamingLinks(song);
  const isPlaying = activePreviewUrl && activePreviewUrl === song.previewUrl && playerState.playing;
  openModal(
    song.title,
    `
      <div class="stack">
        <div class="row" style="gap:14px;align-items:center;margin-top:-6px;">
          ${song.artworkUrl ? `<img class="album-art album-art--lg" decoding="async" src="${esc(song.artworkUrl)}" alt="" loading="lazy" />` : ""}
          <div style="min-width:0;">
            ${song.artist ? `<div style="font-size:15px;font-weight:600;color:var(--text);">${esc(song.artist)}</div>` : ""}
            ${song.album ? `<div class="hint" style="margin-top:2px;">Album: ${esc(song.album)}</div>` : ""}
            <div class="row" style="gap:6px;margin-top:8px;">
              ${
                song.previewUrl
                  ? `<button class="preview-btn ${isPlaying ? "playing" : ""}" type="button" data-preview-url="${esc(song.previewUrl)}" data-preview-label="long">${isPlaying ? "■ Stop" : "▶ Preview 30s"}</button>`
                  : ""
              }
              <button class="btn btn--secondary btn--sm" style="height:26px;padding:0 10px;font-size:12px;" id="sd-lyrics-btn" type="button">View lyrics</button>
            </div>
          </div>
        </div>

        <div class="detail-grid">
          <div class="detail-box">
            <div class="detail-box-label">Key</div>
            <div class="detail-box-value">${esc(song.key || "—")}</div>
          </div>
          <div class="detail-box">
            <div class="detail-box-label">Tempo (BPM)</div>
            <div class="detail-box-value">${song.bpm ? `${esc(song.bpm)} BPM` : "—"}</div>
          </div>
          <div class="detail-box">
            <div class="detail-box-label">Genre</div>
            <div class="detail-box-value">${esc(song.genre || "—")}</div>
          </div>
          <div class="detail-box">
            <div class="detail-box-label">Difficulty</div>
            <div class="detail-box-value">${esc(song.difficulty || "—")}</div>
          </div>
        </div>

        ${
          song.notes
            ? `<div>
                <div class="detail-box-label" style="margin-bottom:5px;">Arrangement notes</div>
                <div class="card card--muted" style="padding:12px 14px;font-size:13.5px;">${esc(song.notes)}</div>
              </div>`
            : ""
        }

        <div>
          <div class="detail-box-label" style="margin-bottom:8px;">Open &amp; listen on</div>
          <div class="play-grid">
            <a class="play-link" href="${esc(links.spotify.url)}" target="_blank" rel="noopener noreferrer">
              ${STREAM_ICONS.spotify}<span>Spotify${links.spotify.direct ? " ↗" : ""}</span>
            </a>
            <a class="play-link" href="${esc(links.apple.url)}" target="_blank" rel="noopener noreferrer">
              ${STREAM_ICONS.apple}<span>Apple Music${links.apple.direct ? " ↗" : ""}</span>
            </a>
            <a class="play-link" href="${esc(links.youtube.url)}" target="_blank" rel="noopener noreferrer">
              ${STREAM_ICONS.youtube}<span>YT Music${links.youtube.direct ? " ↗" : ""}</span>
            </a>
          </div>
          <div class="hint" style="margin-top:6px;">
            ${
              links.apple.direct || links.spotify.direct || links.youtube.direct
                ? "Direct track links open the exact song; other services open an exact song search. Paste custom track URLs in Edit."
                : `Opens search for "${esc(getStreamingQuery(song))}" — paste exact track URLs in Edit.`
            }
          </div>
        </div>

        ${
          song.referenceUrl
            ? `<div class="list-row list-row--muted" style="padding:10px 12px;">
                <div style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:300px;">
                  <div class="detail-box-label">Reference link</div>
                  <a href="${esc(song.referenceUrl)}" target="_blank" rel="noopener noreferrer" style="font-size:12.5px;font-weight:500;">${esc(song.referenceUrl)} ↗</a>
                </div>
                <button class="btn btn--secondary btn--sm" id="sd-copy-url" type="button">Copy link</button>
              </div>`
            : ""
        }

        <div class="row-between" style="padding-top:8px;border-top:1px solid var(--border);">
          <div class="row" style="gap:8px;">
            <button class="btn btn--secondary btn--sm" id="sd-edit-btn" type="button">Edit details &amp; links</button>
            ${
              rehearsalContext && admin
                ? `<button class="btn btn--danger btn--sm" id="sd-unlink-btn" type="button">Remove from rehearsal</button>`
                : ""
            }
          </div>
          <button class="btn btn--primary btn--sm" id="sd-done-btn" type="button">Done</button>
        </div>
      </div>
    `,
    (body, close) => {
      bindPreviewButtons(body, () => song);
      body.querySelector("#sd-lyrics-btn").onclick = () => {
        close();
        playerState.track = song;
        playerState.lyricsOpen = true;
        loadLyricsForTrack(song);
      };
      body.querySelector("#sd-done-btn").onclick = close;
      body.querySelector("#sd-edit-btn").onclick = () => {
        close();
        openSongModal(bandId, song);
      };
      const unlinkBtn = body.querySelector("#sd-unlink-btn");
      if (unlinkBtn && rehearsalContext) {
        unlinkBtn.onclick = async () => {
          try {
            await api(
              `/api/bands/${encodeURIComponent(bandId)}/rehearsals/${encodeURIComponent(rehearsalContext.id)}/songs/${encodeURIComponent(song.id)}`,
              { method: "DELETE" }
            );
            close();
            toast(`Removed "${song.title}" from ${rehearsalContext.title}.`);
            renderBandWorkspace(bandId, true);
          } catch (err) {
            toast(err.message, true);
          }
        };
      }
      const copyBtn = body.querySelector("#sd-copy-url");
      if (copyBtn) {
        copyBtn.onclick = async () => {
          try {
            await navigator.clipboard.writeText(song.referenceUrl);
            toast("Song link copied.");
          } catch {
            prompt("Copy this song link:", song.referenceUrl);
          }
        };
      }
    }
  );
}

function openModal(title, bodyHtml, onMount) {
  modalRoot.innerHTML = `
    <div class="modal-backdrop" id="modal-backdrop">
      <div class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
        <div class="modal-header">
          <h2 class="modal-title" id="modal-title">${esc(title)}</h2>
          <button class="btn btn--ghost btn--sm" id="modal-close" type="button" aria-label="Close">✕</button>
        </div>
        <div id="modal-body">${bodyHtml}</div>
      </div>
    </div>
  `;
  const close = () => {
    modalRoot.innerHTML = "";
    document.removeEventListener("keydown", escHandler);
  };
  const escHandler = (e) => {
    if (e.key === "Escape") close();
  };
  document.addEventListener("keydown", escHandler);
  modalRoot.querySelector("#modal-close").onclick = close;
  modalRoot.querySelector("#modal-backdrop").onclick = (e) => {
    if (e.target.id === "modal-backdrop") close();
  };
  if (onMount) onMount(modalRoot.querySelector("#modal-body"), close);
}

// Intercept internal links
document.addEventListener("click", (e) => {
  const link = e.target.closest("a[data-nav]");
  if (!link) return;
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  e.preventDefault();
  navigate(link.getAttribute("href"));
});

window.addEventListener("popstate", () => renderRoute());

// --- TOPBAR & MOBILE NAV ---
const mobileNavEl = document.getElementById("mobile-nav");
let deferredInstallPrompt = null;

window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
  renderTopbar(window.location.pathname);
});

window.addEventListener("appinstalled", () => {
  deferredInstallPrompt = null;
  renderTopbar(window.location.pathname);
  toast("MusicSpace installed!");
});

function renderMobileNav(pathname) {
  if (!mobileNavEl) return;
  if (!state.user) {
    mobileNavEl.innerHTML = "";
    document.body.classList.remove("has-mobile-nav");
    return;
  }
  document.body.classList.add("has-mobile-nav");
  const onDash = pathname === "/dashboard" || pathname === "/" || pathname.startsWith("/bands/");
  const onDiscover = pathname === "/discover";
  const onMessages = pathname === "/messages";
  const onProfile = pathname === "/profile";
  const msgTotal = (state.dmUnread || 0) + (state.pendingRequests || 0);

  mobileNavEl.innerHTML = `
    <a class="mobile-nav-item ${onDash ? "active" : ""}" href="/dashboard" data-nav>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg>
      <span>Dashboard</span>
    </a>
    <a class="mobile-nav-item ${onDiscover ? "active" : ""}" href="/discover" data-nav>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>
      <span>Discover</span>
    </a>
    <a class="mobile-nav-item ${onMessages ? "active" : ""}" href="/messages" data-nav id="mobile-msg-link">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
      <span>Messages</span>
      ${msgTotal > 0 ? `<span class="mobile-nav-badge" id="mobile-msg-badge">${msgTotal > 99 ? "99+" : msgTotal}</span>` : ""}
    </a>
    <a class="mobile-nav-item ${onProfile ? "active" : ""}" href="/profile" data-nav>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="4"/><path d="M20 21a8 8 0 0 0-16 0"/></svg>
      <span>Profile</span>
    </a>
  `;
}

function renderTopbar(pathname) {
  renderMobileNav(pathname);
  const installBtnHtml = deferredInstallPrompt
    ? `<button class="btn btn--secondary btn--sm install-btn" id="install-app-btn" type="button" title="Install MusicSpace as an app">Install</button>`
    : "";

  if (!state.user) {
    topbarEl.innerHTML = `
      <div class="topbar-inner">
        <a class="topbar-brand topbar-brand--guest" href="/" data-nav>
          <img class="topbar-icon" src="/assets/icon-dark.png" alt="" />
          <img class="logo-wordmark-img logo-wordmark-img--nav" src="/assets/logo-wordmark.png" alt="MusicSpace" />
        </a>
        <nav class="nav-links" aria-label="Primary">
          ${installBtnHtml}
          <a class="nav-link ${pathname === "/login" ? "active" : ""}" href="/login" data-nav>Sign in</a>
          <a class="btn btn--primary btn--sm" href="/register" data-nav>Get started</a>
        </nav>
      </div>
    `;
    bindInstallButton();
    return;
  }

  const onDash = pathname === "/dashboard" || pathname === "/";
  const onDiscover = pathname === "/discover";
  const onMessages = pathname === "/messages";
  const onProfile = pathname === "/profile";
  const msgTotal = (state.dmUnread || 0) + (state.pendingRequests || 0);
  const badgeHtml =
    state.unreadCount > 0
      ? `<span class="notif-count" id="notif-badge">${state.unreadCount > 99 ? "99+" : state.unreadCount}</span>`
      : "";

  topbarEl.innerHTML = `
    <div class="topbar-inner">
      <a class="topbar-brand" href="/dashboard" data-nav>
        <img class="topbar-icon" src="/assets/icon-dark.png" alt="" />
        <img class="logo-wordmark-img logo-wordmark-img--nav" src="/assets/logo-wordmark.png" alt="MusicSpace" />
      </a>
      <nav class="nav-links" aria-label="Primary">
        <a class="nav-link nav-link--desktop ${onDash ? "active" : ""}" href="/dashboard" data-nav>Dashboard</a>
        <a class="nav-link nav-link--desktop ${onDiscover ? "active" : ""}" href="/discover" data-nav>Discover</a>
        <a class="nav-link nav-link--desktop ${onMessages ? "active" : ""}" href="/messages" data-nav id="nav-messages-link">Messages${msgTotal > 0 ? `<span class="nav-badge" id="nav-msg-badge">${msgTotal > 99 ? "99+" : msgTotal}</span>` : ""}</a>
        <a class="nav-link nav-link--desktop ${onProfile ? "active" : ""}" href="/profile" data-nav>Profile</a>
        ${installBtnHtml}
        <div class="notif-wrap" id="notif-wrap">
          <button class="notif-btn" id="notif-toggle-btn" type="button" aria-label="Notifications" title="Notifications">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/>
              <path d="M13.73 21a2 2 0 0 1-3.46 0"/>
            </svg>
            ${badgeHtml}
          </button>
          ${state.notifOpen ? renderNotifPanelHtml() : ""}
        </div>
        <button class="btn btn--secondary btn--sm" id="logout-btn" type="button">Sign out</button>
      </nav>
    </div>
  `;
  bindInstallButton();

  const notifBtn = document.getElementById("notif-toggle-btn");
  if (notifBtn) {
    notifBtn.onclick = async (e) => {
      e.stopPropagation();
      state.notifOpen = !state.notifOpen;
      if (state.notifOpen) {
        await refreshNotifications(false);
      }
      renderTopbar(window.location.pathname);
    };
  }

  const markAllBtn = document.getElementById("notif-mark-all");
  if (markAllBtn) {
    markAllBtn.onclick = async (e) => {
      e.stopPropagation();
      try {
        await api("/api/notifications/read-all", { method: "POST" });
        state.notifications = state.notifications.map((n) => ({ ...n, readAt: n.readAt || new Date().toISOString() }));
        state.unreadCount = 0;
        state.bandUnread = {};
        state.dmUnread = 0;
        if (state.bandData) state.bandData.unreadChatCount = 0;
        renderTopbar(window.location.pathname);
        if (state.bandData && window.location.pathname.startsWith("/bands/")) {
          updateChatTabBadge();
        }
        toast("All notifications marked read.");
      } catch (err) {
        toast(err.message, true);
      }
    };
  }

  const soundToggle = document.getElementById("notif-sound-toggle");
  if (soundToggle) {
    soundToggle.onclick = (e) => {
      e.stopPropagation();
      state.soundEnabled = !state.soundEnabled;
      try { localStorage.setItem("ms_sound_enabled", state.soundEnabled ? "1" : "0"); } catch {}
      if (state.soundEnabled) playNotificationSound(true);
      renderTopbar(window.location.pathname);
    };
  }

  const testSoundBtn = document.getElementById("notif-sound-test");
  if (testSoundBtn) {
    testSoundBtn.onclick = (e) => {
      e.stopPropagation();
      playNotificationSound(true);
      toast("Notification sound played.");
    };
  }

  topbarEl.querySelectorAll("[data-notif-id]").forEach((btn) => {
    btn.onclick = async (e) => {
      e.stopPropagation();
      const id = btn.dataset.notifId;
      const link = btn.dataset.notifLink || "/dashboard";
      state.notifOpen = false;
      try {
        await api(`/api/notifications/${encodeURIComponent(id)}/read`, { method: "POST" });
        await refreshNotifications(false);
      } catch {}
      navigate(link);
    };
  });

  const logoutBtn = document.getElementById("logout-btn");
  if (logoutBtn) {
    logoutBtn.onclick = async () => {
      stopLivePolling();
      try {
        await api("/api/auth/logout", { method: "POST" });
        state.user = null;
        state.bandData = null;
        state.notifications = [];
        state.unreadCount = 0;
        state.bandUnread = {};
        state.notifOpen = false;
        toast("Signed out.");
        navigate("/");
      } catch (err) {
        toast(err.message, true);
      }
    };
  }
}

function fmtRelativeTime(iso) {
  if (!iso) return "";
  const diff = Math.max(0, Date.now() - new Date(iso).getTime());
  const min = Math.floor(diff / 60000);
  if (min < 1) return "just now";
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  return fmtShortDate(iso);
}

function renderNotifPanelHtml() {
  return `
    <div class="notif-panel" role="dialog" aria-label="Notifications">
      <div class="notif-panel-header">
        <strong style="font-size:13.5px;color:var(--logo);">Notifications${state.unreadCount ? ` (${state.unreadCount})` : ""}</strong>
        ${state.unreadCount ? `<button class="btn btn--ghost btn--sm" id="notif-mark-all" type="button">Mark all read</button>` : ""}
      </div>
      <div class="notif-sound-bar">
        <span>${state.soundEnabled ? "Notification sound: ON" : "Notification sound: OFF"}</span>
        <div class="row" style="gap:6px;">
          <button class="btn btn--secondary btn--sm" id="notif-sound-test" type="button" style="height:24px;padding:0 8px;font-size:11.5px;">Test</button>
          <button class="btn ${state.soundEnabled ? "btn--primary" : "btn--secondary"} btn--sm" id="notif-sound-toggle" type="button" style="height:24px;padding:0 8px;font-size:11.5px;">
            ${state.soundEnabled ? "Mute" : "Unmute"}
          </button>
        </div>
      </div>
      <div class="notif-list">
        ${
          state.notifications.length === 0
            ? `<div class="hint" style="padding:22px 16px;text-align:center;">You're all caught up — no notifications yet.</div>`
            : state.notifications
                .map(
                  (n) => `
                <button class="notif-item ${n.readAt ? "" : "unread"}" type="button" data-notif-id="${esc(n.id)}" data-notif-link="${esc(n.link || "/dashboard")}">
                  <span class="notif-dot ${n.readAt ? "notif-dot--read" : ""}" aria-hidden="true"></span>
                  <div style="min-width:0;flex:1;">
                    <div style="font-size:12.5px;font-weight:${n.readAt ? "500" : "700"};color:var(--logo);">${esc(n.title)}</div>
                    ${n.body ? `<div class="hint" style="margin-top:2px;color:var(--text-secondary);white-space:normal;">${esc(n.body)}</div>` : ""}
                    <div class="hint" style="margin-top:3px;font-size:11px;">${esc(fmtRelativeTime(n.createdAt))}</div>
                  </div>
                </button>
              `
                )
                .join("")
        }
      </div>
    </div>
  `;
}

document.addEventListener("click", (e) => {
  if (!state.notifOpen) return;
  if (!e.target.closest("#notif-wrap")) {
    state.notifOpen = false;
    renderTopbar(window.location.pathname);
  }
});

async function refreshNotifications(updateDom = true) {
  if (!state.user) return;
  try {
    const data = await api("/api/notifications");
    const incomingList = data.notifications || [];

    // Detect brand-new unread notifications after initial load → chime + toast!
    if (!state.notifInitialized) {
      state.seenNotifIds = new Set(incomingList.map((n) => n.id));
      state.notifInitialized = true;
    } else {
      const freshUnread = incomingList.filter(
        (n) => !n.readAt && !state.seenNotifIds.has(n.id)
      );
      for (const n of incomingList) state.seenNotifIds.add(n.id);
      if (freshUnread.length > 0) {
        playNotificationSound(false);
        const top = freshUnread[0];
        toast(top.title + (top.body ? ` — ${top.body.slice(0, 60)}` : ""));
      }
    }

    state.notifications = incomingList;
    state.unreadCount = data.unreadCount || 0;
    state.bandUnread = data.bandUnread || {};
    state.dmUnread = data.dmUnread || 0;
    state.pendingRequests = data.pendingRequests || 0;
    if (state.bandData?.band?.id) {
      state.bandData.unreadChatCount = state.bandUnread[state.bandData.band.id] || 0;
    }
    if (updateDom) {
      const btn = document.getElementById("notif-toggle-btn");
      if (btn) {
        let badge = document.getElementById("notif-badge");
        if (state.unreadCount > 0) {
          if (!badge) {
            badge = document.createElement("span");
            badge.className = "notif-count";
            badge.id = "notif-badge";
            btn.appendChild(badge);
          }
          badge.textContent = state.unreadCount > 99 ? "99+" : String(state.unreadCount);
        } else if (badge) {
          badge.remove();
        }
      }
      const msgLink = document.getElementById("nav-messages-link");
      if (msgLink) {
        const msgTotal = state.dmUnread + state.pendingRequests;
        let mb = document.getElementById("nav-msg-badge");
        if (msgTotal > 0) {
          if (!mb) {
            mb = document.createElement("span");
            mb.className = "nav-badge";
            mb.id = "nav-msg-badge";
            msgLink.appendChild(mb);
          }
          mb.textContent = msgTotal > 99 ? "99+" : String(msgTotal);
        } else if (mb) {
          mb.remove();
        }
      }
      const mobMsg = document.getElementById("mobile-msg-link");
      if (mobMsg) {
        const msgTotal = state.dmUnread + state.pendingRequests;
        let mmb = document.getElementById("mobile-msg-badge");
        if (msgTotal > 0) {
          if (!mmb) {
            mmb = document.createElement("span");
            mmb.className = "mobile-nav-badge";
            mmb.id = "mobile-msg-badge";
            mobMsg.appendChild(mmb);
          }
          mmb.textContent = msgTotal > 99 ? "99+" : String(msgTotal);
        } else if (mmb) {
          mmb.remove();
        }
      }
      updateChatTabBadge();
    }
  } catch {}
}

function updateChatTabBadge() {
  const tabBtn = document.querySelector('[data-tab="chat"]');
  if (!tabBtn || !state.bandData?.band?.id) return;
  const count = state.bandUnread[state.bandData.band.id] || 0;
  let badge = tabBtn.querySelector(".tab-badge");
  if (count > 0 && state.activeTab !== "chat") {
    if (!badge) {
      badge = document.createElement("span");
      badge.className = "tab-badge";
      tabBtn.appendChild(badge);
    }
    badge.textContent = count > 99 ? "99+" : String(count);
  } else if (badge) {
    badge.remove();
  }
}

function startLivePolling() {
  if (state.pollTimer) return;
  let pollInFlight = false;
  state.pollTimer = setInterval(async () => {
    if (!state.user || document.visibilityState === "hidden" || pollInFlight) return;
    pollInFlight = true;
    try {
      await refreshNotifications(true);
      // Live-refresh messages if user is actively viewing a band's Chat tab
      if (
        state.bandData?.band?.id &&
        state.activeTab === "chat" &&
        window.location.pathname.startsWith("/bands/")
      ) {
        try {
          const bandId = state.bandData.band.id;
          const hasUnread = Number(state.bandUnread?.[bandId] || 0) > 0;
          const data = await api(
            `/api/bands/${encodeURIComponent(bandId)}/messages${hasUnread ? "?markRead=1" : ""}`
          );
          const next = data.messages || [];
          if (next.length !== state.chatMessages.length) {
            state.chatMessages = next;
            const stream = document.getElementById("chat-stream");
            if (stream) {
              stream.innerHTML = renderChatMessagesHtml(next);
              stream.scrollTop = stream.scrollHeight;
            }
          }
        } catch {}
      }
      // Live-refresh active DM conversation if viewing /messages
      if (
        window.location.pathname === "/messages" &&
        state.messagesTab === "conversations" &&
        state.activeDmPeerId &&
        state.dmChatOpen
      ) {
        try {
          const hasUnread = Number(state.dmUnread || 0) > 0;
          const data = await api(
            `/api/direct-messages/${encodeURIComponent(state.activeDmPeerId)}${hasUnread ? "?markRead=1" : ""}`
          );
          const next = data.messages || [];
          if (next.length !== state.activeDmMessages.length) {
            state.activeDmMessages = next;
            const stream = document.getElementById("dm-stream");
            if (stream) {
              stream.innerHTML = renderDirectMessagesHtml(next);
              stream.scrollTop = stream.scrollHeight;
            }
          }
        } catch {}
      }
    } finally {
      pollInFlight = false;
    }
  }, 8000);
}

function stopLivePolling() {
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
}

// --- ROUTER ---
async function renderRoute() {
  const pathname = window.location.pathname;
  const searchParams = new URLSearchParams(window.location.search);
  if (!state.loaded) {
    try {
      const data = await api("/api/auth/me");
      state.user = data.user;
    } catch {
      state.user = null;
    }
    state.loaded = true;
  }

  if (state.user) {
    startLivePolling();
    refreshNotifications(true);
  } else {
    stopLivePolling();
  }

  renderTopbar(pathname);

  if (pathname === "/") {
    if (state.user) return navigate("/dashboard", true);
    return renderLanding();
  }
  if (pathname === "/login") {
    if (state.user) return navigate(state.pendingInvite ? `/invite/${state.pendingInvite}` : "/dashboard", true);
    return renderAuth("login");
  }
  if (pathname === "/register") {
    if (state.user) return navigate(state.pendingInvite ? `/invite/${state.pendingInvite}` : "/dashboard", true);
    return renderAuth("register");
  }

  const inviteMatch = pathname.match(/^\/invite\/([^/]+)$/);
  if (inviteMatch) {
    return renderInvite(decodeURIComponent(inviteMatch[1]));
  }

  // Protected routes
  if (!state.user) {
    return navigate("/login", true);
  }

  if (pathname !== "/messages") {
    document.body.classList.remove("dm-fullscreen");
  }

  if (pathname === "/dashboard") return renderDashboard();
  if (pathname === "/discover") return renderDiscover(searchParams.get("profile"));
  if (pathname === "/messages") return renderMessages(searchParams.get("tab"), searchParams.get("user"));
  if (pathname === "/profile") return renderProfile();

  const bandMatch = pathname.match(/^\/bands\/([^/]+)$/);
  if (bandMatch) {
    const requestedTab = searchParams.get("tab");
    return renderBandWorkspace(decodeURIComponent(bandMatch[1]), true, requestedTab);
  }

  // Fallback
  navigate(state.user ? "/dashboard" : "/", true);
}

// --- LANDING ---
function renderLanding() {
  appEl.innerHTML = `
    <div class="container">
      <section class="hero">
        <img class="logo-wordmark-img logo-wordmark-img--hero" src="/assets/logo-wordmark.png" alt="MusicSpace" />
        <div style="margin-top:16px;">${soundwaveHtml()}</div>
        <p class="hero-tagline">
          A calm, focused workspace for musicians and bands. Organise members, shared song charts,
          rehearsal schedules, and attendance in one place.
        </p>
        <div class="hero-actions">
          <a class="btn btn--primary btn--lg" href="/register" data-nav>Create free account</a>
          <a class="btn btn--secondary btn--lg" href="/login" data-nav>Sign in</a>
        </div>
      </section>

      <section class="grid-4" aria-label="Core capabilities">
        <div class="card">
          <div class="section-heading">01 · Profiles</div>
          <h3 style="margin:0 0 6px;font-size:15px;">Musician identity</h3>
          <p class="page-subtitle">List your instruments, genres, experience level, and bio so bandmates know your setup.</p>
        </div>
        <div class="card">
          <div class="section-heading">02 · Bands</div>
          <h3 style="margin:0 0 6px;font-size:15px;">Private workspaces</h3>
          <p class="page-subtitle">Create bands, share expiring invite links, and manage multiple projects with clear roles.</p>
        </div>
        <div class="card">
          <div class="section-heading">03 · Songs</div>
          <h3 style="margin:0 0 6px;font-size:15px;">Shared song library</h3>
          <p class="page-subtitle">Track keys, BPM, difficulty, arrangement notes, and external reference links — searchable anytime.</p>
        </div>
        <div class="card">
          <div class="section-heading">04 · Rehearsals</div>
          <h3 style="margin:0 0 6px;font-size:15px;">Scheduling &amp; RSVPs</h3>
          <p class="page-subtitle">Schedule sessions, link songs, and collect Attending or Unavailable responses with live totals.</p>
        </div>
      </section>
    </div>
  `;
}

// --- AUTH ---
function renderAuth(mode) {
  const isReg = mode === "register";
  appEl.innerHTML = `
    <div class="container">
      <div class="auth-wrap">
        <div class="auth-card">
          <div style="text-align:center;margin-bottom:22px;">
            <img class="logo-wordmark-img logo-wordmark-img--auth" src="/assets/logo-wordmark.png" alt="MusicSpace" />
            <p class="page-subtitle" style="margin-top:8px;">
              ${isReg ? "Create your musician account" : "Welcome back to your workspace"}
            </p>
          </div>
          <div id="auth-error"></div>
          <form id="auth-form" class="stack" novalidate>
            ${
              isReg
                ? `<div class="field">
                    <label class="label" for="auth-name">Display name</label>
                    <input class="input" id="auth-name" name="displayName" placeholder="e.g. Priya Menon" autocomplete="name" required />
                    <div class="field-error" data-err="displayName"></div>
                  </div>`
                : ""
            }
            <div class="field">
              <label class="label" for="auth-email">Email</label>
              <input class="input" id="auth-email" name="email" type="email" placeholder="you@example.com" autocomplete="email" required />
              <div class="field-error" data-err="email"></div>
            </div>
            <div class="field">
              <label class="label" for="auth-password">Password</label>
              <input class="input" id="auth-password" name="password" type="password" placeholder="${isReg ? "At least 8 characters" : "Your password"}" autocomplete="${isReg ? "new-password" : "current-password"}" required />
              <div class="field-error" data-err="password"></div>
            </div>
            <button class="btn btn--primary btn--lg" type="submit" id="auth-submit" style="width:100%;margin-top:4px;">
              ${isReg ? "Create account" : "Sign in"}
            </button>
          </form>

          <p class="page-subtitle" style="text-align:center;margin-top:18px;">
            ${
              isReg
                ? `Already have an account? <a href="/login" data-nav><strong>Sign in</strong></a>`
                : `New to MusicSpace? <a href="/register" data-nav><strong>Create an account</strong></a>`
            }
          </p>
        </div>
      </div>
    </div>
  `;

  const form = document.getElementById("auth-form");
  form.onsubmit = async (e) => {
    e.preventDefault();
    const errBox = document.getElementById("auth-error");
    errBox.innerHTML = "";
    form.querySelectorAll("[data-err]").forEach((el) => (el.textContent = ""));
    form.querySelectorAll(".input").forEach((el) => el.classList.remove("input--invalid"));

    const payload = {
      email: form.email.value.trim(),
      password: form.password.value,
      ...(isReg ? { displayName: form.displayName.value.trim() } : {}),
    };

    const btn = document.getElementById("auth-submit");
    btn.disabled = true;
    try {
      const data = await api(isReg ? "/api/auth/register" : "/api/auth/login", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      state.user = data.user;
      toast(isReg ? "Account created! Welcome to MusicSpace." : "Signed in.");
      const next = state.pendingInvite ? `/invite/${encodeURIComponent(state.pendingInvite)}` : "/dashboard";
      navigate(next);
    } catch (err) {
      errBox.innerHTML = `<div class="alert alert--error" style="margin-bottom:14px;">${esc(err.message)}</div>`;
      if (err.fieldErrors) {
        for (const [k, v] of Object.entries(err.fieldErrors)) {
          const fe = form.querySelector(`[data-err="${k}"]`);
          const inp = form.querySelector(`[name="${k}"]`);
          if (fe) fe.textContent = v;
          if (inp) inp.classList.add("input--invalid");
        }
      }
    } finally {
      btn.disabled = false;
    }
  };
}

// --- INVITE PAGE ---
async function renderInvite(code) {
  appEl.innerHTML = `<div class="container container--narrow"><div class="card">Checking invitation...</div></div>`;
  let info;
  try {
    info = await api(`/api/invitations/${encodeURIComponent(code)}`);
  } catch (err) {
    info = { valid: false, reason: err.message };
  }

  if (!info.valid) {
    appEl.innerHTML = `
      <div class="container container--narrow">
        <div class="empty-state" style="margin-top:32px;">
          <h3>Invitation unavailable</h3>
          <p>${esc(info.reason || "This invitation cannot be used.")}</p>
          <a class="btn btn--primary" href="${state.user ? "/dashboard" : "/"}" data-nav>
            ${state.user ? "Back to dashboard" : "Back to home"}
          </a>
        </div>
      </div>
    `;
    return;
  }

  if (!state.user) {
    state.pendingInvite = code;
    appEl.innerHTML = `
      <div class="container container--narrow">
        <div class="card" style="margin-top:32px;text-align:center;padding:36px 28px;">
          <div class="badge" style="margin-bottom:14px;">Band invitation</div>
          <h1 class="page-title">${esc(info.bandName)}</h1>
          <p class="page-subtitle" style="max-width:440px;margin:8px auto 24px;">
            ${esc(info.bandDescription || "You have been invited to join this private band workspace.")}
          </p>
          <div class="row" style="justify-content:center;">
            <a class="btn btn--primary" href="/register" data-nav>Create account &amp; join</a>
            <a class="btn btn--secondary" href="/login" data-nav>Sign in to join</a>
          </div>
          <p class="hint" style="margin-top:16px;">Expires ${esc(fmtShortDate(info.expiresAt))}</p>
        </div>
      </div>
    `;
    return;
  }

  appEl.innerHTML = `
    <div class="container container--narrow">
      <div class="card" style="margin-top:32px;text-align:center;padding:36px 28px;">
        <div class="badge" style="margin-bottom:14px;">Band invitation</div>
        <h1 class="page-title">Join ${esc(info.bandName)}</h1>
        <p class="page-subtitle" style="max-width:440px;margin:8px auto 24px;">
          ${esc(info.bandDescription || "Accept this invitation to access the band workspace, songs, and rehearsals.")}
        </p>
        <div id="inv-error" style="margin-bottom:12px;"></div>
        <div class="row" style="justify-content:center;">
          <button class="btn btn--primary btn--lg" id="accept-inv-btn" type="button">Accept invitation</button>
          <a class="btn btn--secondary btn--lg" href="/dashboard" data-nav>Cancel</a>
        </div>
        <p class="hint" style="margin-top:16px;">Expires ${esc(fmtShortDate(info.expiresAt))}</p>
      </div>
    </div>
  `;

  document.getElementById("accept-inv-btn").onclick = async () => {
    const btn = document.getElementById("accept-inv-btn");
    btn.disabled = true;
    try {
      const data = await api(`/api/invitations/${encodeURIComponent(code)}/accept`, { method: "POST" });
      state.pendingInvite = null;
      toast(data.alreadyMember ? `You're already in ${data.band.name}.` : `Joined ${data.band.name}!`);
      navigate(`/bands/${encodeURIComponent(data.band.id)}`);
    } catch (err) {
      document.getElementById("inv-error").innerHTML = `<div class="alert alert--error">${esc(err.message)}</div>`;
      btn.disabled = false;
    }
  };
}

// --- DASHBOARD ---
async function renderDashboard() {
  appEl.innerHTML = `<div class="container"><div class="card">Loading dashboard...</div></div>`;
  let data;
  try {
    data = await api("/api/dashboard");
    state.user = data.user;
  } catch (err) {
    appEl.innerHTML = `<div class="container"><div class="alert alert--error">${esc(err.message)}</div></div>`;
    return;
  }

  const profileIncomplete = state.user.instruments.length === 0;
  appEl.innerHTML = `
    <div class="container stack-lg">
      <div class="page-header" style="margin-bottom:0;">
        <div>
          <h1 class="page-title">Welcome, ${esc(state.user.displayName)}</h1>
          <p class="page-subtitle">Your bands, upcoming rehearsals, and quick RSVPs.</p>
        </div>
        <div class="row">
          <button class="btn btn--secondary" id="dash-join-btn" type="button">Join with code</button>
          <button class="btn btn--primary" id="dash-create-btn" type="button">+ Create band</button>
        </div>
      </div>

      ${
        profileIncomplete
          ? `<div class="card card--muted row-between">
              <div>
                <strong>Complete your musician profile</strong>
                <div class="hint">Add your instruments, genres, and experience so bandmates know what you play.</div>
              </div>
              <a class="btn btn--secondary btn--sm" href="/profile" data-nav>Edit profile</a>
            </div>`
          : ""
      }

      <section>
        <h2 class="section-heading">Your bands (${data.bands.length})</h2>
        ${
          data.bands.length === 0
            ? `<div class="empty-state">
                <h3>No bands yet</h3>
                <p>Create your first band workspace or join an existing one with an invitation link or code.</p>
                <div class="row" style="justify-content:center;">
                  <button class="btn btn--primary" id="empty-create-btn" type="button">Create band</button>
                  <button class="btn btn--secondary" id="empty-join-btn" type="button">Join with code</button>
                </div>
              </div>`
            : `<div class="grid-3">
                ${data.bands
                  .map(
                    (b) => `
                  <a class="card card--interactive" href="/bands/${esc(b.id)}" data-nav>
                    <div class="row-between" style="margin-bottom:8px;">
                      <span style="font-weight:700;font-size:16px;color:var(--logo);">${esc(b.name)}</span>
                      <div class="row" style="gap:6px;">
                        ${b.unreadCount > 0 ? `<span class="badge badge--dark">${b.unreadCount} new</span>` : ""}
                        <span class="badge ${isAdmin(b.role) ? "badge--outline" : ""}">${esc(b.role)}</span>
                      </div>
                    </div>
                    <p class="page-subtitle" style="margin:0 0 14px;min-height:38px;">
                      ${esc(b.description || "Private band workspace")}
                    </p>
                    <div class="row" style="gap:6px;">
                      <span class="badge badge--outline">${b.memberCount} member${b.memberCount === 1 ? "" : "s"}</span>
                      <span class="badge badge--outline">${b.songCount} song${b.songCount === 1 ? "" : "s"}</span>
                    </div>
                  </a>
                `
                  )
                  .join("")}
              </div>`
        }
      </section>

      <section>
        <h2 class="section-heading">Upcoming rehearsals</h2>
        ${
          data.upcomingRehearsals.length === 0
            ? `<div class="card card--muted"><span class="page-subtitle">No upcoming rehearsals scheduled across your bands.</span></div>`
            : `<div class="stack-sm">
                ${data.upcomingRehearsals
                  .map(
                    (r) => `
                  <div class="list-row">
                    <div>
                      <div class="row" style="gap:8px;">
                        <a href="/bands/${esc(r.bandId)}" data-nav style="font-weight:600;color:var(--logo);">${esc(r.title)}</a>
                        <span class="badge">${esc(r.bandName)}</span>
                      </div>
                      <div class="hint" style="margin-top:2px;">
                        ${esc(fmtDateTime(r.startsAt))}${r.endsAt ? ` – ${esc(fmtTimeOnly(r.endsAt))}` : ""} · ${esc(r.location)}
                      </div>
                    </div>
                    <div class="row">
                      <button class="btn btn--sm ${r.myResponse === "attending" ? "btn--primary" : "btn--secondary"}"
                        data-dash-rsvp="${esc(r.bandId)}|${esc(r.id)}|attending" type="button">
                        ${r.myResponse === "attending" ? "✓ Attending" : "Attending"}
                      </button>
                      <button class="btn btn--sm ${r.myResponse === "unavailable" ? "btn--primary" : "btn--secondary"}"
                        data-dash-rsvp="${esc(r.bandId)}|${esc(r.id)}|unavailable" type="button">
                        Unavailable
                      </button>
                    </div>
                  </div>
                `
                  )
                  .join("")}
              </div>`
        }
      </section>
    </div>
  `;

  document.getElementById("dash-create-btn").onclick = openCreateBandModal;
  document.getElementById("dash-join-btn").onclick = openJoinBandModal;
  const ec = document.getElementById("empty-create-btn");
  if (ec) ec.onclick = openCreateBandModal;
  const ej = document.getElementById("empty-join-btn");
  if (ej) ej.onclick = openJoinBandModal;

  appEl.querySelectorAll("[data-dash-rsvp]").forEach((btn) => {
    btn.onclick = async () => {
      const [bandId, rehId, resp] = btn.dataset.dashRsvp.split("|");
      btn.disabled = true;
      try {
        await api(`/api/bands/${encodeURIComponent(bandId)}/rehearsals/${encodeURIComponent(rehId)}/attendance`, {
          method: "PUT",
          body: JSON.stringify({ response: resp }),
        });
        toast(`Attendance set to ${resp}.`);
        renderDashboard();
      } catch (err) {
        toast(err.message, true);
        btn.disabled = false;
      }
    };
  });
}

function openCreateBandModal() {
  openModal(
    "Create a band",
    `
      <div id="cb-err"></div>
      <form id="cb-form" class="stack" novalidate>
        <div class="field">
          <label class="label" for="cb-name">Band name</label>
          <input class="input" id="cb-name" name="name" placeholder="e.g. Velvet Static" required />
          <div class="field-error" data-err="name"></div>
        </div>
        <div class="field">
          <label class="label" for="cb-desc">Description</label>
          <textarea class="textarea" id="cb-desc" name="description" placeholder="What kind of music do you play?"></textarea>
        </div>
        <div class="field">
          <label class="label" for="cb-genres">Genres</label>
          <input class="input" id="cb-genres" name="genres" placeholder="Indie Rock, Funk, Jazz (comma-separated)" />
        </div>
        <div class="row" style="justify-content:flex-end;margin-top:6px;">
          <button class="btn btn--secondary" type="button" id="cb-cancel">Cancel</button>
          <button class="btn btn--primary" type="submit" id="cb-save">Create band</button>
        </div>
      </form>
    `,
    (body, close) => {
      body.querySelector("#cb-cancel").onclick = close;
      const form = body.querySelector("#cb-form");
      form.onsubmit = async (e) => {
        e.preventDefault();
        body.querySelector("#cb-err").innerHTML = "";
        form.querySelector("[data-err='name']").textContent = "";
        const btn = body.querySelector("#cb-save");
        btn.disabled = true;
        try {
          const data = await api("/api/bands", {
            method: "POST",
            body: JSON.stringify({
              name: form.name.value,
              description: form.description.value,
              genres: form.genres.value,
            }),
          });
          close();
          toast(`Created ${data.band.name}.`);
          state.activeTab = "overview";
          navigate(`/bands/${encodeURIComponent(data.band.id)}`);
        } catch (err) {
          body.querySelector("#cb-err").innerHTML = `<div class="alert alert--error" style="margin-bottom:12px;">${esc(err.message)}</div>`;
          if (err.fieldErrors?.name) form.querySelector("[data-err='name']").textContent = err.fieldErrors.name;
          btn.disabled = false;
        }
      };
    }
  );
}

function openJoinBandModal() {
  openModal(
    "Join a band",
    `
      <p class="page-subtitle" style="margin:0 0 14px;">Paste an invitation link or code shared by a band administrator.</p>
      <div id="jb-err"></div>
      <form id="jb-form" class="stack">
        <div class="field">
          <label class="label" for="jb-code">Invitation code or link</label>
          <input class="input" id="jb-code" name="code" placeholder="Paste invite code or link" required />
        </div>
        <div class="row" style="justify-content:flex-end;">
          <button class="btn btn--secondary" type="button" id="jb-cancel">Cancel</button>
          <button class="btn btn--primary" type="submit">Continue</button>
        </div>
      </form>
    `,
    (body, close) => {
      body.querySelector("#jb-cancel").onclick = close;
      body.querySelector("#jb-form").onsubmit = (e) => {
        e.preventDefault();
        let raw = body.querySelector("#jb-code").value.trim();
        if (!raw) return;
        const m = raw.match(/\/invite\/([^/?#]+)/);
        const code = m ? decodeURIComponent(m[1]) : raw;
        close();
        navigate(`/invite/${encodeURIComponent(code)}`);
      };
    }
  );
}

// --- PROFILE ---
function renderProfile() {
  const u = state.user;
  appEl.innerHTML = `
    <div class="container container--narrow">
      <div class="page-header">
        <div>
          <h1 class="page-title">Musician profile</h1>
          <p class="page-subtitle">Visible to you and members of bands you join.</p>
        </div>
      </div>

      <div class="card">
        <div class="row" style="margin-bottom:20px;">
          <div class="avatar">${esc(initials(u.displayName))}</div>
          <div>
            <div style="font-weight:700;font-size:16px;color:var(--logo);">${esc(u.displayName)}</div>
            <div class="hint">${esc(u.email)}</div>
          </div>
        </div>
        <div id="prof-err"></div>
        <form id="prof-form" class="stack" novalidate>
          <div class="grid-2">
            <div class="field">
              <label class="label" for="p-name">Display name</label>
              <input class="input" id="p-name" name="displayName" value="${esc(u.displayName)}" required />
              <div class="field-error" data-err="displayName"></div>
            </div>
            <div class="field">
              <label class="label" for="p-exp">Experience level</label>
              <select class="select" id="p-exp" name="experienceLevel">
                ${["", "Beginner", "Intermediate", "Advanced", "Professional"]
                  .map((lvl) => `<option value="${esc(lvl)}" ${u.experienceLevel === lvl ? "selected" : ""}>${lvl || "Not specified"}</option>`)
                  .join("")}
              </select>
            </div>
          </div>
          <div class="field">
            <label class="label" for="p-instruments">Instruments</label>
            <input class="input" id="p-instruments" name="instruments" value="${esc(u.instruments.join(", "))}" placeholder="Guitar, Vocals, Keys (comma-separated)" />
            <div class="hint">Separate multiple instruments with commas.</div>
          </div>
          <div class="grid-2">
            <div class="field">
              <label class="label" for="p-genres">Genres</label>
              <input class="input" id="p-genres" name="genres" value="${esc(u.genres.join(", "))}" placeholder="Indie Rock, Jazz, Electronic" />
            </div>
            <div class="field">
              <label class="label" for="p-loc">Location</label>
              <input class="input" id="p-loc" name="location" value="${esc(u.location)}" placeholder="City / area (optional)" />
            </div>
          </div>
          <div class="field">
            <label class="label" for="p-interests">Musical interests</label>
            <input class="input" id="p-interests" name="interests" value="${esc(u.interests.join(", "))}" placeholder="Songwriting, Live Recording, Production" />
          </div>
          <div class="field">
            <label class="label" for="p-bio">Bio</label>
            <textarea class="textarea" id="p-bio" name="bio" placeholder="Share a bit about your playing style or current projects...">${esc(u.bio)}</textarea>
          </div>
          <label class="checkbox-row">
            <input type="checkbox" id="p-discover" name="isDiscoverable" ${u.isDiscoverable !== false ? "checked" : ""} />
            <div>
              <div style="font-weight:600;font-size:13.5px;color:var(--logo);">Open profile to other musicians (Discover)</div>
              <div class="hint">Let musicians with matching genres, songs, or instruments find your profile, follow you, and reach out to collaborate.</div>
            </div>
          </label>
          <div class="row" style="justify-content:flex-end;">
            <button class="btn btn--primary" type="submit" id="prof-save">Save profile</button>
          </div>
        </form>
      </div>
    </div>
  `;

  const form = document.getElementById("prof-form");
  form.onsubmit = async (e) => {
    e.preventDefault();
    document.getElementById("prof-err").innerHTML = "";
    form.querySelector("[data-err='displayName']").textContent = "";
    const btn = document.getElementById("prof-save");
    btn.disabled = true;
    try {
      const data = await api("/api/profile", {
        method: "PUT",
        body: JSON.stringify({
          displayName: form.displayName.value,
          experienceLevel: form.experienceLevel.value,
          instruments: form.instruments.value,
          genres: form.genres.value,
          location: form.location.value,
          interests: form.interests.value,
          bio: form.bio.value,
          isDiscoverable: form.isDiscoverable.checked,
        }),
      });
      state.user = data.user;
      toast("Profile saved.");
      renderProfile();
    } catch (err) {
      document.getElementById("prof-err").innerHTML = `<div class="alert alert--error" style="margin-bottom:14px;">${esc(err.message)}</div>`;
      if (err.fieldErrors?.displayName) {
        form.querySelector("[data-err='displayName']").textContent = err.fieldErrors.displayName;
      }
      btn.disabled = false;
    }
  };
}

// --- DISCOVER & COLLABORATE ---
async function renderDiscover(openProfileId = null) {
  appEl.innerHTML = `<div class="container"><div class="card">Loading musicians...</div></div>`;
  try {
    const qs = new URLSearchParams();
    if (state.discoverSearch.trim()) qs.set("q", state.discoverSearch.trim());
    if (state.discoverInstrument) qs.set("instrument", state.discoverInstrument);
    if (state.discoverGenre) qs.set("genre", state.discoverGenre);
    const data = await api(`/api/musicians?${qs.toString()}`);
    state.discoverData = data;
  } catch (err) {
    appEl.innerHTML = `<div class="container"><div class="alert alert--error">${esc(err.message)}</div></div>`;
    return;
  }
  paintDiscover();
  if (openProfileId) {
    openMusicianProfileModal(openProfileId);
  }
}

function renderConnectionButton(m, extraAttrs = "") {
  const st = m.connectionState || (m.isFollowing ? "connected" : "none");
  if (st === "connected") {
    return `<div class="row" style="gap:6px;">
      <a class="btn btn--primary btn--sm" href="/messages?user=${esc(m.id)}" data-nav>Message</a>
      <button class="btn btn--secondary btn--sm" data-follow-btn="${esc(m.id)}" data-conn-state="connected" ${extraAttrs} type="button">Connected</button>
    </div>`;
  }
  if (st === "requested") {
    return `<button class="btn btn--secondary btn--sm" data-follow-btn="${esc(m.id)}" data-conn-state="requested" ${extraAttrs} type="button" title="Click to cancel request">Requested</button>`;
  }
  if (st === "incoming") {
    return `<button class="btn btn--primary btn--sm" data-accept-req="${esc(m.id)}" ${extraAttrs} type="button">Accept request</button>`;
  }
  return `<button class="btn btn--primary btn--sm" data-follow-btn="${esc(m.id)}" data-conn-state="none" ${extraAttrs} type="button">+ Follow</button>`;
}

function renderMusicianCardHtml(m) {
  return `
    <div class="musician-card">
      <div>
        <div class="row-between" style="align-items:flex-start;">
          <div class="row" style="gap:11px;">
            <div class="avatar">${esc(initials(m.displayName))}</div>
            <div>
              <button class="song-title-btn" data-open-musician="${esc(m.id)}" type="button">${esc(m.displayName)}</button>
              <div class="hint">${[m.experienceLevel, m.location].filter(Boolean).map(esc).join(" · ") || "Musician"}</div>
            </div>
          </div>
          ${renderConnectionButton(m)}
        </div>

        ${
          m.matchReasons?.length
            ? `<div class="row" style="gap:5px;margin-top:10px;">
                ${m.matchReasons.map((r) => `<span class="match-pill">✦ ${esc(r)}</span>`).join("")}
              </div>`
            : ""
        }

        ${
          m.instruments.length || m.genres.length
            ? `<div class="row" style="gap:6px;margin-top:10px;">
                ${m.instruments.map((i) => `<span class="badge badge--outline">${esc(i)}</span>`).join("")}
                ${m.genres.map((g) => `<span class="badge">${esc(g)}</span>`).join("")}
              </div>`
            : ""
        }

        ${m.bio ? `<p class="page-subtitle" style="margin:9px 0 0;font-size:13px;">${esc(m.bio)}</p>` : ""}
      </div>

      <div class="row-between" style="padding-top:8px;border-top:1px solid var(--border);font-size:12px;color:var(--text-muted);">
        <span><strong style="color:var(--text);">${m.followerCount}</strong> follower${m.followerCount === 1 ? "" : "s"} · <strong style="color:var(--text);">${m.followingCount}</strong> following</span>
        <button class="btn btn--ghost btn--sm" data-open-musician="${esc(m.id)}" type="button" style="height:26px;padding:0 8px;">View profile →</button>
      </div>
    </div>
  `;
}

function paintDiscover() {
  const { musicians, myStats, facets } = state.discoverData;
  const hasFilters = Boolean(state.discoverSearch.trim() || state.discoverInstrument || state.discoverGenre);
  const suggested = !hasFilters ? musicians.filter((m) => m.matchScore > 0) : [];
  const rest = !hasFilters ? musicians.filter((m) => m.matchScore === 0) : musicians;

  appEl.innerHTML = `
    <div class="container stack-lg">
      <div class="page-header" style="margin-bottom:0;">
        <div>
          <h1 class="page-title">Discover musicians</h1>
          <p class="page-subtitle">Find players who match your instruments, genres, and band songs to follow and collaborate.</p>
        </div>
        <div class="row" style="gap:8px;">
          <span class="badge badge--outline"><strong>${myStats.followerCount}</strong>&nbsp;followers</span>
          <span class="badge badge--outline"><strong>${myStats.followingCount}</strong>&nbsp;following</span>
          <a class="btn btn--secondary btn--sm" href="/profile" data-nav>Edit my profile</a>
        </div>
      </div>

      <div class="card" style="padding:14px 16px;">
        <form id="disc-form" class="row" style="gap:10px;">
          <input class="input" id="disc-q" type="search" placeholder="Search by name, instrument, genre, or city..." value="${esc(state.discoverSearch)}" style="flex:1;min-width:220px;" />
          <select class="select" id="disc-inst" style="max-width:190px;">
            <option value="">All instruments</option>
            ${facets.instruments.map((i) => `<option value="${esc(i)}" ${state.discoverInstrument === i ? "selected" : ""}>${esc(i)}</option>`).join("")}
          </select>
          <select class="select" id="disc-genre" style="max-width:190px;">
            <option value="">All genres</option>
            ${facets.genres.map((g) => `<option value="${esc(g)}" ${state.discoverGenre === g ? "selected" : ""}>${esc(g)}</option>`).join("")}
          </select>
          <button class="btn btn--primary" type="submit">Search</button>
          ${hasFilters ? `<button class="btn btn--ghost btn--sm" id="disc-clear" type="button">Clear</button>` : ""}
        </form>
      </div>

      ${
        suggested.length
          ? `<section>
              <h2 class="section-heading">Suggested for you (${suggested.length})</h2>
              <div class="grid-2">${suggested.map(renderMusicianCardHtml).join("")}</div>
            </section>`
          : ""
      }

      ${
        hasFilters || rest.length > 0 || suggested.length === 0
          ? `<section>
              <h2 class="section-heading">${hasFilters ? `Search results (${rest.length})` : suggested.length ? `More musicians (${rest.length})` : `All musicians (${rest.length})`}</h2>
              ${
                rest.length === 0
                  ? `<div class="empty-state">
                      <h3>No matching musicians</h3>
                      <p>Try clearing your search filters, or complete your profile so MusicSpace can suggest collaborators.</p>
                      ${hasFilters ? `<button class="btn btn--secondary" id="disc-empty-clear" type="button">Clear filters</button>` : `<a class="btn btn--primary" href="/profile" data-nav>Update profile</a>`}
                    </div>`
                  : `<div class="grid-2">${rest.map(renderMusicianCardHtml).join("")}</div>`
              }
            </section>`
          : ""
      }
    </div>
  `;

  appEl.querySelector("#disc-form").onsubmit = (e) => {
    e.preventDefault();
    state.discoverSearch = appEl.querySelector("#disc-q").value;
    state.discoverInstrument = appEl.querySelector("#disc-inst").value;
    state.discoverGenre = appEl.querySelector("#disc-genre").value;
    renderDiscover();
  };
  appEl.querySelector("#disc-inst").onchange = (e) => {
    state.discoverInstrument = e.target.value;
    renderDiscover();
  };
  appEl.querySelector("#disc-genre").onchange = (e) => {
    state.discoverGenre = e.target.value;
    renderDiscover();
  };
  const clearFn = () => {
    state.discoverSearch = "";
    state.discoverInstrument = "";
    state.discoverGenre = "";
    renderDiscover();
  };
  const clr = appEl.querySelector("#disc-clear");
  if (clr) clr.onclick = clearFn;
  const eclr = appEl.querySelector("#disc-empty-clear");
  if (eclr) eclr.onclick = clearFn;

  appEl.querySelectorAll("[data-open-musician]").forEach((btn) => {
    btn.onclick = () => openMusicianProfileModal(btn.dataset.openMusician);
  });

  appEl.querySelectorAll("[data-follow-btn]").forEach((btn) => {
    btn.onclick = async () => {
      const uid = btn.dataset.followBtn;
      const curState = btn.dataset.connState || "none";
      const remove = curState === "requested" || curState === "connected";
      if (curState === "connected" && !confirm("Remove this connection? You will need to reconnect to message again.")) {
        return;
      }
      btn.disabled = true;
      try {
        const res = await api(`/api/musicians/${encodeURIComponent(uid)}/follow`, {
          method: remove ? "DELETE" : "POST",
        });
        if (remove) {
          toast(curState === "requested" ? "Follow request cancelled." : "Disconnected.");
        } else if (res.connectionState === "connected") {
          toast("Connected! You can now message each other.");
        } else {
          toast("Follow request sent! They'll be notified.");
        }
        await refreshNotifications(true);
        renderDiscover();
      } catch (err) {
        toast(err.message, true);
        btn.disabled = false;
      }
    };
  });

  appEl.querySelectorAll("[data-accept-req]").forEach((btn) => {
    btn.onclick = async () => {
      const uid = btn.dataset.acceptReq;
      btn.disabled = true;
      try {
        await api(`/api/follow-requests/${encodeURIComponent(uid)}/accept`, { method: "POST" });
        toast("Request accepted! You're now connected and can message.");
        await refreshNotifications(true);
        renderDiscover();
      } catch (err) {
        toast(err.message, true);
        btn.disabled = false;
      }
    };
  });
}

async function openMusicianProfileModal(userId) {
  let profileData;
  let adminBands = [];
  try {
    const [p, bRes] = await Promise.all([
      api(`/api/musicians/${encodeURIComponent(userId)}`),
      api("/api/bands"),
    ]);
    profileData = p.musician;
    adminBands = (bRes.bands || []).filter((b) => isAdmin(b.role));
  } catch (err) {
    toast(err.message, true);
    return;
  }

  const m = profileData;
  openModal(
    m.displayName,
    `
      <div class="stack">
        <div class="row-between" style="margin-top:-6px;">
          <div class="row" style="gap:12px;">
            <div class="avatar" style="width:46px;height:46px;font-size:15px;">${esc(initials(m.displayName))}</div>
            <div>
              <div class="hint">${[m.experienceLevel, m.location].filter(Boolean).map(esc).join(" · ") || "Musician"}</div>
              <div class="hint" style="margin-top:2px;"><strong style="color:var(--logo);" id="mp-fol-count">${m.followerCount}</strong> followers · <strong style="color:var(--logo);">${m.followingCount}</strong> following</div>
            </div>
          </div>
          ${
            !m.isSelf
              ? `<div id="mp-conn-actions">${renderConnectionButton(m)}</div>`
              : `<a class="btn btn--secondary btn--sm" href="/profile" data-nav id="mp-edit-me">Edit profile</a>`
          }
        </div>

        ${
          m.matchReasons?.length
            ? `<div class="row" style="gap:6px;">
                ${m.matchReasons.map((r) => `<span class="match-pill">✦ ${esc(r)}</span>`).join("")}
              </div>`
            : ""
        }

        ${m.bio ? `<p class="page-subtitle" style="margin:0;color:var(--text);">${esc(m.bio)}</p>` : ""}

        <div class="detail-grid">
          <div class="detail-box">
            <div class="detail-box-label">Instruments</div>
            <div class="row" style="gap:5px;margin-top:6px;">
              ${m.instruments.length ? m.instruments.map((i) => `<span class="badge badge--outline">${esc(i)}</span>`).join("") : `<span class="hint">—</span>`}
            </div>
          </div>
          <div class="detail-box">
            <div class="detail-box-label">Genres</div>
            <div class="row" style="gap:5px;margin-top:6px;">
              ${m.genres.length ? m.genres.map((g) => `<span class="badge">${esc(g)}</span>`).join("") : `<span class="hint">—</span>`}
            </div>
          </div>
        </div>

        ${
          m.interests?.length
            ? `<div>
                <div class="detail-box-label" style="margin-bottom:6px;">Musical interests</div>
                <div class="row" style="gap:6px;">${m.interests.map((x) => `<span class="badge badge--dashed">${esc(x)}</span>`).join("")}</div>
              </div>`
            : ""
        }

        ${
          !m.isSelf && adminBands.length > 0
            ? `<div class="card card--muted" style="padding:12px 14px;">
                <div class="detail-box-label" style="margin-bottom:6px;">Invite to collaborate in a band</div>
                <div class="row" style="gap:8px;">
                  <select class="select" id="mp-band-sel" style="flex:1;padding:6px 10px;font-size:13px;">
                    ${adminBands.map((b) => `<option value="${esc(b.id)}">${esc(b.name)}</option>`).join("")}
                  </select>
                  <button class="btn btn--primary btn--sm" id="mp-invite-copy" type="button">Copy invite link</button>
                </div>
              </div>`
            : ""
        }
      </div>
    `,
    (body, close) => {
      const editMe = body.querySelector("#mp-edit-me");
      if (editMe) editMe.onclick = close;

      const bindConnActions = (currentState) => {
        const box = body.querySelector("#mp-conn-actions");
        if (!box) return;
        box.innerHTML = renderConnectionButton({ ...m, connectionState: currentState });
        box.querySelectorAll("a[data-nav]").forEach((a) => (a.onclick = () => close()));
        const fBtn = box.querySelector("[data-follow-btn]");
        if (fBtn) {
          fBtn.onclick = async () => {
            const remove = currentState === "requested" || currentState === "connected";
            fBtn.disabled = true;
            try {
              const res = await api(`/api/musicians/${encodeURIComponent(m.id)}/follow`, {
                method: remove ? "DELETE" : "POST",
              });
              body.querySelector("#mp-fol-count").textContent = String(res.followerCount);
              toast(
                remove
                  ? currentState === "requested" ? "Request cancelled." : "Disconnected."
                  : res.connectionState === "connected"
                  ? "Connected! You can now message."
                  : "Follow request sent!"
              );
              bindConnActions(res.connectionState);
              await refreshNotifications(true);
              if (window.location.pathname === "/discover") renderDiscover();
            } catch (err) {
              toast(err.message, true);
              fBtn.disabled = false;
            }
          };
        }
        const aBtn = box.querySelector("[data-accept-req]");
        if (aBtn) {
          aBtn.onclick = async () => {
            aBtn.disabled = true;
            try {
              await api(`/api/follow-requests/${encodeURIComponent(m.id)}/accept`, { method: "POST" });
              toast("Request accepted! You're now connected.");
              bindConnActions("connected");
              await refreshNotifications(true);
              if (window.location.pathname === "/discover") renderDiscover();
            } catch (err) {
              toast(err.message, true);
              aBtn.disabled = false;
            }
          };
        }
      };
      if (!m.isSelf) bindConnActions(m.connectionState || (m.isFollowing ? "connected" : "none"));

      const invBtn = body.querySelector("#mp-invite-copy");
      if (invBtn) {
        invBtn.onclick = async () => {
          const bandId = body.querySelector("#mp-band-sel").value;
          invBtn.disabled = true;
          try {
            const res = await api(`/api/bands/${encodeURIComponent(bandId)}/invitations`, {
              method: "POST",
              body: JSON.stringify({ expiresInDays: 7 }),
            });
            const link = `${window.location.origin}/invite/${res.invitation.code}`;
            try {
              await navigator.clipboard.writeText(link);
              toast(`Invite link copied! Share it with ${m.displayName}.`);
            } catch {
              prompt("Copy & share this invite link:", link);
            }
          } catch (err) {
            toast(err.message, true);
          } finally {
            invBtn.disabled = false;
          }
        };
      }
    }
  );
}

// --- DIRECT MESSAGES & FOLLOW REQUESTS ---
function dmTopicLabel(topic) {
  if (topic === "gig") return "Gig / Performance";
  if (topic === "practice") return "Practice";
  return "";
}

function renderDirectMessagesHtml(messages) {
  if (!messages.length) {
    return `<div class="hint" style="text-align:center;margin:auto;padding:24px;">You're connected! Send a message about an upcoming gig, performance, or practice session.</div>`;
  }
  return messages
    .map((m) => {
      const mine = m.senderId === state.user.id;
      const tLabel = dmTopicLabel(m.topic);
      return `
        <div class="chat-msg ${mine ? "chat-msg--mine" : ""}">
          <div style="min-width:0;">
            <div class="chat-meta">
              <strong>${mine ? "You" : esc(state.activeDmPeer?.displayName || "Connection")}</strong>
              <span>· ${esc(fmtRelativeTime(m.createdAt))}</span>
            </div>
            <div class="chat-bubble">${tLabel ? `<div><span class="msg-topic-tag">${esc(tLabel)}</span></div>` : ""}${esc(m.body)}</div>
          </div>
        </div>
      `;
    })
    .join("");
}

async function renderMessages(requestedTab = null, requestedUserId = null) {
  if (requestedTab === "requests" || requestedTab === "conversations") {
    state.messagesTab = requestedTab;
  } else if (requestedUserId) {
    state.messagesTab = "conversations";
  }

  appEl.innerHTML = `<div class="container"><div class="card">Loading messages...</div></div>`;
  try {
    const [convRes, reqRes] = await Promise.all([
      api("/api/messages/conversations"),
      api("/api/follow-requests"),
    ]);
    state.dmConversations = convRes.conversations || [];
    state.dmUnread = convRes.dmUnread || 0;
    state.dmRequests = reqRes;
    state.pendingRequests = (reqRes.incoming || []).length;

    if (requestedUserId) {
      state.activeDmPeerId = requestedUserId;
      state.dmChatOpen = true;
    } else if (window.innerWidth > 780) {
      if (
        !state.activeDmPeerId ||
        !state.dmConversations.some((c) => c.peer.id === state.activeDmPeerId)
      ) {
        state.activeDmPeerId = state.dmConversations[0]?.peer?.id || "";
      }
      state.dmChatOpen = Boolean(state.activeDmPeerId);
    } else {
      // On mobile, stay on the clean conversation list unless user taps a chat
      state.dmChatOpen = false;
    }

    if (state.messagesTab === "conversations" && state.activeDmPeerId) {
      try {
        const thread = await api(
          `/api/direct-messages/${encodeURIComponent(state.activeDmPeerId)}?markRead=1`
        );
        state.activeDmPeer = thread.peer;
        state.activeDmMessages = thread.messages || [];
        // Update unread on sidebar locally
        const cItem = state.dmConversations.find((c) => c.peer.id === state.activeDmPeerId);
        if (cItem) cItem.unreadCount = 0;
      } catch {
        state.activeDmPeer = null;
        state.activeDmMessages = [];
      }
    }
    await refreshNotifications(true);
  } catch (err) {
    appEl.innerHTML = `<div class="container"><div class="alert alert--error">${esc(err.message)}</div></div>`;
    return;
  }
  paintMessages();
}

function paintMessages() {
  const incoming = state.dmRequests.incoming || [];
  const outgoing = state.dmRequests.outgoing || [];
  const tab = state.messagesTab;

  appEl.innerHTML = `
    <div class="container">
      <div class="page-header" style="margin-bottom:16px;">
        <div>
          <h1 class="page-title">Messages &amp; connections</h1>
          <p class="page-subtitle">Accept follow requests and message connected musicians about gigs, performances, and practice.</p>
        </div>
        <a class="btn btn--secondary btn--sm" href="/discover" data-nav>Find musicians</a>
      </div>

      <div class="tabs" role="tablist">
        <button class="tab ${tab === "conversations" ? "active" : ""}" type="button" data-msg-tab="conversations">
          Conversations (${state.dmConversations.length})${state.dmUnread > 0 ? `<span class="tab-badge">${state.dmUnread}</span>` : ""}
        </button>
        <button class="tab ${tab === "requests" ? "active" : ""}" type="button" data-msg-tab="requests">
          Follow requests${incoming.length > 0 ? `<span class="tab-badge">${incoming.length}</span>` : ""}
        </button>
      </div>

      <div id="msg-content"></div>
    </div>
  `;

  appEl.querySelectorAll("[data-msg-tab]").forEach((btn) => {
    btn.onclick = () => {
      state.messagesTab = btn.dataset.msgTab;
      renderMessages(state.messagesTab);
    };
  });

  const slot = document.getElementById("msg-content");
  if (tab === "requests") {
    paintRequestsTab(slot, incoming, outgoing);
  } else {
    paintConversationsTab(slot);
  }
}

function paintRequestsTab(slot, incoming, outgoing) {
  slot.innerHTML = `
    <div class="stack-lg">
      <section>
        <h2 class="section-heading">Incoming requests (${incoming.length})</h2>
        ${
          incoming.length === 0
            ? `<div class="card card--muted"><span class="page-subtitle">No pending incoming follow requests right now.</span></div>`
            : `<div class="stack-sm">
                ${incoming
                  .map(
                    (m) => `
                  <div class="card" style="padding:16px;">
                    <div class="row-between">
                      <div class="row" style="gap:12px;min-width:0;flex:1;">
                        <div class="avatar">${esc(initials(m.displayName))}</div>
                        <div style="min-width:0;">
                          <div class="row" style="gap:8px;">
                            <button class="song-title-btn" data-req-profile="${esc(m.id)}" type="button">${esc(m.displayName)}</button>
                            <span class="hint">requested to follow you · ${esc(fmtRelativeTime(m.requestedAt))}</span>
                          </div>
                          ${
                            m.instruments.length || m.genres.length
                              ? `<div class="row" style="gap:5px;margin-top:6px;">
                                  ${m.instruments.map((i) => `<span class="badge badge--outline">${esc(i)}</span>`).join("")}
                                  ${m.genres.map((g) => `<span class="badge">${esc(g)}</span>`).join("")}
                                </div>`
                              : ""
                          }
                          ${m.bio ? `<p class="hint" style="margin:6px 0 0;color:var(--text-secondary);">${esc(m.bio)}</p>` : ""}
                        </div>
                      </div>
                      <div class="row" style="gap:8px;">
                        <button class="btn btn--primary btn--sm" data-req-accept="${esc(m.id)}" type="button">Accept</button>
                        <button class="btn btn--secondary btn--sm" data-req-decline="${esc(m.id)}" type="button">Decline</button>
                      </div>
                    </div>
                  </div>
                `
                  )
                  .join("")}
              </div>`
        }
      </section>

      <section>
        <h2 class="section-heading">Sent requests (${outgoing.length})</h2>
        ${
          outgoing.length === 0
            ? `<div class="card card--muted"><span class="page-subtitle">No outgoing pending requests. Browse <a href="/discover" data-nav><strong>Discover</strong></a> to connect with musicians.</span></div>`
            : `<div class="stack-sm">
                ${outgoing
                  .map(
                    (m) => `
                  <div class="list-row">
                    <div class="row" style="gap:10px;">
                      <div class="avatar avatar--sm">${esc(initials(m.displayName))}</div>
                      <div>
                        <strong style="color:var(--logo);">${esc(m.displayName)}</strong>
                        <div class="hint">${m.instruments.slice(0, 3).map(esc).join(", ") || "Musician"} · Pending</div>
                      </div>
                    </div>
                    <button class="btn btn--secondary btn--sm" data-req-cancel="${esc(m.id)}" type="button">Cancel request</button>
                  </div>
                `
                  )
                  .join("")}
              </div>`
        }
      </section>
    </div>
  `;

  slot.querySelectorAll("[data-req-profile]").forEach((btn) => {
    btn.onclick = () => openMusicianProfileModal(btn.dataset.reqProfile);
  });
  slot.querySelectorAll("[data-req-accept]").forEach((btn) => {
    btn.onclick = async () => {
      const uid = btn.dataset.reqAccept;
      btn.disabled = true;
      try {
        const res = await api(`/api/follow-requests/${encodeURIComponent(uid)}/accept`, { method: "POST" });
        toast(`Connected with ${res.peer.displayName}! You can now message each other.`);
        state.messagesTab = "conversations";
        await renderMessages("conversations", uid);
      } catch (err) {
        toast(err.message, true);
        btn.disabled = false;
      }
    };
  });
  slot.querySelectorAll("[data-req-decline]").forEach((btn) => {
    btn.onclick = async () => {
      btn.disabled = true;
      try {
        await api(`/api/follow-requests/${encodeURIComponent(btn.dataset.reqDecline)}/decline`, { method: "POST" });
        toast("Request declined.");
        await renderMessages("requests");
      } catch (err) {
        toast(err.message, true);
        btn.disabled = false;
      }
    };
  });
  slot.querySelectorAll("[data-req-cancel]").forEach((btn) => {
    btn.onclick = async () => {
      btn.disabled = true;
      try {
        await api(`/api/musicians/${encodeURIComponent(btn.dataset.reqCancel)}/follow`, { method: "DELETE" });
        toast("Follow request cancelled.");
        await renderMessages("requests");
      } catch (err) {
        toast(err.message, true);
        btn.disabled = false;
      }
    };
  });
}

function paintConversationsTab(slot) {
  if (state.dmConversations.length === 0) {
    slot.innerHTML = `
      <div class="empty-state">
        <h3>No connections yet</h3>
        <p>Send follow requests in Discover or accept incoming requests. Once connected, you can message each other about gigs, performances, and practice.</p>
        <a class="btn btn--primary" href="/discover" data-nav>Discover musicians</a>
      </div>
    `;
    return;
  }

  const peer = state.activeDmPeer;
  const chatOpen = Boolean(peer && state.dmChatOpen);
  document.body.classList.toggle("dm-fullscreen", chatOpen && window.innerWidth <= 780);

  slot.innerHTML = `
    <div class="dm-layout ${chatOpen ? "dm-chat-open" : ""}">
      <aside class="dm-sidebar" aria-label="Connected musicians">
        ${state.dmConversations
          .map(
            (c) => `
          <button class="dm-peer-item ${c.peer.id === state.activeDmPeerId && chatOpen ? "active" : ""}" type="button" data-dm-peer="${esc(c.peer.id)}">
            <div class="avatar avatar--sm">${esc(initials(c.peer.displayName))}</div>
            <div style="min-width:0;flex:1;">
              <div class="row-between" style="gap:6px;">
                <strong style="font-size:13.5px;color:var(--logo);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(c.peer.displayName)}</strong>
                ${c.unreadCount > 0 ? `<span class="tab-badge" style="margin-left:0;">${c.unreadCount}</span>` : ""}
              </div>
              <div class="hint" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
                ${c.lastMessage ? esc(c.lastMessage.body) : esc(c.peer.instruments.slice(0, 2).join(", ") || "Connected")}
              </div>
            </div>
          </button>
        `
          )
          .join("")}
      </aside>

      <div class="chat-card">
        ${
          chatOpen && peer
            ? `<div class="row-between" style="padding:11px 14px;border-bottom:1px solid var(--border);background:var(--surface);flex-wrap:nowrap;">
                <div class="row" style="gap:10px;min-width:0;flex:1;flex-wrap:nowrap;">
                  <button class="chat-back-btn" id="dm-back-btn" type="button" aria-label="Exit chat" title="Back to chats">←</button>
                  <div class="avatar avatar--sm">${esc(initials(peer.displayName))}</div>
                  <div style="min-width:0;">
                    <strong style="color:var(--logo);display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(peer.displayName)}</strong>
                    <div class="hint" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${[peer.instruments.slice(0, 3).join(", "), peer.genres.slice(0, 2).join(", ")].filter(Boolean).map(esc).join(" · ") || "Connected musician"}</div>
                  </div>
                </div>
                <div class="row" style="gap:6px;flex-shrink:0;">
                  <button class="btn btn--secondary btn--sm" id="dm-view-profile" type="button">Profile</button>
                  <button class="chat-close-btn" id="dm-close-btn" type="button" aria-label="Close chat" title="Exit chat">✕</button>
                </div>
              </div>
              <div class="chat-stream" id="dm-stream" aria-live="polite">
                ${renderDirectMessagesHtml(state.activeDmMessages)}
              </div>
              <div class="topic-chips" aria-label="Message topic">
                <span class="hint" style="font-weight:600;margin-right:2px;">Topic:</span>
                ${[
                  ["general", "General"],
                  ["gig", "Gig / Performance"],
                  ["practice", "Practice"],
                ]
                  .map(
                    ([id, label]) =>
                      `<button class="topic-chip ${state.dmTopic === id ? "active" : ""}" type="button" data-dm-topic="${id}">${label}</button>`
                  )
                  .join("")}
              </div>
              <form class="chat-composer" id="dm-form" style="border-top:none;">
                <input class="input" id="dm-input" placeholder="Message ${esc(peer.displayName)} about ${state.dmTopic === "gig" ? "a gig or performance" : state.dmTopic === "practice" ? "practice" : "collaborating"}..." maxlength="2000" autocomplete="off" required />
                <button class="btn btn--primary" id="dm-send" type="submit">Send</button>
              </form>`
            : `<div class="hint" style="padding:48px 24px;text-align:center;">Select a connected musician from the list to start chatting.</div>`
        }
      </div>
    </div>
  `;

  slot.querySelectorAll("[data-dm-peer]").forEach((btn) => {
    btn.onclick = () => {
      state.dmChatOpen = true;
      renderMessages("conversations", btn.dataset.dmPeer);
    };
  });

  const exitChat = () => {
    state.dmChatOpen = false;
    state.activeDmPeerId = "";
    state.activeDmPeer = null;
    state.activeDmMessages = [];
    document.body.classList.remove("dm-fullscreen");
    if (window.location.search.includes("user=")) {
      history.replaceState({}, "", "/messages");
    }
    paintConversationsTab(slot);
  };
  const backBtn = slot.querySelector("#dm-back-btn");
  if (backBtn) backBtn.onclick = exitChat;
  const closeBtn = slot.querySelector("#dm-close-btn");
  if (closeBtn) closeBtn.onclick = exitChat;

  const stream = slot.querySelector("#dm-stream");
  if (stream) stream.scrollTop = stream.scrollHeight;

  const vp = slot.querySelector("#dm-view-profile");
  if (vp && peer) vp.onclick = () => openMusicianProfileModal(peer.id);

  slot.querySelectorAll("[data-dm-topic]").forEach((btn) => {
    btn.onclick = () => {
      state.dmTopic = btn.dataset.dmTopic;
      slot.querySelectorAll("[data-dm-topic]").forEach((b) =>
        b.classList.toggle("active", b.dataset.dmTopic === state.dmTopic)
      );
      const inp = slot.querySelector("#dm-input");
      if (inp && peer) {
        inp.placeholder = `Message ${peer.displayName} about ${state.dmTopic === "gig" ? "a gig or performance" : state.dmTopic === "practice" ? "practice" : "collaborating"}...`;
        inp.focus();
      }
    };
  });

  const form = slot.querySelector("#dm-form");
  if (form && peer) {
    const input = slot.querySelector("#dm-input");
    const sendBtn = slot.querySelector("#dm-send");
    form.onsubmit = async (e) => {
      e.preventDefault();
      const text = input.value.trim();
      if (!text) return;
      sendBtn.disabled = true;
      try {
        const res = await api(`/api/direct-messages/${encodeURIComponent(peer.id)}`, {
          method: "POST",
          body: JSON.stringify({ body: text, topic: state.dmTopic }),
        });
        state.activeDmMessages.push(res.message);
        const conv = state.dmConversations.find((c) => c.peer.id === peer.id);
        if (conv) conv.lastMessage = res.message;
        input.value = "";
        stream.innerHTML = renderDirectMessagesHtml(state.activeDmMessages);
        stream.scrollTop = stream.scrollHeight;
      } catch (err) {
        toast(err.message, true);
      } finally {
        sendBtn.disabled = false;
        input.focus();
      }
    };
  }
}

// --- BAND WORKSPACE ---
async function renderBandWorkspace(bandId, keepTab = true, requestedTab = null) {
  const validTabs = new Set(["overview", "songs", "rehearsals", "chat", "members"]);
  if (requestedTab && validTabs.has(requestedTab)) {
    state.activeTab = requestedTab;
  } else if (!keepTab || state.bandData?.band?.id !== bandId) {
    state.activeTab = "overview";
    state.songSearch = "";
    state.songGenre = "";
    state.rehearsalSongSearch = "";
    state.onlineResults = [];
    state.onlineQuery = "";
    state.onlineError = "";
    state.selectedRehearsalTarget = "";
    state.chatMessages = [];
  }
  appEl.innerHTML = `<div class="container"><div class="card">Loading band workspace...</div></div>`;
  try {
    const data = await api(`/api/bands/${encodeURIComponent(bandId)}`);
    state.bandData = data;
  } catch (err) {
    appEl.innerHTML = `
      <div class="container container--narrow">
        <div class="empty-state" style="margin-top:24px;">
          <h3>Access unavailable</h3>
          <p>${esc(err.message)}</p>
          <a class="btn btn--primary" href="/dashboard" data-nav>Back to dashboard</a>
        </div>
      </div>
    `;
    return;
  }
  paintBandWorkspace();
}

function paintBandWorkspace() {
  const { band, members, songs, rehearsals, invitations } = state.bandData;
  const admin = isAdmin(band.role);
  const nowMs = Date.now();
  const upcoming = rehearsals.filter((r) => r.status === "scheduled" && new Date(r.startsAt).getTime() >= nowMs);
  const pastOrCancelled = rehearsals
    .filter((r) => r.status === "cancelled" || new Date(r.startsAt).getTime() < nowMs)
    .reverse();

  appEl.innerHTML = `
    <div class="container">
      <div class="page-header" style="margin-bottom:16px;">
        <div>
          <div class="hint" style="margin-bottom:4px;"><a href="/dashboard" data-nav>Dashboard</a> / Band workspace</div>
          <div class="row" style="gap:10px;">
            <h1 class="page-title">${esc(band.name)}</h1>
            <span class="badge ${admin ? "badge--dark" : ""}">${esc(band.role)}</span>
          </div>
          ${band.description ? `<p class="page-subtitle">${esc(band.description)}</p>` : ""}
          ${
            band.genres.length
              ? `<div class="row" style="gap:6px;margin-top:8px;">${band.genres.map((g) => `<span class="badge badge--outline">${esc(g)}</span>`).join("")}</div>`
              : ""
          }
        </div>
        <div class="row">
          ${admin ? `<button class="btn btn--secondary btn--sm" id="edit-band-btn" type="button">Edit band</button>` : ""}
          ${admin ? `<button class="btn btn--primary btn--sm" id="quick-invite-btn" type="button">Invite member</button>` : ""}
        </div>
      </div>

      <div class="tabs" role="tablist">
        ${[
          ["overview", "Overview", 0],
          ["songs", `Songs (${songs.length})`, 0],
          ["rehearsals", `Rehearsals (${upcoming.length})`, 0],
          ["chat", "Chat", state.activeTab === "chat" ? 0 : (state.bandUnread[band.id] ?? state.bandData.unreadChatCount ?? 0)],
          ["members", `Members (${members.length})`, 0],
        ]
          .map(
            ([id, label, badge]) =>
              `<button class="tab ${state.activeTab === id ? "active" : ""}" role="tab" aria-selected="${state.activeTab === id}" data-tab="${id}" type="button">${esc(label)}${badge > 0 ? `<span class="tab-badge">${badge > 99 ? "99+" : badge}</span>` : ""}</button>`
          )
          .join("")}
      </div>

      <div id="tab-content"></div>
    </div>
  `;

  appEl.querySelectorAll("[data-tab]").forEach((btn) => {
    btn.onclick = () => {
      state.activeTab = btn.dataset.tab;
      paintBandWorkspace();
    };
  });

  const eb = document.getElementById("edit-band-btn");
  if (eb) eb.onclick = () => openEditBandModal(band);
  const qi = document.getElementById("quick-invite-btn");
  if (qi) {
    qi.onclick = () => {
      state.activeTab = "members";
      paintBandWorkspace();
      openCreateInviteModal(band.id);
    };
  }

  const slot = document.getElementById("tab-content");
  if (state.activeTab === "overview") renderOverviewTab(slot, band, members, songs, upcoming, admin);
  else if (state.activeTab === "songs") renderSongsTab(slot, band, songs, admin);
  else if (state.activeTab === "rehearsals") renderRehearsalsTab(slot, band, songs, upcoming, pastOrCancelled, admin);
  else if (state.activeTab === "chat") renderChatTab(slot, band, members);
  else if (state.activeTab === "members") renderMembersTab(slot, band, members, invitations, admin);
}

function renderChatMessagesHtml(messages) {
  if (!messages.length) {
    return `<div class="hint" style="text-align:center;margin:auto;">No messages yet. Say hello to your bandmates!</div>`;
  }
  return messages
    .map((m) => {
      if (m.kind === "system") {
        return `<div class="chat-system">${esc(m.body)} · <span class="hint">${esc(fmtRelativeTime(m.createdAt))}</span></div>`;
      }
      const mine = m.senderId === state.user.id;
      return `
        <div class="chat-msg ${mine ? "chat-msg--mine" : ""}">
          ${mine ? "" : `<div class="avatar avatar--sm">${esc(initials(m.senderName))}</div>`}
          <div style="min-width:0;">
            <div class="chat-meta">
              <strong>${mine ? "You" : esc(m.senderName)}</strong>
              ${m.senderRole && isAdmin(m.senderRole) ? `<span>· ${esc(m.senderRole)}</span>` : ""}
              <span>· ${esc(fmtRelativeTime(m.createdAt))}</span>
            </div>
            <div class="chat-bubble">${esc(m.body)}</div>
          </div>
        </div>
      `;
    })
    .join("");
}

async function renderChatTab(slot, band, members) {
  slot.innerHTML = `<div class="card">Loading team chat...</div>`;
  try {
    const data = await api(`/api/bands/${encodeURIComponent(band.id)}/messages?markRead=1`);
    state.chatMessages = data.messages || [];
    state.bandUnread[band.id] = 0;
    if (state.bandData) state.bandData.unreadChatCount = 0;
    await refreshNotifications(true);
  } catch (err) {
    slot.innerHTML = `<div class="alert alert--error">${esc(err.message)}</div>`;
    return;
  }

  slot.innerHTML = `
    <div class="stack">
      <div class="row-between">
        <div class="row" style="gap:10px;">
          <button class="btn btn--secondary btn--sm" id="chat-exit-btn" type="button" title="Exit team chat">← Back</button>
          <div>
            <h2 class="section-heading" style="margin:0;">${esc(band.name)} team chat</h2>
            <div class="hint">${members.length} member(s) get alerts &amp; sound for messages and band updates.</div>
          </div>
        </div>
        <button class="btn btn--secondary btn--sm" id="chat-refresh-btn" type="button">Refresh</button>
      </div>

      <div class="chat-card">
        <div class="chat-stream" id="chat-stream" aria-live="polite">
          ${renderChatMessagesHtml(state.chatMessages)}
        </div>
        <form class="chat-composer" id="chat-form">
          <input class="input" id="chat-input" placeholder="Write a message to ${esc(band.name)}..." maxlength="2000" autocomplete="off" required />
          <button class="btn btn--primary" id="chat-send-btn" type="submit">Send</button>
        </form>
      </div>
    </div>
  `;

  const stream = slot.querySelector("#chat-stream");
  stream.scrollTop = stream.scrollHeight;

  slot.querySelector("#chat-exit-btn").onclick = () => {
    state.activeTab = "overview";
    paintBandWorkspace();
  };
  slot.querySelector("#chat-refresh-btn").onclick = () => renderChatTab(slot, band, members);

  const form = slot.querySelector("#chat-form");
  const input = slot.querySelector("#chat-input");
  const sendBtn = slot.querySelector("#chat-send-btn");
  form.onsubmit = async (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    sendBtn.disabled = true;
    try {
      const data = await api(`/api/bands/${encodeURIComponent(band.id)}/messages`, {
        method: "POST",
        body: JSON.stringify({ body: text }),
      });
      state.chatMessages.push(data.message);
      input.value = "";
      stream.innerHTML = renderChatMessagesHtml(state.chatMessages);
      stream.scrollTop = stream.scrollHeight;
    } catch (err) {
      toast(err.message, true);
    } finally {
      sendBtn.disabled = false;
      input.focus();
    }
  };
}

function renderOverviewTab(slot, band, members, songs, upcoming, admin) {
  const next = upcoming[0];
  slot.innerHTML = `
    <div class="stack-lg">
      <div class="grid-3">
        <div class="card"><div class="stat-value">${members.length}</div><div class="stat-label">Active members</div></div>
        <div class="card"><div class="stat-value">${songs.length}</div><div class="stat-label">Songs in library</div></div>
        <div class="card"><div class="stat-value">${upcoming.length}</div><div class="stat-label">Upcoming rehearsals</div></div>
      </div>

      <div class="grid-2">
        <div class="card">
          <div class="row-between" style="margin-bottom:12px;">
            <h2 class="section-heading" style="margin:0;">Next rehearsal</h2>
            <button class="btn btn--ghost btn--sm" id="ov-all-reh" type="button">View all →</button>
          </div>
          ${
            !next
              ? `<p class="page-subtitle" style="margin:0 0 14px;">No upcoming rehearsal scheduled yet.</p>
                 ${admin ? `<button class="btn btn--primary btn--sm" id="ov-sched-btn" type="button">+ Schedule rehearsal</button>` : ""}`
              : `<div style="font-weight:700;font-size:16px;color:var(--logo);">${esc(next.title)}</div>
                 <div class="hint" style="margin:4px 0 12px;">${esc(fmtDateTime(next.startsAt))} · ${esc(next.location)}</div>
                 <div class="row" style="margin-bottom:14px;">
                   <span class="badge badge--dark">${next.totals.attending} attending</span>
                   <span class="badge badge--outline">${next.totals.unavailable} unavailable</span>
                   <span class="badge badge--dashed">${next.totals.pending} pending</span>
                 </div>
                 <div class="row">
                   <button class="btn btn--sm ${next.myResponse === "attending" ? "btn--primary" : "btn--secondary"}" data-rsvp="${esc(next.id)}|attending" type="button">
                     ${next.myResponse === "attending" ? "✓ Attending" : "Attending"}
                   </button>
                   <button class="btn btn--sm ${next.myResponse === "unavailable" ? "btn--primary" : "btn--secondary"}" data-rsvp="${esc(next.id)}|unavailable" type="button">
                     Unavailable
                   </button>
                 </div>`
          }
        </div>

        <div class="card">
          <div class="row-between" style="margin-bottom:12px;">
            <h2 class="section-heading" style="margin:0;">Recent songs</h2>
            <button class="btn btn--ghost btn--sm" id="ov-all-songs" type="button">View all →</button>
          </div>
          ${
            songs.length === 0
              ? `<p class="page-subtitle" style="margin:0 0 14px;">Your band song library is empty.</p>
                 <button class="btn btn--primary btn--sm" id="ov-add-song" type="button">+ Add first song</button>`
              : `<div class="stack-sm">
                  ${songs
                    .slice(0, 4)
                    .map(
                      (s) => `
                    <div class="list-row list-row--muted" style="padding:10px 12px;">
                      <strong style="font-size:13.5px;">${esc(s.title)}</strong>
                      <span class="hint">${[s.key, s.bpm ? `${s.bpm} BPM` : ""].filter(Boolean).join(" · ") || esc(s.genre || "")}</span>
                    </div>
                  `
                    )
                    .join("")}
                </div>`
          }
        </div>
      </div>
    </div>
  `;

  slot.querySelector("#ov-all-reh").onclick = () => { state.activeTab = "rehearsals"; paintBandWorkspace(); };
  slot.querySelector("#ov-all-songs").onclick = () => { state.activeTab = "songs"; paintBandWorkspace(); };
  const sb = slot.querySelector("#ov-sched-btn");
  if (sb) sb.onclick = () => openRehearsalModal(band.id, songs, null);
  const as = slot.querySelector("#ov-add-song");
  if (as) as.onclick = () => openSongModal(band.id, null);
  bindRsvpButtons(slot, band.id);
}

function renderSongsTab(slot, band, songs, admin) {
  const genres = [...new Set(songs.map((s) => s.genre).filter(Boolean))].sort();
  const q = state.songSearch.trim().toLowerCase();
  const g = state.songGenre.toLowerCase();
  const filtered = songs.filter((s) => {
    const matchQ =
      !q ||
      s.title.toLowerCase().includes(q) ||
      s.artist.toLowerCase().includes(q) ||
      s.genre.toLowerCase().includes(q) ||
      s.key.toLowerCase().includes(q);
    const matchG = !g || s.genre.toLowerCase() === g;
    return matchQ && matchG;
  });

  slot.innerHTML = `
    <div class="stack">
      <div class="row-between">
        <div class="row" style="flex:1;min-width:220px;">
          <input class="input" id="song-search" placeholder="Search title, artist, or genre..." value="${esc(state.songSearch)}" style="max-width:300px;" />
          <select class="select" id="song-genre" style="max-width:180px;">
            <option value="">All genres</option>
            ${genres.map((gn) => `<option value="${esc(gn)}" ${state.songGenre === gn ? "selected" : ""}>${esc(gn)}</option>`).join("")}
          </select>
        </div>
        <div class="row" style="gap:8px;">
          <button class="btn btn--secondary" id="search-online-song-btn" type="button">Search online</button>
          <button class="btn btn--primary" id="add-song-btn" type="button">+ Add song</button>
        </div>
      </div>

      ${
        songs.length === 0
          ? `<div class="empty-state">
              <h3>No songs yet</h3>
              <p>Start building your band's shared song library with keys, tempos, notes, and streaming links.</p>
              <div class="row" style="justify-content:center;">
                <button class="btn btn--primary" id="empty-song-btn" type="button">+ Add your first song</button>
                <button class="btn btn--secondary" id="empty-online-btn" type="button">Search songs online</button>
              </div>
            </div>`
          : filtered.length === 0
          ? `<div class="card card--muted">No songs match your current search or filter.</div>`
          : `<div class="stack-sm">
              ${filtered
                .map(
                  (s) => `
                <div class="card" style="padding:16px 18px;">
                  <div class="song-card-layout">
                    <div class="song-card-main">
                      <div class="song-card-body">
                        ${s.artworkUrl ? `<img class="album-art" decoding="async" src="${esc(s.artworkUrl)}" alt="" loading="lazy" />` : ""}
                        <div style="min-width:0;flex:1;">
                          <div class="row" style="gap:8px;">
                            <button class="song-title-btn" data-open-song="${esc(s.id)}" type="button">${esc(s.title)}</button>
                            ${s.artist ? `<span class="hint">by ${esc(s.artist)}</span>` : ""}
                          </div>
                          <div class="row" style="gap:6px;margin-top:8px;">
                            ${s.key ? `<span class="badge badge--outline">Key: ${esc(s.key)}</span>` : ""}
                            ${s.bpm ? `<span class="badge badge--outline">${s.bpm} BPM</span>` : ""}
                            ${s.genre ? `<span class="badge">${esc(s.genre)}</span>` : ""}
                            ${s.difficulty ? `<span class="badge badge--dashed">${esc(s.difficulty)}</span>` : ""}
                          </div>
                          ${s.notes ? `<p class="page-subtitle" style="margin:8px 0 0;font-size:13px;">${esc(s.notes)}</p>` : ""}
                        </div>
                      </div>
                      ${renderInlinePlayLinks(s)}
                    </div>
                    <div class="song-card-actions">
                      <button class="btn btn--secondary btn--sm" data-open-song="${esc(s.id)}" type="button">Details</button>
                      <button class="btn btn--secondary btn--sm" data-edit-song="${esc(s.id)}" type="button">Edit</button>
                      ${admin ? `<button class="btn btn--danger btn--sm" data-del-song="${esc(s.id)}" type="button">Delete</button>` : ""}
                    </div>
                  </div>
                </div>
              `
                )
                .join("")}
            </div>`
      }
    </div>
  `;

  bindPreviewButtons(slot, (btn) => findTrackByPreviewUrl(btn.dataset.previewUrl));
  const so = slot.querySelector("#search-online-song-btn");
  if (so) so.onclick = () => openOnlineSongModal(band.id, null);
  const eo = slot.querySelector("#empty-online-btn");
  if (eo) eo.onclick = () => openOnlineSongModal(band.id, null);

  const searchInp = slot.querySelector("#song-search");
  searchInp.oninput = (e) => {
    state.songSearch = e.target.value;
    const pos = e.target.selectionStart;
    renderSongsTab(slot, band, songs, admin);
    const nextInp = slot.querySelector("#song-search");
    nextInp.focus();
    nextInp.setSelectionRange(pos, pos);
  };
  slot.querySelector("#song-genre").onchange = (e) => {
    state.songGenre = e.target.value;
    renderSongsTab(slot, band, songs, admin);
  };
  slot.querySelector("#add-song-btn").onclick = () => openSongModal(band.id, null);
  const es = slot.querySelector("#empty-song-btn");
  if (es) es.onclick = () => openSongModal(band.id, null);

  slot.querySelectorAll("[data-open-song]").forEach((btn) => {
    btn.onclick = () => {
      const s = songs.find((x) => x.id === btn.dataset.openSong);
      if (s) openSongDetailsModal(s, band.id, admin);
    };
  });
  slot.querySelectorAll("[data-edit-song]").forEach((btn) => {
    btn.onclick = () => {
      const s = songs.find((x) => x.id === btn.dataset.editSong);
      if (s) openSongModal(band.id, s);
    };
  });
  slot.querySelectorAll("[data-del-song]").forEach((btn) => {
    btn.onclick = async () => {
      const s = songs.find((x) => x.id === btn.dataset.delSong);
      if (!s || !confirm(`Remove "${s.title}" from the band library?`)) return;
      try {
        await api(`/api/bands/${encodeURIComponent(band.id)}/songs/${encodeURIComponent(s.id)}`, {
          method: "DELETE",
        });
        toast(`Removed "${s.title}".`);
        renderBandWorkspace(band.id, true);
      } catch (err) {
        toast(err.message, true);
      }
    };
  });
}

function renderRehearsalCard(r, band, songs, admin, isPastOrCancelled) {
  const expanded = state.expandedAttendance.has(r.id);
  const isCancelled = r.status === "cancelled";
  return `
    <div class="card ${isCancelled ? "card--muted" : ""}">
      <div class="row-between" style="align-items:flex-start;">
        <div>
          <div class="row" style="gap:8px;">
            <strong style="font-size:16px;color:var(--logo);${isCancelled ? "text-decoration:line-through;opacity:0.7;" : ""}">${esc(r.title)}</strong>
            ${isCancelled ? `<span class="badge badge--outline">Cancelled</span>` : ""}
          </div>
          <div class="hint" style="margin-top:4px;">
            ${esc(fmtDateTime(r.startsAt))}${r.endsAt ? ` – ${esc(fmtTimeOnly(r.endsAt))}` : ""} · ${esc(r.location)}
          </div>
          ${r.notes ? `<p class="page-subtitle" style="margin:8px 0 0;font-size:13px;">${esc(r.notes)}</p>` : ""}
          <div class="row" style="gap:6px;margin-top:10px;">
            <span class="hint" style="font-weight:600;">Songs:</span>
            ${r.songs
              .map(
                (s) =>
                  `<button class="song-chip-btn" type="button" data-reh-song="${esc(s.id)}" data-reh-id="${esc(r.id)}" title="View song details &amp; play on Spotify, Apple Music, or YT Music"><span>${esc(s.title)}</span>${s.key ? `<span class="song-chip-meta">· ${esc(s.key)}</span>` : ""}</button>`
              )
              .join("")}
            ${
              !isCancelled
                ? `<button class="btn btn--ghost btn--sm" style="height:26px;padding:0 9px;font-size:12px;" type="button" data-add-song-to-reh="${esc(r.id)}">+ Add song</button>`
                : ""
            }
          </div>
        </div>
        ${
          admin && !isCancelled
            ? `<div class="row">
                <button class="btn btn--secondary btn--sm" data-edit-reh="${esc(r.id)}" type="button">Edit</button>
                <button class="btn btn--danger btn--sm" data-cancel-reh="${esc(r.id)}" type="button">Cancel</button>
              </div>`
            : ""
        }
      </div>

      <hr class="divider" style="margin:14px 0;" />

      <div class="row-between">
        <div class="row" style="gap:8px;">
          ${
            !isCancelled && !isPastOrCancelled
              ? `<button class="btn btn--sm ${r.myResponse === "attending" ? "btn--primary" : "btn--secondary"}" data-rsvp="${esc(r.id)}|attending" type="button">
                  ${r.myResponse === "attending" ? "✓ Attending" : "Attending"}
                </button>
                <button class="btn btn--sm ${r.myResponse === "unavailable" ? "btn--primary" : "btn--secondary"}" data-rsvp="${esc(r.id)}|unavailable" type="button">
                  Unavailable
                </button>`
              : statusBadge(r.myResponse)
          }
        </div>

        <button class="btn btn--ghost btn--sm" data-toggle-att="${esc(r.id)}" type="button">
          ${r.totals.attending} attending · ${r.totals.unavailable} unavailable · ${r.totals.pending} pending ${expanded ? "▴" : "▾"}
        </button>
      </div>

      ${
        expanded
          ? `<div class="stack-sm" style="margin-top:12px;padding-top:12px;border-top:1px solid var(--border);">
              ${r.responses
                .map(
                  (m) => `
                <div class="row-between" style="font-size:13px;">
                  <div class="row" style="gap:8px;">
                    <div class="avatar avatar--sm">${esc(initials(m.displayName))}</div>
                    <span><strong>${esc(m.displayName)}</strong> ${m.instruments.length ? `<span class="hint">· ${esc(m.instruments.join(", "))}</span>` : ""}</span>
                  </div>
                  ${statusBadge(m.response)}
                </div>
              `
                )
                .join("")}
            </div>`
          : ""
      }
    </div>
  `;
}

function renderOnlineResultCard(t, idx, targetOptionsHtml, showTargetSelect) {
  const isPlaying = activePreviewUrl && activePreviewUrl === t.previewUrl;
  const dur = fmtDuration(t.durationMs);
  return `
    <div class="online-result-row">
      <div class="online-result-main">
        ${t.artworkUrl ? `<img class="album-art" decoding="async" src="${esc(t.artworkUrl)}" alt="" loading="lazy" />` : `<div class="album-art"></div>`}
        <div style="min-width:0;flex:1;">
          <div class="row" style="gap:8px;">
            <strong style="font-size:14.5px;color:var(--logo);">${esc(t.title)}</strong>
            <span class="hint">by ${esc(t.artist)}</span>
          </div>
          <div class="row" style="gap:6px;margin-top:5px;">
            ${t.album ? `<span class="badge">${esc(t.album)}</span>` : ""}
            ${t.genre ? `<span class="badge badge--outline">${esc(t.genre)}</span>` : ""}
            ${dur ? `<span class="badge badge--dashed">${esc(dur)}</span>` : ""}
          </div>
          <div class="play-links-row">
            ${
              t.previewUrl
                ? `<button class="preview-btn ${isPlaying ? "playing" : ""}" type="button" data-preview-url="${esc(t.previewUrl)}">${isPlaying ? "■ Stop" : "▶ Preview"}</button>`
                : ""
            }
            <a class="play-link-sm" href="${esc(t.spotifyUrl)}" target="_blank" rel="noopener noreferrer">${STREAM_ICONS.spotify}<span>Spotify</span></a>
            <a class="play-link-sm" href="${esc(t.appleMusicUrl)}" target="_blank" rel="noopener noreferrer">${STREAM_ICONS.apple}<span>Apple Music ↗</span></a>
            <a class="play-link-sm" href="${esc(t.youtubeMusicUrl)}" target="_blank" rel="noopener noreferrer">${STREAM_ICONS.youtube}<span>YT Music</span></a>
          </div>
        </div>
      </div>
      <div class="row" style="gap:8px;">
        ${showTargetSelect ? `<select class="select target-select-compact" data-target-select="${idx}">${targetOptionsHtml}</select>` : ""}
        <button class="btn btn--primary btn--sm" type="button" data-add-online="${idx}">+ Add</button>
      </div>
    </div>
  `;
}

function renderRehearsalsTab(slot, band, songs, upcoming, pastOrCancelled, admin) {
  if (!state.selectedRehearsalTarget && upcoming.length > 0) {
    state.selectedRehearsalTarget = upcoming[0].id;
  }
  const rq = state.rehearsalSongSearch.trim().toLowerCase();
  const mode = state.rehearsalSearchMode;
  const matchingLibrarySongs =
    mode === "library" && rq
      ? songs.filter(
          (s) =>
            s.title.toLowerCase().includes(rq) ||
            s.artist.toLowerCase().includes(rq) ||
            s.genre.toLowerCase().includes(rq) ||
            s.key.toLowerCase().includes(rq)
        )
      : [];

  const targetOptionsHtml = [
    ...upcoming.map(
      (u) =>
        `<option value="${esc(u.id)}" ${state.selectedRehearsalTarget === u.id ? "selected" : ""}>Add to: ${esc(u.title)}</option>`
    ),
    `<option value="__library__" ${state.selectedRehearsalTarget === "__library__" || upcoming.length === 0 ? "selected" : ""}>Song library only</option>`,
  ].join("");

  slot.innerHTML = `
    <div class="stack-lg">
      <div class="row-between">
        <div>
          <h2 class="section-heading" style="margin:0;">Upcoming rehearsals (${upcoming.length})</h2>
        </div>
        ${admin ? `<button class="btn btn--primary" id="add-reh-btn" type="button">+ Schedule rehearsal</button>` : ""}
      </div>

      <div class="search-results-panel stack-sm">
        <div class="row-between">
          <div class="row" style="gap:10px;">
            <label class="label" for="reh-song-search" style="margin:0;">Search &amp; add any song</label>
            <div class="seg-toggle" role="tablist" aria-label="Search source">
              <button class="seg-btn ${mode === "online" ? "active" : ""}" type="button" data-search-mode="online">Online catalog</button>
              <button class="seg-btn ${mode === "library" ? "active" : ""}" type="button" data-search-mode="library">Band library (${songs.length})</button>
            </div>
          </div>
          ${
            (mode === "online" && (state.onlineQuery || state.onlineResults.length)) || (mode === "library" && rq)
              ? `<button class="btn btn--ghost btn--sm" id="reh-song-clear" type="button">Clear</button>`
              : `<span class="hint">${mode === "online" ? "Search any song worldwide, preview it, open on Spotify / Apple Music / YT Music, and add to a rehearsal" : "Filter your band's saved songs"}</span>`
          }
        </div>

        <form id="reh-song-search-form" class="row" style="gap:8px;flex-wrap:nowrap;">
          <input class="input" id="reh-song-search" type="search"
            placeholder="${mode === "online" ? "Search any song or artist online (e.g. Bohemian Rhapsody, Yellow, Blinding Lights)..." : "Search band library by title, artist, key, or genre..."}"
            value="${esc(mode === "online" ? state.onlineQuery : state.rehearsalSongSearch)}" />
          ${mode === "online" ? `<button class="btn btn--primary" id="reh-online-submit" type="submit" ${state.onlineLoading ? "disabled" : ""}>${state.onlineLoading ? "Searching..." : "Search"}</button>` : ""}
        </form>

        ${
          mode === "online"
            ? state.onlineError
              ? `<div class="alert alert--error">${esc(state.onlineError)}</div>`
              : state.onlineLoading
              ? `<div class="hint" style="padding:6px 2px;">Searching global music catalog...</div>`
              : state.onlineResults.length
              ? `<div class="stack-sm" style="margin-top:4px;">
                  <div class="hint">${state.onlineResults.length} online result(s) for "<strong>${esc(state.onlineQuery)}</strong>"</div>
                  ${state.onlineResults.map((t, idx) => renderOnlineResultCard(t, idx, targetOptionsHtml, true)).join("")}
                </div>`
              : state.onlineQuery
              ? `<div class="hint" style="padding:4px 2px;">No online songs found for "${esc(state.onlineQuery)}". Try another title or artist.</div>`
              : ""
            : rq
            ? matchingLibrarySongs.length === 0
              ? `<div class="hint" style="padding:4px 2px;">No songs in ${esc(band.name)}'s library match "${esc(state.rehearsalSongSearch)}". Try switching to <strong>Online catalog</strong>.</div>`
              : `<div class="stack-sm" style="margin-top:4px;">
                  ${matchingLibrarySongs
                    .map(
                      (s) => `
                    <div class="online-result-row">
                      <div class="online-result-main">
                        ${s.artworkUrl ? `<img class="album-art" decoding="async" src="${esc(s.artworkUrl)}" alt="" loading="lazy" />` : ""}
                        <div style="min-width:0;flex:1;">
                          <div class="row" style="gap:8px;">
                            <button class="song-title-btn" data-reh-song="${esc(s.id)}" type="button">${esc(s.title)}</button>
                            ${s.artist ? `<span class="hint">by ${esc(s.artist)}</span>` : ""}
                          </div>
                          <div class="row" style="gap:6px;margin-top:6px;">
                            ${s.key ? `<span class="badge badge--outline">Key: ${esc(s.key)}</span>` : ""}
                            ${s.bpm ? `<span class="badge badge--outline">${s.bpm} BPM</span>` : ""}
                            ${s.genre ? `<span class="badge">${esc(s.genre)}</span>` : ""}
                            ${s.difficulty ? `<span class="badge badge--dashed">${esc(s.difficulty)}</span>` : ""}
                          </div>
                          ${s.notes ? `<p class="hint" style="margin:6px 0 0;color:var(--text-secondary);">${esc(s.notes)}</p>` : ""}
                          ${renderInlinePlayLinks(s)}
                        </div>
                      </div>
                      <button class="btn btn--secondary btn--sm" data-reh-song="${esc(s.id)}" type="button">Details</button>
                    </div>
                  `
                    )
                    .join("")}
                </div>`
            : ""
        }
      </div>

      ${
        upcoming.length === 0
          ? `<div class="empty-state">
              <h3>No upcoming rehearsals</h3>
              <p>${admin ? "Schedule a session with date, time, location, and optional linked songs." : "A band administrator hasn't scheduled the next rehearsal yet."}</p>
              ${admin ? `<button class="btn btn--primary" id="empty-reh-btn" type="button">+ Schedule rehearsal</button>` : ""}
            </div>`
          : `<div class="stack">${upcoming.map((r) => renderRehearsalCard(r, band, songs, admin, false)).join("")}</div>`
      }

      ${
        pastOrCancelled.length
          ? `<section>
              <h2 class="section-heading">Past &amp; cancelled (${pastOrCancelled.length})</h2>
              <div class="stack">${pastOrCancelled.map((r) => renderRehearsalCard(r, band, songs, admin, true)).join("")}</div>
            </section>`
          : ""
      }
    </div>
  `;

  bindPreviewButtons(slot, (btn) => findTrackByPreviewUrl(btn.dataset.previewUrl));

  slot.querySelectorAll("[data-search-mode]").forEach((btn) => {
    btn.onclick = () => {
      state.rehearsalSearchMode = btn.dataset.searchMode;
      renderRehearsalsTab(slot, band, songs, upcoming, pastOrCancelled, admin);
      const inp = slot.querySelector("#reh-song-search");
      if (inp) inp.focus();
    };
  });

  const searchForm = slot.querySelector("#reh-song-search-form");
  const rehSearch = slot.querySelector("#reh-song-search");
  if (mode === "online") {
    searchForm.onsubmit = async (e) => {
      e.preventDefault();
      const q = rehSearch.value.trim();
      if (q.length < 2) {
        state.onlineError = "Enter at least 2 characters to search.";
        renderRehearsalsTab(slot, band, songs, upcoming, pastOrCancelled, admin);
        return;
      }
      state.onlineQuery = q;
      state.onlineLoading = true;
      state.onlineError = "";
      renderRehearsalsTab(slot, band, songs, upcoming, pastOrCancelled, admin);
      try {
        const data = await api(`/api/music/search?q=${encodeURIComponent(q)}`);
        state.onlineResults = data.results || [];
      } catch (err) {
        state.onlineResults = [];
        state.onlineError = err.message;
      } finally {
        state.onlineLoading = false;
        renderRehearsalsTab(slot, band, songs, upcoming, pastOrCancelled, admin);
      }
    };
  } else {
    searchForm.onsubmit = (e) => e.preventDefault();
    rehSearch.oninput = (e) => {
      state.rehearsalSongSearch = e.target.value;
      const pos = e.target.selectionStart;
      renderRehearsalsTab(slot, band, songs, upcoming, pastOrCancelled, admin);
      const next = slot.querySelector("#reh-song-search");
      if (next) {
        next.focus();
        try { next.setSelectionRange(pos, pos); } catch {}
      }
    };
  }

  const rehClear = slot.querySelector("#reh-song-clear");
  if (rehClear) {
    rehClear.onclick = () => {
      state.rehearsalSongSearch = "";
      state.onlineQuery = "";
      state.onlineResults = [];
      state.onlineError = "";
      renderRehearsalsTab(slot, band, songs, upcoming, pastOrCancelled, admin);
    };
  }

  slot.querySelectorAll("[data-target-select]").forEach((sel) => {
    sel.onchange = () => {
      state.selectedRehearsalTarget = sel.value;
      slot.querySelectorAll("[data-target-select]").forEach((other) => {
        other.value = sel.value;
      });
    };
  });

  slot.querySelectorAll("[data-add-online]").forEach((btn) => {
    btn.onclick = async () => {
      const idx = Number(btn.dataset.addOnline);
      const track = state.onlineResults[idx];
      if (!track) return;
      const sel = slot.querySelector(`[data-target-select="${idx}"]`);
      const target = sel ? sel.value : upcoming[0]?.id || "__library__";
      btn.disabled = true;
      btn.textContent = "Adding...";
      const songPayload = {
        title: track.title,
        artist: track.artist,
        album: track.album,
        genre: track.genre,
        appleMusicUrl: track.appleMusicUrl,
        spotifyUrl: track.spotifyUrl,
        youtubeMusicUrl: track.youtubeMusicUrl,
        artworkUrl: track.artworkUrl,
        previewUrl: track.previewUrl,
        referenceUrl: track.appleMusicUrl,
      };
      try {
        if (target && target !== "__library__") {
          const data = await api(
            `/api/bands/${encodeURIComponent(band.id)}/rehearsals/${encodeURIComponent(target)}/songs`,
            { method: "POST", body: JSON.stringify({ song: songPayload }) }
          );
          toast(`Added "${track.title}" to ${data.rehearsal.title}.`);
        } else {
          await api(`/api/bands/${encodeURIComponent(band.id)}/songs`, {
            method: "POST",
            body: JSON.stringify(songPayload),
          });
          toast(`Added "${track.title}" to the band song library.`);
        }
        await renderBandWorkspace(band.id, true);
      } catch (err) {
        toast(err.message, true);
        btn.disabled = false;
        btn.textContent = "+ Add";
      }
    };
  });

  slot.querySelectorAll("[data-add-song-to-reh]").forEach((btn) => {
    btn.onclick = () => {
      const reh = [...upcoming, ...pastOrCancelled].find((x) => x.id === btn.dataset.addSongToReh);
      if (reh) openOnlineSongModal(band.id, reh);
    };
  });

  slot.querySelectorAll("[data-reh-song]").forEach((btn) => {
    btn.onclick = () => {
      const sid = btn.dataset.rehSong;
      const rid = btn.dataset.rehId || "";
      const rehCtx = rid ? [...upcoming, ...pastOrCancelled].find((x) => x.id === rid) : null;
      const fullSong =
        songs.find((x) => x.id === sid) ||
        [...upcoming, ...pastOrCancelled].flatMap((r) => r.songs || []).find((x) => x.id === sid);
      if (fullSong) openSongDetailsModal(fullSong, band.id, admin, rehCtx);
    };
  });

  const ar = slot.querySelector("#add-reh-btn");
  if (ar) ar.onclick = () => openRehearsalModal(band.id, songs, null);
  const er = slot.querySelector("#empty-reh-btn");
  if (er) er.onclick = () => openRehearsalModal(band.id, songs, null);

  bindRsvpButtons(slot, band.id);

  slot.querySelectorAll("[data-toggle-att]").forEach((btn) => {
    btn.onclick = () => {
      const id = btn.dataset.toggleAtt;
      if (state.expandedAttendance.has(id)) state.expandedAttendance.delete(id);
      else state.expandedAttendance.add(id);
      paintBandWorkspace();
    };
  });

  slot.querySelectorAll("[data-edit-reh]").forEach((btn) => {
    btn.onclick = () => {
      const r = [...upcoming, ...pastOrCancelled].find((x) => x.id === btn.dataset.editReh);
      if (r) openRehearsalModal(band.id, songs, r);
    };
  });

  slot.querySelectorAll("[data-cancel-reh]").forEach((btn) => {
    btn.onclick = async () => {
      const r = upcoming.find((x) => x.id === btn.dataset.cancelReh);
      if (!r || !confirm(`Cancel "${r.title}"? Members will see it marked as cancelled.`)) return;
      try {
        await api(`/api/bands/${encodeURIComponent(band.id)}/rehearsals/${encodeURIComponent(r.id)}/cancel`, {
          method: "POST",
        });
        toast("Rehearsal cancelled.");
        renderBandWorkspace(band.id, true);
      } catch (err) {
        toast(err.message, true);
      }
    };
  });
}

function renderMembersTab(slot, band, members, invitations, admin) {
  slot.innerHTML = `
    <div class="stack-lg">
      <section>
        <div class="row-between" style="margin-bottom:12px;">
          <h2 class="section-heading" style="margin:0;">Band members (${members.length})</h2>
          ${
            band.role !== "owner"
              ? `<button class="btn btn--danger btn--sm" id="leave-band-btn" type="button">Leave band</button>`
              : ""
          }
        </div>
        <div class="grid-2">
          ${members
            .map(
              (m) => `
            <div class="card" style="padding:16px;">
              <div class="row-between" style="align-items:flex-start;">
                <div class="row" style="gap:12px;">
                  <div class="avatar">${esc(initials(m.displayName))}</div>
                  <div>
                    <div class="row" style="gap:8px;">
                      <button class="song-title-btn" data-open-member="${esc(m.userId)}" type="button">${esc(m.displayName)}</button>
                      <span class="badge ${isAdmin(m.role) ? "badge--dark" : ""}">${esc(m.role)}</span>
                    </div>
                    ${m.location || m.experienceLevel ? `<div class="hint">${[m.experienceLevel, m.location].filter(Boolean).map(esc).join(" · ")}</div>` : ""}
                  </div>
                </div>
                ${
                  admin && m.userId !== state.user.id && m.role !== "owner"
                    ? `<div class="row" style="gap:6px;">
                        ${band.role === "owner" ? `<button class="btn btn--ghost btn--sm" data-transfer="${esc(m.userId)}" type="button" title="Make owner">Make owner</button>` : ""}
                        <button class="btn btn--danger btn--sm" data-remove-member="${esc(m.userId)}" type="button">Remove</button>
                      </div>`
                    : ""
                }
              </div>
              ${
                m.instruments.length || m.genres.length
                  ? `<div class="row" style="gap:6px;margin-top:10px;">
                      ${m.instruments.map((i) => `<span class="badge badge--outline">${esc(i)}</span>`).join("")}
                      ${m.genres.map((g) => `<span class="badge">${esc(g)}</span>`).join("")}
                    </div>`
                  : ""
              }
              ${m.bio ? `<p class="page-subtitle" style="margin:8px 0 0;font-size:13px;">${esc(m.bio)}</p>` : ""}
            </div>
          `
            )
            .join("")}
        </div>
      </section>

      ${
        admin
          ? `<section>
              <div class="row-between" style="margin-bottom:12px;">
                <h2 class="section-heading" style="margin:0;">Invitations</h2>
                <button class="btn btn--primary btn--sm" id="create-inv-btn" type="button">+ Generate invite link</button>
              </div>
              ${
                invitations.length === 0
                  ? `<div class="card card--muted"><span class="page-subtitle">No invitation links generated yet.</span></div>`
                  : `<div class="stack-sm">
                      ${invitations
                        .map((inv) => {
                          const link = `${window.location.origin}/invite/${inv.code}`;
                          return `
                          <div class="list-row">
                            <div class="stack-sm" style="gap:4px;">
                              <div class="row" style="gap:8px;">
                                <span class="code-pill">${esc(inv.code)}</span>
                                <span class="badge ${inv.valid ? "badge--dark" : "badge--dashed"}">${inv.valid ? "Active" : inv.revokedAt ? "Revoked" : "Expired"}</span>
                              </div>
                              <div class="hint">Expires ${esc(fmtShortDate(inv.expiresAt))} · Used ${inv.usedCount}${inv.maxUses ? `/${inv.maxUses}` : ""} time(s)</div>
                            </div>
                            <div class="row">
                              ${inv.valid ? `<button class="btn btn--secondary btn--sm" data-copy-link="${esc(link)}" type="button">Copy link</button>` : ""}
                              ${inv.valid ? `<button class="btn btn--danger btn--sm" data-revoke-inv="${esc(inv.id)}" type="button">Revoke</button>` : ""}
                            </div>
                          </div>
                        `;
                        })
                        .join("")}
                    </div>`
              }
            </section>`
          : ""
      }
    </div>
  `;

  const ci = slot.querySelector("#create-inv-btn");
  if (ci) ci.onclick = () => openCreateInviteModal(band.id);

  slot.querySelectorAll("[data-open-member]").forEach((btn) => {
    btn.onclick = () => openMusicianProfileModal(btn.dataset.openMember);
  });

  slot.querySelectorAll("[data-copy-link]").forEach((btn) => {
    btn.onclick = async () => {
      try {
        await navigator.clipboard.writeText(btn.dataset.copyLink);
        toast("Invitation link copied.");
      } catch {
        prompt("Copy this invite link:", btn.dataset.copyLink);
      }
    };
  });

  slot.querySelectorAll("[data-revoke-inv]").forEach((btn) => {
    btn.onclick = async () => {
      if (!confirm("Revoke this invitation? Anyone using it will no longer be able to join.")) return;
      try {
        await api(`/api/bands/${encodeURIComponent(band.id)}/invitations/${encodeURIComponent(btn.dataset.revokeInv)}/revoke`, {
          method: "POST",
        });
        toast("Invitation revoked.");
        renderBandWorkspace(band.id, true);
      } catch (err) {
        toast(err.message, true);
      }
    };
  });

  slot.querySelectorAll("[data-remove-member]").forEach((btn) => {
    btn.onclick = async () => {
      const m = members.find((x) => x.userId === btn.dataset.removeMember);
      if (!m || !confirm(`Remove ${m.displayName} from ${band.name}?`)) return;
      try {
        await api(`/api/bands/${encodeURIComponent(band.id)}/members/${encodeURIComponent(m.userId)}`, {
          method: "DELETE",
        });
        toast(`Removed ${m.displayName}.`);
        renderBandWorkspace(band.id, true);
      } catch (err) {
        toast(err.message, true);
      }
    };
  });

  slot.querySelectorAll("[data-transfer]").forEach((btn) => {
    btn.onclick = async () => {
      const m = members.find((x) => x.userId === btn.dataset.transfer);
      if (!m || !confirm(`Transfer band ownership to ${m.displayName}? You will become a regular member.`)) return;
      try {
        await api(`/api/bands/${encodeURIComponent(band.id)}/transfer-ownership`, {
          method: "POST",
          body: JSON.stringify({ newOwnerId: m.userId }),
        });
        toast(`Ownership transferred to ${m.displayName}.`);
        renderBandWorkspace(band.id, true);
      } catch (err) {
        toast(err.message, true);
      }
    };
  });

  const lb = slot.querySelector("#leave-band-btn");
  if (lb) {
    lb.onclick = async () => {
      if (!confirm(`Leave ${band.name}? You will need a new invitation to rejoin.`)) return;
      try {
        await api(`/api/bands/${encodeURIComponent(band.id)}/members/${encodeURIComponent(state.user.id)}`, {
          method: "DELETE",
        });
        toast(`You left ${band.name}.`);
        navigate("/dashboard");
      } catch (err) {
        toast(err.message, true);
      }
    };
  }
}

function bindRsvpButtons(container, bandId) {
  container.querySelectorAll("[data-rsvp]").forEach((btn) => {
    btn.onclick = async () => {
      const [rehId, response] = btn.dataset.rsvp.split("|");
      btn.disabled = true;
      try {
        await api(`/api/bands/${encodeURIComponent(bandId)}/rehearsals/${encodeURIComponent(rehId)}/attendance`, {
          method: "PUT",
          body: JSON.stringify({ response }),
        });
        toast(`Response updated: ${response}.`);
        renderBandWorkspace(bandId, true);
      } catch (err) {
        toast(err.message, true);
        btn.disabled = false;
      }
    };
  });
}

// --- MODALS ---
function openEditBandModal(band) {
  openModal(
    "Edit band profile",
    `
      <div id="eb-err"></div>
      <form id="eb-form" class="stack">
        <div class="field">
          <label class="label" for="eb-name">Band name</label>
          <input class="input" id="eb-name" name="name" value="${esc(band.name)}" required />
        </div>
        <div class="field">
          <label class="label" for="eb-desc">Description</label>
          <textarea class="textarea" id="eb-desc" name="description">${esc(band.description)}</textarea>
        </div>
        <div class="field">
          <label class="label" for="eb-genres">Genres</label>
          <input class="input" id="eb-genres" name="genres" value="${esc(band.genres.join(", "))}" />
        </div>
        <div class="row" style="justify-content:flex-end;">
          <button class="btn btn--secondary" type="button" id="eb-cancel">Cancel</button>
          <button class="btn btn--primary" type="submit" id="eb-save">Save changes</button>
        </div>
      </form>
    `,
    (body, close) => {
      body.querySelector("#eb-cancel").onclick = close;
      const form = body.querySelector("#eb-form");
      form.onsubmit = async (e) => {
        e.preventDefault();
        try {
          await api(`/api/bands/${encodeURIComponent(band.id)}`, {
            method: "PUT",
            body: JSON.stringify({
              name: form.name.value,
              description: form.description.value,
              genres: form.genres.value,
            }),
          });
          close();
          toast("Band profile updated.");
          renderBandWorkspace(band.id, true);
        } catch (err) {
          body.querySelector("#eb-err").innerHTML = `<div class="alert alert--error" style="margin-bottom:12px;">${esc(err.message)}</div>`;
        }
      };
    }
  );
}

function openCreateInviteModal(bandId) {
  openModal(
    "Generate invitation link",
    `
      <div id="ci-err"></div>
      <form id="ci-form" class="stack">
        <div class="grid-2">
          <div class="field">
            <label class="label" for="ci-days">Expires after (days)</label>
            <input class="input" id="ci-days" name="expiresInDays" type="number" min="1" max="90" value="7" />
          </div>
          <div class="field">
            <label class="label" for="ci-max">Max uses (optional)</label>
            <input class="input" id="ci-max" name="maxUses" type="number" min="1" max="500" placeholder="Unlimited" />
          </div>
        </div>
        <div class="row" style="justify-content:flex-end;">
          <button class="btn btn--secondary" type="button" id="ci-cancel">Cancel</button>
          <button class="btn btn--primary" type="submit">Generate link</button>
        </div>
      </form>
    `,
    (body, close) => {
      body.querySelector("#ci-cancel").onclick = close;
      body.querySelector("#ci-form").onsubmit = async (e) => {
        e.preventDefault();
        const form = e.target;
        try {
          const data = await api(`/api/bands/${encodeURIComponent(bandId)}/invitations`, {
            method: "POST",
            body: JSON.stringify({
              expiresInDays: form.expiresInDays.value,
              maxUses: form.maxUses.value,
            }),
          });
          close();
          const link = `${window.location.origin}/invite/${data.invitation.code}`;
          try {
            await navigator.clipboard.writeText(link);
            toast("Invite link generated & copied!");
          } catch {
            toast("Invite link generated.");
          }
          renderBandWorkspace(bandId, true);
        } catch (err) {
          body.querySelector("#ci-err").innerHTML = `<div class="alert alert--error" style="margin-bottom:12px;">${esc(err.message)}</div>`;
        }
      };
    }
  );
}

function openOnlineSongModal(bandId, rehearsal = null) {
  let results = [];
  const title = rehearsal ? `Add song to ${rehearsal.title}` : "Search songs online";
  openModal(
    title,
    `
      <div class="stack">
        <p class="hint" style="margin:-8px 0 0;">
          Search any song available online. Preview 30 seconds, open on Spotify / Apple Music / YT Music, and add it directly${rehearsal ? " to this rehearsal" : " to your band library"}.
        </p>
        <form id="om-form" class="row" style="gap:8px;flex-wrap:nowrap;">
          <input class="input" id="om-q" type="search" placeholder="Song title or artist..." required />
          <button class="btn btn--primary" id="om-go" type="submit">Search</button>
        </form>
        <div id="om-status"></div>
        <div id="om-results" class="stack-sm"></div>
      </div>
    `,
    (body, close) => {
      const input = body.querySelector("#om-q");
      const goBtn = body.querySelector("#om-go");
      const statusEl = body.querySelector("#om-status");
      const resultsEl = body.querySelector("#om-results");
      setTimeout(() => input.focus(), 40);

      body.querySelector("#om-form").onsubmit = async (e) => {
        e.preventDefault();
        const q = input.value.trim();
        if (q.length < 2) {
          statusEl.innerHTML = `<div class="alert alert--error">Enter at least 2 characters.</div>`;
          return;
        }
        goBtn.disabled = true;
        goBtn.textContent = "Searching...";
        statusEl.innerHTML = `<div class="hint">Searching global catalog...</div>`;
        resultsEl.innerHTML = "";
        try {
          const data = await api(`/api/music/search?q=${encodeURIComponent(q)}`);
          results = data.results || [];
          statusEl.innerHTML = results.length
            ? `<div class="hint">${results.length} result(s) for "<strong>${esc(q)}</strong>"</div>`
            : `<div class="hint">No results found for "${esc(q)}".</div>`;
          resultsEl.innerHTML = results.map((t, i) => renderOnlineResultCard(t, i, "", false)).join("");
          bindPreviewButtons(resultsEl, (btn) => results.find((x) => x.previewUrl === btn.dataset.previewUrl) || null);
          resultsEl.querySelectorAll("[data-add-online]").forEach((btn) => {
            btn.onclick = async () => {
              const t = results[Number(btn.dataset.addOnline)];
              if (!t) return;
              btn.disabled = true;
              btn.textContent = "Adding...";
              const songPayload = {
                title: t.title,
                artist: t.artist,
                album: t.album,
                genre: t.genre,
                appleMusicUrl: t.appleMusicUrl,
                spotifyUrl: t.spotifyUrl,
                youtubeMusicUrl: t.youtubeMusicUrl,
                artworkUrl: t.artworkUrl,
                previewUrl: t.previewUrl,
                referenceUrl: t.appleMusicUrl,
              };
              try {
                if (rehearsal) {
                  await api(
                    `/api/bands/${encodeURIComponent(bandId)}/rehearsals/${encodeURIComponent(rehearsal.id)}/songs`,
                    { method: "POST", body: JSON.stringify({ song: songPayload }) }
                  );
                  toast(`Added "${t.title}" to ${rehearsal.title}.`);
                } else {
                  await api(`/api/bands/${encodeURIComponent(bandId)}/songs`, {
                    method: "POST",
                    body: JSON.stringify(songPayload),
                  });
                  toast(`Added "${t.title}" to the song library.`);
                }
                close();
                renderBandWorkspace(bandId, true);
              } catch (err) {
                toast(err.message, true);
                btn.disabled = false;
                btn.textContent = "+ Add";
              }
            };
          });
        } catch (err) {
          statusEl.innerHTML = `<div class="alert alert--error">${esc(err.message)}</div>`;
        } finally {
          goBtn.disabled = false;
          goBtn.textContent = "Search";
        }
      };
    }
  );
}

function openSongModal(bandId, song, focusFieldId = null) {
  const isEdit = Boolean(song);
  openModal(
    isEdit ? "Edit song" : "Add song",
    `
      <div id="sm-err"></div>
      <form id="sm-form" class="stack" novalidate>
        <div class="grid-2">
          <div class="field">
            <label class="label" for="s-title">Title *</label>
            <input class="input" id="s-title" name="title" value="${esc(song?.title || "")}" required />
            <div class="field-error" data-err="title"></div>
          </div>
          <div class="field">
            <label class="label" for="s-artist">Artist</label>
            <input class="input" id="s-artist" name="artist" value="${esc(song?.artist || "")}" placeholder="Original / cover artist" />
          </div>
        </div>
        <div class="grid-3">
          <div class="field">
            <label class="label" for="s-key">Key</label>
            <input class="input" id="s-key" name="key" value="${esc(song?.key || "")}" placeholder="e.g. Am" />
          </div>
          <div class="field">
            <label class="label" for="s-bpm">BPM</label>
            <input class="input" id="s-bpm" name="bpm" type="number" min="20" max="400" value="${esc(song?.bpm ?? "")}" placeholder="120" />
            <div class="field-error" data-err="bpm"></div>
          </div>
          <div class="field">
            <label class="label" for="s-diff">Difficulty</label>
            <select class="select" id="s-diff" name="difficulty">
              ${["", "Easy", "Medium", "Hard"]
                .map((d) => `<option value="${esc(d)}" ${song?.difficulty === d ? "selected" : ""}>${d || "—"}</option>`)
                .join("")}
            </select>
          </div>
        </div>
        <div class="grid-2">
          <div class="field">
            <label class="label" for="s-genre">Genre</label>
            <input class="input" id="s-genre" name="genre" value="${esc(song?.genre || "")}" placeholder="Indie Rock" />
          </div>
          <div class="field">
            <label class="label" for="s-url">Reference / demo URL</label>
            <input class="input" id="s-url" name="referenceUrl" type="url" value="${esc(song?.referenceUrl || "")}" placeholder="https://..." />
            <div class="field-error" data-err="referenceUrl"></div>
          </div>
        </div>
        <div class="field">
          <label class="label" for="s-spotify">Spotify URL (optional)</label>
          <input class="input" id="s-spotify" name="spotifyUrl" type="url" value="${esc(song?.spotifyUrl || "")}" placeholder="https://open.spotify.com/track/..." />
          <div class="field-error" data-err="spotifyUrl"></div>
        </div>
        <div class="grid-2">
          <div class="field">
            <label class="label" for="s-apple">Apple Music URL (optional)</label>
            <input class="input" id="s-apple" name="appleMusicUrl" type="url" value="${esc(song?.appleMusicUrl || "")}" placeholder="https://music.apple.com/..." />
            <div class="field-error" data-err="appleMusicUrl"></div>
          </div>
          <div class="field">
            <label class="label" for="s-yt">YouTube Music URL (optional)</label>
            <input class="input" id="s-yt" name="youtubeMusicUrl" type="url" value="${esc(song?.youtubeMusicUrl || "")}" placeholder="https://music.youtube.com/watch?v=..." />
            <div class="field-error" data-err="youtubeMusicUrl"></div>
          </div>
        </div>
        <div class="field">
          <label class="label" for="s-notes">Notes</label>
          <textarea class="textarea" id="s-notes" name="notes" placeholder="Arrangement cues, tuning, capo, structure...">${esc(song?.notes || "")}</textarea>
        </div>
        <div class="field">
          <label class="label" for="s-lyrics">Lyrics (optional)</label>
          <textarea class="textarea" id="s-lyrics" name="lyrics" style="min-height:110px;" placeholder="Paste plain lyrics or [mm:ss.xx] synced LRC lines. Leave blank to auto-load online lyrics.">${esc(song?.lyrics || "")}</textarea>
        </div>
        <div class="row" style="justify-content:flex-end;">
          <button class="btn btn--secondary" type="button" id="sm-cancel">Cancel</button>
          <button class="btn btn--primary" type="submit" id="sm-save">${isEdit ? "Save song" : "Add song"}</button>
        </div>
      </form>
    `,
    (body, close) => {
      body.querySelector("#sm-cancel").onclick = close;
      if (focusFieldId) {
        const target = body.querySelector(`#${focusFieldId}`);
        if (target) setTimeout(() => { target.focus(); target.scrollIntoView({ block: "center" }); }, 50);
      }
      const form = body.querySelector("#sm-form");
      form.onsubmit = async (e) => {
        e.preventDefault();
        body.querySelector("#sm-err").innerHTML = "";
        form.querySelectorAll("[data-err]").forEach((el) => (el.textContent = ""));
        const btn = body.querySelector("#sm-save");
        btn.disabled = true;
        try {
          const url = isEdit
            ? `/api/bands/${encodeURIComponent(bandId)}/songs/${encodeURIComponent(song.id)}`
            : `/api/bands/${encodeURIComponent(bandId)}/songs`;
          await api(url, {
            method: isEdit ? "PUT" : "POST",
            body: JSON.stringify({
              title: form.title.value,
              artist: form.artist.value,
              album: song?.album || "",
              key: form.key.value,
              bpm: form.bpm.value,
              difficulty: form.difficulty.value,
              genre: form.genre.value,
              referenceUrl: form.referenceUrl.value,
              spotifyUrl: form.spotifyUrl.value,
              appleMusicUrl: form.appleMusicUrl.value,
              youtubeMusicUrl: form.youtubeMusicUrl.value,
              artworkUrl: song?.artworkUrl || "",
              previewUrl: song?.previewUrl || "",
              notes: form.notes.value,
              lyrics: form.lyrics.value,
            }),
          });
          close();
          toast(isEdit ? "Song updated." : "Song added to library.");
          renderBandWorkspace(bandId, true);
        } catch (err) {
          body.querySelector("#sm-err").innerHTML = `<div class="alert alert--error" style="margin-bottom:12px;">${esc(err.message)}</div>`;
          if (err.fieldErrors) {
            for (const [k, v] of Object.entries(err.fieldErrors)) {
              const fe = form.querySelector(`[data-err="${k}"]`);
              if (fe) fe.textContent = v;
            }
          }
          btn.disabled = false;
        }
      };
    }
  );
}

function openRehearsalModal(bandId, songs, rehearsal) {
  const isEdit = Boolean(rehearsal);
  const selectedIds = new Set((rehearsal?.songs || []).map((s) => s.id));
  const defaultStart = rehearsal
    ? toLocalInputValue(rehearsal.startsAt)
    : toLocalInputValue(new Date(Date.now() + 48 * 3600 * 1000).toISOString());
  const defaultEnd = rehearsal?.endsAt ? toLocalInputValue(rehearsal.endsAt) : "";

  openModal(
    isEdit ? "Edit rehearsal" : "Schedule rehearsal",
    `
      <div id="rm-err"></div>
      <form id="rm-form" class="stack" novalidate>
        <div class="field">
          <label class="label" for="r-title">Title *</label>
          <input class="input" id="r-title" name="title" value="${esc(rehearsal?.title || "")}" placeholder="e.g. Full Band Run-Through" required />
          <div class="field-error" data-err="title"></div>
        </div>
        <div class="grid-2">
          <div class="field">
            <label class="label" for="r-start">Start date &amp; time *</label>
            <input class="input" id="r-start" name="startsAt" type="datetime-local" value="${esc(defaultStart)}" required />
            <div class="field-error" data-err="startsAt"></div>
          </div>
          <div class="field">
            <label class="label" for="r-end">End date &amp; time</label>
            <input class="input" id="r-end" name="endsAt" type="datetime-local" value="${esc(defaultEnd)}" />
            <div class="field-error" data-err="endsAt"></div>
          </div>
        </div>
        <div class="field">
          <label class="label" for="r-loc">Venue or online link *</label>
          <input class="input" id="r-loc" name="location" value="${esc(rehearsal?.location || "")}" placeholder="Studio B or Zoom/Meet link" required />
          <div class="field-error" data-err="location"></div>
        </div>
        <div class="field">
          <label class="label" for="r-notes">Notes</label>
          <textarea class="textarea" id="r-notes" name="notes" placeholder="Set focus, gear reminders, parking info...">${esc(rehearsal?.notes || "")}</textarea>
        </div>
        ${
          songs.length
            ? `<div class="field">
                <label class="label">Link songs from library</label>
                <div class="song-check-list">
                  ${songs
                    .map(
                      (s) => `
                    <label class="song-check-item">
                      <input type="checkbox" name="songIds" value="${esc(s.id)}" ${selectedIds.has(s.id) ? "checked" : ""} />
                      <span><strong>${esc(s.title)}</strong>${s.key || s.bpm ? ` <span class="hint">· ${[s.key, s.bpm ? `${s.bpm} BPM` : ""].filter(Boolean).join(" · ")}</span>` : ""}</span>
                    </label>
                  `
                    )
                    .join("")}
                </div>
              </div>`
            : ""
        }
        <div class="row" style="justify-content:flex-end;">
          <button class="btn btn--secondary" type="button" id="rm-cancel">Cancel</button>
          <button class="btn btn--primary" type="submit" id="rm-save">${isEdit ? "Save changes" : "Schedule rehearsal"}</button>
        </div>
      </form>
    `,
    (body, close) => {
      body.querySelector("#rm-cancel").onclick = close;
      const form = body.querySelector("#rm-form");
      form.onsubmit = async (e) => {
        e.preventDefault();
        body.querySelector("#rm-err").innerHTML = "";
        form.querySelectorAll("[data-err]").forEach((el) => (el.textContent = ""));
        const btn = body.querySelector("#rm-save");
        btn.disabled = true;

        const startsIso = form.startsAt.value ? new Date(form.startsAt.value).toISOString() : "";
        const endsIso = form.endsAt.value ? new Date(form.endsAt.value).toISOString() : "";
        const songIds = [...form.querySelectorAll("input[name='songIds']:checked")].map((c) => c.value);

        try {
          const url = isEdit
            ? `/api/bands/${encodeURIComponent(bandId)}/rehearsals/${encodeURIComponent(rehearsal.id)}`
            : `/api/bands/${encodeURIComponent(bandId)}/rehearsals`;
          await api(url, {
            method: isEdit ? "PUT" : "POST",
            body: JSON.stringify({
              title: form.title.value,
              startsAt: startsIso,
              endsAt: endsIso,
              location: form.location.value,
              notes: form.notes.value,
              songIds,
            }),
          });
          close();
          toast(isEdit ? "Rehearsal updated." : "Rehearsal scheduled.");
          state.activeTab = "rehearsals";
          renderBandWorkspace(bandId, true);
        } catch (err) {
          body.querySelector("#rm-err").innerHTML = `<div class="alert alert--error" style="margin-bottom:12px;">${esc(err.message)}</div>`;
          if (err.fieldErrors) {
            for (const [k, v] of Object.entries(err.fieldErrors)) {
              const fe = form.querySelector(`[data-err="${k}"]`);
              if (fe) fe.textContent = v;
            }
          }
          btn.disabled = false;
        }
      };
    }
  );
}

function bindInstallButton() {
  const btn = document.getElementById("install-app-btn");
  if (!btn || !deferredInstallPrompt) return;
  btn.onclick = async () => {
    try {
      deferredInstallPrompt.prompt();
      await deferredInstallPrompt.userChoice;
    } catch {}
    deferredInstallPrompt = null;
    renderTopbar(window.location.pathname);
  };
}

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  });
}

renderRoute();
