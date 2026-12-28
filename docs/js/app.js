/**
 * Navaja Suiza — Router SPA por hash (#/, #/tool/:id, #/settings),
 * tienda de estado reactiva y cliente 100% local (HTTP + SSE) preparado para VPN remota.
 */

import {
  LocalBridgeClient,
  clearConfig,
  detectDefaultServerUrl,
  exportConfigJson,
  importConfigJson,
  isConfigured,
  isNativeNowBarAvailable,
  loadConfig,
  saveConfig,
  sendToNowBar,
} from "./localClient.js";
import { CATEGORIES, TOOLS, getToolById, loadToolModule } from "./registry.js";

const TOOL_PREFS_KEY = "navaja_suiza_tool_prefs_v1";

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

function showToast(message, type = "info", durationMs = 3600) {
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
const customEventListeners = new Set();
const toastedRequestIds = new Set();
let currentCleanup = null;

const state = {
  configured: isConfigured(),
  sseState: "idle",
  activeServerUrl: "",
  pcOnline: false,
  pcChecking: false,
  lastTimestamp: null,
  lastPingMs: null,
  metrics: { cpu_percent: 0, ram_percent: 0 },
  services: {},
  nowBar: null,
  lastMessage: "",
  lastError: "",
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

function onCustomEvent(listener) {
  customEventListeners.add(listener);
  return () => customEventListeners.delete(listener);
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
   Cliente HTTP + SSE local y comandos del puente PC
   ========================================================================== */

const client = new LocalBridgeClient({
  onConnectionChange(connState, activeUrl) {
    state.sseState = connState;
    if (activeUrl) {
      state.activeServerUrl = activeUrl;
    }
    if (connState === "open") {
      state.lastError = "";
      state.pcChecking = false;
    } else if (connState === "auth_error" || connState === "reconnecting" || connState === "error") {
      state.pcChecking = false;
      state.pcOnline = false;
    }
    notifyListeners();
  },

  onError(errMsg) {
    state.lastError = errMsg;
    showToast(errMsg, "error", 5000);
    notifyListeners();
  },

  onCustomEvent(eventName, payload) {
    for (const fn of customEventListeners) {
      try {
        fn(eventName, payload);
      } catch (err) {
        console.error("Error en listener de evento SSE:", err);
      }
    }
  },

  onStatusMessage(payload, meta = {}) {
    if (meta.latencyMs) {
      state.lastPingMs = meta.latencyMs;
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
    if (payload.timestamp) {
      state.lastTimestamp = Number(payload.timestamp);
    }
    if (payload.target_service) {
      delete state.pendingActions[`service:${payload.target_service}`];
    }

    state.pcOnline = Boolean(payload.pc_online);
    state.pcChecking = false;
    if (state.pcOnline) {
      state.lastError = "";
    }

    if (payload.message) {
      state.lastMessage = String(payload.message);
      const reqId = payload.request_id || "";
      const alreadyToasted = reqId && toastedRequestIds.has(reqId);
      if (
        !alreadyToasted &&
        payload.action &&
        !["ping", "status_all", "sse_connected"].includes(payload.action)
      ) {
        if (reqId) {
          if (toastedRequestIds.size > 60) {
            toastedRequestIds.clear();
          }
          toastedRequestIds.add(reqId);
        }
        showToast(state.lastMessage, payload.ok === false ? "error" : "success");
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
});

async function triggerPing({ silent = false } = {}) {
  if (!isConfigured()) {
    if (!silent) {
      showToast("Pega tu token en Ajustes para conectar con el PC.", "warning");
      window.location.hash = "#/settings";
    }
    return;
  }

  state.pcChecking = true;
  notifyListeners();

  const btnRefresh = document.getElementById("btn-refresh");
  btnRefresh?.classList.add("is-spinning");

  try {
    await client.ping();
    if (client.state !== "open") {
      client.connect();
    }
  } catch (err) {
    state.pcChecking = false;
    state.pcOnline = false;
    state.lastError = err.message || "Sin respuesta del PC.";
    notifyListeners();
    if (!silent) {
      showToast(state.lastError, "error");
    }
  } finally {
    window.setTimeout(() => btnRefresh?.classList.remove("is-spinning"), 450);
  }
}

const commands = {
  async ping() {
    await triggerPing({ silent: false });
  },
  async startService(serviceId) {
    setPendingAction(`service:${serviceId}`, true);
    try {
      await client.startService(serviceId);
    } finally {
      setPendingAction(`service:${serviceId}`, false);
    }
  },
  async stopService(serviceId) {
    setPendingAction(`service:${serviceId}`, true);
    try {
      await client.stopService(serviceId);
    } finally {
      setPendingAction(`service:${serviceId}`, false);
    }
  },
  async reloadServices() {
    await client.reloadServices();
  },
  async displayOff() {
    setPendingAction("power:display_off", true);
    try {
      await client.displayOff();
    } finally {
      setPendingAction("power:display_off", false);
    }
  },
  async shutdownPc() {
    setPendingAction("power:shutdown_pc", true);
    try {
      await client.shutdownPc();
    } finally {
      setPendingAction("power:shutdown_pc", false);
    }
  },
  async cancelShutdown() {
    await client.cancelShutdown();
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

  if (snapshot.sseState === "auth_error") {
    pill.className = "status-pill status-pill--offline";
    label.textContent = "Token inválido";
    return;
  }

  if (snapshot.pcChecking || snapshot.sseState === "connecting") {
    pill.className = "status-pill status-pill--checking";
    label.textContent = "Conectando...";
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

function openShutdownConfirmModal(snapshot) {
  const existing = document.getElementById("shutdown-modal");
  if (existing) existing.remove();

  const runningNames = Object.entries(snapshot.services || {})
    .filter(([, svc]) => Boolean(svc?.running))
    .map(([id, svc]) => svc?.name || id);

  const activeWarningHtml =
    runningNames.length > 0
      ? `
        <div class="modal-warning">
          <strong>Servicios activos ahora:</strong> ${escapeHtml(runningNames.join(", "))}.
          Si apagas el PC se cerrarán inmediatamente.
        </div>
      `
      : "";

  const backdrop = document.createElement("div");
  backdrop.id = "shutdown-modal";
  backdrop.className = "modal-backdrop";
  backdrop.setAttribute("role", "dialog");
  backdrop.setAttribute("aria-modal", "true");
  backdrop.setAttribute("aria-labelledby", "shutdown-modal-title");
  backdrop.innerHTML = `
    <div class="modal-card">
      <h2 id="shutdown-modal-title" class="modal-title">⏻ ¿Apagar el PC?</h2>
      <p class="modal-body">
        El PC se apagará en <strong>5 segundos</strong> y perderás conexión hasta volver a encenderlo manualmente.
      </p>
      ${activeWarningHtml}
      <div class="modal-actions">
        <button id="modal-btn-cancel" type="button" class="btn">Cancelar</button>
        <button id="modal-btn-confirm" type="button" class="btn btn--danger-solid">Sí, apagar PC</button>
      </div>
    </div>
  `;

  function closeModal() {
    window.removeEventListener("keydown", onKeyDown);
    backdrop.remove();
  }

  function onKeyDown(ev) {
    if (ev.key === "Escape") closeModal();
  }

  backdrop.addEventListener("click", (ev) => {
    if (ev.target === backdrop) closeModal();
  });

  backdrop.querySelector("#modal-btn-cancel").addEventListener("click", closeModal);
  backdrop.querySelector("#modal-btn-confirm").addEventListener("click", async () => {
    const confirmBtn = backdrop.querySelector("#modal-btn-confirm");
    confirmBtn.disabled = true;
    confirmBtn.textContent = "Apagando...";
    try {
      await commands.shutdownPc();
      closeModal();
    } catch (err) {
      confirmBtn.disabled = false;
      confirmBtn.textContent = "Sí, apagar PC";
      showToast(err.message || "No se pudo apagar el PC.", "error");
    }
  });

  window.addEventListener("keydown", onKeyDown);
  document.body.appendChild(backdrop);
  backdrop.querySelector("#modal-btn-cancel")?.focus();
}

function renderHomeView(appEl) {
  function draw(snapshot) {
    const setupBanner = snapshot.configured
      ? ""
      : `
        <div class="banner">
          <div class="banner-text">
            <strong>Activa el acceso a tu PC</strong>
            Solo necesitas pegar el <code>token</code> de <code>pc_bridge/config.local.json</code> (se guarda únicamente en este navegador).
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
          <span>${
            snapshot.pcOnline
              ? "Conexión local activa"
              : snapshot.pcChecking || snapshot.sseState === "connecting"
              ? "Conectando..."
              : snapshot.lastError || "PC desconectado"
          }</span>
        </div>
      `
      : "";

    const displayBusy = Boolean(snapshot.pendingActions?.["power:display_off"]);
    const shutdownBusy = Boolean(snapshot.pendingActions?.["power:shutdown_pc"]);
    const powerDisabled = !snapshot.configured || !snapshot.pcOnline;

    const powerBarHtml = `
      <section class="category-section" aria-label="Control rápido de energía del PC">
        <div class="category-header">
          <h2 class="category-title">
            <span aria-hidden="true">⚡</span>
            Energía del PC
          </h2>
        </div>
        <div class="power-bar">
          <button
            id="home-btn-display-off"
            type="button"
            class="btn power-btn"
            ${powerDisabled || displayBusy ? "disabled" : ""}
          >
            🌙 ${displayBusy ? "Apagando..." : "Apagar pantalla"}
          </button>
          <button
            id="home-btn-shutdown-pc"
            type="button"
            class="btn btn--stop power-btn"
            ${powerDisabled || shutdownBusy ? "disabled" : ""}
          >
            ⏻ ${shutdownBusy ? "Apagando..." : "Apagar PC"}
          </button>
        </div>
      </section>
    `;

    const sectionsHtml = CATEGORIES.map((cat) => {
      const items = TOOLS.filter((t) => t.category === cat.id);
      if (items.length === 0) return "";

      const cardsHtml = items
        .map((tool) => {
          const trackedIds = Array.isArray(tool.serviceIds)
            ? tool.serviceIds
            : tool.serviceId
            ? [tool.serviceId]
            : [];
          const isServer = trackedIds.length > 0;
          const activeId = trackedIds.find((sid) => Boolean(snapshot.services?.[sid]?.running)) || null;
          const isRunning = Boolean(activeId);

          let badgeHtml = "";
          if (isServer) {
            const runningLabel =
              activeId && tool.mockServiceId && activeId === tool.mockServiceId
                ? "Simulación"
                : "Activo";
            badgeHtml = `
              <span class="live-badge ${isRunning ? "live-badge--on" : "live-badge--off"}">
                <span class="live-badge-dot"></span>
                ${isRunning ? runningLabel : "Apagado"}
              </span>
            `;
          } else {
            const labelText = tool.badgeLabel || (snapshot.pcOnline ? "Online" : "Local");
            badgeHtml = `
              <span class="live-badge ${snapshot.pcOnline ? "live-badge--on" : "live-badge--off"}">
                <span class="live-badge-dot"></span>
                ${escapeHtml(labelText)}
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

    appEl.innerHTML = `${setupBanner}${telemetryStrip}${powerBarHtml}${sectionsHtml}`;

    appEl.querySelector("#home-btn-display-off")?.addEventListener("click", async () => {
      try {
        await commands.displayOff();
      } catch (err) {
        showToast(err.message || "No se pudo apagar la pantalla.", "error");
      }
    });

    appEl.querySelector("#home-btn-shutdown-pc")?.addEventListener("click", () => {
      openShutdownConfirmModal(getState());
    });
  }

  draw(getState());
  const unsub = subscribe(draw);
  return () => {
    unsub();
    document.getElementById("shutdown-modal")?.remove();
  };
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
    onEvent: onCustomEvent,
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
  const detectedOrigin = detectDefaultServerUrl();

  appEl.innerHTML = `
    <div class="page-header">
      <a href="#/" class="back-btn">← Volver</a>
      <div class="page-title-wrap">
        <h1 class="page-title">Configuración</h1>
        <p class="page-subtitle">100% local, sin cuentas externas. Guardado solo en este navegador.</p>
      </div>
    </div>

    <form id="settings-form" class="panel">
      <h2 class="panel-title">Conexión con tu PC</h2>

      <div class="field">
        <label class="field-label" for="cfg-token">Token secreto (<code>token</code>)</label>
        <div class="input-row">
          <input
            id="cfg-token"
            type="password"
            class="input input--mono"
            placeholder="Pega el token de pc_bridge/config.local.json"
            value="${escapeHtml(cfg.token)}"
            autocomplete="off"
            spellcheck="false"
            required
          />
          <button id="btn-toggle-token" type="button" class="btn btn--sm">Ver</button>
        </div>
      </div>

      <div class="field">
        <label class="field-label" for="cfg-server-url">URL local del PC (<code>server_url</code>)</label>
        <div class="input-row">
          <input
            id="cfg-server-url"
            type="url"
            class="input input--mono"
            placeholder="http://192.168.1.6:8765"
            value="${escapeHtml(cfg.serverUrl)}"
            autocomplete="off"
            spellcheck="false"
            required
          />
          ${
            detectedOrigin
              ? `<button id="btn-use-origin" type="button" class="btn btn--sm">Actual</button>`
              : ""
          }
        </div>
        <div class="field-hint">
          Se completa automáticamente al abrir desde tu Wi-Fi local (ej. <code>http://192.168.1.6:8765</code>).
        </div>
      </div>

      <details>
        <summary>Conexión futura desde otro Wi-Fi / 4G y Now Bar (opcional)</summary>
        <div class="field" style="margin-top:12px;">
          <label class="field-label" for="cfg-remote-url">URL remota alternativa (Tailscale / WireGuard)</label>
          <input
            id="cfg-remote-url"
            type="url"
            class="input input--mono"
            placeholder="https://mi-pc.tailxxxx.ts.net o http://100.x.y.z:8765"
            value="${escapeHtml(cfg.remoteUrl)}"
            autocomplete="off"
            spellcheck="false"
          />
          <div class="field-hint">
            Si no encuentra tu PC en el Wi-Fi local, la app probará automáticamente esta URL remota.
          </div>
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
        Puedes importar un respaldo JSON o pegar directamente el contenido de <code>pc_bridge/config.local.json</code>.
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
          placeholder='{"token": "...", "server_url": "http://192.168.1.6:8765"}'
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
  const tokenInput = appEl.querySelector("#cfg-token");
  const serverUrlInput = appEl.querySelector("#cfg-server-url");
  const remoteUrlInput = appEl.querySelector("#cfg-remote-url");
  const nowBarAutoInput = appEl.querySelector("#cfg-nowbar-auto");
  const toggleTokenBtn = appEl.querySelector("#btn-toggle-token");
  const useOriginBtn = appEl.querySelector("#btn-use-origin");
  const clearBtn = appEl.querySelector("#btn-clear-cfg");
  const exportDownloadBtn = appEl.querySelector("#btn-export-download");
  const exportCopyBtn = appEl.querySelector("#btn-export-copy");
  const importFileInput = appEl.querySelector("#input-import-file");
  const importTextarea = appEl.querySelector("#cfg-import-text");
  const importPasteBtn = appEl.querySelector("#btn-import-paste");
  const diagEl = appEl.querySelector("#cfg-diag");

  function updateDiag(snapshot) {
    diagEl.innerHTML = `
      <span class="mono-tag">SSE Local: ${escapeHtml(snapshot.sseState)}</span>
      <span class="mono-tag">PC: ${snapshot.pcOnline ? "Online" : "Offline"}</span>
      ${
        snapshot.activeServerUrl
          ? `<span class="mono-tag">${escapeHtml(snapshot.activeServerUrl)}</span>`
          : ""
      }
      <span class="mono-tag">Now Bar Nativo: ${isNativeNowBarAvailable() ? "Sí" : "No (navegador)"}</span>
      ${snapshot.lastError ? `<span class="mono-tag" style="color:#fecaca;">${escapeHtml(snapshot.lastError)}</span>` : ""}
    `;
  }

  updateDiag(getState());

  toggleTokenBtn.addEventListener("click", () => {
    const showing = tokenInput.type === "text";
    tokenInput.type = showing ? "password" : "text";
    toggleTokenBtn.textContent = showing ? "Ver" : "Ocultar";
  });

  useOriginBtn?.addEventListener("click", () => {
    if (detectedOrigin) {
      serverUrlInput.value = detectedOrigin;
    }
  });

  function applyConfigAndReconnect(savedCfg, toastMsg) {
    state.configured = isConfigured(savedCfg);
    state.pcOnline = false;
    state.services = {};
    state.lastTimestamp = null;
    state.lastPingMs = null;
    state.lastError = "";

    tokenInput.value = savedCfg.token;
    serverUrlInput.value = savedCfg.serverUrl;
    remoteUrlInput.value = savedCfg.remoteUrl;
    nowBarAutoInput.checked = savedCfg.nowBarAutoSync;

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
      token: tokenInput.value,
      serverUrl: serverUrlInput.value,
      remoteUrl: remoteUrlInput.value,
      nowBarAutoSync: nowBarAutoInput.checked,
    });
    applyConfigAndReconnect(saved, "Configuración guardada. Conectando con tu PC...");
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

  if ("serviceWorker" in navigator) {
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("./sw.js").catch((err) => {
        console.warn("No se pudo registrar Service Worker:", err);
      });
    });
  }
}

init();
