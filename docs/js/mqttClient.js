/**
 * Cliente MQTT 3.1.1 sobre WebSockets seguros (WSS) en JavaScript puro
 * + verificación HMAC-SHA256 del token + puente opcional window.NavajaNative.
 *
 * Compatible con EMQX Cloud Serverless (wss://<host>:8084/mqtt, subprotocolo "mqtt")
 * y cualquier broker MQTT 3.1.1 con WebSockets TLS, sin dependencias externas ni build step.
 */

const CONFIG_STORAGE_KEY = "navaja_suiza_config_v2";
const LEGACY_CONFIG_KEY = "navaja_suiza_config_v1";
const DEFAULT_WS_PORT = 8084;
const KEEPALIVE_SECONDS = 45;
const PING_INTERVAL_MS = 28000;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/* ==========================================================================
   SHA-256 y HMAC-SHA256 en JS puro (funciona en HTTPS, localhost y LAN HTTP)
   ========================================================================== */

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256Bytes(inputBytes) {
  const len = inputBytes.length;
  const totalBlocks = Math.ceil((len + 9) / 64);
  const padded = new Uint8Array(totalBlocks * 64);
  padded.set(inputBytes);
  padded[len] = 0x80;

  const view = new DataView(padded.buffer);
  const bitLenHi = Math.floor((len * 8) / 0x100000000);
  const bitLenLo = (len * 8) >>> 0;
  view.setUint32(padded.length - 8, bitLenHi, false);
  view.setUint32(padded.length - 4, bitLenLo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);

  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 =
        ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^
        ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^
        (w[i - 15] >>> 3);
      const s1 =
        ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^
        ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^
        (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 =
        ((e >>> 6) | (e << 26)) ^
        ((e >>> 11) | (e << 21)) ^
        ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 =
        ((a >>> 2) | (a << 30)) ^
        ((a >>> 13) | (a << 19)) ^
        ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return out;
}

export function hmacSha256Hex(keyStr, messageStr) {
  let keyBytes = textEncoder.encode(String(keyStr));
  const msgBytes = textEncoder.encode(String(messageStr));

  if (keyBytes.length > 64) {
    keyBytes = sha256Bytes(keyBytes);
  }

  const ipad = new Uint8Array(64);
  const opad = new Uint8Array(64);
  ipad.fill(0x36);
  opad.fill(0x5c);

  for (let i = 0; i < keyBytes.length; i++) {
    ipad[i] ^= keyBytes[i];
    opad[i] ^= keyBytes[i];
  }

  const innerInput = new Uint8Array(64 + msgBytes.length);
  innerInput.set(ipad, 0);
  innerInput.set(msgBytes, 64);
  const innerHash = sha256Bytes(innerInput);

  const outerInput = new Uint8Array(64 + innerHash.length);
  outerInput.set(opad, 0);
  outerInput.set(innerHash, 64);
  const outerHash = sha256Bytes(outerInput);

  let hex = "";
  for (let i = 0; i < outerHash.length; i++) {
    hex += outerHash[i].toString(16).padStart(2, "0");
  }
  return hex;
}

function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function verifyStatusPayload(payload, token) {
  if (!payload || typeof payload !== "object" || !token) {
    return false;
  }

  if (typeof payload.auth === "string" && payload.event && payload.timestamp !== undefined) {
    const expected = hmacSha256Hex(token, `${payload.event}:${payload.timestamp}`);
    return timingSafeEqual(payload.auth.toLowerCase(), expected);
  }

  if (typeof payload.token === "string") {
    return timingSafeEqual(payload.token, token);
  }

  return false;
}

/* ==========================================================================
   Codificador / Decodificador binario MQTT 3.1.1 (OASIS Spec)
   ========================================================================== */

function concatBytes(arrays) {
  let total = 0;
  for (const arr of arrays) total += arr.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const arr of arrays) {
    out.set(arr, offset);
    offset += arr.length;
  }
  return out;
}

function encodeRemainingLength(length) {
  const bytes = [];
  let x = length;
  do {
    let digit = x % 128;
    x = Math.floor(x / 128);
    if (x > 0) digit |= 0x80;
    bytes.push(digit);
  } while (x > 0);
  return new Uint8Array(bytes);
}

function decodeRemainingLength(buf, offset) {
  let multiplier = 1;
  let value = 0;
  let bytesUsed = 0;

  while (true) {
    if (offset + bytesUsed >= buf.length) return null;
    const encodedByte = buf[offset + bytesUsed];
    bytesUsed++;
    value += (encodedByte & 0x7f) * multiplier;
    if ((encodedByte & 0x80) === 0) {
      return { value, bytesUsed };
    }
    if (bytesUsed >= 4) {
      throw new Error("Paquete MQTT inválido: Remaining Length excede 4 bytes.");
    }
    multiplier *= 128;
  }
}

function encodeUtf8Field(str) {
  const utf8 = textEncoder.encode(String(str));
  const out = new Uint8Array(2 + utf8.length);
  out[0] = (utf8.length >> 8) & 0xff;
  out[1] = utf8.length & 0xff;
  out.set(utf8, 2);
  return out;
}

export function encodeConnectPacket({ clientId, username, password, keepalive = KEEPALIVE_SECONDS }) {
  let flags = 0x02; // Clean Session
  const payloadParts = [encodeUtf8Field(clientId)];

  if (username) {
    flags |= 0x80;
    payloadParts.push(encodeUtf8Field(username));
  }
  if (password) {
    flags |= 0x40;
    payloadParts.push(encodeUtf8Field(password));
  }

  const variableHeader = new Uint8Array([
    0x00, 0x04, 0x4d, 0x51, 0x54, 0x54, // "MQTT"
    0x04, // MQTT 3.1.1
    flags,
    (keepalive >> 8) & 0xff,
    keepalive & 0xff,
  ]);

  const body = concatBytes([variableHeader, ...payloadParts]);
  return concatBytes([new Uint8Array([0x10]), encodeRemainingLength(body.length), body]);
}

export function encodeSubscribePacket({ packetId, topic, qos = 1 }) {
  const pidBytes = new Uint8Array([(packetId >> 8) & 0xff, packetId & 0xff]);
  const topicBytes = encodeUtf8Field(topic);
  const qosByte = new Uint8Array([qos & 0x03]);
  const body = concatBytes([pidBytes, topicBytes, qosByte]);
  return concatBytes([new Uint8Array([0x82]), encodeRemainingLength(body.length), body]);
}

export function encodePublishPacket({ topic, payloadStr, qos = 1, packetId = 1, retain = false }) {
  const fixedHeaderByte = 0x30 | ((qos & 0x03) << 1) | (retain ? 0x01 : 0x00);
  const topicBytes = encodeUtf8Field(topic);
  const payloadBytes = textEncoder.encode(payloadStr);

  const parts = [topicBytes];
  if (qos > 0) {
    parts.push(new Uint8Array([(packetId >> 8) & 0xff, packetId & 0xff]));
  }
  parts.push(payloadBytes);

  const body = concatBytes(parts);
  return concatBytes([new Uint8Array([fixedHeaderByte]), encodeRemainingLength(body.length), body]);
}

export function encodePubackPacket(packetId) {
  return new Uint8Array([0x40, 0x02, (packetId >> 8) & 0xff, packetId & 0xff]);
}

export function decodeMqttPackets(buffer) {
  const packets = [];
  let offset = 0;

  while (offset < buffer.length) {
    if (offset + 2 > buffer.length) break;
    const headerByte = buffer[offset];
    const packetType = headerByte >> 4;
    const flags = headerByte & 0x0f;

    const rem = decodeRemainingLength(buffer, offset + 1);
    if (!rem) break;

    const packetStart = offset + 1 + rem.bytesUsed;
    const packetEnd = packetStart + rem.value;
    if (packetEnd > buffer.length) break;

    const body = buffer.subarray(packetStart, packetEnd);

    if (packetType === 2 && body.length >= 2) {
      // CONNACK
      packets.push({
        type: "CONNACK",
        sessionPresent: (body[0] & 0x01) === 1,
        returnCode: body[1],
      });
    } else if (packetType === 3) {
      // PUBLISH
      const qos = (flags >> 1) & 0x03;
      const retain = (flags & 0x01) === 1;
      if (body.length >= 2) {
        const topicLen = (body[0] << 8) | body[1];
        let pos = 2 + topicLen;
        if (pos <= body.length) {
          const topic = textDecoder.decode(body.subarray(2, pos));
          let packetId = null;
          if (qos > 0 && pos + 2 <= body.length) {
            packetId = (body[pos] << 8) | body[pos + 1];
            pos += 2;
          }
          const payload = textDecoder.decode(body.subarray(pos));
          packets.push({ type: "PUBLISH", topic, payload, qos, retain, packetId });
        }
      }
    } else if (packetType === 4 && body.length >= 2) {
      packets.push({ type: "PUBACK", packetId: (body[0] << 8) | body[1] });
    } else if (packetType === 9 && body.length >= 3) {
      packets.push({
        type: "SUBACK",
        packetId: (body[0] << 8) | body[1],
        returnCode: body[2],
      });
    } else if (packetType === 13) {
      packets.push({ type: "PINGRESP" });
    }

    offset = packetEnd;
  }

  return {
    packets,
    remaining: offset > 0 ? buffer.subarray(offset) : buffer,
  };
}

const CONNACK_ERRORS = {
  1: "Versión de protocolo MQTT no aceptada.",
  2: "Identificador de cliente rechazado.",
  3: "Servidor MQTT temporalmente no disponible.",
  4: "Usuario o contraseña MQTT incorrectos.",
  5: "Sin autorización en el broker MQTT (revisa Access Control / Authentication).",
};

/* ==========================================================================
   Persistencia segura de configuración (solo localStorage)
   ========================================================================== */

export function normalizeMqttHost(rawHost) {
  return String(rawHost || "")
    .trim()
    .replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, "")
    .split("/")[0]
    .split(":")[0]
    .trim();
}

export function normalizeTopicBase(rawTopic) {
  return String(rawTopic || "")
    .trim()
    .replace(/^\/+|\/+$/g, "");
}

function defaultConfig() {
  return {
    mqttHost: "",
    mqttWsPort: DEFAULT_WS_PORT,
    mqttUsername: "",
    mqttPassword: "",
    topicBase: "",
    token: "",
    nowBarAutoSync: true,
  };
}

export function loadConfig() {
  try {
    const raw = localStorage.getItem(CONFIG_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      return {
        mqttHost: normalizeMqttHost(parsed.mqttHost),
        mqttWsPort: Number(parsed.mqttWsPort) || DEFAULT_WS_PORT,
        mqttUsername: String(parsed.mqttUsername || "").trim(),
        mqttPassword: String(parsed.mqttPassword || "").trim(),
        topicBase: normalizeTopicBase(parsed.topicBase),
        token: String(parsed.token || "").trim(),
        nowBarAutoSync: parsed.nowBarAutoSync !== false,
      };
    }

    // Migración suave si el usuario guardó topicBase/token en la versión anterior
    const legacyRaw = localStorage.getItem(LEGACY_CONFIG_KEY);
    if (legacyRaw) {
      const legacy = JSON.parse(legacyRaw);
      return {
        ...defaultConfig(),
        topicBase: normalizeTopicBase(legacy.topicBase),
        token: String(legacy.token || "").trim(),
        nowBarAutoSync: legacy.nowBarAutoSync !== false,
      };
    }
  } catch {
    // Ignorar storage corrupto
  }
  return defaultConfig();
}

export function saveConfig(partial) {
  const current = loadConfig();
  const next = {
    mqttHost:
      partial.mqttHost !== undefined ? normalizeMqttHost(partial.mqttHost) : current.mqttHost,
    mqttWsPort:
      partial.mqttWsPort !== undefined
        ? Number(partial.mqttWsPort) || DEFAULT_WS_PORT
        : current.mqttWsPort,
    mqttUsername:
      partial.mqttUsername !== undefined
        ? String(partial.mqttUsername).trim()
        : current.mqttUsername,
    mqttPassword:
      partial.mqttPassword !== undefined
        ? String(partial.mqttPassword).trim()
        : current.mqttPassword,
    topicBase:
      partial.topicBase !== undefined ? normalizeTopicBase(partial.topicBase) : current.topicBase,
    token: partial.token !== undefined ? String(partial.token).trim() : current.token,
    nowBarAutoSync:
      partial.nowBarAutoSync !== undefined
        ? Boolean(partial.nowBarAutoSync)
        : current.nowBarAutoSync,
  };
  localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(next));
  return next;
}

export function clearConfig() {
  localStorage.removeItem(CONFIG_STORAGE_KEY);
  localStorage.removeItem(LEGACY_CONFIG_KEY);
  return defaultConfig();
}

export function isConfigured(cfg = loadConfig()) {
  return Boolean(
    cfg.mqttHost &&
      !cfg.mqttHost.startsWith("tu-cluster") &&
      cfg.mqttUsername &&
      !cfg.mqttUsername.startsWith("tu-usuario") &&
      cfg.mqttPassword &&
      !cfg.mqttPassword.startsWith("tu-password") &&
      cfg.topicBase &&
      cfg.token
  );
}

export function exportConfigJson() {
  const cfg = loadConfig();
  return JSON.stringify(
    {
      app: "navaja-suiza",
      version: 2,
      mqtt_host: cfg.mqttHost,
      mqtt_ws_port: cfg.mqttWsPort,
      mqtt_username: cfg.mqttUsername,
      mqtt_password: cfg.mqttPassword,
      topic_base: cfg.topicBase,
      token: cfg.token,
      now_bar_auto_sync: cfg.nowBarAutoSync,
    },
    null,
    2
  );
}

export function importConfigJson(rawText) {
  let parsed;
  try {
    parsed = JSON.parse(String(rawText));
  } catch {
    throw new Error("El contenido no es un JSON válido.");
  }

  if (!parsed || typeof parsed !== "object") {
    throw new Error("El JSON debe contener un objeto de configuración.");
  }

  const mqttHost = normalizeMqttHost(parsed.mqtt_host ?? parsed.mqttHost ?? "");
  const mqttWsPort = Number(parsed.mqtt_ws_port ?? parsed.mqttWsPort ?? DEFAULT_WS_PORT) || DEFAULT_WS_PORT;
  const mqttUsername = String(parsed.mqtt_username ?? parsed.mqttUsername ?? "").trim();
  const mqttPassword = String(parsed.mqtt_password ?? parsed.mqttPassword ?? "").trim();
  const topicBase = normalizeTopicBase(parsed.topic_base ?? parsed.topicBase ?? "");
  const token = String(parsed.token ?? "").trim();

  if (!mqttHost || !mqttUsername || !mqttPassword || !topicBase || !token) {
    throw new Error(
      "El JSON debe incluir mqtt_host, mqtt_username, mqtt_password, topic_base y token."
    );
  }

  const nowBarAutoSync =
    parsed.now_bar_auto_sync !== undefined
      ? Boolean(parsed.now_bar_auto_sync)
      : parsed.nowBarAutoSync !== undefined
      ? Boolean(parsed.nowBarAutoSync)
      : true;

  return saveConfig({
    mqttHost,
    mqttWsPort,
    mqttUsername,
    mqttPassword,
    topicBase,
    token,
    nowBarAutoSync,
  });
}

/* ==========================================================================
   Puente nativo opcional para futura micro-APK Android (Samsung Now Bar)
   ========================================================================== */

export function isNativeNowBarAvailable() {
  return (
    typeof window !== "undefined" &&
    typeof window.NavajaNative !== "undefined" &&
    typeof window.NavajaNative?.updateNowBar === "function"
  );
}

export function sendToNowBar(payload) {
  if (!isNativeNowBarAvailable()) {
    return {
      ok: false,
      mode: "browser",
      reason: "Puente nativo window.NavajaNative no disponible en navegador normal.",
    };
  }

  try {
    window.NavajaNative?.updateNowBar(payload);
    return { ok: true, mode: "native" };
  } catch (err) {
    return {
      ok: false,
      mode: "native",
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

/* ==========================================================================
   Cliente MQTT sobre WebSockets (WSS) con reconexión automática
   ========================================================================== */

export class MqttClient {
  constructor({ onConnectionChange, onStatusMessage, onRejectedMessage, onError } = {}) {
    this._onConnectionChange = onConnectionChange || (() => {});
    this._onStatusMessage = onStatusMessage || (() => {});
    this._onRejectedMessage = onRejectedMessage || (() => {});
    this._onError = onError || (() => {});

    this._config = loadConfig();
    this._state = "idle";
    this._ws = null;
    this._rxBuffer = new Uint8Array(0);
    this._nextPacketId = 1;
    this._intentionalClose = false;
    this._reconnectDelayMs = 2000;
    this._reconnectTimer = null;
    this._pingTimer = null;
    this._awaitingPingResp = false;
    this._isMqttReady = false;

    if (typeof window !== "undefined") {
      window.addEventListener("online", () => this._fastReconnectIfNeeded());
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") {
          this._fastReconnectIfNeeded();
        }
      });
    }
  }

  get config() {
    return this._config;
  }

  get state() {
    return this._state;
  }

  get isReady() {
    return this._isMqttReady && this._ws?.readyState === WebSocket.OPEN;
  }

  _nextId() {
    const id = this._nextPacketId;
    this._nextPacketId = id >= 65535 ? 1 : id + 1;
    return id;
  }

  _setState(next) {
    if (this._state !== next) {
      this._state = next;
      this._onConnectionChange(next);
    }
  }

  getWsUrl() {
    const host = normalizeMqttHost(this._config.mqttHost);
    const port = Number(this._config.mqttWsPort) || DEFAULT_WS_PORT;
    return `wss://${host}:${port}/mqtt`;
  }

  getCmdTopic() {
    return `${normalizeTopicBase(this._config.topicBase)}/cmd`;
  }

  getStatusTopic() {
    return `${normalizeTopicBase(this._config.topicBase)}/status`;
  }

  _fastReconnectIfNeeded() {
    if (this._intentionalClose) return;
    if (!isConfigured(this._config)) return;
    if (this._state === "reconnecting" || this._state === "error") {
      clearTimeout(this._reconnectTimer);
      this._reconnectDelayMs = 2000;
      this._openSocket();
    }
  }

  connect() {
    this.disconnect();
    this._config = loadConfig();

    if (!isConfigured(this._config)) {
      this._setState("unconfigured");
      return false;
    }

    this._intentionalClose = false;
    this._reconnectDelayMs = 2000;
    this._openSocket();
    return true;
  }

  disconnect() {
    this._intentionalClose = true;
    this._isMqttReady = false;
    clearTimeout(this._reconnectTimer);
    clearInterval(this._pingTimer);
    this._reconnectTimer = null;
    this._pingTimer = null;
    this._rxBuffer = new Uint8Array(0);

    if (this._ws) {
      const ws = this._ws;
      this._ws = null;
      try {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(new Uint8Array([0xe0, 0x00])); // DISCONNECT
        }
        ws.close();
      } catch {
        // Ignorar errores al cerrar
      }
    }
    this._setState("closed");
  }

  _openSocket() {
    clearTimeout(this._reconnectTimer);
    clearInterval(this._pingTimer);
    this._isMqttReady = false;
    this._awaitingPingResp = false;
    this._rxBuffer = new Uint8Array(0);

    if (this._ws) {
      try {
        this._ws.close();
      } catch {
        // Ignorar
      }
      this._ws = null;
    }

    this._setState("connecting");

    let ws;
    try {
      ws = new WebSocket(this.getWsUrl(), "mqtt");
    } catch (err) {
      this._setState("error");
      this._onError(`URL WebSocket inválida: ${err.message || err}`);
      return;
    }

    ws.binaryType = "arraybuffer";
    this._ws = ws;

    ws.onopen = () => {
      if (this._ws !== ws) return;
      const clientId = `navaja-web-${Math.random().toString(16).slice(2, 10)}`;
      const connectPkt = encodeConnectPacket({
        clientId,
        username: this._config.mqttUsername,
        password: this._config.mqttPassword,
        keepalive: KEEPALIVE_SECONDS,
      });
      ws.send(connectPkt);
    };

    ws.onmessage = (event) => {
      if (this._ws !== ws) return;
      if (!(event.data instanceof ArrayBuffer)) return;
      this._onRawBytes(new Uint8Array(event.data));
    };

    ws.onerror = () => {
      if (this._ws !== ws || this._intentionalClose) return;
      // El evento onclose gestionará el reintento
    };

    ws.onclose = () => {
      if (this._ws !== ws) return;
      this._ws = null;
      this._isMqttReady = false;
      clearInterval(this._pingTimer);
      this._pingTimer = null;

      if (this._intentionalClose || this._state === "auth_error") {
        return;
      }

      this._setState("reconnecting");
      const waitMs = this._reconnectDelayMs;
      this._reconnectDelayMs = Math.min(this._reconnectDelayMs * 1.8, 30000);
      this._reconnectTimer = window.setTimeout(() => {
        if (!this._intentionalClose) {
          this._openSocket();
        }
      }, waitMs);
    };
  }

  _onRawBytes(chunk) {
    this._rxBuffer = concatBytes([this._rxBuffer, chunk]);
    let decoded;
    try {
      decoded = decodeMqttPackets(this._rxBuffer);
    } catch (err) {
      this._onError(err.message || "Error decodificando flujo MQTT.");
      this._ws?.close();
      return;
    }

    this._rxBuffer = decoded.remaining;

    for (const pkt of decoded.packets) {
      if (pkt.type === "CONNACK") {
        if (pkt.returnCode === 0) {
          this._isMqttReady = true;
          this._reconnectDelayMs = 2000;
          this._subscribeStatus();
          this._startKeepalive();
          this._setState("open");
        } else {
          const msg = CONNACK_ERRORS[pkt.returnCode] || `Conexión rechazada (código ${pkt.returnCode}).`;
          this._setState(pkt.returnCode === 4 || pkt.returnCode === 5 ? "auth_error" : "error");
          this._onError(msg);
          this._ws?.close();
        }
      } else if (pkt.type === "PUBLISH") {
        if (pkt.qos === 1 && pkt.packetId != null && this._ws?.readyState === WebSocket.OPEN) {
          this._ws.send(encodePubackPacket(pkt.packetId));
        }
        this._handleIncomingPublish(pkt);
      } else if (pkt.type === "PINGRESP") {
        this._awaitingPingResp = false;
      }
    }
  }

  _subscribeStatus() {
    if (!this._ws || this._ws.readyState !== WebSocket.OPEN) return;
    const subPkt = encodeSubscribePacket({
      packetId: this._nextId(),
      topic: this.getStatusTopic(),
      qos: 1,
    });
    this._ws.send(subPkt);
  }

  _startKeepalive() {
    clearInterval(this._pingTimer);
    this._awaitingPingResp = false;
    this._pingTimer = window.setInterval(() => {
      if (!this._ws || this._ws.readyState !== WebSocket.OPEN) return;
      if (this._awaitingPingResp) {
        // El socket quedó colgado (típico al cambiar de Wi-Fi a 4G/5G); forzamos reconexión
        this._ws.close();
        return;
      }
      this._awaitingPingResp = true;
      this._ws.send(new Uint8Array([0xc0, 0x00])); // PINGREQ
    }, PING_INTERVAL_MS);
  }

  _handleIncomingPublish(pkt) {
    if (pkt.topic !== this.getStatusTopic()) return;

    let payload;
    try {
      payload = JSON.parse(pkt.payload);
    } catch {
      this._onRejectedMessage("Mensaje no JSON ignorado en canal /status.");
      return;
    }

    if (!verifyStatusPayload(payload, this._config.token)) {
      this._onRejectedMessage("Mensaje en /status rechazado: firma HMAC/token inválido.");
      return;
    }

    this._onStatusMessage(payload, {
      retained: Boolean(pkt.retain),
    });
  }

  async sendCommand(action, extra = {}) {
    this._config = loadConfig();
    if (!isConfigured(this._config)) {
      throw new Error("Completa los datos del broker MQTT, topic_base y token en Ajustes.");
    }
    if (!this.isReady) {
      throw new Error("Aún conectando al broker MQTT. Espera un segundo e intenta de nuevo.");
    }

    const requestId = `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    const payloadStr = JSON.stringify({
      action,
      token: this._config.token,
      request_id: requestId,
      timestamp: Math.floor(Date.now() / 1000),
      ...extra,
    });

    const pubPkt = encodePublishPacket({
      topic: this.getCmdTopic(),
      payloadStr,
      qos: 1,
      packetId: this._nextId(),
      retain: false,
    });

    const sentAt = performance.now();
    this._ws.send(pubPkt);
    return { requestId, sentAt };
  }

  ping() {
    return this.sendCommand("ping");
  }

  statusAll() {
    return this.sendCommand("status_all");
  }

  startService(serviceId) {
    return this.sendCommand("start_service", { service_id: serviceId });
  }

  stopService(serviceId) {
    return this.sendCommand("stop_service", { service_id: serviceId });
  }

  reloadServices() {
    return this.sendCommand("reload_services");
  }
}
