/**
 * Portapapeles bidireccional PC <-> Celular + LAN Drop (envío/descarga por Wi-Fi local).
 *
 * - Funciona sobre HTTP local (incluye fallback seguro de copiado para navegadores móviles).
 * - Sube archivos grandes por streaming con barra de progreso y velocidad en MB/s.
 * - Permite descargar en el celular cualquier archivo colocado en Descargas\NavajaSuizaDrop.
 */

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatTime(unixSec) {
  if (!unixSec) return "--:--";
  const d = new Date(unixSec * 1000);
  const today = new Date();
  const sameDay =
    d.getFullYear() === today.getFullYear() &&
    d.getMonth() === today.getMonth() &&
    d.getDate() === today.getDate();
  if (sameDay) {
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }
  return d.toLocaleDateString([], { day: "2-digit", month: "2-digit" }) +
    " " +
    d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function extractSingleHttpUrl(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.href;
    }
  } catch {
    return null;
  }
  return null;
}

async function copyTextToDeviceClipboard(text) {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Continúa al fallback compatible con HTTP LAN
    }
  }

  const helper = document.createElement("textarea");
  helper.value = text;
  helper.setAttribute("readonly", "");
  helper.style.position = "fixed";
  helper.style.top = "-9999px";
  helper.style.opacity = "0";
  document.body.appendChild(helper);
  helper.focus();
  helper.select();
  helper.setSelectionRange(0, text.length);

  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  } finally {
    helper.remove();
  }
  return ok;
}

export function render(container, context) {
  container.innerHTML = `
    <section class="panel" aria-label="Portapapeles bidireccional">
      <h2 class="panel-title">
        <span>Portapapeles PC ↔ Celular</span>
        <span id="cd-clip-len" class="mono-tag">0 chars</span>
      </h2>

      <div class="field">
        <textarea
          id="cd-clip-text"
          class="textarea"
          style="min-height: 126px;"
          placeholder="Pulsa 'Traer del PC' para ver lo que copiaste en Windows, o escribe/pega algo aquí para enviarlo al PC..."
        ></textarea>
      </div>

      <div id="cd-url-bar" style="display:none; margin-bottom: 12px;">
        <a id="cd-url-open" href="#" target="_blank" rel="noopener noreferrer" class="btn btn--primary btn--sm btn--full">
          Abrir enlace detectado ↗
        </a>
      </div>

      <div class="btn-grid" style="margin-top: 0;">
        <button id="cd-btn-pull" type="button" class="btn btn--primary">
          ⬇ Traer del PC
        </button>
        <button id="cd-btn-push" type="button" class="btn btn--start">
          ⬆ Enviar al PC
        </button>
      </div>

      <div class="actions-inline" style="margin-top: 10px;">
        <button id="cd-btn-copy-local" type="button" class="btn btn--sm" style="flex:1;">
          📋 Copiar al celular
        </button>
        <button id="cd-btn-clear-box" type="button" class="btn btn--sm">
          Limpiar
        </button>
      </div>

      <div id="cd-history-wrap" style="display:none; margin-top: 14px;">
        <div class="field-label" style="margin-bottom: 8px;">Recientes en esta sesión</div>
        <div id="cd-history-list" class="history-list"></div>
      </div>
    </section>

    <section class="panel" aria-label="LAN Drop - Transferencia de archivos">
      <h2 class="panel-title">
        <span>LAN Drop (Archivos Wi-Fi)</span>
        <button id="cd-btn-refresh-files" type="button" class="btn btn--sm">↻ Actualizar</button>
      </h2>

      <label id="cd-dropzone" class="dropzone" for="cd-file-input">
        <span class="dropzone-icon" aria-hidden="true">📤</span>
        <strong class="dropzone-title">Toca para enviar archivos al PC</strong>
        <span class="dropzone-sub">Fotos, videos, PDFs, APKs o ISOs (sin límite de WhatsApp)</span>
        <input id="cd-file-input" type="file" multiple style="display:none;" />
      </label>

      <div id="cd-upload-box" style="display:none; margin-top: 12px;">
        <div class="meter-header">
          <span id="cd-upload-name" style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">Subiendo...</span>
          <strong id="cd-upload-meta" class="mono-tag">0%</strong>
        </div>
        <div class="meter-track" style="height: 10px;">
          <div id="cd-upload-bar" class="meter-fill" style="width: 0%;"></div>
        </div>
      </div>

      <div class="divider"></div>

      <div class="field-label" style="display:flex; justify-content:space-between; align-items:center;">
        <span>Archivos en el PC</span>
        <span id="cd-files-count" class="mono-tag">0</span>
      </div>
      <div id="cd-drop-dir" class="field-hint" style="margin-top:0; margin-bottom:10px;">
        Carpeta compartida: <code>Descargas\NavajaSuizaDrop</code>
      </div>

      <div id="cd-files-list" class="service-list"></div>
    </section>
  `;

  const clipText = container.querySelector("#cd-clip-text");
  const clipLen = container.querySelector("#cd-clip-len");
  const urlBar = container.querySelector("#cd-url-bar");
  const urlOpen = container.querySelector("#cd-url-open");
  const btnPull = container.querySelector("#cd-btn-pull");
  const btnPush = container.querySelector("#cd-btn-push");
  const btnCopyLocal = container.querySelector("#cd-btn-copy-local");
  const btnClearBox = container.querySelector("#cd-btn-clear-box");
  const historyWrap = container.querySelector("#cd-history-wrap");
  const historyList = container.querySelector("#cd-history-list");

  const dropzone = container.querySelector("#cd-dropzone");
  const fileInput = container.querySelector("#cd-file-input");
  const uploadBox = container.querySelector("#cd-upload-box");
  const uploadName = container.querySelector("#cd-upload-name");
  const uploadMeta = container.querySelector("#cd-upload-meta");
  const uploadBar = container.querySelector("#cd-upload-bar");
  const btnRefreshFiles = container.querySelector("#cd-btn-refresh-files");
  const filesCount = container.querySelector("#cd-files-count");
  const dropDirEl = container.querySelector("#cd-drop-dir");
  const filesList = container.querySelector("#cd-files-list");

  let unmounted = false;
  let isUploading = false;
  let historyItems = [];

  function refreshTextMeta() {
    const val = clipText.value || "";
    clipLen.textContent = `${val.length} chars`;
    const url = extractSingleHttpUrl(val);
    if (url) {
      urlOpen.href = url;
      urlOpen.textContent = `Abrir ${url.replace(/^https?:\/\//, "").slice(0, 42)} ↗`;
      urlBar.style.display = "block";
    } else {
      urlBar.style.display = "none";
    }
  }

  function renderHistory(items) {
    historyItems = Array.isArray(items) ? items : [];
    if (historyItems.length === 0) {
      historyWrap.style.display = "none";
      return;
    }
    historyWrap.style.display = "block";
    historyList.innerHTML = historyItems
      .map((item, idx) => {
        const snippet = String(item.text || "").replace(/\s+/g, " ").trim().slice(0, 88);
        const tag = item.source === "mobile" ? "Celu" : "PC";
        return `
          <button type="button" class="history-chip" data-idx="${idx}">
            <span class="mono-tag">${tag}</span>
            <span class="history-chip-text">${escapeHtml(snippet)}</span>
          </button>
        `;
      })
      .join("");
  }

  function renderFiles(files, dropDir) {
    if (dropDir) {
      dropDirEl.innerHTML = `Carpeta en PC: <code>${escapeHtml(dropDir)}</code>`;
    }
    const list = Array.isArray(files) ? files : [];
    filesCount.textContent = String(list.length);

    if (list.length === 0) {
      filesList.innerHTML = `<div class="notice" style="margin-top:0;">Carpeta vacía. Sube archivos desde arriba o suelta archivos en tu PC dentro de <code>NavajaSuizaDrop</code> para descargarlos en el celular.</div>`;
      return;
    }

    filesList.innerHTML = list
      .map((file) => {
        const downloadUrl = context.client.getDropDownloadUrl(file.name);
        return `
          <div class="file-row">
            <div class="file-row-info">
              <div class="file-row-name" title="${escapeHtml(file.name)}">${escapeHtml(file.name)}</div>
              <div class="file-row-meta">${formatBytes(file.size)} · ${formatTime(file.modified)}</div>
            </div>
            <div class="file-row-actions">
              <a href="${escapeHtml(downloadUrl)}" class="btn btn--sm btn--primary" download="${escapeHtml(file.name)}">
                ⬇
              </a>
              <button type="button" class="btn btn--sm btn--stop" data-delete-file="${escapeHtml(file.name)}" aria-label="Eliminar archivo">
                ✕
              </button>
            </div>
          </div>
        `;
      })
      .join("");
  }

  async function pullClipboard({ silent = false } = {}) {
    try {
      const data = await context.client.getClipboard();
      if (unmounted) return;
      clipText.value = data.text || "";
      refreshTextMeta();
      renderHistory(data.history);
      if (!silent) {
        context.toast(
          data.text ? "Portapapeles traído desde tu PC." : "El portapapeles del PC está vacío.",
          "success"
        );
      }
    } catch (err) {
      if (!silent) {
        context.toast(err.message || "No se pudo leer el portapapeles del PC.", "error");
      }
    }
  }

  async function refreshDropFiles({ silent = false } = {}) {
    try {
      const data = await context.client.listDropFiles();
      if (unmounted) return;
      renderFiles(data.files, data.drop_dir);
      if (!silent) {
        context.toast("Lista de archivos actualizada.", "info");
      }
    } catch (err) {
      if (!silent) {
        context.toast(err.message || "No se pudo listar la carpeta LAN Drop.", "error");
      }
    }
  }

  async function uploadFiles(fileListObj) {
    const files = Array.from(fileListObj || []);
    if (files.length === 0 || isUploading) return;

    isUploading = true;
    uploadBox.style.display = "block";

    try {
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        const prefix = files.length > 1 ? `[${i + 1}/${files.length}] ` : "";
        uploadName.textContent = `${prefix}${file.name}`;
        uploadMeta.textContent = "0%";
        uploadBar.style.width = "0%";

        const res = await context.client.uploadDropFile(file, (p) => {
          if (unmounted) return;
          const speedMb = (p.bytesPerSec / (1024 * 1024)).toFixed(1);
          uploadBar.style.width = `${p.percent}%`;
          uploadMeta.textContent = `${p.percent}% · ${speedMb} MB/s`;
        });

        if (unmounted) return;
        uploadBar.style.width = "100%";
        if (res.files) {
          renderFiles(res.files);
        }
        context.toast(res.message || `Enviado: ${file.name}`, "success");
      }
    } catch (err) {
      context.toast(err.message || "Falló la subida del archivo.", "error");
    } finally {
      isUploading = false;
      fileInput.value = "";
      window.setTimeout(() => {
        if (!unmounted && !isUploading) {
          uploadBox.style.display = "none";
        }
      }, 1500);
    }
  }

  clipText.addEventListener("input", refreshTextMeta);

  btnPull.addEventListener("click", () => pullClipboard({ silent: false }));

  btnPush.addEventListener("click", async () => {
    const text = clipText.value;
    if (!text) {
      context.toast("Escribe o pega un texto primero.", "warning");
      return;
    }
    btnPush.disabled = true;
    try {
      const res = await context.client.setClipboard(text);
      if (unmounted) return;
      renderHistory(res.history);
      context.toast("Enviado al portapapeles de tu PC (ya puedes hacer Ctrl+V).", "success");
    } catch (err) {
      context.toast(err.message || "Error al enviar al portapapeles del PC.", "error");
    } finally {
      btnPush.disabled = false;
    }
  });

  btnCopyLocal.addEventListener("click", async () => {
    const text = clipText.value;
    if (!text) {
      context.toast("No hay texto para copiar.", "warning");
      return;
    }
    const ok = await copyTextToDeviceClipboard(text);
    context.toast(
      ok
        ? "Copiado al portapapeles de tu celular."
        : "Selecciona el texto manualmente para copiarlo.",
      ok ? "success" : "warning"
    );
  });

  btnClearBox.addEventListener("click", () => {
    clipText.value = "";
    refreshTextMeta();
  });

  historyList.addEventListener("click", async (event) => {
    const btn = event.target.closest("[data-idx]");
    if (!btn) return;
    const item = historyItems[Number(btn.dataset.idx)];
    if (!item) return;
    clipText.value = item.text || "";
    refreshTextMeta();
    const copied = await copyTextToDeviceClipboard(clipText.value);
    context.toast(
      copied ? "Cargado y copiado al celular." : "Cargado en el cuadro de texto.",
      "info"
    );
  });

  fileInput.addEventListener("change", () => {
    uploadFiles(fileInput.files);
  });

  dropzone.addEventListener("dragover", (event) => {
    event.preventDefault();
    dropzone.classList.add("dropzone--active");
  });

  dropzone.addEventListener("dragleave", () => {
    dropzone.classList.remove("dropzone--active");
  });

  dropzone.addEventListener("drop", (event) => {
    event.preventDefault();
    dropzone.classList.remove("dropzone--active");
    if (event.dataTransfer?.files?.length) {
      uploadFiles(event.dataTransfer.files);
    }
  });

  btnRefreshFiles.addEventListener("click", () => refreshDropFiles({ silent: false }));

  filesList.addEventListener("click", async (event) => {
    const delBtn = event.target.closest("[data-delete-file]");
    if (!delBtn) return;
    const filename = delBtn.dataset.deleteFile;
    if (!filename) return;
    delBtn.disabled = true;
    try {
      const res = await context.client.deleteDropFile(filename);
      if (unmounted) return;
      renderFiles(res.files);
      context.toast(`Eliminado: ${filename}`, "info");
    } catch (err) {
      delBtn.disabled = false;
      context.toast(err.message || "No se pudo eliminar el archivo.", "error");
    }
  });

  const unsubEvents = context.onEvent((eventName, payload) => {
    if (eventName === "drop" && payload?.files) {
      renderFiles(payload.files);
    } else if (eventName === "clipboard") {
      pullClipboard({ silent: true });
    }
  });

  const state = context.getState();
  if (state.configured) {
    pullClipboard({ silent: true });
    refreshDropFiles({ silent: true });
  } else {
    renderFiles([]);
  }

  return () => {
    unmounted = true;
    unsubEvents();
  };
}
