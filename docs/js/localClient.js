/**
 * Cliente 100% local (HTTP + SSE) con soporte preparado para acceso remoto
 * (Tailscale / WireGuard) y puente opcional hacia Samsung Now Bar (window.NavajaNative).
 *
 * - Cero cuentas externas y cero dependencias de terceros.
 * - Detecta automáticamente el origen actual cuando abres http://<IP-PC>:8765.
 * - Soporta una URL remota alternativa opcional (remote_url) con failover automático.
 */

const CONFIG_STORAGE_KEY = "navaja_suiza_config_v3";
const LEGACY_KEYS = ["navaja_suiza_config_v2", "navaja_suiza_config_v1"];

/* ==========================================================================
   Normalización y persistencia local de configuración (solo localStorage)
   ========================================================================== */

export function normalizeServerUrl(rawUrl) {
  const cleaned = String(rawUrl || "").trim().replace(/\/+$/, "");
  if (!cleaned) return "";
  if (!/^https?:\/\//i.test(cleaned)) {
    return `http://${cleaned}`;
  }
  return cleaned;
}

export function detectDefaultServerUrl() {
  if (typeof window === "undefined" || !window.location) return "";
  const { protocol, hostname, origin } = window.location;
  if (protocol !== "http:" && protocol !== "https:") return "";
  // Si se abre desde GitHub Pages estático, no asumimos que ese sea el puente PC
  if (hostname.endsWith(".github.io")) return "";
  return normalizeServerUrl(origin);
}

function defaultConfig() {
  return {
    serverUrl: detectDefaultServerUrl(),
    remoteUrl: "",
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
        serverUrl: normalizeServerUrl(parsed.serverUrl) || detectDefaultServerUrl(),
        remoteUrl: normalizeServerUrl(parsed.remoteUrl),
        token: String(parsed.token || "").trim(),
        nowBarAutoSync: parsed.nowBarAutoSync !== false,
      };
    }

    // Migración suave del token guardado en versiones anteriores
    for (const legacyKey of LEGACY_KEYS) {
      const legacyRaw = localStorage.getItem(legacyKey);
      if (legacyRaw) {
        const legacy = JSON.parse(legacyRaw);
        if (legacy && legacy.token) {
          return {
            serverUrl: detectDefaultServerUrl(),
            remoteUrl: "",
            token: String(legacy.token || "").trim(),
            nowBarAutoSync: legacy.nowBarAutoSync !== false,
          };
        }
      }
    }
  } catch {
    // Ignorar storage corrupto
  }
  return defaultConfig();
}

export function saveConfig(partial) {
  const current = loadConfig();
  const next = {
    serverUrl:
      partial.serverUrl !== undefined
        ? normalizeServerUrl(partial.serverUrl) || detectDefaultServerUrl()
        : current.serverUrl,
    remoteUrl:
      partial.remoteUrl !== undefined
        ? normalizeServerUrl(partial.remoteUrl)
        : current.remoteUrl,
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
  for (const key of LEGACY_KEYS) {
    localStorage.removeItem(key);
  }
  return defaultConfig();
}

export function isConfigured(cfg = loadConfig()) {
  return Boolean((cfg.serverUrl || cfg.remoteUrl) && cfg.token);
}

export function exportConfigJson() {
  const cfg = loadConfig();
  return JSON.stringify(
    {
      app: "navaja-suiza",
      version: 3,
      server_url: cfg.serverUrl,
      remote_url: cfg.remoteUrl,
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

  const token = String(parsed.token ?? "").trim();
  if (!token) {
    throw new Error("El JSON debe incluir al menos el campo 'token'.");
  }

  const current = loadConfig();
  const rawServer = parsed.server_url ?? parsed.serverUrl ?? "";
  const rawRemote = parsed.remote_url ?? parsed.remoteUrl ?? "";
  const serverUrl = normalizeServerUrl(rawServer) || current.serverUrl || detectDefaultServerUrl();
  const remoteUrl =
    parsed.remote_url !== undefined || parsed.remoteUrl !== undefined
      ? normalizeServerUrl(rawRemote)
      : current.remoteUrl;

  const nowBarAutoSync =
    parsed.now_bar_auto_sync !== undefined
      ? Boolean(parsed.now_bar_auto_sync)
      : parsed.nowBarAutoSync !== undefined
      ? Boolean(parsed.nowBarAutoSync)
      : true;

  return saveConfig({ serverUrl, remoteUrl, token, nowBarAutoSync });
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
   Cliente HTTP + SSE local (con failover automático hacia remote_url)
   ========================================================================== */

async function probeHealth(baseUrl, timeoutMs = 2500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(`${baseUrl}/api/health`, {
      method: "GET",
      cache: "no-store",
      signal: controller.signal,
    });
    if (!resp.ok) return false;
    const data = await resp.json();
    return Boolean(data && data.ok);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export class LocalBridgeClient {
  constructor({ onConnectionChange, onStatusMessage, onCustomEvent, onError } = {}) {
    this._onConnectionChange = onConnectionChange || (() => {});
    this._onStatusMessage = onStatusMessage || (() => {});
    this._onCustomEvent = onCustomEvent || (() => {});
    this._onError = onError || (() => {});

    this._config = loadConfig();
    this._activeBaseUrl = "";
    this._state = "idle";
    this._eventSource = null;
    this._intentionalClose = false;
    this._reconnectTimer = null;
    this._reconnectDelayMs = 2000;
    this._connectSeq = 0;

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

  get activeBaseUrl() {
    return this._activeBaseUrl || this._config.serverUrl || this._config.remoteUrl || "";
  }

  _setState(next) {
    if (this._state !== next) {
      this._state = next;
      this._onConnectionChange(next, this.activeBaseUrl);
    }
  }

  _getCandidateUrls() {
    const list = [];
    const primary = normalizeServerUrl(this._config.serverUrl);
    const remote = normalizeServerUrl(this._config.remoteUrl);
    if (primary) list.push(primary);
    if (remote && remote !== primary) list.push(remote);
    return list;
  }

  async _resolveReachableUrl() {
    const candidates = this._getCandidateUrls();
    if (candidates.length === 0) return "";
    if (candidates.length === 1) return candidates[0];

    for (const candidate of candidates) {
      if (await probeHealth(candidate, 2200)) {
        return candidate;
      }
    }
    return candidates[0];
  }

  _fastReconnectIfNeeded() {
    if (this._intentionalClose) return;
    if (!isConfigured(this._config)) return;
    if (this._state === "reconnecting" || this._state === "error") {
      clearTimeout(this._reconnectTimer);
      this._reconnectDelayMs = 2000;
      this._startConnectCycle();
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
    this._startConnectCycle();
    return true;
  }

  disconnect() {
    this._intentionalClose = true;
    this._connectSeq++;
    clearTimeout(this._reconnectTimer);
    this._reconnectTimer = null;
    if (this._eventSource) {
      this._eventSource.close();
      this._eventSource = null;
    }
    this._setState("closed");
  }

  async _startConnectCycle() {
    const seq = ++this._connectSeq;
    clearTimeout(this._reconnectTimer);

    if (this._eventSource) {
      this._eventSource.close();
      this._eventSource = null;
    }

    this._setState("connecting");

    const baseUrl = await this._resolveReachableUrl();
    if (this._intentionalClose || seq !== this._connectSeq) return;

    if (!baseUrl) {
      this._setState("unconfigured");
      return;
    }

    this._activeBaseUrl = baseUrl;

    // Verificar autenticación y traer el estado inicial inmediato antes de abrir SSE
    try {
      const sentAt = performance.now();
      const resp = await fetch(`${baseUrl}/api/status`, {
        method: "GET",
        cache: "no-store",
        headers: { "X-Navaja-Token": this._config.token },
      });

      if (this._intentionalClose || seq !== this._connectSeq) return;

      if (resp.status === 401) {
        this._setState("auth_error");
        this._onError("Token incorrecto. Revisa el token de pc_bridge/config.local.json.");
        return;
      }

      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`);
      }

      const initialStatus = await resp.json();
      const latencyMs = Math.max(1, Math.round(performance.now() - sentAt));
      this._onStatusMessage(initialStatus, { latencyMs });
    } catch {
      if (this._intentionalClose || seq !== this._connectSeq) return;
      this._scheduleReconnect();
      return;
    }

    // Abrir stream SSE para actualizaciones en vivo
    const sseUrl = `${baseUrl}/api/events?token=${encodeURIComponent(this._config.token)}`;
    const es = new EventSource(sseUrl);
    this._eventSource = es;

    const handleStatusEvent = (event) => {
      if (this._eventSource !== es) return;
      try {
        const payload = JSON.parse(event.data);
        this._onStatusMessage(payload, {});
      } catch {
        // Ignorar trama malformada
      }
    };

    es.onopen = () => {
      if (this._eventSource !== es) return;
      this._reconnectDelayMs = 2000;
      this._setState("open");
    };

    es.addEventListener("status", handleStatusEvent);
    es.onmessage = handleStatusEvent;

    for (const customEvt of ["drop", "clipboard"]) {
      es.addEventListener(customEvt, (event) => {
        if (this._eventSource !== es) return;
        try {
          this._onCustomEvent(customEvt, JSON.parse(event.data));
        } catch {
          // Ignorar trama malformada
        }
      });
    }

    es.onerror = () => {
      if (this._eventSource !== es || this._intentionalClose) return;
      es.close();
      this._eventSource = null;
      this._scheduleReconnect();
    };
  }

  _scheduleReconnect() {
    if (this._intentionalClose) return;
    this._setState("reconnecting");
    const waitMs = this._reconnectDelayMs;
    this._reconnectDelayMs = Math.min(this._reconnectDelayMs * 1.6, 15000);
    clearTimeout(this._reconnectTimer);
    this._reconnectTimer = window.setTimeout(() => {
      if (!this._intentionalClose) {
        this._startConnectCycle();
      }
    }, waitMs);
  }

  async sendCommand(action, extra = {}) {
    this._config = loadConfig();
    if (!isConfigured(this._config)) {
      throw new Error("Ingresa tu token en Ajustes antes de enviar comandos.");
    }

    let baseUrl = this._activeBaseUrl || (await this._resolveReachableUrl());
    if (!baseUrl) {
      throw new Error("Configura la URL del servidor PC en Ajustes.");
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
    let response;
    try {
      response = await fetch(`${baseUrl}/api/command`, {
        method: "POST",
        cache: "no-store",
        headers: {
          "Content-Type": "application/json",
          "X-Navaja-Token": this._config.token,
        },
        body,
      });
    } catch {
      // Si hay una URL remota/alternativa configurada, intentar failover inmediato
      const candidates = this._getCandidateUrls().filter((u) => u !== baseUrl);
      if (candidates.length > 0) {
        baseUrl = candidates[0];
        this._activeBaseUrl = baseUrl;
        response = await fetch(`${baseUrl}/api/command`, {
          method: "POST",
          cache: "no-store",
          headers: {
            "Content-Type": "application/json",
            "X-Navaja-Token": this._config.token,
          },
          body,
        });
      } else {
        throw new Error(
          "No se pudo contactar al PC. Verifica que estés en el mismo Wi-Fi (o VPN activa) y el puente encendido."
        );
      }
    }

    const latencyMs = Math.max(1, Math.round(performance.now() - sentAt));

    if (response.status === 401) {
      this._setState("auth_error");
      throw new Error("Token inválido. Verifica el token en pc_bridge/config.local.json.");
    }

    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }

    if (!response.ok) {
      throw new Error(payload?.message || `Error HTTP ${response.status} del puente local.`);
    }

    if (payload) {
      this._onStatusMessage(payload, { latencyMs, fromDirectCommand: true });
    }

    return { requestId, sentAt, latencyMs, payload };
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

  displayOff() {
    return this.sendCommand("display_off");
  }

  shutdownPc() {
    return this.sendCommand("shutdown_pc", { confirm: true });
  }

  cancelShutdown() {
    return this.sendCommand("cancel_shutdown");
  }

  async fetchServiceTelemetry(serviceId) {
    this._config = loadConfig();
    if (!isConfigured(this._config)) {
      return { ok: false, available: false };
    }
    const baseUrl = this._activeBaseUrl || (await this._resolveReachableUrl());
    if (!baseUrl) {
      return { ok: false, available: false };
    }

    const resp = await fetch(
      `${baseUrl}/api/service/${encodeURIComponent(serviceId)}/telemetry`,
      {
        method: "GET",
        cache: "no-store",
        headers: { "X-Navaja-Token": this._config.token },
      }
    );
    if (!resp.ok) {
      return { ok: false, available: false };
    }
    return resp.json();
  }

  async _ensureReadyUrlAndToken() {
    this._config = loadConfig();
    if (!isConfigured(this._config)) {
      throw new Error("Configura tu token en Ajustes primero.");
    }
    const baseUrl = this._activeBaseUrl || (await this._resolveReachableUrl());
    if (!baseUrl) {
      throw new Error("No hay URL del servidor PC configurada.");
    }
    return { baseUrl, token: this._config.token };
  }

  async getClipboard() {
    const { baseUrl, token } = await this._ensureReadyUrlAndToken();
    const resp = await fetch(`${baseUrl}/api/clipboard`, {
      method: "GET",
      cache: "no-store",
      headers: { "X-Navaja-Token": token },
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data.message || `Error HTTP ${resp.status} leyendo portapapeles.`);
    }
    return data;
  }

  async setClipboard(text) {
    const { baseUrl, token } = await this._ensureReadyUrlAndToken();
    const resp = await fetch(`${baseUrl}/api/clipboard`, {
      method: "POST",
      cache: "no-store",
      headers: {
        "Content-Type": "application/json",
        "X-Navaja-Token": token,
      },
      body: JSON.stringify({ text: String(text ?? "") }),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data.message || `Error HTTP ${resp.status} escribiendo portapapeles.`);
    }
    return data;
  }

  async listDropFiles() {
    const { baseUrl, token } = await this._ensureReadyUrlAndToken();
    const resp = await fetch(`${baseUrl}/api/drop/files`, {
      method: "GET",
      cache: "no-store",
      headers: { "X-Navaja-Token": token },
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data.message || `Error HTTP ${resp.status} listando archivos.`);
    }
    return data;
  }

  getDropDownloadUrl(filename) {
    const cfg = loadConfig();
    const baseUrl = this.activeBaseUrl || cfg.serverUrl;
    if (!baseUrl || !cfg.token) return "#";
    return `${baseUrl}/api/drop/files/${encodeURIComponent(filename)}?token=${encodeURIComponent(
      cfg.token
    )}`;
  }

  async deleteDropFile(filename) {
    const { baseUrl, token } = await this._ensureReadyUrlAndToken();
    const resp = await fetch(`${baseUrl}/api/drop/files/${encodeURIComponent(filename)}`, {
      method: "DELETE",
      cache: "no-store",
      headers: { "X-Navaja-Token": token },
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data.message || `Error HTTP ${resp.status} eliminando archivo.`);
    }
    return data;
  }

  async uploadDropFile(file, onProgress) {
    const { baseUrl, token } = await this._ensureReadyUrlAndToken();
    const encodedName = encodeURIComponent(file.name || "archivo.bin");
    const uploadUrl = `${baseUrl}/api/drop/upload?name=${encodedName}`;

    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      const startedAt = performance.now();

      xhr.open("POST", uploadUrl, true);
      xhr.setRequestHeader("X-Navaja-Token", token);
      xhr.setRequestHeader("X-File-Name", encodedName);
      xhr.setRequestHeader("Content-Type", "application/octet-stream");

      xhr.upload.onprogress = (ev) => {
        if (!ev.lengthComputable || typeof onProgress !== "function") return;
        const elapsedSec = Math.max(0.05, (performance.now() - startedAt) / 1000);
        onProgress({
          loaded: ev.loaded,
          total: ev.total,
          percent: Math.min(100, Math.round((ev.loaded / ev.total) * 100)),
          bytesPerSec: ev.loaded / elapsedSec,
        });
      };

      xhr.onerror = () => {
        reject(new Error("Error de red al subir el archivo al PC."));
      };

      xhr.onload = () => {
        let data = {};
        try {
          data = JSON.parse(xhr.responseText || "{}");
        } catch {
          data = {};
        }
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve(data);
        } else {
          reject(new Error(data.message || `Error HTTP ${xhr.status} al subir archivo.`));
        }
      };

      xhr.send(file);
    });
  }
}
