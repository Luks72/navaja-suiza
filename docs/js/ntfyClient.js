/**
 * Cliente ntfy.sh (publish/subscribe SSE) + verificación HMAC-SHA256 del token
 * + puente opcional hacia Samsung Now Bar (window.NavajaNative).
 */

const CONFIG_STORAGE_KEY = "navaja_suiza_config_v1";
const DEFAULT_NTFY_BASE_URL = "https://ntfy.sh";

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
  const encoder = new TextEncoder();
  let keyBytes = encoder.encode(String(keyStr));
  const msgBytes = encoder.encode(String(messageStr));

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

/**
 * Verifica que el mensaje de estado recibido desde <topic_base>-status fue
 * autenticado con el token configurado en el cliente.
 */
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
   Persistencia segura de configuración (solo localStorage)
   ========================================================================== */

export function normalizeNtfyBaseUrl(url) {
  const cleaned = String(url || DEFAULT_NTFY_BASE_URL).trim().replace(/\/+$/, "");
  if (!cleaned) return DEFAULT_NTFY_BASE_URL;
  if (!/^https?:\/\//i.test(cleaned)) {
    return `https://${cleaned}`;
  }
  return cleaned;
}

export function loadConfig() {
  try {
    const raw = localStorage.getItem(CONFIG_STORAGE_KEY);
    if (!raw) {
      return {
        topicBase: "",
        token: "",
        ntfyBaseUrl: DEFAULT_NTFY_BASE_URL,
        nowBarAutoSync: true,
      };
    }
    const parsed = JSON.parse(raw);
    return {
      topicBase: String(parsed.topicBase || "").trim(),
      token: String(parsed.token || "").trim(),
      ntfyBaseUrl: normalizeNtfyBaseUrl(parsed.ntfyBaseUrl),
      nowBarAutoSync: parsed.nowBarAutoSync !== false,
    };
  } catch {
    return {
      topicBase: "",
      token: "",
      ntfyBaseUrl: DEFAULT_NTFY_BASE_URL,
      nowBarAutoSync: true,
    };
  }
}

export function saveConfig(partial) {
  const current = loadConfig();
  const next = {
    topicBase:
      partial.topicBase !== undefined ? String(partial.topicBase).trim() : current.topicBase,
    token: partial.token !== undefined ? String(partial.token).trim() : current.token,
    ntfyBaseUrl:
      partial.ntfyBaseUrl !== undefined
        ? normalizeNtfyBaseUrl(partial.ntfyBaseUrl)
        : current.ntfyBaseUrl,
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
  return loadConfig();
}

export function isConfigured(cfg = loadConfig()) {
  return Boolean(cfg.topicBase && cfg.token);
}

export function exportConfigJson() {
  const cfg = loadConfig();
  return JSON.stringify(
    {
      app: "navaja-suiza",
      version: 1,
      topic_base: cfg.topicBase,
      token: cfg.token,
      ntfy_base_url: cfg.ntfyBaseUrl,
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

  const topicBase = String(parsed.topic_base ?? parsed.topicBase ?? "").trim();
  const token = String(parsed.token ?? "").trim();
  if (!topicBase || !token) {
    throw new Error("El JSON debe incluir 'topic_base' y 'token'.");
  }

  const ntfyBaseUrl = parsed.ntfy_base_url ?? parsed.ntfyBaseUrl ?? DEFAULT_NTFY_BASE_URL;
  const nowBarAutoSync =
    parsed.now_bar_auto_sync !== undefined
      ? Boolean(parsed.now_bar_auto_sync)
      : parsed.nowBarAutoSync !== undefined
      ? Boolean(parsed.nowBarAutoSync)
      : true;

  return saveConfig({ topicBase, token, ntfyBaseUrl, nowBarAutoSync });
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
   Cliente ntfy.sh SSE + Publicación de comandos
   ========================================================================== */

export class NtfyClient {
  constructor({ onConnectionChange, onStatusMessage, onRejectedMessage } = {}) {
    this._onConnectionChange = onConnectionChange || (() => {});
    this._onStatusMessage = onStatusMessage || (() => {});
    this._onRejectedMessage = onRejectedMessage || (() => {});
    this._eventSource = null;
    this._seenIds = new Set();
    this._config = loadConfig();
    this._state = "idle";
  }

  get config() {
    return this._config;
  }

  get state() {
    return this._state;
  }

  refreshConfig() {
    this._config = loadConfig();
    return this._config;
  }

  _setState(next) {
    if (this._state !== next) {
      this._state = next;
      this._onConnectionChange(next);
    }
  }

  getCommandUrl() {
    const base = normalizeNtfyBaseUrl(this._config.ntfyBaseUrl);
    return `${base}/${encodeURIComponent(this._config.topicBase)}-cmd`;
  }

  getStatusSseUrl() {
    const base = normalizeNtfyBaseUrl(this._config.ntfyBaseUrl);
    return `${base}/${encodeURIComponent(this._config.topicBase)}-status/sse?since=10m`;
  }

  connect() {
    this.disconnect();
    this._config = loadConfig();

    if (!isConfigured(this._config)) {
      this._setState("unconfigured");
      return false;
    }

    this._setState("connecting");
    const url = this.getStatusSseUrl();
    const es = new EventSource(url);
    this._eventSource = es;

    es.onopen = () => {
      if (this._eventSource !== es) return;
      this._setState("open");
    };

    es.onmessage = (event) => {
      if (this._eventSource !== es) return;
      this._handleEnvelope(event.data);
    };

    es.onerror = () => {
      if (this._eventSource !== es) return;
      // EventSource reintenta automáticamente; reflejamos el estado de reconexión
      this._setState("reconnecting");
    };

    return true;
  }

  disconnect() {
    if (this._eventSource) {
      this._eventSource.close();
      this._eventSource = null;
    }
    this._setState("closed");
  }

  _handleEnvelope(rawData) {
    let envelope;
    try {
      envelope = JSON.parse(rawData);
    } catch {
      return;
    }

    if (!envelope || envelope.event !== "message") {
      return;
    }

    const msgId = envelope.id ? String(envelope.id) : "";
    if (msgId) {
      if (this._seenIds.has(msgId)) return;
      if (this._seenIds.size > 200) {
        const first = this._seenIds.values().next().value;
        this._seenIds.delete(first);
      }
      this._seenIds.add(msgId);
    }

    let payload;
    try {
      payload = JSON.parse(envelope.message);
    } catch {
      this._onRejectedMessage("Mensaje no JSON ignorado en canal -status.");
      return;
    }

    if (!verifyStatusPayload(payload, this._config.token)) {
      this._onRejectedMessage("Mensaje en -status rechazado: firma/token inválido.");
      return;
    }

    this._onStatusMessage(payload, {
      id: msgId,
      ntfyTime: envelope.time || null,
    });
  }

  async sendCommand(action, extra = {}) {
    this._config = loadConfig();
    if (!isConfigured(this._config)) {
      throw new Error("Configura topic_base y token en Ajustes antes de enviar comandos.");
    }

    const requestId = `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    const body = JSON.stringify({
      action,
      token: this._config.token,
      request_id: requestId,
      timestamp: Math.floor(Date.now() / 1000),
      ...extra,
    });

    const sentAt = performance.now();
    const response = await fetch(this.getCommandUrl(), {
      method: "POST",
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
      },
      body,
    });

    if (!response.ok) {
      throw new Error(`ntfy.sh devolvió HTTP ${response.status}`);
    }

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
