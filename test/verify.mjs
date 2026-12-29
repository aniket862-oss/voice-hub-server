import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

// Use an isolated temporary data dir so tests never pollute real data
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "voicehub-test-"));
process.env.DATA_DIR = tmpDir;
process.env.JWT_SECRET = "test-secret-key-at-least-16-chars-long";

const { createVoiceHubServer } = await import("../server.js");
const server = createVoiceHubServer();

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();
const base = `http://127.0.0.1:${port}`;

async function req(method, urlPath, body, token) {
  const res = await fetch(`${base}${urlPath}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  return { status: res.status, data: await res.json() };
}

function connectWs(token) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString("base64");
    const wsReq = http.request({
      host: "127.0.0.1",
      port,
      path: `/ws?token=${encodeURIComponent(token)}`,
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Key": key,
        "Sec-WebSocket-Version": "13"
      }
    });
    wsReq.on("upgrade", (_res, socket) => {
      const received = [];
      let buf = Buffer.alloc(0);
      socket.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 2) {
          const opcode = buf[0] & 0x0f;
          let len = buf[1] & 0x7f;
          let off = 2;
          if (len === 126) {
            if (buf.length < 4) return;
            len = buf.readUInt16BE(2);
            off = 4;
          }
          if (buf.length < off + len) return;
          const payload = buf.subarray(off, off + len).toString("utf8");
          buf = buf.subarray(off + len);
          if (opcode === 0x8) return;
          if (opcode === 0x1) received.push(JSON.parse(payload));
        }
      });
      const sendJson = (obj) => {
        const data = Buffer.from(JSON.stringify(obj), "utf8");
        const mask = crypto.randomBytes(4);
        const masked = Buffer.from(data);
        for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i & 3];
        const header =
          data.length < 126
            ? Buffer.from([0x81, 0x80 | data.length])
            : (() => {
                const h = Buffer.alloc(4);
                h[0] = 0x81;
                h[1] = 0x80 | 126;
                h.writeUInt16BE(data.length, 2);
                return h;
              })();
        socket.write(Buffer.concat([header, mask, masked]));
      };
      resolve({ socket, received, sendJson });
    });
    wsReq.on("error", reject);
    wsReq.end();
  });
}

try {
  // 1. Health check
  const health = await req("GET", "/health");
  assert.equal(health.status, 200);
  assert.equal(health.data.ok, true);

  // 2. Register 2 users
  const u1 = await req("POST", "/api/auth/register", {
    username: "Abhi",
    email: "abhi@example.com",
    password: "password123"
  });
  assert.equal(u1.status, 201);
  assert.ok(u1.data.token);

  const u2 = await req("POST", "/api/auth/register", {
    username: "Rahul",
    email: "rahul@example.com",
    password: "password123"
  });
  assert.equal(u2.status, 201);

  // 3. Login check
  const badLogin = await req("POST", "/api/auth/login", {
    email: "abhi@example.com",
    password: "wrong"
  });
  assert.equal(badLogin.status, 401);

  // 4. Create server & join via invite code
  const srvRes = await req("POST", "/api/servers", { name: "Abhi Squad" }, u1.data.token);
  assert.equal(srvRes.status, 201);
  const srv = srvRes.data.server;
  const joinRes = await req("POST", "/api/servers/join", { inviteCode: srv.inviteCode }, u2.data.token);
  assert.equal(joinRes.status, 200);
  assert.equal(joinRes.data.server.id, srv.id);

  // 5. Create channel
  const chRes = await req(
    "POST",
    `/api/servers/${srv.id}/channels`,
    { name: "Coding Help", type: "TEXT" },
    u1.data.token
  );
  assert.equal(chRes.status, 201);
  assert.equal(chRes.data.channel.name, "coding-help");
  const textCh = chRes.data.channel;
  const voiceCh = srv.channels.find((c) => c.type === "VOICE");

  // 6. Connect both users over WebSocket and test live chat, voice join, and WebRTC signaling
  const ws1 = await connectWs(u1.data.token);
  const ws2 = await connectWs(u2.data.token);

  ws1.sendJson({ type: "message:send", channelId: textCh.id, text: "Hello live from Abhi!" });
  ws1.sendJson({ type: "voice:join", channelId: voiceCh.id });
  ws1.sendJson({
    type: "rtc:offer",
    targetUserId: u2.data.user.id,
    channelId: voiceCh.id,
    sdp: "v=0-fake-offer"
  });

  await new Promise((r) => setTimeout(r, 200));

  assert.ok(
    ws2.received.some((m) => m.type === "message:new" && m.message.text === "Hello live from Abhi!"),
    "User 2 should receive live chat message over WebSocket"
  );
  assert.ok(
    ws2.received.some(
      (m) => m.type === "voice:update" && (m.rooms[voiceCh.id] || []).some((u) => u.username === "Abhi")
    ),
    "User 2 should receive voice room join update"
  );
  assert.ok(
    ws2.received.some((m) => m.type === "rtc:offer" && m.sdp === "v=0-fake-offer"),
    "User 2 should receive WebRTC offer relay"
  );

  // 7. REST history & delete
  const hist = await req("GET", `/api/channels/${textCh.id}/messages`, null, u2.data.token);
  assert.equal(hist.status, 200);
  assert.equal(hist.data.messages.length, 1);

  const del = await req(
    "DELETE",
    `/api/channels/${textCh.id}/messages/${hist.data.messages[0].id}`,
    null,
    u1.data.token
  );
  assert.equal(del.status, 200);

  // 8. Friend request, accept, friends list & live voice call invite
  const frRes = await req(
    "POST",
    "/api/friends/request",
    { usernameOrEmail: "Rahul" },
    u1.data.token
  );
  assert.equal(frRes.status, 201);
  const acceptRes = await req(
    "POST",
    "/api/friends/respond",
    { fromUserId: u1.data.user.id, accept: true },
    u2.data.token
  );
  assert.equal(acceptRes.status, 200);
  const friendsList = await req("GET", "/api/friends", null, u1.data.token);
  assert.equal(friendsList.data.friends.length, 1);
  assert.equal(friendsList.data.friends[0].username, "Rahul");

  const inviteRes = await req(
    "POST",
    "/api/friends/invite",
    { toUserId: u2.data.user.id, serverId: srv.id, channelId: voiceCh.id },
    u1.data.token
  );
  assert.equal(inviteRes.status, 200);
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(
    ws2.received.some((m) => m.type === "invite:received" && m.inviteCode === srv.inviteCode),
    "User 2 should receive live voice/server invite"
  );

  // 9. Password reset check (email + username verification)
  const resetRes = await req("POST", "/api/auth/reset-password", {
    email: "abhi@example.com",
    username: "Abhi",
    newPassword: "newPassword456"
  });
  assert.equal(resetRes.status, 200);
  const loginNew = await req("POST", "/api/auth/login", {
    email: "abhi@example.com",
    password: "newPassword456"
  });
  assert.equal(loginNew.status, 200);

  // 10. User search by partial name, Change password & Delete account check
  const searchRes = await req("GET", "/api/users/search?q=rah", null, loginNew.data.token);
  assert.equal(searchRes.status, 200);
  assert.ok(searchRes.data.users.some((u) => u.username === "Rahul"));

  const chgRes = await req(
    "POST",
    "/api/auth/change-password",
    { currentPassword: "newPassword456", newPassword: "finalPassword789" },
    loginNew.data.token
  );
  assert.equal(chgRes.status, 200);

  const delAccRes = await req("DELETE", "/api/auth/account", null, u2.data.token);
  assert.equal(delAccRes.status, 200);

  ws1.socket.destroy();
  ws2.socket.destroy();
  console.log("ALL VOICEHUB SERVER TESTS PASSED!");
} finally {
  server.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
