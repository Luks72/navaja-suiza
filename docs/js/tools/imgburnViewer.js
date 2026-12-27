/**
 * Herramienta dedicada para ImgBurn Viewer dentro de Navaja Suiza.
 *
 * Permite:
 * - Iniciar el monitoreo real de ImgBurn (Win32) o el modo simulación (--mock, ~30s)
 *   directamente desde el celular sin gastar DVDs.
 * - Ver el progreso en vivo (0% -> 100%, título del disco, tiempo transcurrido, ETA y log)
 *   usando el proxy local autenticado de bridge.py (sin abrir el puerto 8080 en Firewall).
 * - Sincronizar progreso real (mode: "progress") con Samsung Now Bar (window.NavajaNative).
 */

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatDuration(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const mm = String(mins).padStart(2, "0");
  const ss = String(secs).padStart(2, "0");
  return hrs > 0 ? `${String(hrs).padStart(2, "0")}:${mm}:${ss}` : `${mm}:${ss}`;
}

function mapStateMeta(status, running) {
  if (!running) {
    return { key: "closed", accent: "#64748b", barGradient: "linear-gradient(90deg, #64748b, #475569)" };
  }
  const s = String(status || "").toLowerCase();
  if (s.includes("error") || s.includes("fall") || s.includes("abort")) {
    return { key: "error", accent: "#ef4444", barGradient: "linear-gradient(90deg, #ef4444, #dc2626)" };
  }
  if (s.includes("complet")) {
    return { key: "completed", accent: "#22c55e", barGradient: "linear-gradient(90deg, #22c55e, #10b981)" };
  }
  if (s.includes("verif")) {
    return { key: "verifying", accent: "#f59e0b", barGradient: "linear-gradient(90deg, #f59e0b, #fbbf24)" };
  }
  if (s.includes("grab") || s.includes("writ") || s.includes("burn")) {
    return { key: "burning", accent: "#38bdf8", barGradient: "linear-gradient(90deg, #38bdf8, #818cf8)" };
  }
  return { key: "idle", accent: "#38bdf8", barGradient: "linear-gradient(90deg, #38bdf8, #818cf8)" };
}

export function render(container, context) {
  const { tool } = context;
  const realServiceId = tool.serviceId || "imgburn-viewer";
  const mockServiceId = tool.mockServiceId || "imgburn-viewer-mock";
  const nowBarPrefKey = `now_bar_enabled:${realServiceId}`;

  const currentHost =
    (typeof window !== "undefined" && window.location?.hostname) || "localhost";
  const standaloneUrl = String(tool.urlHint || "http://{host}:8080").replace(
    /\{host\}/gi,
    currentHost
  );

  container.innerHTML = `
    <section class="panel" aria-label="Progreso en vivo de ImgBurn">
      <div class="hero-status">
        <div class="hero-status-left">
          <div id="ib-ring" class="hero-state-ring hero-state-ring--off">💿</div>
          <div>
            <div id="ib-status-label" class="hero-state-label hero-state-label--off">Monitor apagado</div>
            <div class="meta-row">
              <span id="ib-mode-tag" class="mono-tag">Modo: --</span>
              <span id="ib-pid-tag" class="mono-tag">PID: --</span>
            </div>
          </div>
        </div>
        <span id="ib-pct-big" class="mono-tag" style="font-size: 1.15rem; padding: 6px 12px; font-weight: 700;">0%</span>
      </div>

      <div style="margin-top: 16px;">
        <div class="meter-header">
          <span id="ib-disc-title" style="font-weight: 600; color: var(--text);">Sin grabación activa</span>
          <span id="ib-sync-label" style="font-size: 0.78rem; color: var(--text-dim);">--</span>
        </div>
        <div class="meter-track" style="height: 12px;">
          <div id="ib-progress-bar" class="meter-fill" style="width: 0%;"></div>
        </div>
      </div>

      <div class="btn-grid" style="margin-top: 14px;">
        <div class="service-row" style="justify-content: space-between;">
          <span style="font-size: 0.8rem; color: var(--text-muted);">Transcurrido</span>
          <strong id="ib-elapsed" class="mono-tag">00:00</strong>
        </div>
        <div class="service-row" style="justify-content: space-between;">
          <span style="font-size: 0.8rem; color: var(--text-muted);">Restante (ETA)</span>
          <strong id="ib-eta" class="mono-tag">--:--</strong>
        </div>
      </div>

      <div id="ib-buffers-row" class="meta-row" style="margin-top: 10px; display: none;">
        <span id="ib-buf-sw" class="mono-tag">Buffer: --%</span>
        <span id="ib-buf-dev" class="mono-tag">Device Buffer: --%</span>
      </div>

      <div id="ib-last-log" class="code-box" style="margin-top: 12px; white-space: pre-wrap;">Inicia el monitor real o la simulación (--mock) para ver el progreso aquí.</div>
    </section>

    <section class="panel" aria-label="Controles de ImgBurn Viewer">
      <h2 class="panel-title">
        <span>Control del monitor</span>
        <span class="mono-tag">puerto 8080</span>
      </h2>

      <div class="btn-grid" style="margin-top: 0;">
        <button id="ib-btn-real" type="button" class="btn btn--start">
          ▶ Monitor Real
        </button>
        <button id="ib-btn-mock" type="button" class="btn btn--primary">
          🧪 Simular (--mock)
        </button>
      </div>

      <div style="margin-top: 10px;">
        <button id="ib-btn-stop" type="button" class="btn btn--stop btn--full">
          ■ Detener Monitor
        </button>
      </div>

      <div class="divider"></div>

      <a
        id="ib-open-original"
        href="${escapeHtml(standaloneUrl)}"
        target="_blank"
        rel="noopener noreferrer"
        class="btn btn--sm btn--full"
      >
        Abrir interfaz original de ImgBurn Viewer (:8080) ↗
      </a>
      <p class="field-hint">
        El modo <strong>Simular (--mock)</strong> recrea una grabación completa de 0% a 100% en ~30 segundos sin gastar ningún disco.
      </p>
    </section>

    <section class="panel" aria-label="Samsung Now Bar">
      <div class="toggle-row">
        <div>
          <div class="toggle-label-title">Enviar progreso real a Now Bar</div>
          <div class="toggle-label-sub">Envía barra de progreso (0–100%) y ETA a la futura micro-APK Android.</div>
        </div>
        <label class="switch" aria-label="Enviar progreso a Now Bar">
          <input id="ib-nowbar-toggle" type="checkbox" />
          <span class="switch-slider"></span>
        </label>
      </div>

      <div id="ib-nowbar-notice" class="notice"></div>

      <details>
        <summary>Ver payload JSON de progreso Now Bar</summary>
        <pre id="ib-nowbar-preview" class="code-box"></pre>
      </details>
    </section>
  `;

  const elRing = container.querySelector("#ib-ring");
  const elStatusLabel = container.querySelector("#ib-status-label");
  const elModeTag = container.querySelector("#ib-mode-tag");
  const elPidTag = container.querySelector("#ib-pid-tag");
  const elPctBig = container.querySelector("#ib-pct-big");
  const elDiscTitle = container.querySelector("#ib-disc-title");
  const elSyncLabel = container.querySelector("#ib-sync-label");
  const elProgressBar = container.querySelector("#ib-progress-bar");
  const elElapsed = container.querySelector("#ib-elapsed");
  const elEta = container.querySelector("#ib-eta");
  const elBuffersRow = container.querySelector("#ib-buffers-row");
  const elBufSw = container.querySelector("#ib-buf-sw");
  const elBufDev = container.querySelector("#ib-buf-dev");
  const elLastLog = container.querySelector("#ib-last-log");
  const btnReal = container.querySelector("#ib-btn-real");
  const btnMock = container.querySelector("#ib-btn-mock");
  const btnStop = container.querySelector("#ib-btn-stop");
  const nowBarToggle = container.querySelector("#ib-nowbar-toggle");
  const nowBarNotice = container.querySelector("#ib-nowbar-notice");
  const nowBarPreview = container.querySelector("#ib-nowbar-preview");

  nowBarToggle.checked = Boolean(context.getToolLocalPref(nowBarPrefKey, true));

  let latestTelemetry = null;
  let pollTimer = null;
  let isPolling = false;
  let isTransitioning = false;
  let unmounted = false;

  function getActiveService(state) {
    const realSvc = state.services?.[realServiceId];
    const mockSvc = state.services?.[mockServiceId];
    if (mockSvc?.running) {
      return { id: mockServiceId, mode: "Simulación (--mock)", pid: mockSvc.pid, running: true };
    }
    if (realSvc?.running) {
      return { id: realServiceId, mode: "Monitor Real", pid: realSvc.pid, running: true };
    }
    return { id: null, mode: "Apagado", pid: null, running: false };
  }

  function buildNowBarPayload(activeSvc, telemetry) {
    if (!activeSvc.running) {
      return {
        active: false,
        id: realServiceId,
        mode: "progress",
        title: "ImgBurn Viewer",
        subtitle: "Monitor detenido",
        progress: 0,
        max: 100,
        accent: "#64748b",
      };
    }

    const burnRunning = Boolean(telemetry?.running);
    const pct = Math.max(0, Math.min(100, Math.round(Number(telemetry?.percentage) || 0)));
    const statusLabel = telemetry?.status || (burnRunning ? "Grabando" : "Esperando ImgBurn");
    const meta = mapStateMeta(statusLabel, burnRunning);
    const etaText =
      meta.key === "completed"
        ? "00:00"
        : pct >= 2 && telemetry?.eta_seconds != null
        ? formatDuration(telemetry.eta_seconds)
        : "--:--";

    return {
      active: true,
      id: realServiceId,
      mode: "progress",
      title: telemetry?.title ? String(telemetry.title) : "ImgBurn Viewer",
      subtitle: burnRunning ? `${statusLabel} · ${pct}% · ETA ${etaText}` : statusLabel,
      progress: pct,
      max: 100,
      accent: meta.accent,
    };
  }

  function renderView(state) {
    const activeSvc = getActiveService(state);
    const busy =
      isTransitioning ||
      Boolean(state.pendingActions?.[`service:${realServiceId}`]) ||
      Boolean(state.pendingActions?.[`service:${mockServiceId}`]);

    elModeTag.textContent = `Modo: ${activeSvc.mode}`;
    elPidTag.textContent = activeSvc.pid ? `PID: ${activeSvc.pid}` : "PID: --";

    if (!activeSvc.running) {
      latestTelemetry = null;
      elRing.className = "hero-state-ring hero-state-ring--off";
      elStatusLabel.className = "hero-state-label hero-state-label--off";
      elStatusLabel.textContent = state.pcOnline ? "Monitor apagado" : "PC Offline";
      elPctBig.textContent = "0%";
      elProgressBar.style.width = "0%";
      elProgressBar.style.background = "linear-gradient(90deg, #64748b, #475569)";
      elDiscTitle.textContent = "Sin grabación activa";
      elElapsed.textContent = "00:00";
      elEta.textContent = "--:--";
      elBuffersRow.style.display = "none";
      elSyncLabel.textContent = "Detenido";
      elLastLog.textContent =
        "Pulsa 'Monitor Real' para seguir ImgBurn o 'Simular (--mock)' para probar sin grabar un disco.";
    } else if (!latestTelemetry) {
      elRing.className = "hero-state-ring hero-state-ring--on";
      elStatusLabel.className = "hero-state-label hero-state-label--on";
      elStatusLabel.textContent = "Conectando al monitor...";
      elSyncLabel.textContent = "Consultando :8080...";
    } else {
      const burnRunning = Boolean(latestTelemetry.running);
      const pct = Math.max(0, Math.min(100, Math.round(Number(latestTelemetry.percentage) || 0)));
      const statusLabel =
        latestTelemetry.status || (burnRunning ? "Esperando" : "ImgBurn cerrado");
      const meta = mapStateMeta(statusLabel, burnRunning);

      elRing.className =
        burnRunning || activeSvc.running
          ? "hero-state-ring hero-state-ring--on"
          : "hero-state-ring hero-state-ring--off";
      elStatusLabel.className =
        meta.key === "error"
          ? "hero-state-label"
          : burnRunning
          ? "hero-state-label hero-state-label--on"
          : "hero-state-label hero-state-label--off";
      elStatusLabel.style.color = meta.key === "error" ? "#fca5a5" : "";
      elStatusLabel.textContent = statusLabel;

      elPctBig.textContent = `${pct}%`;
      elProgressBar.style.width = `${pct}%`;
      elProgressBar.style.background = meta.barGradient;

      const cleanTitle = String(latestTelemetry.title || "").trim();
      elDiscTitle.textContent =
        cleanTitle || (burnRunning ? "Sin grabación activa" : "ImgBurn no está abierto");

      const elapsed = Number(latestTelemetry.elapsed_seconds);
      elElapsed.textContent =
        burnRunning && Number.isFinite(elapsed) && (elapsed > 0 || meta.key !== "idle")
          ? formatDuration(elapsed)
          : "00:00";

      if (meta.key === "completed") {
        elEta.textContent = "00:00";
      } else if (pct < 2 || latestTelemetry.eta_seconds == null) {
        elEta.textContent = "--:--";
      } else {
        elEta.textContent = formatDuration(latestTelemetry.eta_seconds);
      }

      const hasBuffers =
        latestTelemetry.buffer_percentage != null ||
        latestTelemetry.device_buffer_percentage != null;
      if (hasBuffers && burnRunning) {
        elBuffersRow.style.display = "flex";
        elBufSw.textContent =
          latestTelemetry.buffer_percentage != null
            ? `Buffer: ${latestTelemetry.buffer_percentage}%`
            : "Buffer: --%";
        elBufDev.textContent =
          latestTelemetry.device_buffer_percentage != null
            ? `Device Buffer: ${latestTelemetry.device_buffer_percentage}%`
            : "Device Buffer: --%";
      } else {
        elBuffersRow.style.display = "none";
      }

      const lastLog = String(latestTelemetry.last_log || "").trim();
      elLastLog.textContent =
        lastLog ||
        (burnRunning
          ? "Esperando eventos de ImgBurn..."
          : "Abre ImgBurn en tu PC para ver el progreso en tiempo real.");

      elSyncLabel.textContent = `En vivo · ${new Date().toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      })}`;
    }

    btnReal.disabled = !state.configured || busy;
    btnMock.disabled = !state.configured || busy;
    btnStop.disabled = !state.configured || busy || !activeSvc.running;

    btnReal.textContent =
      busy
        ? "Enviando..."
        : activeSvc.id === realServiceId
        ? "▶ Monitor Real activo"
        : "▶ Monitor Real";
    btnMock.textContent =
      busy
        ? "Enviando..."
        : activeSvc.id === mockServiceId
        ? "🧪 Simulación activa"
        : "🧪 Simular (--mock)";

    // Now Bar preview & native sync
    const nbPayload = buildNowBarPayload(activeSvc, latestTelemetry);
    nowBarPreview.textContent = JSON.stringify(nbPayload, null, 2);

    const isNative = context.nowBar.isNativeAvailable();
    if (isNative) {
      nowBarNotice.className = "notice notice--native";
      nowBarNotice.textContent = nowBarToggle.checked
        ? "Puente Android detectado: el porcentaje de grabación se envía a Samsung Now Bar."
        : "Puente Android detectado, pero el envío está desactivado para ImgBurn Viewer.";
      if (nowBarToggle.checked) {
        context.nowBar.send(nbPayload);
      }
    } else {
      nowBarNotice.className = "notice";
      nowBarNotice.textContent =
        "Modo navegador: cuando instales la futura micro-APK Android, el porcentaje (0–100%) aparecerá en tiempo real en Samsung Now Bar.";
    }

    syncPolling(activeSvc);
  }

  async function pollTelemetryOnce(serviceId) {
    if (unmounted || isPolling) return;
    isPolling = true;
    try {
      const res = await context.client.fetchServiceTelemetry(serviceId);
      if (unmounted) return;
      if (res && res.available && res.data) {
        latestTelemetry = res.data;
        renderView(context.getState());
      }
    } catch {
      // Silencioso durante arranque o detención
    } finally {
      isPolling = false;
    }
  }

  function syncPolling(activeSvc) {
    if (!activeSvc.running) {
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      return;
    }

    if (!pollTimer) {
      pollTelemetryOnce(activeSvc.id);
      pollTimer = window.setInterval(() => {
        const currentActive = getActiveService(context.getState());
        if (currentActive.running) {
          pollTelemetryOnce(currentActive.id);
        }
      }, 1800);
    }
  }

  async function switchAndStart(targetId, otherId) {
    isTransitioning = true;
    renderView(context.getState());
    try {
      const current = context.getState();
      if (current.services?.[otherId]?.running) {
        await context.commands.stopService(otherId);
      }
      latestTelemetry = null;
      await context.commands.startService(targetId);
      window.setTimeout(() => pollTelemetryOnce(targetId), 650);
    } catch (err) {
      context.toast(err.message || "No se pudo iniciar ImgBurn Viewer.", "error");
    } finally {
      isTransitioning = false;
      renderView(context.getState());
    }
  }

  btnReal.addEventListener("click", () => switchAndStart(realServiceId, mockServiceId));
  btnMock.addEventListener("click", () => switchAndStart(mockServiceId, realServiceId));

  btnStop.addEventListener("click", async () => {
    isTransitioning = true;
    renderView(context.getState());
    try {
      const current = context.getState();
      if (current.services?.[mockServiceId]?.running) {
        await context.commands.stopService(mockServiceId);
      }
      if (current.services?.[realServiceId]?.running) {
        await context.commands.stopService(realServiceId);
      }
      latestTelemetry = null;
    } catch (err) {
      context.toast(err.message || "No se pudo detener ImgBurn Viewer.", "error");
    } finally {
      isTransitioning = false;
      renderView(context.getState());
    }
  });

  nowBarToggle.addEventListener("change", () => {
    context.setToolLocalPref(nowBarPrefKey, nowBarToggle.checked);
    renderView(context.getState());
  });

  renderView(context.getState());
  const unsubscribe = context.subscribe(renderView);

  return () => {
    unmounted = true;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    unsubscribe();
  };
}
