import crypto from "node:crypto";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/**
 * Minimal RFC 6455 WebSocket wrapper over a raw Node.js TCP/TLS socket.
 * Zero external packages required.
 */
export class WsClient {
  constructor(socket, user) {
    this.socket = socket;
    this.user = user;
    this.buffer = Buffer.alloc(0);
    this.closed = false;
    this.voiceChannelId = null;
    this.voiceServerId = null;
    this.muted = false;
    this.deafened = false;
    this.video = false;
    this.screenSharing = false;
    this.onMessage = () => {};
    this.onClose = () => {};

    socket.on("data", (chunk) => this.#onData(chunk));
    socket.on("close", () => this.#cleanup());
    socket.on("end", () => this.#cleanup());
    socket.on("error", () => this.#cleanup());
  }

  sendJson(obj) {
    if (this.closed || this.socket.destroyed) return;
    const payload = Buffer.from(JSON.stringify(obj), "utf8");
    this.#sendFrame(0x1, payload);
  }

  close(code = 1000, reason = "") {
    if (this.closed) return;
    try {
      const reasonBuf = Buffer.from(reason, "utf8");
      const payload = Buffer.alloc(2 + reasonBuf.length);
      payload.writeUInt16BE(code, 0);
      reasonBuf.copy(payload, 2);
      this.#sendFrame(0x8, payload);
      this.socket.end();
    } catch {
      this.socket.destroy();
    }
    this.#cleanup();
  }

  #cleanup() {
    if (this.closed) return;
    this.closed = true;
    this.onClose();
  }

  #sendFrame(opcode, payload) {
    if (this.closed || this.socket.destroyed) return;
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[0] = 0x80 | opcode;
      header[1] = len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    this.socket.write(Buffer.concat([header, payload]));
  }

  #onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 2) {
      const first = this.buffer[0];
      const second = this.buffer[1];
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let payloadLen = second & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.buffer.length < 4) return;
        payloadLen = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) return;
        const bigLen = this.buffer.readBigUInt64BE(2);
        if (bigLen > 1_048_576n) {
          this.close(1009, "Frame too large");
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      if (this.buffer.length < offset + maskLen + payloadLen) return;

      let maskKey = null;
      if (masked) {
        maskKey = this.buffer.subarray(offset, offset + 4);
        offset += 4;
      }

      const rawPayload = Buffer.from(this.buffer.subarray(offset, offset + payloadLen));
      this.buffer = this.buffer.subarray(offset + payloadLen);

      if (masked && maskKey) {
        for (let i = 0; i < rawPayload.length; i++) {
          rawPayload[i] ^= maskKey[i & 3];
        }
      }

      if (opcode === 0x8) {
        this.close(1000);
        return;
      } else if (opcode === 0x9) {
        // Ping -> Pong
        this.#sendFrame(0xa, rawPayload);
      } else if (opcode === 0x1) {
        const text = rawPayload.toString("utf8");
        try {
          const parsed = JSON.parse(text);
          this.onMessage(parsed);
        } catch {
          this.sendJson({ type: "error", message: "Invalid JSON payload" });
        }
      }
    }
  }
}

export function performWsUpgrade(req, socket) {
  const key = req.headers["sec-websocket-key"];
  if (!key) {
    socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
    socket.destroy();
    return false;
  }
  const accept = crypto
    .createHash("sha1")
    .update(key + WS_GUID)
    .digest("base64");

  const headers = [
    "HTTP/1.1 101 Switching Protocols",
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Accept: ${accept}`,
    "\r\n"
  ];
  socket.write(headers.join("\r\n"));
  socket.setNoDelay(true);
  return true;
}
