/**
 * Plantilla mínima de herramienta web independiente para Navaja Suiza.
 *
 * CÓMO CREAR UNA NUEVA HERRAMIENTA:
 * 1. Copia este archivo en docs/js/tools/miHerramienta.js
 * 2. Exporta una función render(container, context) que dibuje tu interfaz
 *    y opcionalmente devuelva una función de limpieza () => { ... }.
 * 3. Regístrala en docs/js/registry.js añadiendo un objeto en TOOLS.
 *
 * Esta herramienta de ejemplo funciona además como monitor en vivo y ping del PC.
 */

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatTime(unixSeconds) {
  if (!unixSeconds) return "--:--:--";
  return new Date(unixSeconds * 1000).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function render(container, context) {
  container.innerHTML = `
    <section class="panel">
      <h2 class="panel-title">
        <span>Telemetría del PC</span>
        <span id="ex-latency" class="mono-tag">Ping: --</span>
      </h2>

      <div class="meter-group">
        <div>
          <div class="meter-header">
            <span>CPU</span>
            <strong id="ex-cpu-val" class="mono-tag">0%</strong>
          </div>
          <div class="meter-track">
            <div id="ex-cpu-bar" class="meter-fill" style="width: 0%"></div>
          </div>
        </div>

        <div>
          <div class="meter-header">
            <span>Memoria RAM</span>
            <strong id="ex-ram-val" class="mono-tag">0%</strong>
          </div>
          <div class="meter-track">
            <div id="ex-ram-bar" class="meter-fill meter-fill--ram" style="width: 0%"></div>
          </div>
        </div>
      </div>

      <div class="meta-row" style="margin-top: 14px;">
        <span id="ex-sse" class="mono-tag">SSE: --</span>
        <span id="ex-ts">Último reporte: --:--:--</span>
      </div>

      <div class="btn-grid">
        <button id="ex-btn-ping" type="button" class="btn btn--primary">
          📡 Hacer Ping ahora
        </button>
        <button id="ex-btn-reload" type="button" class="btn">
          ↻ Recargar services.json
        </button>
      </div>
    </section>

    <section class="panel">
      <h2 class="panel-title">
        <span>Servicios reportados por el PC</span>
        <span id="ex-svc-count" class="mono-tag">0</span>
      </h2>
      <div id="ex-svc-list" class="service-list"></div>
    </section>
  `;

  const elLatency = container.querySelector("#ex-latency");
  const elCpuVal = container.querySelector("#ex-cpu-val");
  const elCpuBar = container.querySelector("#ex-cpu-bar");
  const elRamVal = container.querySelector("#ex-ram-val");
  const elRamBar = container.querySelector("#ex-ram-bar");
  const elSse = container.querySelector("#ex-sse");
  const elTs = container.querySelector("#ex-ts");
  const elSvcCount = container.querySelector("#ex-svc-count");
  const elSvcList = container.querySelector("#ex-svc-list");
  const btnPing = container.querySelector("#ex-btn-ping");
  const btnReload = container.querySelector("#ex-btn-reload");

  function update(state) {
    const cpu = Number(state.metrics?.cpu_percent ?? 0);
    const ram = Number(state.metrics?.ram_percent ?? 0);

    elCpuVal.textContent = `${cpu}%`;
    elCpuBar.style.width = `${Math.max(0, Math.min(100, cpu))}%`;
    elRamVal.textContent = `${ram}%`;
    elRamBar.style.width = `${Math.max(0, Math.min(100, ram))}%`;

    elLatency.textContent = state.lastPingMs ? `Ping: ${state.lastPingMs} ms` : "Ping: --";
    elSse.textContent = `MQTT: ${state.sseState}`;
    elTs.textContent = `Último reporte: ${formatTime(state.lastTimestamp)}`;

    btnPing.disabled = !state.configured;
    btnReload.disabled = !state.configured;

    const entries = Object.entries(state.services || {});
    elSvcCount.textContent = String(entries.length);

    if (entries.length === 0) {
      elSvcList.innerHTML = `<div class="notice" style="margin-top:0;">Todavía no hay servicios reportados. Pulsa "Hacer Ping ahora" cuando el puente PC esté activo.</div>`;
      return;
    }

    elSvcList.innerHTML = entries
      .map(([id, svc]) => {
        const running = Boolean(svc?.running);
        const label = svc?.name || id;
        const pidText = svc?.pid ? `PID ${svc.pid}` : "Detenido";
        return `
          <div class="service-row">
            <div>
              <strong>${escapeHtml(label)}</strong>
              <div style="font-size:0.78rem; color:var(--text-dim); font-family:var(--font-mono);">${escapeHtml(id)}</div>
            </div>
            <span class="live-badge ${running ? "live-badge--on" : "live-badge--off"}">
              <span class="live-badge-dot"></span>
              ${escapeHtml(running ? pidText : "Apagado")}
            </span>
          </div>
        `;
      })
      .join("");
  }

  btnPing.addEventListener("click", async () => {
    try {
      await context.commands.ping();
      context.toast("Ping enviado al PC...", "info");
    } catch (err) {
      context.toast(err.message || "No se pudo enviar ping.", "error");
    }
  });

  btnReload.addEventListener("click", async () => {
    try {
      await context.commands.reloadServices();
      context.toast("Solicitud de recarga de services.json enviada.", "info");
    } catch (err) {
      context.toast(err.message || "No se pudo recargar services.json.", "error");
    }
  });

  update(context.getState());
  const unsubscribe = context.subscribe(update);

  return () => {
    unsubscribe();
  };
}
