import test from "node:test";
import assert from "node:assert/strict";
import { openDatabase } from "../src/db.js";
import { convertPlaceholders } from "../src/db-adapter.js";
import { createApp } from "../src/app.js";

async function startTestServer() {
  const db = await openDatabase(":memory:");
  const server = createApp(db);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  async function req(method, path, { body, cookie } = {}) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    const setCookie = res.headers.get("set-cookie");
    const nextCookie = setCookie ? setCookie.split(";")[0] : cookie;
    return { status: res.status, json, cookie: nextCookie, setCookie };
  }

  return {
    db,
    server,
    req,
    close: () => new Promise((r) => server.close(async () => { await db.close(); r(); })),
  };
}

test("Full MusicSpace MVP workflow, SQLite persistence, and cross-band security", async () => {
  const ctx = await startTestServer();
  try {
    // 1. Health check
    const health = await ctx.req("GET", "/api/health");
    assert.equal(health.status, 200);
    assert.equal(health.json.db, "sqlite");

    // 2. Auth validation & registration
    const badReg = await ctx.req("POST", "/api/auth/register", {
      body: { displayName: "A", email: "not-an-email", password: "123" },
    });
    assert.equal(badReg.status, 400);
    assert.ok(badReg.json.fieldErrors.email);
    assert.ok(badReg.json.fieldErrors.password);

    const alice = await ctx.req("POST", "/api/auth/register", {
      body: { displayName: "Alice", email: "alice@test.local", password: "password123" },
    });
    assert.equal(alice.status, 201);
    assert.ok(alice.cookie?.startsWith("ms_session="));

    const dup = await ctx.req("POST", "/api/auth/register", {
      body: { displayName: "Alice 2", email: "ALICE@test.local", password: "password123" },
    });
    assert.equal(dup.status, 409);

    const bob = await ctx.req("POST", "/api/auth/register", {
      body: { displayName: "Bob", email: "bob@test.local", password: "password123" },
    });
    assert.equal(bob.status, 201);

    const eve = await ctx.req("POST", "/api/auth/register", {
      body: { displayName: "Eve", email: "eve@test.local", password: "password123" },
    });
    assert.equal(eve.status, 201);

    // Unauthenticated blocked
    const unauthDash = await ctx.req("GET", "/api/dashboard");
    assert.equal(unauthDash.status, 401);
    assert.equal((await ctx.req("GET", "/api/music/search?q=queen")).status, 401);
    assert.equal((await ctx.req("GET", "/api/music/lyrics?title=Test")).status, 401);

    // 3. Profile update & persistence
    const prof = await ctx.req("PUT", "/api/profile", {
      cookie: alice.cookie,
      body: {
        displayName: "Alice Vance",
        instruments: "Guitar, Synth",
        genres: "Indie Rock, Post-Punk",
        experienceLevel: "Advanced",
        location: "Pune",
        bio: "Lead guitar",
      },
    });
    assert.equal(prof.status, 200);
    assert.deepEqual(prof.json.user.instruments, ["Guitar", "Synth"]);
    const me = await ctx.req("GET", "/api/auth/me", { cookie: alice.cookie });
    assert.equal(me.json.user.displayName, "Alice Vance");

    // 4. Band creation assigns owner role
    const bandRes = await ctx.req("POST", "/api/bands", {
      cookie: alice.cookie,
      body: { name: "Night Shift", description: "Late jam band", genres: "Indie" },
    });
    assert.equal(bandRes.status, 201);
    const bandId = bandRes.json.band.id;
    assert.equal(bandRes.json.band.role, "owner");

    // 5. Invitations lifecycle (valid, invalid, revoked, expired)
    const badInv = await ctx.req("GET", "/api/invitations/DOES-NOT-EXIST");
    assert.equal(badInv.json.valid, false);

    const inv1 = await ctx.req("POST", `/api/bands/${bandId}/invitations`, {
      cookie: alice.cookie,
      body: { expiresInDays: 7 },
    });
    assert.equal(inv1.status, 201);
    const code1 = inv1.json.invitation.code;

    const preview = await ctx.req("GET", `/api/invitations/${code1}`);
    assert.equal(preview.json.valid, true);
    assert.equal(preview.json.bandName, "Night Shift");

    // Bob joins with valid invite
    const join = await ctx.req("POST", `/api/invitations/${code1}/accept`, { cookie: bob.cookie });
    assert.equal(join.status, 200);
    assert.equal(join.json.band.id, bandId);

    // Revoke invite — Eve cannot join
    const rev = await ctx.req("POST", `/api/bands/${bandId}/invitations/${inv1.json.invitation.id}/revoke`, {
      cookie: alice.cookie,
    });
    assert.equal(rev.status, 200);
    const eveJoin = await ctx.req("POST", `/api/invitations/${code1}/accept`, { cookie: eve.cookie });
    assert.equal(eveJoin.status, 400);

    // Expired invite rejected directly in SQLite
    await ctx.db.run(
      "INSERT INTO invitations (id, band_id, code, created_by, expires_at, revoked_at, max_uses, used_count, created_at) VALUES (?, ?, ?, ?, ?, NULL, NULL, 0, ?)",
      "exp-inv", bandId, "EXPIRED-CODE", alice.json.user.id, "2020-01-01T00:00:00.000Z", "2019-12-01T00:00:00.000Z"
    );
    const eveExp = await ctx.req("POST", "/api/invitations/EXPIRED-CODE/accept", { cookie: eve.cookie });
    assert.equal(eveExp.status, 400);

    // 6. Cross-band security isolation (Eve is NOT a member)
    assert.equal((await ctx.req("GET", `/api/bands/${bandId}`, { cookie: eve.cookie })).status, 403);
    assert.equal((await ctx.req("GET", `/api/bands/${bandId}/songs`, { cookie: eve.cookie })).status, 403);
    assert.equal(
      (await ctx.req("POST", `/api/bands/${bandId}/songs`, { cookie: eve.cookie, body: { title: "Hack" } })).status,
      403
    );

    // 7. Songs CRUD, URL safety & OD-01 permissions
    const badUrlSong = await ctx.req("POST", `/api/bands/${bandId}/songs`, {
      cookie: alice.cookie,
      body: { title: "Bad Ref", referenceUrl: "javascript:alert(1)" },
    });
    assert.equal(badUrlSong.status, 400);

    const song = await ctx.req("POST", `/api/bands/${bandId}/songs`, {
      cookie: bob.cookie,
      body: { title: "Static Heart", artist: "Night Shift", key: "Em", bpm: 124, genre: "Indie", referenceUrl: "https://example.com/song" },
    });
    assert.equal(song.status, 201);
    const songId = song.json.song.id;

    // Member can edit song
    const edited = await ctx.req("PUT", `/api/bands/${bandId}/songs/${songId}`, {
      cookie: bob.cookie,
      body: { title: "Static Heart (v2)", artist: "Night Shift", key: "Fm", bpm: 126, genre: "Indie", referenceUrl: "https://example.com/song" },
    });
    assert.equal(edited.status, 200);
    assert.equal(edited.json.song.title, "Static Heart (v2)");

    // Member CANNOT delete song (OD-01)
    const bobDel = await ctx.req("DELETE", `/api/bands/${bandId}/songs/${songId}`, { cookie: bob.cookie });
    assert.equal(bobDel.status, 403);

    // 8. Rehearsals & Attendance
    const memberCreateReh = await ctx.req("POST", `/api/bands/${bandId}/rehearsals`, {
      cookie: bob.cookie,
      body: { title: "Unauthorized", startsAt: new Date(Date.now() + 86400000).toISOString(), location: "Garage" },
    });
    assert.equal(memberCreateReh.status, 403);

    const reh = await ctx.req("POST", `/api/bands/${bandId}/rehearsals`, {
      cookie: alice.cookie,
      body: {
        title: "Thursday Jam",
        startsAt: new Date(Date.now() + 48 * 3600000).toISOString(),
        endsAt: new Date(Date.now() + 50 * 3600000).toISOString(),
        location: "Room 4",
        songIds: [songId],
      },
    });
    assert.equal(reh.status, 201);
    const rehId = reh.json.rehearsal.id;
    assert.equal(reh.json.rehearsal.songs.length, 1);
    assert.equal(reh.json.rehearsal.songs[0].genre, "Indie");
    assert.equal(reh.json.rehearsal.songs[0].referenceUrl, "https://example.com/song");
    assert.deepEqual(reh.json.rehearsal.totals, { attending: 0, unavailable: 0, pending: 2 });

    // Eve cannot RSVP to Night Shift rehearsal
    assert.equal(
      (await ctx.req("PUT", `/api/bands/${bandId}/rehearsals/${rehId}/attendance`, {
        cookie: eve.cookie,
        body: { response: "attending" },
      })).status,
      403
    );

    // Add an online-catalog-style song directly to a rehearsal (and verify streaming URLs persist)
    assert.equal(
      (await ctx.req("POST", `/api/bands/${bandId}/rehearsals/${rehId}/songs`, {
        cookie: eve.cookie,
        body: { song: { title: "Blocked Song", artist: "Eve" } },
      })).status,
      403
    );
    const addOnline = await ctx.req("POST", `/api/bands/${bandId}/rehearsals/${rehId}/songs`, {
      cookie: bob.cookie,
      body: {
        song: {
          title: "Bohemian Rhapsody",
          artist: "Queen",
          album: "A Night at the Opera",
          genre: "Rock",
          appleMusicUrl: "https://music.apple.com/us/album/bohemian-rhapsody/123?i=456",
          spotifyUrl: "https://open.spotify.com/search/Bohemian%20Rhapsody%20Queen",
          youtubeMusicUrl: "https://music.youtube.com/search?q=Bohemian%20Rhapsody%20Queen",
          artworkUrl: "https://example.com/art.jpg",
          previewUrl: "https://example.com/preview.m4a",
          lyrics: "[00:00.00] Line one\n[00:05.00] Line two",
        },
      },
    });
    assert.equal(addOnline.status, 201);
    assert.equal(addOnline.json.song.appleMusicUrl, "https://music.apple.com/us/album/bohemian-rhapsody/123?i=456");
    assert.ok(addOnline.json.song.lyrics.includes("Line one"));
    assert.equal(addOnline.json.song.lyricsOffset, null);
    assert.equal(addOnline.json.rehearsal.songs.length, 2);

    // Persistent lyrics sync offset (member allowed, outsider blocked)
    const addedSongId = addOnline.json.song.id;
    assert.equal(
      (await ctx.req("PATCH", `/api/bands/${bandId}/songs/${addedSongId}/lyrics-sync`, {
        cookie: eve.cookie,
        body: { lyricsOffset: 42.5 },
      })).status,
      403
    );
    const synced = await ctx.req("PATCH", `/api/bands/${bandId}/songs/${addedSongId}/lyrics-sync`, {
      cookie: bob.cookie,
      body: { lyricsOffset: 42.5 },
    });
    assert.equal(synced.status, 200);
    assert.equal(synced.json.song.lyricsOffset, 42.5);

    const bandReload = await ctx.req("GET", `/api/bands/${bandId}`, { cookie: alice.cookie });
    const reloadedSong = bandReload.json.songs.find((s) => s.id === addedSongId);
    assert.equal(reloadedSong.lyricsOffset, 42.5);

    // Member cannot unlink from rehearsal; admin can
    assert.equal(
      (await ctx.req("DELETE", `/api/bands/${bandId}/rehearsals/${rehId}/songs/${addedSongId}`, { cookie: bob.cookie })).status,
      403
    );
    const unlinked = await ctx.req("DELETE", `/api/bands/${bandId}/rehearsals/${rehId}/songs/${addedSongId}`, {
      cookie: alice.cookie,
    });
    assert.equal(unlinked.status, 200);
    assert.equal(unlinked.json.rehearsal.songs.length, 1);

    // Bob responds attending, Alice responds unavailable
    const att1 = await ctx.req("PUT", `/api/bands/${bandId}/rehearsals/${rehId}/attendance`, {
      cookie: bob.cookie,
      body: { response: "attending" },
    });
    assert.equal(att1.status, 200);
    assert.deepEqual(att1.json.rehearsal.totals, { attending: 1, unavailable: 0, pending: 1 });

    // Bob switches response to unavailable (upsert replaces prior)
    const att2 = await ctx.req("PUT", `/api/bands/${bandId}/rehearsals/${rehId}/attendance`, {
      cookie: bob.cookie,
      body: { response: "unavailable" },
    });
    assert.deepEqual(att2.json.rehearsal.totals, { attending: 0, unavailable: 1, pending: 1 });

    // Cancel rehearsal blocks further RSVP updates
    const cancel = await ctx.req("POST", `/api/bands/${bandId}/rehearsals/${rehId}/cancel`, {
      cookie: alice.cookie,
    });
    assert.equal(cancel.json.rehearsal.status, "cancelled");
    const postCancelRsvp = await ctx.req("PUT", `/api/bands/${bandId}/rehearsals/${rehId}/attendance`, {
      cookie: alice.cookie,
      body: { response: "attending" },
    });
    assert.equal(postCancelRsvp.status, 400);

    // Admin CAN delete song
    assert.equal((await ctx.req("DELETE", `/api/bands/${bandId}/songs/${songId}`, { cookie: alice.cookie })).status, 200);

    // 9. Owner cannot leave without transferring ownership (OD-05)
    assert.equal(
      (await ctx.req("DELETE", `/api/bands/${bandId}/members/${alice.json.user.id}`, { cookie: alice.cookie })).status,
      400
    );

    // Transfer ownership to Bob -> Alice can leave
    assert.equal(
      (await ctx.req("POST", `/api/bands/${bandId}/transfer-ownership`, {
        cookie: alice.cookie,
        body: { newOwnerId: bob.json.user.id },
      })).status,
      200
    );
    assert.equal(
      (await ctx.req("DELETE", `/api/bands/${bandId}/members/${alice.json.user.id}`, { cookie: alice.cookie })).status,
      200
    );

    // 10. Discover, follow suggestions & notifications
    await ctx.req("PUT", "/api/profile", {
      cookie: bob.cookie,
      body: {
        displayName: "Bob",
        instruments: "Drums",
        genres: "Indie Rock",
        isDiscoverable: true,
      },
    });
    const discover = await ctx.req("GET", "/api/musicians", { cookie: alice.cookie });
    assert.equal(discover.status, 200);
    const bobCard = discover.json.musicians.find((m) => m.displayName === "Bob");
    assert.ok(bobCard, "Bob should appear in Discover");
    assert.ok(bobCard.matchScore > 0, "Bob should match Alice by Indie Rock + Drums");

    // Alice sends follow request to Bob -> Bob gets follow_request notification
    const fol = await ctx.req("POST", `/api/musicians/${bob.json.user.id}/follow`, { cookie: alice.cookie });
    assert.equal(fol.status, 200);
    assert.equal(fol.json.connectionState, "requested");
    assert.equal(fol.json.isFollowing, false);
    const bobNotifs = await ctx.req("GET", "/api/notifications", { cookie: bob.cookie });
    assert.ok(bobNotifs.json.unreadCount >= 1);
    assert.ok(bobNotifs.json.notifications.some((n) => n.kind === "follow_request"));

    // Before accepting, direct messaging MUST return 403
    assert.equal(
      (await ctx.req("GET", `/api/direct-messages/${bob.json.user.id}`, { cookie: alice.cookie })).status,
      403
    );
    assert.equal(
      (await ctx.req("POST", `/api/direct-messages/${bob.json.user.id}`, {
        cookie: alice.cookie,
        body: { body: "Too early!", topic: "gig" },
      })).status,
      403
    );

    // Bob sees incoming request and accepts it -> Alice gets follow_accepted notification
    const bobReqs = await ctx.req("GET", "/api/follow-requests", { cookie: bob.cookie });
    assert.equal(bobReqs.json.incoming.length, 1);
    const accept = await ctx.req("POST", `/api/follow-requests/${alice.json.user.id}/accept`, {
      cookie: bob.cookie,
    });
    assert.equal(accept.status, 200);
    assert.equal(accept.json.connectionState, "connected");
    const aliceNotifs = await ctx.req("GET", "/api/notifications", { cookie: alice.cookie });
    assert.ok(aliceNotifs.json.notifications.some((n) => n.kind === "follow_accepted"));

    // Now connected: Alice sends a Gig / Performance DM to Bob; Bob receives it + notification
    const dmSend = await ctx.req("POST", `/api/direct-messages/${bob.json.user.id}`, {
      cookie: alice.cookie,
      body: { body: "Are you free for Saturday's gig?", topic: "gig" },
    });
    assert.equal(dmSend.status, 201);
    assert.equal(dmSend.json.message.topic, "gig");

    const bobDms = await ctx.req("GET", `/api/direct-messages/${alice.json.user.id}?markRead=1`, {
      cookie: bob.cookie,
    });
    assert.equal(bobDms.status, 200);
    assert.equal(bobDms.json.messages.length, 1);
    assert.equal(bobDms.json.messages[0].body, "Are you free for Saturday's gig?");

    // Unconnected Eve still gets 403 trying to DM Bob
    assert.equal(
      (await ctx.req("POST", `/api/direct-messages/${bob.json.user.id}`, {
        cookie: eve.cookie,
        body: { body: "Spam", topic: "practice" },
      })).status,
      403
    );

    // Privacy toggle hides user from Discover
    await ctx.req("PUT", "/api/profile", {
      cookie: eve.cookie,
      body: { displayName: "Eve", isDiscoverable: false },
    });
    const discAfterHide = await ctx.req("GET", "/api/musicians", { cookie: alice.cookie });
    assert.equal(discAfterHide.json.musicians.some((m) => m.displayName === "Eve"), false);

    // 11. Private band team chat & message notifications
    // Outsider Eve cannot read or send band messages
    assert.equal((await ctx.req("GET", `/api/bands/${bandId}/messages`, { cookie: eve.cookie })).status, 403);
    assert.equal(
      (await ctx.req("POST", `/api/bands/${bandId}/messages`, {
        cookie: eve.cookie,
        body: { body: "Intrusion" },
      })).status,
      403
    );

    // Wait: Alice is about to leave later; test chat while Bob owns & Alice is member
    const bobMsg = await ctx.req("POST", `/api/bands/${bandId}/messages`, {
      cookie: bob.cookie,
      body: { body: "See you all at rehearsal!" },
    });
    assert.equal(bobMsg.status, 201);
    const msgs = await ctx.req("GET", `/api/bands/${bandId}/messages`, { cookie: bob.cookie });
    assert.ok(msgs.json.messages.some((m) => m.kind === "system"), "Should include system band updates");
    assert.ok(msgs.json.messages.some((m) => m.body === "See you all at rehearsal!"));

    // Mark all read clears unread count
    const readAll = await ctx.req("POST", "/api/notifications/read-all", { cookie: bob.cookie });
    assert.equal(readAll.status, 200);
    const bobNotifsAfter = await ctx.req("GET", "/api/notifications", { cookie: bob.cookie });
    assert.equal(bobNotifsAfter.json.unreadCount, 0);

    // 12. Logout invalidates session
    await ctx.req("POST", "/api/auth/logout", { cookie: bob.cookie });
    const afterOut = await ctx.req("GET", "/api/dashboard", { cookie: bob.cookie });
    assert.equal(afterOut.status, 401);
  } finally {
    await ctx.close();
  }
});

test("PostgreSQL/Supabase placeholder converter skips quoted strings and comments", () => {
  const sql = `
    -- ignore ? in comment
    SELECT * FROM songs
    WHERE band_id = ? AND title != 'Why?' AND notes != 'It''s fine?' /* block ? */
    AND created_by = ?
  `;
  const pg = convertPlaceholders(sql);
  assert.ok(pg.includes("WHERE band_id = $1"));
  assert.ok(pg.includes("title != 'Why?'"));
  assert.ok(pg.includes("notes != 'It''s fine?'"));
  assert.ok(pg.includes("-- ignore ? in comment"));
  assert.ok(pg.includes("/* block ? */"));
  assert.ok(pg.includes("AND created_by = $2"));
  assert.ok(!pg.includes("$3"));
});
