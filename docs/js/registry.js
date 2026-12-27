/**
 * Registro central de herramientas y servidores de Navaja Suiza.
 *
 * EXTENSIBILIDAD:
 * 1) Para añadir un nuevo servidor PC:
 *    - Decláralo en pc_bridge/services.json
 *    - Añade un objeto en TOOLS abajo con renderer: "serverLauncher" y serviceId: "<tu-id>"
 *
 * 2) Para añadir una herramienta web personalizada:
 *    - Crea docs/js/tools/miHerramienta.js exportando render(container, context)
 *    - Añade un objeto en TOOLS con renderer: "./tools/miHerramienta.js" (o regístrala en RENDERERS)
 */

export const CATEGORIES = [
  { id: "servers", label: "Servidores PC", icon: "🖥️" },
  { id: "tools", label: "Herramientas", icon: "🧰" },
];

export const RENDERERS = {
  serverLauncher: () => import("./tools/serverLauncher.js"),
  imgburnViewer: () => import("./tools/imgburnViewer.js"),
  exampleTool: () => import("./tools/exampleTool.js"),
};

export const TOOLS = [
  {
    id: "mi-cine-local",
    name: "Mi Cine Local",
    description: "Inicia o detiene tu servidor local de películas en el PC.",
    category: "servers",
    icon: "🎬",
    accent: "#22c55e",
    renderer: "serverLauncher",
    serviceId: "mi-cine-local",
    urlHint: "",
  },
  {
    id: "imgburn-viewer",
    name: "ImgBurn Viewer",
    description: "Monitorea grabación de discos en vivo (con modo simulación --mock).",
    category: "servers",
    icon: "💿",
    accent: "#38bdf8",
    renderer: "imgburnViewer",
    serviceId: "imgburn-viewer",
    mockServiceId: "imgburn-viewer-mock",
    serviceIds: ["imgburn-viewer", "imgburn-viewer-mock"],
    urlHint: "http://{host}:8080",
  },
  {
    id: "pc-monitor",
    name: "Monitor y Ping PC",
    description: "Telemetría en vivo (CPU, RAM, latencia) y recarga de servicios.",
    category: "tools",
    icon: "📡",
    accent: "#38bdf8",
    renderer: "exampleTool",
  },
];

export function getToolById(toolId) {
  return TOOLS.find((tool) => tool.id === toolId) || null;
}

export async function loadToolModule(tool) {
  if (!tool) {
    throw new Error("Herramienta no encontrada.");
  }

  if (typeof tool.renderer === "function") {
    return tool.renderer();
  }

  if (typeof tool.renderer === "string") {
    if (RENDERERS[tool.renderer]) {
      return RENDERERS[tool.renderer]();
    }
    return import(tool.renderer);
  }

  throw new Error(`Renderer inválido para la herramienta '${tool.id}'.`);
}
