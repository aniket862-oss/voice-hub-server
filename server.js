import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getJwtSecret, hashPassword, signToken, verifyPassword, verifyToken } from "./src/auth.js";
import { VoiceHubStore } from "./src/db.js";
import { performWsUpgrade, WsClient } from "./src/ws.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "0.0.0.0";
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const PUBLIC_DIR = path.join(__dirname, "public");

const store = new VoiceHubStore(DATA_DIR);
const jwtSecret = getJwtSecret(DATA_DIR);

// Cached short-lived TURN ICE credentials (keeps Turnix API quota safe)
let iceCache = { expiresAtMs: 0, payload: null };

async function getIceServersResponse() {
  const defaultStun = [
    { urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] }
  ];

  // Option 1: Turnix.io dynamic TURN credentials via TURNIX_API_TOKEN env var
  const turnixToken = String(process.env.TURNIX_API_TOKEN || "").trim();
  if (turnixToken) {
    if (iceCache.payload && Date.now() < iceCache.expiresAtMs) {
      return iceCache.payload;
    }
    try {
      const resp = await fetch("https://turnix.io/api/v1/credentials/ice", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${turnixToken}`,
          "Content-Type": "application/json"
        }
      });
      if (resp.ok) {
        const data = await resp.json();
        if (Array.isArray(data.iceServers) && data.iceServers.length > 0) {
          const payload = {
            iceServers: data.iceServers,
            source: "turnix",
            expiresAt: data.expiresAt || null
          };
          const parsedExp = data.expiresAt ? Date.parse(data.expiresAt) : NaN;
          const ttlMs = Number.isFinite(parsedExp)
            ? Math.max(60_000, Math.min(10 * 60_000, parsedExp - Date.now() - 5 * 60_000))
            : 5 * 60_000;
          iceCache = { expiresAtMs: Date.now() + ttlMs, payload };
          return payload;
        }
      } else {
        console.warn("Turnix ICE request failed:", resp.status);
      }
    } catch (err) {
      console.warn("Turnix ICE fetch error:", err?.message || err);
    }
  }

  // Option 2: Static TURN credentials via TURN_URL / TURN_USERNAME / TURN_CREDENTIAL
  const turnUrl = String(process.env.TURN_URL || "").trim();
  if (turnUrl) {
    const entry = { urls: turnUrl.split(",").map((s) => s.trim()).filter(Boolean) };
    if (process.env.TURN_USERNAME) entry.username = String(process.env.TURN_USERNAME);
    if (process.env.TURN_CREDENTIAL) entry.credential = String(process.env.TURN_CREDENTIAL);
    return { iceServers: [...defaultStun, entry], source: "turn-static" };
  }

  return { iceServers: defaultStun, source: "stun" };
}

// Active WebSocket clients (supports multiple devices per user)
const clients = new Set();

// Simple in-memory IP rate limiter for auth endpoints (anti brute-force)
const authAttempts = new Map();
const AUTH_WINDOW_MS = 5 * 60 * 1000;
const AUTH_MAX_ATTEMPTS = 20;

function checkAuthRateLimit(req) {
  const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "unknown")
    .split(",")[0]
    .trim();
  const now = Date.now();
  const recent = (authAttempts.get(ip) || []).filter((ts) => now - ts < AUTH_WINDOW_MS);
  if (recent.length >= AUTH_MAX_ATTEMPTS) return false;
  recent.push(now);
  authAttempts.set(ip, recent);
  return true;
}

function getOnlineUserIds() {
  const ids = new Set();
  for (const c of clients) ids.add(c.user.id);
  return ids;
}

function getVoiceStateForServer(serverId) {
  const rooms = {};
  for (const c of clients) {
    if (c.voiceServerId === serverId && c.voiceChannelId) {
      if (!rooms[c.voiceChannelId]) rooms[c.voiceChannelId] = [];
      rooms[c.voiceChannelId].push({
        userId: c.user.id,
        username: c.user.username,
        avatarColor: c.user.avatarColor,
        muted: c.muted,
        deafened: c.deafened,
        video: Boolean(c.video),
        screenSharing: Boolean(c.screenSharing)
      });
    }
  }
  return rooms;
}

function broadcastToServer(serverId, payload, excludeClient = null) {
  const server = store.getServerById(serverId);
  if (!server) return;
  const members = new Set(server.memberIds);
  for (const c of clients) {
    if (c !== excludeClient && members.has(c.user.id)) {
      c.sendJson(payload);
    }
  }
}

function sendToUser(userId, payload, excludeClient = null) {
  for (const c of clients) {
    if (c !== excludeClient && c.user.id === userId) {
      c.sendJson(payload);
    }
  }
}

function setCors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PATCH,DELETE,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type,Authorization");
}

function setSecurityHeaders(res, isApi = false) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  if (isApi) res.setHeader("Cache-Control", "no-store");
}

function sendJson(res, status, data) {
  setCors(res);
  setSecurityHeaders(res, true);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

function authenticateReq(req) {
  const authHeader = req.headers.authorization || "";
  if (!authHeader.startsWith("Bearer ")) return null;
  const token = authHeader.slice(7).trim();
  const payload = verifyToken(token, jwtSecret);
  if (!payload?.sub) return null;
  return store.findUserById(payload.sub);
}

function formatServerResponse(server) {
  const voiceRooms = getVoiceStateForServer(server.id);
  const channels = (server.channels || []).map((ch) => ({
    ...ch,
    activeVoiceUsers: ch.type === "VOICE" ? voiceRooms[ch.id] || [] : []
  }));
  return {
    id: server.id,
    name: server.name,
    initials: server.initials,
    color: server.color,
    ownerId: server.ownerId,
    inviteCode: server.inviteCode,
    memberCount: server.memberIds.length,
    channels
  };
}

function leaveVoiceIfJoined(client) {
  if (!client.voiceChannelId || !client.voiceServerId) return;
  const prevServerId = client.voiceServerId;
  const prevChannelId = client.voiceChannelId;
  client.voiceChannelId = null;
  client.voiceServerId = null;
  client.muted = false;
  client.deafened = false;
  client.video = false;
  client.screenSharing = false;
  broadcastToServer(prevServerId, {
    type: "voice:update",
    serverId: prevServerId,
    channelId: prevChannelId,
    rooms: getVoiceStateForServer(prevServerId)
  });
}

export function createVoiceHubServer() {
  const server = http.createServer(async (req, res) => {
    setCors(res);
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const pathname = url.pathname;

    try {
      // Built-in live web client for testing alongside Android app
      if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
        const htmlPath = path.join(PUBLIC_DIR, "index.html");
        if (fs.existsSync(htmlPath)) {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(fs.readFileSync(htmlPath));
          return;
        }
      }

      if (req.method === "GET" && pathname === "/health") {
        return sendJson(res, 200, {
          ok: true,
          service: "voicehub-server",
          onlineUsers: getOnlineUserIds().size,
          activeConnections: clients.size,
          serverCount: store.data.servers.length,
          messageCount: store.data.messages.length,
          uptimeSec: Math.floor(process.uptime())
        });
      }

      // --- Auth ---
      if (req.method === "POST" && pathname === "/api/auth/register") {
        if (!checkAuthRateLimit(req)) {
          return sendJson(res, 429, { error: "Bahut zyada attempts. 5 minute baad koshish karein." });
        }
        const body = await readJsonBody(req);
        const username = String(body.username || "").trim();
        const email = String(body.email || "").trim().toLowerCase();
        const password = String(body.password || "");
        if (username.length < 2) {
          return sendJson(res, 400, { error: "Username kam se kam 2 characters ka hona chahiye." });
        }
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          return sendJson(res, 400, { error: "Valid email address daalein." });
        }
        if (password.length < 6) {
          return sendJson(res, 400, { error: "Password kam se kam 6 characters ka hona chahiye." });
        }
        if (store.findUserByEmail(email)) {
          return sendJson(res, 409, { error: "Is email se account pehle se bana hai." });
        }
        const user = store.createUser({
          username,
          email,
          passwordHash: hashPassword(password)
        });
        const token = signToken({ sub: user.id, username: user.username }, jwtSecret);
        return sendJson(res, 201, { token, user: store.publicUser(user) });
      }

      if (req.method === "POST" && pathname === "/api/auth/login") {
        if (!checkAuthRateLimit(req)) {
          return sendJson(res, 429, { error: "Bahut zyada attempts. 5 minute baad koshish karein." });
        }
        const body = await readJsonBody(req);
        const email = String(body.email || "").trim().toLowerCase();
        const password = String(body.password || "");
        const user = store.findUserByEmail(email);
        if (!user || !verifyPassword(password, user.passwordHash)) {
          return sendJson(res, 401, { error: "Email ya password galat hai." });
        }
        const token = signToken({ sub: user.id, username: user.username }, jwtSecret);
        return sendJson(res, 200, { token, user: store.publicUser(user) });
      }

      if (req.method === "POST" && pathname === "/api/auth/reset-password") {
        if (!checkAuthRateLimit(req)) {
          return sendJson(res, 429, { error: "Bahut zyada attempts. 5 minute baad koshish karein." });
        }
        const body = await readJsonBody(req);
        const email = String(body.email || "").trim().toLowerCase();
        const username = String(body.username || "").trim().toLowerCase();
        const newPassword = String(body.newPassword || "");
        if (newPassword.length < 6) {
          return sendJson(res, 400, { error: "Naya password kam se kam 6 characters ka hona chahiye." });
        }
        const user = store.findUserByEmail(email);
        if (!user || user.username.toLowerCase() !== username) {
          return sendJson(res, 404, { error: "Email aur username match nahi hue." });
        }
        user.passwordHash = hashPassword(newPassword);
        store.save();
        return sendJson(res, 200, { ok: true, message: "Password reset ho gaya. Ab login karein." });
      }

      // Everything under /api/* beyond auth requires Bearer token
      if (pathname.startsWith("/api/")) {
        const user = authenticateReq(req);
        if (!user) {
          return sendJson(res, 401, { error: "Unauthorized. Please log in first." });
        }

        if (req.method === "GET" && pathname === "/api/auth/me") {
          return sendJson(res, 200, { user: store.publicUser(user) });
        }

        if (req.method === "POST" && pathname === "/api/auth/change-password") {
          const body = await readJsonBody(req);
          const currentPassword = String(body.currentPassword || "");
          const newPassword = String(body.newPassword || "");
          if (!verifyPassword(currentPassword, user.passwordHash)) {
            return sendJson(res, 401, { error: "Current password galat hai." });
          }
          if (newPassword.length < 6) {
            return sendJson(res, 400, { error: "Naya password kam se kam 6 characters ka hona chahiye." });
          }
          user.passwordHash = hashPassword(newPassword);
          store.save();
          return sendJson(res, 200, { ok: true, message: "Password update ho gaya." });
        }

        if (req.method === "DELETE" && pathname === "/api/auth/account") {
          // Disconnect active sockets & remove user from servers, friends, and user list
          for (const c of [...clients]) {
            if (c.user.id === user.id) c.close(1000, "Account deleted");
          }
          store.data.users = store.data.users.filter((u) => u.id !== user.id);
          for (const srv of store.data.servers) {
            srv.memberIds = srv.memberIds.filter((id) => id !== user.id);
            if (srv.roles) delete srv.roles[user.id];
          }
          store.data.friendRequests = store.data.friendRequests.filter(
            (r) => r.fromUserId !== user.id && r.toUserId !== user.id
          );
          store.data.friendships = store.data.friendships.filter(
            (p) => p.a !== user.id && p.b !== user.id
          );
          store.save();
          return sendJson(res, 200, { ok: true });
        }

        // --- WebRTC ICE / TURN Servers (keeps API token safely on server) ---
        if (req.method === "GET" && pathname === "/api/ice-servers") {
          const ice = await getIceServersResponse();
          return sendJson(res, 200, ice);
        }

        // --- Servers ---
        if (req.method === "GET" && pathname === "/api/servers") {
          const list = store.getServersForUser(user.id).map(formatServerResponse);
          return sendJson(res, 200, { servers: list });
        }

        if (req.method === "POST" && pathname === "/api/servers") {
          const body = await readJsonBody(req);
          const name = String(body.name || "").trim();
          if (name.length < 2) {
            return sendJson(res, 400, { error: "Server name kam se kam 2 characters ka rakhein." });
          }
          const created = store.createServer({ name, ownerId: user.id });
          return sendJson(res, 201, { server: formatServerResponse(created) });
        }

        if (req.method === "POST" && pathname === "/api/servers/join") {
          const body = await readJsonBody(req);
          const inviteCode = String(body.inviteCode || "").trim();
          if (!inviteCode) {
            return sendJson(res, 400, { error: "Invite code required." });
          }
          const joined = store.joinServerByInvite({ inviteCode, userId: user.id });
          if (!joined) {
            return sendJson(res, 404, { error: "Invalid invite code." });
          }
          broadcastToServer(joined.id, {
            type: "member:joined",
            serverId: joined.id,
            user: store.publicUser(user)
          });
          return sendJson(res, 200, { server: formatServerResponse(joined) });
        }

        const membersMatch = pathname.match(/^\/api\/servers\/([^/]+)\/members$/);
        if (req.method === "GET" && membersMatch) {
          const srv = store.getServerById(membersMatch[1]);
          if (!srv || !srv.memberIds.includes(user.id)) {
            return sendJson(res, 404, { error: "Server not found." });
          }
          const members = store.getServerMembers(srv, getOnlineUserIds());
          return sendJson(res, 200, { members });
        }

        const createChMatch = pathname.match(/^\/api\/servers\/([^/]+)\/channels$/);
        if (req.method === "POST" && createChMatch) {
          const srv = store.getServerById(createChMatch[1]);
          if (!srv || !srv.memberIds.includes(user.id)) {
            return sendJson(res, 404, { error: "Server not found." });
          }
          const body = await readJsonBody(req);
          const name = String(body.name || "").trim();
          const type = String(body.type || "TEXT").toUpperCase();
          if (!name) {
            return sendJson(res, 400, { error: "Channel name required." });
          }
          const channel = store.createChannel({
            serverId: srv.id,
            name,
            type,
            topic: body.topic
          });
          broadcastToServer(srv.id, {
            type: "channel:created",
            serverId: srv.id,
            channel: { ...channel, activeVoiceUsers: [] }
          });
          return sendJson(res, 201, { channel });
        }

        // --- Messages ---
        const messagesMatch = pathname.match(/^\/api\/channels\/([^/]+)\/messages$/);
        if (messagesMatch) {
          const channelId = messagesMatch[1];
          const ch = store.getChannelById(channelId);
          if (!ch) return sendJson(res, 404, { error: "Channel not found." });
          const srv = store.getServerById(ch.serverId);
          if (!srv || !srv.memberIds.includes(user.id)) {
            return sendJson(res, 403, { error: "Forbidden." });
          }

          if (req.method === "GET") {
            const limit = url.searchParams.get("limit") || 50;
            return sendJson(res, 200, { messages: store.getMessages(channelId, limit) });
          }

          if (req.method === "POST") {
            const body = await readJsonBody(req);
            const text = String(body.text || "").trim();
            if (!text) return sendJson(res, 400, { error: "Message text required." });
            const message = store.addMessage({
              channelId: ch.id,
              serverId: srv.id,
              author: user,
              text
            });
            broadcastToServer(srv.id, { type: "message:new", message });
            return sendJson(res, 201, { message });
          }
        }

        const msgActionMatch = pathname.match(/^\/api\/channels\/([^/]+)\/messages\/([^/]+)$/);
        if (req.method === "PATCH" && msgActionMatch) {
          const [, channelId, messageId] = msgActionMatch;
          const body = await readJsonBody(req);
          const result = store.editMessage({
            channelId,
            messageId,
            requesterId: user.id,
            text: body.text
          });
          if (result.error === "not_found") return sendJson(res, 404, { error: "Message not found." });
          if (result.error === "forbidden") return sendJson(res, 403, { error: "Sirf apna message edit kar sakte hain." });
          if (result.error === "empty") return sendJson(res, 400, { error: "Message khaali nahi ho sakta." });
          broadcastToServer(result.message.serverId, {
            type: "message:edited",
            channelId,
            message: result.message
          });
          return sendJson(res, 200, { message: result.message });
        }

        const deleteMsgMatch = msgActionMatch;
        if (req.method === "DELETE" && deleteMsgMatch) {
          const [, channelId, messageId] = deleteMsgMatch;
          const result = store.deleteMessage({
            channelId,
            messageId,
            requesterId: user.id
          });
          if (result.error === "not_found") return sendJson(res, 404, { error: "Message not found." });
          if (result.error === "forbidden") return sendJson(res, 403, { error: "Not allowed to delete." });
          broadcastToServer(result.deleted.serverId, {
            type: "message:deleted",
            channelId,
            messageId
          });
          return sendJson(res, 200, { ok: true, messageId });
        }

        // --- User Search by Name / Email ---
        if (req.method === "GET" && pathname === "/api/users/search") {
          const q = url.searchParams.get("q") || "";
          const onlineIds = getOnlineUserIds();
          const users = store.searchUsers(q, user.id).map((u) => ({
            ...u,
            online: onlineIds.has(u.id)
          }));
          return sendJson(res, 200, { users });
        }

        // --- Friends & Live Call Invites ---
        if (req.method === "GET" && pathname === "/api/friends") {
          return sendJson(res, 200, store.getFriendsState(user.id, getOnlineUserIds()));
        }

        if (req.method === "POST" && pathname === "/api/friends/request") {
          const body = await readJsonBody(req);
          const query = String(body.usernameOrEmail || "").trim();
          const result = store.sendFriendRequest(user.id, query);
          if (result.error === "not_found") return sendJson(res, 404, { error: "User nahi mila." });
          if (result.error === "self") return sendJson(res, 400, { error: "Khud ko request nahi bhej sakte." });
          if (result.error === "already_friends") return sendJson(res, 409, { error: "Ye pehle se aapke friend hain." });
          if (result.error === "already_sent") return sendJson(res, 409, { error: "Request pehle hi bhej di gayi hai." });
          sendToUser(result.target.id, {
            type: "friend:request",
            fromUser: store.publicUser(user)
          });
          return sendJson(res, 201, { ok: true, request: result.request });
        }

        if (req.method === "POST" && pathname === "/api/friends/respond") {
          const body = await readJsonBody(req);
          const fromUserId = String(body.fromUserId || "").trim();
          const accept = Boolean(body.accept);
          const result = store.respondFriendRequest(user.id, fromUserId, accept);
          if (result.error === "not_found") return sendJson(res, 404, { error: "Friend request nahi mili." });
          sendToUser(fromUserId, {
            type: "friend:updated",
            userId: user.id,
            accepted: accept
          });
          return sendJson(res, 200, result);
        }

        if (req.method === "POST" && pathname === "/api/friends/invite") {
          const body = await readJsonBody(req);
          const toUserId = String(body.toUserId || "").trim();
          const serverId = String(body.serverId || "").trim();
          const channelId = String(body.channelId || "").trim();
          const srv = store.getServerById(serverId);
          if (!srv || !srv.memberIds.includes(user.id)) {
            return sendJson(res, 404, { error: "Server not found." });
          }
          const ch = channelId ? store.getChannelById(channelId) : null;
          sendToUser(toUserId, {
            type: "invite:received",
            fromUser: store.publicUser(user),
            serverId: srv.id,
            serverName: srv.name,
            inviteCode: srv.inviteCode,
            channelId: ch?.id || "",
            channelName: ch?.name || ""
          });
          return sendJson(res, 200, { ok: true });
        }

        return sendJson(res, 404, { error: "API endpoint not found." });
      }

      return sendJson(res, 404, { error: "Not found." });
    } catch (err) {
      const msg = err?.message || "Internal server error";
      const code = msg === "Invalid JSON" || msg === "Payload too large" ? 400 : 500;
      return sendJson(res, code, { error: msg });
    }
  });

  // --- WebSocket Upgrade (/ws?token=<JWT>) ---
  server.on("upgrade", (req, socket) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    if (url.pathname !== "/ws") {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }
    const token = url.searchParams.get("token") || "";
    const payload = verifyToken(token, jwtSecret);
    const user = payload?.sub ? store.findUserById(payload.sub) : null;
    if (!user) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    if (!performWsUpgrade(req, socket)) return;

    const client = new WsClient(socket, user);
    clients.add(client);

    // Send initial confirmation + notify user's servers they are online
    client.sendJson({ type: "ready", user: store.publicUser(user) });
    for (const srv of store.getServersForUser(user.id)) {
      broadcastToServer(
        srv.id,
        { type: "presence:update", userId: user.id, online: true },
        client
      );
    }

    client.onMessage = (msg) => {
      if (!msg || typeof msg.type !== "string") return;

      if (msg.type === "ping") {
        client.sendJson({ type: "pong", ts: Date.now() });
        return;
      }

      if (msg.type === "message:send") {
        const ch = store.getChannelById(String(msg.channelId || ""));
        const text = String(msg.text || "").trim();
        if (!ch || !text) return;
        const srv = store.getServerById(ch.serverId);
        if (!srv || !srv.memberIds.includes(user.id)) return;
        const saved = store.addMessage({
          channelId: ch.id,
          serverId: srv.id,
          author: user,
          text
        });
        broadcastToServer(srv.id, { type: "message:new", message: saved });
        return;
      }

      if (msg.type === "typing") {
        const ch = store.getChannelById(String(msg.channelId || ""));
        if (!ch) return;
        const srv = store.getServerById(ch.serverId);
        if (!srv || !srv.memberIds.includes(user.id)) return;
        broadcastToServer(
          srv.id,
          {
            type: "typing",
            channelId: ch.id,
            userId: user.id,
            username: user.username,
            isTyping: Boolean(msg.isTyping)
          },
          client
        );
        return;
      }

      if (msg.type === "voice:join") {
        const ch = store.getChannelById(String(msg.channelId || ""));
        if (!ch || ch.type !== "VOICE") return;
        const srv = store.getServerById(ch.serverId);
        if (!srv || !srv.memberIds.includes(user.id)) return;
        leaveVoiceIfJoined(client);
        client.voiceServerId = srv.id;
        client.voiceChannelId = ch.id;
        client.muted = Boolean(msg.muted);
        client.deafened = Boolean(msg.deafened);
        client.video = Boolean(msg.video);
        client.screenSharing = Boolean(msg.screenSharing);
        broadcastToServer(srv.id, {
          type: "voice:update",
          serverId: srv.id,
          channelId: ch.id,
          rooms: getVoiceStateForServer(srv.id)
        });
        return;
      }

      if (msg.type === "voice:state") {
        if (!client.voiceServerId || !client.voiceChannelId) return;
        if (typeof msg.muted === "boolean") client.muted = msg.muted;
        if (typeof msg.deafened === "boolean") client.deafened = msg.deafened;
        if (typeof msg.video === "boolean") client.video = msg.video;
        if (typeof msg.screenSharing === "boolean") client.screenSharing = msg.screenSharing;
        broadcastToServer(client.voiceServerId, {
          type: "voice:update",
          serverId: client.voiceServerId,
          channelId: client.voiceChannelId,
          rooms: getVoiceStateForServer(client.voiceServerId)
        });
        return;
      }

      if (msg.type === "voice:leave") {
        leaveVoiceIfJoined(client);
        return;
      }

      // WebRTC signaling relay (for real peer-to-peer / mesh audio & video in voice channels)
      if (msg.type === "rtc:offer" || msg.type === "rtc:answer" || msg.type === "rtc:ice") {
        const targetUserId = String(msg.targetUserId || "");
        if (!targetUserId) return;
        sendToUser(targetUserId, {
          type: msg.type,
          fromUserId: user.id,
          fromUsername: user.username,
          channelId: String(msg.channelId || client.voiceChannelId || ""),
          sdp: msg.sdp,
          candidate: msg.candidate
        });
      }
    };

    client.onClose = () => {
      clients.delete(client);
      leaveVoiceIfJoined(client);
      const stillOnline = getOnlineUserIds().has(user.id);
      if (!stillOnline) {
        for (const srv of store.getServersForUser(user.id)) {
          broadcastToServer(srv.id, {
            type: "presence:update",
            userId: user.id,
            online: false
          });
        }
      }
    };
  });

  return server;
}

function getLocalLanIp() {
  const nets = os.networkInterfaces();
  for (const list of Object.values(nets)) {
    for (const net of list || []) {
      if (net.family === "IPv4" && !net.internal) return net.address;
    }
  }
  return "localhost";
}

// Start when executed directly
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const server = createVoiceHubServer();
  server.listen(PORT, HOST, () => {
    const lanIp = getLocalLanIp();
    console.log("========================================");
    console.log("  VoiceHub Backend Server is LIVE!");
    console.log(`  Web UI / Local:   http://localhost:${PORT}`);
    console.log(`  Android Emulator: http://10.0.2.2:${PORT}`);
    console.log(`  Phone (Wi-Fi):    http://${lanIp}:${PORT}`);
    console.log(`  WebSocket:        ws://${lanIp}:${PORT}/ws?token=<JWT>`);
    console.log("========================================");
  });
}
