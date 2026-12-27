/**
 * Vista genérica reutilizable para CUALQUIER servidor o programa del PC
 * registrado en pc_bridge/services.json y docs/js/registry.js.
 */

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function isSafeHttpUrl(url) {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function formatClock(unixSeconds) {
  if (!unixSeconds) return "Sin datos aún";
  const d = new Date(unixSeconds * 1000);
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

export function render(container, context) {
  const { tool } = context;
  const serviceId = tool.serviceId || tool.id;
  const urlPrefKey = `url_hint:${serviceId}`;
  const nowBarPrefKey = `now_bar_enabled:${serviceId}`;

  container.innerHTML = `
    <section class="panel" aria-label="Estado del servidor">
      <div class="hero-status">
        <div class="hero-status-left">
          <div id="sl-ring" class="hero-state-ring hero-state-ring--off">${escapeHtml(tool.icon || "🖥️")}</div>
          <div>
            <div id="sl-state-label" class="hero-state-label hero-state-label--off">Consultando...</div>
            <div class="meta-row">
              <span id="sl-pid" class="mono-tag">PID: --</span>
              <span id="sl-updated">Última actualización: --</span>
            </div>
          </div>
        </div>
        <span id="sl-live-badge" class="live-badge live-badge--off">
          <span class="live-badge-dot"></span>
          <span id="sl-live-text">Apagado</span>
        </span>
      </div>

      <div class="btn-grid">
        <button id="sl-btn-start" type="button" class="btn btn--start">
          ▶ Iniciar Servidor
        </button>
        <button id="sl-btn-stop" type="button" class="btn btn--stop">
          ■ Detener Servidor
        </button>
      </div>
    </section>

    <section class="panel" aria-label="Acceso rápido local">
      <h2 class="panel-title">
        <span>Acceso rápido (URL local)</span>
        <span class="mono-tag">${escapeHtml(serviceId)}</span>
      </h2>

      <div id="sl-url-open-wrap" style="display:none; margin-bottom: 12px;">
        <a id="sl-url-open" href="#" target="_blank" rel="noopener noreferrer" class="btn btn--primary btn--full">
          Abrir en el navegador ↗
        </a>
      </div>

      <form id="sl-url-form" class="input-row">
        <input
          id="sl-url-input"
          type="url"
          class="input input--mono"
          placeholder="http://192.168.1.50:8080"
          autocomplete="off"
        />
        <button type="submit" class="btn btn--sm">Guardar</button>
      </form>
      <p class="field-hint">
        Opcional. Puedes definirla en <code>pc_bridge/services.json</code> (<code>url_hint</code>) o guardarla aquí localmente para este dispositivo.
      </p>
    </section>

    <section class="panel" aria-label="Integración Samsung Now Bar">
      <div class="toggle-row">
        <div>
          <div class="toggle-label-title">Enviar progreso a Now Bar</div>
          <div class="toggle-label-sub">Sincroniza el estado en vivo con la futura micro-APK Android.</div>
        </div>
        <label class="switch" aria-label="Enviar progreso a Now Bar">
          <input id="sl-nowbar-toggle" type="checkbox" />
          <span class="switch-slider"></span>
        </label>
      </div>

      <div id="sl-nowbar-notice" class="notice"></div>

      <div class="actions-inline" style="margin-top: 12px;">
        <button id="sl-nowbar-send" type="button" class="btn btn--sm">
          Enviar estado actual a Now Bar
        </button>
      </div>

      <details>
        <summary>Ver payload JSON compatible con Now Bar</summary>
        <pre id="sl-nowbar-preview" class="code-box"></pre>
      </details>
    </section>
  `;

  const elRing = container.querySelector("#sl-ring");
  const elStateLabel = container.querySelector("#sl-state-label");
  const elPid = container.querySelector("#sl-pid");
  const elUpdated = container.querySelector("#sl-updated");
  const elLiveBadge = container.querySelector("#sl-live-badge");
  const elLiveText = container.querySelector("#sl-live-text");
  const btnStart = container.querySelector("#sl-btn-start");
  const btnStop = container.querySelector("#sl-btn-stop");
  const urlOpenWrap = container.querySelector("#sl-url-open-wrap");
  const urlOpen = container.querySelector("#sl-url-open");
  const urlForm = container.querySelector("#sl-url-form");
  const urlInput = container.querySelector("#sl-url-input");
  const nowBarToggle = container.querySelector("#sl-nowbar-toggle");
  const nowBarNotice = container.querySelector("#sl-nowbar-notice");
  const nowBarSendBtn = container.querySelector("#sl-nowbar-send");
  const nowBarPreview = container.querySelector("#sl-nowbar-preview");

  // Preferencia local del interruptor Now Bar
  nowBarToggle.checked = Boolean(context.getToolLocalPref(nowBarPrefKey, true));

  let inputDirty = false;
  urlInput.addEventListener("input", () => {
    inputDirty = true;
  });

  function resolveEffectiveUrl(state) {
    const localOverride = String(context.getToolLocalPref(urlPrefKey, "") || "").trim();
    const remoteHint = String(state.services?.[serviceId]?.url_hint || "").trim();
    const registryHint = String(tool.urlHint || "").trim();
    const raw = localOverride || remoteHint || registryHint || "";
    if (!raw) return "";
    // Permite usar {host} en url_hint para que funcione igual en Wi-Fi local o VPN remota
    const currentHost =
      (typeof window !== "undefined" && window.location?.hostname) || "localhost";
    return raw.replace(/\{host\}/gi, currentHost);
  }

  function buildNowBarPayload(state) {
    const svc = state.services?.[serviceId];
    const running = Boolean(svc?.running);

    if (state.nowBar && state.nowBar.id === serviceId) {
      return state.nowBar;
    }

    return {
      active: running,
      id: serviceId,
      mode: "metric",
      title: tool.name,
      subtitle: running ? "Servidor activo en PC" : "Servidor detenido",
      progress: null,
      max: null,
      accent: running ? tool.accent || "#22c55e" : "#64748b",
    };
  }

  function updateView(state) {
    const svc = state.services?.[serviceId];
    const running = Boolean(svc?.running);
    const pid = svc?.pid ?? null;
    const isBusy = Boolean(state.pendingActions?.[`service:${serviceId}`]);
    const isNative = context.nowBar.isNativeAvailable();

    if (!state.configured) {
      elStateLabel.textContent = "Sin configurar";
      elStateLabel.className = "hero-state-label hero-state-label--off";
      elRing.className = "hero-state-ring hero-state-ring--off";
      elLiveBadge.className = "live-badge live-badge--off";
      elLiveText.textContent = "Ajustes";
    } else if (!state.pcOnline && !state.lastTimestamp) {
      elStateLabel.textContent = state.pcChecking ? "Consultando PC..." : "PC Offline";
      elStateLabel.className = "hero-state-label hero-state-label--off";
      elRing.className = "hero-state-ring hero-state-ring--off";
      elLiveBadge.className = "live-badge live-badge--off";
      elLiveText.textContent = state.pcChecking ? "Ping..." : "Offline";
    } else if (running) {
      elStateLabel.textContent = "Encendido";
      elStateLabel.className = "hero-state-label hero-state-label--on";
      elRing.className = "hero-state-ring hero-state-ring--on";
      elLiveBadge.className = "live-badge live-badge--on";
      elLiveText.textContent = "Activo";
    } else {
      elStateLabel.textContent = state.pcOnline ? "Apagado" : "PC Offline";
      elStateLabel.className = "hero-state-label hero-state-label--off";
      elRing.className = "hero-state-ring hero-state-ring--off";
      elLiveBadge.className = "live-badge live-badge--off";
      elLiveText.textContent = state.pcOnline ? "Detenido" : "Offline";
    }

    elPid.textContent = pid ? `PID: ${pid}` : "PID: --";
    elUpdated.textContent = `Última actualización: ${formatClock(state.lastTimestamp)}`;

    btnStart.disabled = !state.configured || isBusy;
    btnStop.disabled = !state.configured || isBusy;
    btnStart.textContent = isBusy ? "Enviando..." : running ? "▶ Ya encendido" : "▶ Iniciar Servidor";
    btnStop.textContent = isBusy ? "Enviando..." : "■ Detener Servidor";

    // URL local rápida
    const effectiveUrl = resolveEffectiveUrl(state);
    if (!inputDirty) {
      urlInput.value = effectiveUrl;
    }
    if (isSafeHttpUrl(effectiveUrl)) {
      urlOpen.href = effectiveUrl;
      urlOpen.textContent = `Abrir ${effectiveUrl.replace(/^https?:\/\//, "")} ↗`;
      urlOpenWrap.style.display = "block";
    } else {
      urlOpenWrap.style.display = "none";
    }

    // Bloque Now Bar
    const nbPayload = buildNowBarPayload(state);
    nowBarPreview.textContent = JSON.stringify(nbPayload, null, 2);

    if (isNative) {
      nowBarNotice.className = "notice notice--native";
      nowBarNotice.textContent = nowBarToggle.checked
        ? "Puente Android (window.NavajaNative) detectado: los cambios se enviarán a Samsung Now Bar."
        : "Puente Android detectado, pero el envío para este servicio está desactivado.";
    } else {
      nowBarNotice.className = "notice";
      nowBarNotice.textContent =
        "Modo navegador: puente nativo no detectado. Al abrir desde la futura micro-APK Android, este interruptor enviará la burbuja a Samsung Now Bar.";
    }
  }

  btnStart.addEventListener("click", async () => {
    try {
      await context.commands.startService(serviceId);
    } catch (err) {
      context.toast(err.message || "Error al enviar comando de inicio.", "error");
    }
  });

  btnStop.addEventListener("click", async () => {
    try {
      await context.commands.stopService(serviceId);
    } catch (err) {
      context.toast(err.message || "Error al enviar comando de detención.", "error");
    }
  });

  urlForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const raw = urlInput.value.trim();
    if (raw && !isSafeHttpUrl(raw)) {
      context.toast("Usa una URL válida que empiece con http:// o https://", "warning");
      return;
    }
    context.setToolLocalPref(urlPrefKey, raw);
    inputDirty = false;
    updateView(context.getState());
    context.toast(raw ? "URL local guardada en este dispositivo." : "URL local limpiada.", "success");
  });

  nowBarToggle.addEventListener("change", () => {
    const enabled = nowBarToggle.checked;
    context.setToolLocalPref(nowBarPrefKey, enabled);
    const payload = buildNowBarPayload(context.getState());
    updateView(context.getState());

    if (enabled) {
      const res = context.nowBar.send(payload);
      if (res.mode === "browser") {
        context.toast(
          "Preferencia guardada. En navegador normal no hay puente Now Bar (se activará en la APK).",
          "info"
        );
      } else if (res.ok) {
        context.toast("Estado sincronizado con Samsung Now Bar.", "success");
      } else {
        context.toast(`Error en puente Now Bar: ${res.reason}`, "error");
      }
    } else if (context.nowBar.isNativeAvailable()) {
      context.nowBar.send({ ...payload, active: false });
      context.toast("Burbuja Now Bar ocultada para este servicio.", "info");
    }
  });

  nowBarSendBtn.addEventListener("click", () => {
    const payload = buildNowBarPayload(context.getState());
    const res = context.nowBar.send(payload);
    if (res.ok) {
      context.toast("Payload enviado a window.NavajaNative.updateNowBar().", "success");
    } else if (res.mode === "browser") {
      context.toast(
        "Navegador normal detectado: window.NavajaNative no existe aún (payload listo para la APK).",
        "warning"
      );
    } else {
      context.toast(`Error al invocar Now Bar: ${res.reason}`, "error");
    }
  });

  updateView(context.getState());
  const unsubscribe = context.subscribe(updateView);

  return () => {
    unsubscribe();
  };
}
