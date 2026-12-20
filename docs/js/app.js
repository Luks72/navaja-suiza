/**
 * Navaja Suiza — Router SPA por hash (#/, #/tool/:id, #/settings),
 * tienda de estado reactiva y puente en tiempo real con ntfy.sh.
 */

import {
  NtfyClient,
  clearConfig,
  exportConfigJson,
  importConfigJson,
  isConfigured,
  isNativeNowBarAvailable,
  loadConfig,
  saveConfig,
  sendToNowBar,
} from "./ntfyClient.js";
import { CATEGORIES, TOOLS, getToolById, loadToolModule } from "./registry.js";

const TOOL_PREFS_KEY = "navaja_suiza_tool_prefs_v1";
const PING_TIMEOUT_MS = 7000;

/* ==========================================================================
   Utilidades DOM y preferencias locales por herramienta
   ========================================================================== */

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function readToolPrefs() {
  try {
    return JSON.parse(localStorage.getItem(TOOL_PREFS_KEY) || "{}") || {};
  } catch {
    return {};
  }
}

function getToolLocalPref(key, fallback = null) {
  const prefs = readToolPrefs();
  return key in prefs ? prefs[key] : fallback;
}

function setToolLocalPref(key, value) {
  const prefs = readToolPrefs();
  prefs[key] = value;
  localStorage.setItem(TOOL_PREFS_KEY, JSON.stringify(prefs));
}

function showToast(message, type = "info", durationMs = 3400) {
  const root = document.getElementById("toast-root");
  if (!root) return;
  const el = document.createElement("div");
  el.className = `toast toast--${type}`;
  el.textContent = message;
  root.appendChild(el);

  window.setTimeout(() => {
    el.style.opacity = "0";
    el.style.transition = "opacity 0.2s";
    window.setTimeout(() => el.remove(), 220);
  }, durationMs);
}

/* ==========================================================================
   Estado reactivo global
   ========================================================================== */

const listeners = new Set();
const pendingPingMap = new Map();
let pingTimeoutTimer = null;
let currentCleanup = null;

const state = {
  configured: isConfigured(),
  sseState: "idle",
  pcOnline: false,
  pcChecking: false,
  lastTimestamp: null,
  lastPingMs: null,
  metrics: { cpu_percent: 0, ram_percent: 0 },
  services: {},
  nowBar: null,
  lastMessage: "",
  pendingActions: {},
};

function getState() {
  return {
    ...state,
    metrics: { ...state.metrics },
    services: { ...state.services },
    pendingActions: { ...state.pendingActions },
  };
}

function notifyListeners() {
  const snapshot = getState();
  updateTopBar(snapshot);
  for (const fn of listeners) {
    try {
      fn(snapshot);
    } catch (err) {
      console.error("Error en listener de estado:", err);
    }
  }
}

function subscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function setPendingAction(key, isPending) {
  if (isPending) {
    state.pendingActions[key] = true;
  } else {
    delete state.pendingActions[key];
  }
  notifyListeners();
}

/* ==========================================================================
   Cliente ntfy y comandos del puente PC
   ========================================================================== */

const client = new NtfyClient({
  onConnectionChange(sseState) {
    state.sseState = sseState;
    if (sseState === "open") {
      // Al abrir SSE, lanzamos un ping real para confirmar que el PC responde ahora
      triggerPing({ silent: true });
    }
    notifyListeners();
  },

  onStatusMessage(payload) {
    const nowSec = Math.floor(Date.now() / 1000);
    const payloadTs = Number(payload.timestamp || 0);
    const isFresh = payloadTs > 0 && Math.abs(nowSec - payloadTs) <= 25;
    const reqId = payload.request_id || null;
    const matchedRequest = reqId && pendingPingMap.has(reqId);

    if (matchedRequest) {
      const sentAt = pendingPingMap.get(reqId);
      pendingPingMap.delete(reqId);
      state.lastPingMs = Math.max(1, Math.round(performance.now() - sentAt));
      clearTimeout(pingTimeoutTimer);
      state.pcChecking = false;
    }

    if (payload.services && typeof payload.services === "object") {
      state.services = payload.services;
    }
    if (payload.metrics && typeof payload.metrics === "object") {
      state.metrics = {
        cpu_percent: Number(payload.metrics.cpu_percent ?? 0),
        ram_percent: Number(payload.metrics.ram_percent ?? 0),
      };
    }
    if (payload.now_bar && typeof payload.now_bar === "object") {
      state.nowBar = payload.now_bar;
    }
    if (payloadTs) {
      state.lastTimestamp = payloadTs;
    }

    if (payload.target_service) {
      delete state.pendingActions[`service:${payload.target_service}`];
    }

    // Solo marcamos PC Online si el mensaje es reciente o responde a una solicitud activa,
    // o si explícitamente indica pc_online: false (cierre limpio del puente).
    if (payload.pc_online === false) {
      state.pcOnline = false;
      state.pcChecking = false;
      clearTimeout(pingTimeoutTimer);
    } else if (matchedRequest || isFresh) {
      state.pcOnline = Boolean(payload.pc_online);
      state.pcChecking = false;
      clearTimeout(pingTimeoutTimer);
    }

    if (payload.message) {
      state.lastMessage = String(payload.message);
      if (matchedRequest || (isFresh && payload.action !== "bridge_online")) {
        const toastType = payload.ok === false ? "error" : "success";
        if (payload.action && payload.action !== "ping" && payload.action !== "status_all") {
          showToast(state.lastMessage, toastType);
        }
      }
    }

    // Sincronización automática con Samsung Now Bar si el puente nativo existe
    if (state.nowBar && isNativeNowBarAvailable()) {
      const cfg = loadConfig();
      const targetId = state.nowBar.id;
      const toolPref = targetId ? getToolLocalPref(`now_bar_enabled:${targetId}`, true) : true;
      if (cfg.nowBarAutoSync && toolPref) {
        sendToNowBar(state.nowBar);
      }
    }

    notifyListeners();
  },

  onRejectedMessage(reason) {
    console.warn("[Navaja Suiza]", reason);
  },
});

async function triggerPing({ silent = false } = {}) {
  if (!isConfigured()) {
    if (!silent) {
      showToast("Configura tu topic_base y token primero en Ajustes.", "warning");
      window.location.hash = "#/settings";
    }
    return;
  }

  state.pcChecking = true;
  notifyListeners();

  const btnRefresh = document.getElementById("btn-refresh");
  btnRefresh?.classList.add("is-spinning");

  clearTimeout(pingTimeoutTimer);
  pingTimeoutTimer = window.setTimeout(() => {
    if (state.pcChecking) {
      state.pcChecking = false;
      state.pcOnline = false;
      notifyListeners();
      if (!silent) {
        showToast("El PC no respondió al ping (¿puente apagado o PC suspendido?).", "warning");
      }
    }
  }, PING_TIMEOUT_MS);

  try {
    const { requestId, sentAt } = await client.ping();
    pendingPingMap.set(requestId, sentAt);
  } catch (err) {
    clearTimeout(pingTimeoutTimer);
    state.pcChecking = false;
    notifyListeners();
    if (!silent) {
      showToast(err.message || "Error al enviar ping.", "error");
    }
  } finally {
    window.setTimeout(() => btnRefresh?.classList.remove("is-spinning"), 550);
  }
}

const commands = {
  async ping() {
    await triggerPing({ silent: false });
  },
  async startService(serviceId) {
    setPendingAction(`service:${serviceId}`, true);
    try {
      const { requestId, sentAt } = await client.startService(serviceId);
      pendingPingMap.set(requestId, sentAt);
      window.setTimeout(() => setPendingAction(`service:${serviceId}`, false), 8000);
    } catch (err) {
      setPendingAction(`service:${serviceId}`, false);
      throw err;
    }
  },
  async stopService(serviceId) {
    setPendingAction(`service:${serviceId}`, true);
    try {
      const { requestId, sentAt } = await client.stopService(serviceId);
      pendingPingMap.set(requestId, sentAt);
      window.setTimeout(() => setPendingAction(`service:${serviceId}`, false), 9000);
    } catch (err) {
      setPendingAction(`service:${serviceId}`, false);
      throw err;
    }
  },
  async reloadServices() {
    const { requestId, sentAt } = await client.reloadServices();
    pendingPingMap.set(requestId, sentAt);
  },
};

/* ==========================================================================
   Barra superior reactiva
   ========================================================================== */

function updateTopBar(snapshot) {
  const pill = document.getElementById("pc-status-pill");
  const label = document.getElementById("pc-status-label");
  const settingsBtn = document.getElementById("btn-settings");
  if (!pill || !label) return;

  const isSettingsRoute = (window.location.hash || "#/").startsWith("#/settings");
  settingsBtn?.classList.toggle("is-active", isSettingsRoute);

  if (!snapshot.configured) {
    pill.className = "status-pill status-pill--idle";
    label.textContent = "Sin configurar";
    return;
  }

  if (snapshot.pcChecking) {
    pill.className = "status-pill status-pill--checking";
    label.textContent = "Consultando...";
    return;
  }

  if (snapshot.pcOnline) {
    pill.className = "status-pill status-pill--online";
    label.textContent = "PC Online";
  } else {
    pill.className = "status-pill status-pill--offline";
    label.textContent = "PC Offline";
  }
}

/* ==========================================================================
   Vistas SPA: Home (#/), Herramienta (#/tool/:id), Ajustes (#/settings)
   ========================================================================== */

function renderHomeView(appEl) {
  function draw(snapshot) {
    const setupBanner = snapshot.configured
      ? ""
      : `
        <div class="banner">
          <div class="banner-text">
            <strong>Configura tu conexión con el PC</strong>
            Pega tu <code>topic_base</code> y <code>token</code> de <code>config.local.json</code> (solo se guardan en este navegador).
          </div>
          <a href="#/settings" class="btn btn--sm btn--primary">Ajustes</a>
        </div>
      `;

    const telemetryStrip = snapshot.configured
      ? `
        <div class="telemetry-strip">
          <div class="telemetry-metrics">
            <span class="metric-chip"><span>CPU</span> ${snapshot.metrics.cpu_percent}%</span>
            <span class="metric-chip"><span>RAM</span> ${snapshot.metrics.ram_percent}%</span>
            ${
              snapshot.lastPingMs
                ? `<span class="metric-chip"><span>Ping</span> ${snapshot.lastPingMs}ms</span>`
                : ""
            }
          </div>
          <span>${snapshot.pcOnline ? "Puente activo" : snapshot.pcChecking ? "Verificando..." : "Sin respuesta del PC"}</span>
        </div>
      `
      : "";

    const sectionsHtml = CATEGORIES.map((cat) => {
      const items = TOOLS.filter((t) => t.category === cat.id);
      if (items.length === 0) return "";

      const cardsHtml = items
        .map((tool) => {
          const isServer = Boolean(tool.serviceId);
          const svc = isServer ? snapshot.services?.[tool.serviceId] : null;
          const isRunning = Boolean(svc?.running);

          let badgeHtml = "";
          if (isServer) {
            badgeHtml = `
              <span class="live-badge ${isRunning ? "live-badge--on" : "live-badge--off"}">
                <span class="live-badge-dot"></span>
                ${isRunning ? "Activo" : "Apagado"}
              </span>
            `;
          } else {
            badgeHtml = `
              <span class="live-badge ${snapshot.pcOnline ? "live-badge--on" : "live-badge--off"}">
                <span class="live-badge-dot"></span>
                ${snapshot.pcOnline ? "Online" : "Local"}
              </span>
            `;
          }

          return `
            <a
              href="#/tool/${encodeURIComponent(tool.id)}"
              class="tool-card ${isRunning ? "tool-card--running" : ""}"
            >
              <div class="tool-card-top">
                <span class="tool-icon" aria-hidden="true">${escapeHtml(tool.icon || "🔧")}</span>
                ${badgeHtml}
              </div>
              <div>
                <h3 class="tool-card-name">${escapeHtml(tool.name)}</h3>
                <p class="tool-card-desc">${escapeHtml(tool.description || "")}</p>
              </div>
            </a>
          `;
        })
        .join("");

      return `
        <section class="category-section">
          <div class="category-header">
            <h2 class="category-title">
              <span aria-hidden="true">${escapeHtml(cat.icon || "")}</span>
              ${escapeHtml(cat.label)}
            </h2>
            <span class="category-count">${items.length}</span>
          </div>
          <div class="tool-grid">${cardsHtml}</div>
        </section>
      `;
    }).join("");

    appEl.innerHTML = `${setupBanner}${telemetryStrip}${sectionsHtml}`;
  }

  draw(getState());
  return subscribe(draw);
}

async function renderToolView(appEl, toolId) {
  const tool = getToolById(toolId);
  if (!tool) {
    appEl.innerHTML = `
      <div class="page-header">
        <a href="#/" class="back-btn">← Volver</a>
        <div class="page-title-wrap">
          <h1 class="page-title">Herramienta no encontrada</h1>
        </div>
      </div>
      <div class="panel">
        <p style="margin:0; color:var(--text-muted);">
          No existe ninguna herramienta con ID <code>${escapeHtml(toolId)}</code> en <code>docs/js/registry.js</code>.
        </p>
      </div>
    `;
    return null;
  }

  appEl.innerHTML = `
    <div class="page-header">
      <a href="#/" class="back-btn">← Volver</a>
      <div class="page-title-wrap">
        <h1 class="page-title">
          <span aria-hidden="true">${escapeHtml(tool.icon || "🔧")}</span>
          <span>${escapeHtml(tool.name)}</span>
        </h1>
        <p class="page-subtitle">${escapeHtml(tool.description || "")}</p>
      </div>
    </div>
    <div id="tool-mount"></div>
  `;

  const mount = appEl.querySelector("#tool-mount");
  const mod = await loadToolModule(tool);
  if (typeof mod.render !== "function") {
    throw new Error(`El módulo de '${tool.id}' debe exportar render(container, context).`);
  }

  const context = {
    tool,
    getState,
    subscribe,
    client,
    commands,
    toast: showToast,
    navigate: (hashPath) => {
      window.location.hash = hashPath;
    },
    getToolLocalPref,
    setToolLocalPref,
    nowBar: {
      isNativeAvailable: isNativeNowBarAvailable,
      send: sendToNowBar,
    },
  };

  return mod.render(mount, context);
}

function renderSettingsView(appEl) {
  const cfg = loadConfig();

  appEl.innerHTML = `
    <div class="page-header">
      <a href="#/" class="back-btn">← Volver</a>
      <div class="page-title-wrap">
        <h1 class="page-title">Configuración</h1>
        <p class="page-subtitle">Credenciales guardadas únicamente en localStorage de este navegador.</p>
      </div>
    </div>

    <form id="settings-form" class="panel">
      <h2 class="panel-title">Conexión ntfy.sh</h2>

      <div class="field">
        <label class="field-label" for="cfg-topic">Topic base (<code>topic_base</code>)</label>
        <input
          id="cfg-topic"
          type="text"
          class="input input--mono"
          placeholder="navaja-suiza-a1b2c3d4e5f6"
          value="${escapeHtml(cfg.topicBase)}"
          autocomplete="off"
          spellcheck="false"
          required
        />
        <div id="cfg-channels-preview" class="field-hint"></div>
      </div>

      <div class="field">
        <label class="field-label" for="cfg-token">Token secreto (<code>token</code>)</label>
        <div class="input-row">
          <input
            id="cfg-token"
            type="password"
            class="input input--mono"
            placeholder="Pega el token de config.local.json"
            value="${escapeHtml(cfg.token)}"
            autocomplete="off"
            spellcheck="false"
            required
          />
          <button id="btn-toggle-token" type="button" class="btn btn--sm">Ver</button>
        </div>
      </div>

      <details>
        <summary>Opciones avanzadas (servidor ntfy y Now Bar)</summary>
        <div class="field" style="margin-top:12px;">
          <label class="field-label" for="cfg-base-url">Servidor ntfy</label>
          <input
            id="cfg-base-url"
            type="url"
            class="input input--mono"
            value="${escapeHtml(cfg.ntfyBaseUrl)}"
            placeholder="https://ntfy.sh"
          />
        </div>
        <div class="toggle-row" style="margin-top:12px;">
          <div>
            <div class="toggle-label-title">Auto-sincronizar Samsung Now Bar</div>
            <div class="toggle-label-sub">Envía automáticamente actualizaciones al puente nativo cuando exista.</div>
          </div>
          <label class="switch">
            <input id="cfg-nowbar-auto" type="checkbox" ${cfg.nowBarAutoSync ? "checked" : ""} />
            <span class="switch-slider"></span>
          </label>
        </div>
      </details>

      <div class="divider"></div>

      <div class="actions-inline">
        <button type="submit" class="btn btn--start" style="flex:1;">Guardar y conectar</button>
        <button id="btn-clear-cfg" type="button" class="btn btn--stop">Borrar datos</button>
      </div>
    </form>

    <section class="panel">
      <h2 class="panel-title">Exportar / Importar configuración (JSON)</h2>
      <p class="field-hint" style="margin-top:0; margin-bottom:12px;">
        Útil para copiar rápido tus credenciales al celular o restaurarlas. También acepta el contenido de <code>pc_bridge/config.local.json</code>.
      </p>

      <div class="actions-inline" style="margin-bottom:12px;">
        <button id="btn-export-download" type="button" class="btn btn--sm btn--primary">Descargar JSON</button>
        <button id="btn-export-copy" type="button" class="btn btn--sm">Copiar JSON</button>
        <label class="btn btn--sm" style="margin:0;">
          Importar archivo
          <input id="input-import-file" type="file" accept=".json,application/json" style="display:none;" />
        </label>
      </div>

      <div class="field">
        <label class="field-label" for="cfg-import-text">O pega aquí tu JSON de configuración:</label>
        <textarea
          id="cfg-import-text"
          class="textarea textarea--mono"
          placeholder='{"topic_base": "navaja-suiza-...", "token": "..."}'
        ></textarea>
      </div>
      <button id="btn-import-paste" type="button" class="btn btn--sm">Importar JSON pegado</button>
    </section>

    <section class="panel">
      <h2 class="panel-title">Diagnóstico</h2>
      <div id="cfg-diag" class="meta-row"></div>
    </section>
  `;

  const form = appEl.querySelector("#settings-form");
  const topicInput = appEl.querySelector("#cfg-topic");
  const tokenInput = appEl.querySelector("#cfg-token");
  const baseUrlInput = appEl.querySelector("#cfg-base-url");
  const nowBarAutoInput = appEl.querySelector("#cfg-nowbar-auto");
  const channelsPreview = appEl.querySelector("#cfg-channels-preview");
  const toggleTokenBtn = appEl.querySelector("#btn-toggle-token");
  const clearBtn = appEl.querySelector("#btn-clear-cfg");
  const exportDownloadBtn = appEl.querySelector("#btn-export-download");
  const exportCopyBtn = appEl.querySelector("#btn-export-copy");
  const importFileInput = appEl.querySelector("#input-import-file");
  const importTextarea = appEl.querySelector("#cfg-import-text");
  const importPasteBtn = appEl.querySelector("#btn-import-paste");
  const diagEl = appEl.querySelector("#cfg-diag");

  function refreshChannelsPreview() {
    const t = topicInput.value.trim();
    if (!t) {
      channelsPreview.textContent = "Canales: <topic_base>-cmd y <topic_base>-status";
      return;
    }
    channelsPreview.innerHTML = `Comandos: <code>${escapeHtml(t)}-cmd</code> · Estados: <code>${escapeHtml(t)}-status</code>`;
  }

  function updateDiag(snapshot) {
    diagEl.innerHTML = `
      <span class="mono-tag">SSE: ${escapeHtml(snapshot.sseState)}</span>
      <span class="mono-tag">PC: ${snapshot.pcOnline ? "Online" : "Offline"}</span>
      <span class="mono-tag">Now Bar Nativo: ${isNativeNowBarAvailable() ? "Sí" : "No (navegador)"}</span>
    `;
  }

  refreshChannelsPreview();
  updateDiag(getState());

  topicInput.addEventListener("input", refreshChannelsPreview);

  toggleTokenBtn.addEventListener("click", () => {
    const showing = tokenInput.type === "text";
    tokenInput.type = showing ? "password" : "text";
    toggleTokenBtn.textContent = showing ? "Ver" : "Ocultar";
  });

  function applyConfigAndReconnect(savedCfg, toastMsg) {
    state.configured = isConfigured(savedCfg);
    state.pcOnline = false;
    state.services = {};
    state.lastTimestamp = null;
    state.lastPingMs = null;
    topicInput.value = savedCfg.topicBase;
    tokenInput.value = savedCfg.token;
    baseUrlInput.value = savedCfg.ntfyBaseUrl;
    nowBarAutoInput.checked = savedCfg.nowBarAutoSync;
    refreshChannelsPreview();

    if (state.configured) {
      client.connect();
    } else {
      client.disconnect();
    }
    notifyListeners();
    showToast(toastMsg, "success");
  }

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const saved = saveConfig({
      topicBase: topicInput.value,
      token: tokenInput.value,
      ntfyBaseUrl: baseUrlInput.value,
      nowBarAutoSync: nowBarAutoInput.checked,
    });
    applyConfigAndReconnect(saved, "Configuración guardada. Conectando con el PC...");
  });

  clearBtn.addEventListener("click", () => {
    const cleared = clearConfig();
    applyConfigAndReconnect(cleared, "Credenciales eliminadas de este navegador.");
  });

  exportDownloadBtn.addEventListener("click", () => {
    const json = exportConfigJson();
    const blob = new Blob([json], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "navaja-suiza-config.json";
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    showToast("Archivo navaja-suiza-config.json descargado.", "success");
  });

  exportCopyBtn.addEventListener("click", async () => {
    const json = exportConfigJson();
    try {
      await navigator.clipboard.writeText(json);
      showToast("Configuración JSON copiada al portapapeles.", "success");
    } catch {
      importTextarea.value = json;
      showToast("Copia el JSON desde el cuadro de texto inferior.", "info");
    }
  });

  importFileInput.addEventListener("change", async () => {
    const file = importFileInput.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const imported = importConfigJson(text);
      applyConfigAndReconnect(imported, "Configuración importada desde archivo.");
    } catch (err) {
      showToast(err.message || "Error al importar JSON.", "error");
    } finally {
      importFileInput.value = "";
    }
  });

  importPasteBtn.addEventListener("click", () => {
    const text = importTextarea.value.trim();
    if (!text) {
      showToast("Pega primero un JSON de configuración.", "warning");
      return;
    }
    try {
      const imported = importConfigJson(text);
      importTextarea.value = "";
      applyConfigAndReconnect(imported, "Configuración importada y conectada.");
    } catch (err) {
      showToast(err.message || "JSON inválido.", "error");
    }
  });

  return subscribe(updateDiag);
}

/* ==========================================================================
   Router SPA por hash
   ========================================================================== */

let routeRenderNonce = 0;

async function handleRoute() {
  const appEl = document.getElementById("app");
  if (!appEl) return;

  if (typeof currentCleanup === "function") {
    try {
      currentCleanup();
    } catch (err) {
      console.error("Error limpiando vista anterior:", err);
    }
    currentCleanup = null;
  }

  const nonce = ++routeRenderNonce;
  const hash = window.location.hash || "#/";
  const path = hash.replace(/^#/, "") || "/";

  updateTopBar(getState());

  try {
    let cleanup = null;
    if (path === "/" || path === "") {
      cleanup = renderHomeView(appEl);
    } else if (path === "/settings") {
      cleanup = renderSettingsView(appEl);
    } else if (path.startsWith("/tool/")) {
      const toolId = decodeURIComponent(path.slice("/tool/".length));
      cleanup = await renderToolView(appEl, toolId);
    } else {
      window.location.hash = "#/";
      return;
    }

    if (nonce === routeRenderNonce) {
      currentCleanup = cleanup;
    } else if (typeof cleanup === "function") {
      cleanup();
    }
  } catch (err) {
    console.error("Error renderizando ruta:", err);
    appEl.innerHTML = `
      <div class="page-header">
        <a href="#/" class="back-btn">← Volver</a>
        <div class="page-title-wrap"><h1 class="page-title">Error al cargar vista</h1></div>
      </div>
      <div class="panel">
        <p style="margin:0; color:#fecaca;">${escapeHtml(err.message || String(err))}</p>
      </div>
    `;
  }
}

/* ==========================================================================
   Inicialización y Service Worker
   ========================================================================== */

function init() {
  const refreshBtn = document.getElementById("btn-refresh");
  const statusPill = document.getElementById("pc-status-pill");

  refreshBtn?.addEventListener("click", () => triggerPing({ silent: false }));
  statusPill?.addEventListener("click", () => {
    if (!isConfigured()) {
      window.location.hash = "#/settings";
      return;
    }
    triggerPing({ silent: false });
  });

  window.addEventListener("hashchange", handleRoute);

  if (isConfigured()) {
    client.connect();
  }
  updateTopBar(getState());
  handleRoute();

  // Registro del Service Worker para PWA instalable y carga rápida
  if ("serviceWorker" in navigator) {
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("./sw.js").catch((err) => {
        console.warn("No se pudo registrar Service Worker:", err);
      });
    });
  }
}

init();
