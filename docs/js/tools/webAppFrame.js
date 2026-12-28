/**
 * Visor genérico reutilizable para apps web estáticas locales montadas en
 * pc_bridge/services.json ("static_apps", ej. /apps/caratulas-ps2/) o URLs externas.
 */

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function resolveAppUrl(tool, context) {
  const localPath = String(tool.localAppPath || "").trim();
  const fallbackUrl = String(tool.fallbackUrl || "").trim();
  const activeBase = context.client?.activeBaseUrl || "";

  // Si estamos en el puente local (o tenemos server_url configurada), cargamos directo del PC
  if (localPath) {
    if (typeof window !== "undefined" && !window.location.hostname.endsWith(".github.io")) {
      return localPath;
    }
    if (activeBase) {
      return `${activeBase.replace(/\/+$/, "")}${localPath}`;
    }
  }
  return fallbackUrl || localPath || "#";
}

export function render(container, context) {
  const { tool } = context;
  const appUrl = resolveAppUrl(tool, context);
  const fallbackUrl = String(tool.fallbackUrl || "").trim();

  container.innerHTML = `
    <div class="webapp-toolbar">
      <a href="${escapeHtml(appUrl)}" target="_blank" rel="noopener noreferrer" class="btn btn--sm btn--primary" style="flex:1;">
        Abrir en pantalla completa ↗
      </a>
      <button id="wa-btn-reload" type="button" class="btn btn--sm">
        ↻ Recargar
      </button>
      ${
        fallbackUrl && fallbackUrl !== appUrl
          ? `<a href="${escapeHtml(fallbackUrl)}" target="_blank" rel="noopener noreferrer" class="btn btn--sm">GitHub ↗</a>`
          : ""
      }
    </div>

    <div class="webapp-frame-wrap">
      <iframe
        id="wa-iframe"
        src="${escapeHtml(appUrl)}"
        title="${escapeHtml(tool.name || "Aplicación web")}"
        class="webapp-iframe"
        loading="eager"
      ></iframe>
    </div>
  `;

  const iframe = container.querySelector("#wa-iframe");
  const reloadBtn = container.querySelector("#wa-btn-reload");

  reloadBtn.addEventListener("click", () => {
    try {
      iframe.contentWindow?.location.reload();
    } catch {
      iframe.src = appUrl;
    }
  });

  return null;
}
