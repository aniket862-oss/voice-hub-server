import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const SERVER_COLORS = ["#5865F2", "#23A55A", "#EB459E", "#F0B232", "#E74C3C", "#00A8FC"];

function makeInitials(name) {
  const words = String(name || "").trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return "VH";
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return (words[0][0] + words[1][0]).toUpperCase();
}

function makeInviteCode() {
  return crypto.randomBytes(4).toString("hex").toUpperCase();
}

function createDefaultSeed() {
  const now = new Date().toISOString();
  return {
    users: [],
    servers: [
      {
        id: "srv_voicehub",
        name: "Voice Hub",
        initials: "VH",
        color: "#5865F2",
        ownerId: "system",
        inviteCode: "VOICEHUB",
        memberIds: [],
        roles: {},
        createdAt: now
      },
      {
        id: "srv_gaming",
        name: "Gaming Squad",
        initials: "GS",
        color: "#23A55A",
        ownerId: "system",
        inviteCode: "GAMING01",
        memberIds: [],
        roles: {},
        createdAt: now
      }
    ],
    channels: [
      {
        id: "ch_general",
        serverId: "srv_voicehub",
        name: "general",
        type: "TEXT",
        topic: "Live chat with everyone on Voice Hub",
        createdAt: now
      },
      {
        id: "ch_clips",
        serverId: "srv_voicehub",
        name: "clips-and-highlights",
        type: "TEXT",
        topic: "Share your best clips and highlights",
        createdAt: now
      },
      {
        id: "ch_lobby",
        serverId: "srv_voicehub",
        name: "Lobby",
        type: "VOICE",
        topic: "Voice chat lobby",
        createdAt: now
      },
      {
        id: "ch_gaming_vc_main",
        serverId: "srv_voicehub",
        name: "Gaming",
        type: "VOICE",
        topic: "Gaming voice room",
        createdAt: now
      },
      {
        id: "ch_gaming_chat",
        serverId: "srv_gaming",
        name: "squad-chat",
        type: "TEXT",
        topic: "Team planning aur match timings",
        createdAt: now
      },
      {
        id: "ch_gaming_vc",
        serverId: "srv_gaming",
        name: "Match Room 1",
        type: "VOICE",
        topic: "Voice room for matches",
        createdAt: now
      }
    ],
    messages: [
      {
        id: "msg_seed_1",
        channelId: "ch_general",
        serverId: "srv_voicehub",
        authorId: "system",
        authorName: "VoiceHub Bot",
        roleTag: "Bot",
        roleColor: "#5865F2",
        text: "Voice Hub live hai! Text channels: #general, #clips-and-highlights • Voice channels: Lobby, Gaming.",
        createdAt: now
      },
      {
        id: "msg_seed_2",
        channelId: "ch_clips",
        serverId: "srv_voicehub",
        authorId: "system",
        authorName: "VoiceHub Bot",
        roleTag: "Bot",
        roleColor: "#5865F2",
        text: "Apni gaming clips aur highlights yahan share karein!",
        createdAt: now
      }
    ],
    friendRequests: [],
    friendships: []
  };
}

export class VoiceHubStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.dbFile = path.join(dataDir, "voicehub.json");
    fs.mkdirSync(dataDir, { recursive: true });
    this.data = this.#load();
  }

  #load() {
    if (!fs.existsSync(this.dbFile)) {
      const seed = createDefaultSeed();
      this.#writeFileAtomic(seed);
      return seed;
    }
    try {
      const raw = fs.readFileSync(this.dbFile, "utf8");
      const parsed = JSON.parse(raw);
      return {
        users: Array.isArray(parsed.users) ? parsed.users : [],
        servers: Array.isArray(parsed.servers) ? parsed.servers : [],
        channels: Array.isArray(parsed.channels) ? parsed.channels : [],
        messages: Array.isArray(parsed.messages) ? parsed.messages : [],
        friendRequests: Array.isArray(parsed.friendRequests) ? parsed.friendRequests : [],
        friendships: Array.isArray(parsed.friendships) ? parsed.friendships : []
      };
    } catch {
      const seed = createDefaultSeed();
      this.#writeFileAtomic(seed);
      return seed;
    }
  }

  #writeFileAtomic(obj) {
    const tmp = `${this.dbFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), "utf8");
    fs.renameSync(tmp, this.dbFile);
  }

  save() {
    this.#writeFileAtomic(this.data);
  }

  publicUser(user) {
    return {
      id: user.id,
      username: user.username,
      email: user.email,
      avatarColor: user.avatarColor,
      createdAt: user.createdAt
    };
  }

  findUserByEmail(email) {
    const norm = String(email || "").trim().toLowerCase();
    return this.data.users.find((u) => u.email === norm) || null;
  }

  findUserById(id) {
    return this.data.users.find((u) => u.id === id) || null;
  }

  createUser({ username, email, passwordHash }) {
    const normEmail = String(email).trim().toLowerCase();
    const cleanName = String(username).trim().slice(0, 32);
    const id = "usr_" + crypto.randomBytes(8).toString("hex");
    const color = SERVER_COLORS[this.data.users.length % SERVER_COLORS.length];
    const user = {
      id,
      username: cleanName,
      email: normEmail,
      passwordHash,
      avatarColor: color,
      createdAt: new Date().toISOString()
    };
    this.data.users.push(user);

    // Auto-join default starter servers so new users can chat immediately
    for (const srv of this.data.servers) {
      if (srv.id === "srv_voicehub" || srv.id === "srv_gaming") {
        if (!srv.memberIds.includes(id)) srv.memberIds.push(id);
        if (!srv.roles[id]) srv.roles[id] = "Member";
      }
    }
    this.save();
    return user;
  }

  getServersForUser(userId) {
    return this.data.servers
      .filter((s) => s.memberIds.includes(userId))
      .map((s) => ({
        ...s,
        channels: this.data.channels.filter((c) => c.serverId === s.id)
      }));
  }

  getServerById(serverId) {
    return this.data.servers.find((s) => s.id === serverId) || null;
  }

  createServer({ name, ownerId }) {
    const cleanName = String(name || "").trim().slice(0, 40);
    const now = new Date().toISOString();
    const srvId = "srv_" + crypto.randomBytes(6).toString("hex");
    const server = {
      id: srvId,
      name: cleanName,
      initials: makeInitials(cleanName),
      color: SERVER_COLORS[this.data.servers.length % SERVER_COLORS.length],
      ownerId,
      inviteCode: makeInviteCode(),
      memberIds: [ownerId],
      roles: { [ownerId]: "Owner" },
      createdAt: now
    };
    const generalCh = {
      id: "ch_" + crypto.randomBytes(6).toString("hex"),
      serverId: srvId,
      name: "general",
      type: "TEXT",
      topic: `${cleanName} general chat`,
      createdAt: now
    };
    const voiceCh = {
      id: "ch_" + crypto.randomBytes(6).toString("hex"),
      serverId: srvId,
      name: "Lounge",
      type: "VOICE",
      topic: "Voice channel",
      createdAt: now
    };
    const welcomeMsg = {
      id: "msg_" + crypto.randomBytes(6).toString("hex"),
      channelId: generalCh.id,
      serverId: srvId,
      authorId: "system",
      authorName: "VoiceHub Bot",
      roleTag: "Bot",
      roleColor: "#5865F2",
      text: `"${cleanName}" server ready hai! Doston ko invite code ${server.inviteCode} share karein.`,
      createdAt: now
    };
    this.data.servers.push(server);
    this.data.channels.push(generalCh, voiceCh);
    this.data.messages.push(welcomeMsg);
    this.save();
    return { ...server, channels: [generalCh, voiceCh] };
  }

  joinServerByInvite({ inviteCode, userId }) {
    const code = String(inviteCode || "").trim().toUpperCase();
    const server = this.data.servers.find((s) => s.inviteCode.toUpperCase() === code);
    if (!server) return null;
    if (!server.memberIds.includes(userId)) {
      server.memberIds.push(userId);
      server.roles[userId] = "Member";
      this.save();
    }
    return {
      ...server,
      channels: this.data.channels.filter((c) => c.serverId === server.id)
    };
  }

  getChannelById(channelId) {
    return this.data.channels.find((c) => c.id === channelId) || null;
  }

  createChannel({ serverId, name, type, topic }) {
    const safeType = type === "VOICE" ? "VOICE" : "TEXT";
    const cleanName =
      safeType === "TEXT"
        ? String(name || "").trim().toLowerCase().replace(/\s+/g, "-").slice(0, 32)
        : String(name || "").trim().slice(0, 32);
    const channel = {
      id: "ch_" + crypto.randomBytes(6).toString("hex"),
      serverId,
      name: cleanName,
      type: safeType,
      topic: String(topic || (safeType === "TEXT" ? `#${cleanName} discussion` : "Voice room")).slice(0, 140),
      createdAt: new Date().toISOString()
    };
    this.data.channels.push(channel);
    this.save();
    return channel;
  }

  getRoleInfo(server, userId) {
    const role = (server?.roles && server.roles[userId]) || "Member";
    const color =
      role === "Owner"
        ? "#FEE75C"
        : role === "Admin"
          ? "#57F287"
          : role === "Mod"
            ? "#EB459E"
            : "#F2F3F5";
    return { roleTag: role, roleColor: color };
  }

  getMessages(channelId, limit = 50) {
    const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
    return this.data.messages
      .filter((m) => m.channelId === channelId)
      .slice(-safeLimit);
  }

  addMessage({ channelId, serverId, author, text }) {
    const server = this.getServerById(serverId);
    const { roleTag, roleColor } = this.getRoleInfo(server, author.id);
    const msg = {
      id: "msg_" + crypto.randomBytes(6).toString("hex"),
      channelId,
      serverId,
      authorId: author.id,
      authorName: author.username,
      roleTag,
      roleColor,
      text: String(text || "").trim().slice(0, 2000),
      createdAt: new Date().toISOString()
    };
    this.data.messages.push(msg);
    // Keep file store compact for local MVP (max 5000 messages)
    if (this.data.messages.length > 5000) {
      this.data.messages = this.data.messages.slice(-5000);
    }
    this.save();
    return msg;
  }

  editMessage({ channelId, messageId, requesterId, text }) {
    const msg = this.data.messages.find(
      (m) => m.id === messageId && m.channelId === channelId
    );
    if (!msg) return { error: "not_found" };
    if (msg.authorId !== requesterId) return { error: "forbidden" };
    const clean = String(text || "").trim().slice(0, 2000);
    if (!clean) return { error: "empty" };
    msg.text = clean;
    msg.editedAt = new Date().toISOString();
    this.save();
    return { message: msg };
  }

  deleteMessage({ channelId, messageId, requesterId }) {
    const idx = this.data.messages.findIndex(
      (m) => m.id === messageId && m.channelId === channelId
    );
    if (idx === -1) return { error: "not_found" };
    const msg = this.data.messages[idx];
    const server = this.getServerById(msg.serverId);
    const isOwner = server && (server.ownerId === requesterId || server.roles[requesterId] === "Admin");
    if (msg.authorId !== requesterId && !isOwner) {
      return { error: "forbidden" };
    }
    this.data.messages.splice(idx, 1);
    this.save();
    return { deleted: msg };
  }

  searchUsers(query, excludeUserId) {
    const q = String(query || "").trim().toLowerCase().replace(/^@/, "");
    if (!q) return [];
    return this.data.users
      .filter((u) => u.id !== excludeUserId)
      .filter(
        (u) =>
          u.username.toLowerCase().includes(q) ||
          u.email.toLowerCase().includes(q)
      )
      .slice(0, 15)
      .map((u) => this.publicUser(u));
  }

  findUserByEmailOrUsername(query) {
    const q = String(query || "").trim().toLowerCase().replace(/^@/, "");
    if (!q) return null;
    return (
      this.data.users.find(
        (u) => u.email === q || u.username.toLowerCase() === q
      ) || null
    );
  }

  getFriendsState(userId, onlineUserIds) {
    const friendIds = new Set();
    for (const pair of this.data.friendships) {
      if (pair.a === userId) friendIds.add(pair.b);
      else if (pair.b === userId) friendIds.add(pair.a);
    }
    const friends = [...friendIds]
      .map((fid) => this.findUserById(fid))
      .filter(Boolean)
      .map((u) => ({ ...this.publicUser(u), online: onlineUserIds.has(u.id) }));

    const incoming = this.data.friendRequests
      .filter((r) => r.toUserId === userId)
      .map((r) => {
        const from = this.findUserById(r.fromUserId);
        return from ? { ...r, fromUser: this.publicUser(from) } : null;
      })
      .filter(Boolean);

    const outgoing = this.data.friendRequests
      .filter((r) => r.fromUserId === userId)
      .map((r) => {
        const to = this.findUserById(r.toUserId);
        return to ? { ...r, toUser: this.publicUser(to) } : null;
      })
      .filter(Boolean);

    return { friends, incoming, outgoing };
  }

  sendFriendRequest(fromUserId, targetQuery) {
    const target = this.findUserByEmailOrUsername(targetQuery);
    if (!target) return { error: "not_found" };
    if (target.id === fromUserId) return { error: "self" };
    const [a, b] = [fromUserId, target.id].sort();
    if (this.data.friendships.some((p) => p.a === a && p.b === b)) {
      return { error: "already_friends" };
    }
    if (this.data.friendRequests.some((r) => r.fromUserId === fromUserId && r.toUserId === target.id)) {
      return { error: "already_sent" };
    }
    const req = {
      id: "fr_" + crypto.randomBytes(6).toString("hex"),
      fromUserId,
      toUserId: target.id,
      createdAt: new Date().toISOString()
    };
    this.data.friendRequests.push(req);
    this.save();
    return { request: req, target };
  }

  respondFriendRequest(userId, fromUserId, accept) {
    const idx = this.data.friendRequests.findIndex(
      (r) => r.fromUserId === fromUserId && r.toUserId === userId
    );
    if (idx === -1) return { error: "not_found" };
    this.data.friendRequests.splice(idx, 1);
    if (accept) {
      const [a, b] = [userId, fromUserId].sort();
      if (!this.data.friendships.some((p) => p.a === a && p.b === b)) {
        this.data.friendships.push({ a, b, createdAt: new Date().toISOString() });
      }
    }
    this.save();
    return { ok: true, accepted: Boolean(accept) };
  }

  getServerMembers(server, onlineUserIds) {
    return server.memberIds
      .map((uid) => {
        const user = this.findUserById(uid);
        if (!user) return null;
        const { roleTag, roleColor } = this.getRoleInfo(server, uid);
        return {
          id: user.id,
          username: user.username,
          avatarColor: user.avatarColor,
          role: roleTag,
          roleColor,
          online: onlineUserIds.has(uid)
        };
      })
      .filter(Boolean);
  }
}
