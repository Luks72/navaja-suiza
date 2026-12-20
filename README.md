# Navaja Suiza

Sistema personal ultraliviano compuesto por:

1. **Puente PC en Python para Windows (`pc_bridge/`)**: corre silenciosamente en segundo plano (`pythonw.exe`, bandeja del sistema, < 25 MB RAM en reposo), escucha comandos en tiempo real vía SSE desde `ntfy.sh` y controla únicamente ejecutables permitidos en `services.json`.
2. **Interfaz web PWA estática (`docs/`)**: HTML5 + CSS3 + ES Modules sin pasos de compilación, lista para GitHub Pages (`/docs`), instalable en navegador o Samsung Edge Panel, y preparada para integrarse con una futura micro-APK Android para **Samsung Now Bar**.

---

## Estructura del proyecto

```text
.
├── .gitignore
├── README.md
├── pc_bridge/
│   ├── bridge.py                  # Motor SSE ultraliviano + icono en bandeja + firma de estado
│   ├── service_manager.py         # Control seguro de procesos (lista blanca + psutil)
│   ├── services.json              # Registro editable de programas/servidores permitidos
│   ├── config.example.json        # Plantilla de configuración
│   ├── requirements.txt           # Dependencias mínimas
│   ├── install_windows.ps1        # Crea .venv, genera config.local.json y registra autoarranque
│   └── uninstall_autostart.ps1    # Quita el autoarranque y detiene el puente
└── docs/                          # Raíz de GitHub Pages (sin build step)
    ├── index.html
    ├── manifest.json
    ├── sw.js
    ├── icons/
    ├── css/
    │   └── styles.css
    └── js/
        ├── app.js                 # Router SPA (#/, #/tool/:id, #/settings) + estado reactivo
        ├── ntfyClient.js          # Cliente publish/subscribe + HMAC + puente window.NavajaNative
        ├── registry.js            # Registro central de servidores y herramientas
        └── tools/
            ├── serverLauncher.js  # Vista genérica para cualquier servidor del PC
            └── exampleTool.js     # Monitor/Ping del PC + plantilla para herramientas nuevas
```

---

## Instalación rápida en Windows

Desde PowerShell, en la raíz del repositorio:

```powershell
powershell -ExecutionPolicy Bypass -File .\pc_bridge\install_windows.ps1
```

Este script:
1. Crea el entorno virtual `pc_bridge\.venv`.
2. Instala `requests`, `psutil`, `pystray` y `pillow`.
3. Crea `pc_bridge\config.local.json` (ignorado por Git) con un `topic_base` y un `token` criptográficamente aleatorios.
4. Registra el acceso directo silencioso en la carpeta `Startup` de Windows usando `pythonw.exe` (sin ventana de consola).
5. Arranca el puente inmediatamente en la bandeja del sistema.

Para quitar el autoarranque más adelante:

```powershell
powershell -ExecutionPolicy Bypass -File .\pc_bridge\uninstall_autostart.ps1
```

---

## Publicar la web en GitHub Pages

1. Sube este repositorio a GitHub (`.gitignore` protege `pc_bridge/config.local.json`, `.venv/` y `logs/`).
2. Ve a **Settings → Pages → Build and deployment**.
3. Selecciona **Deploy from a branch**, rama `main` y carpeta **`/docs`**.
4. Abre la URL publicada en tu celular o PC, entra en **`#/settings`** y pega el `topic_base` y `token` de `pc_bridge/config.local.json`.

---

## Seguridad y canales

- **Comandos (Web → PC)**: `<topic_base>-cmd`. Cada mensaje incluye `token`, validado en tiempo constante con `hmac.compare_digest`. Nunca se ejecutan comandos arbitrarios ni se usa `shell=True`.
- **Estados y telemetría (PC → Web / Now Bar)**: `<topic_base>-status`. Incluye firma `auth = HMAC-SHA256(token, "<event>:<timestamp>")` para verificar autenticidad en el navegador **sin exponer el token secreto** en el canal de estado.

---

## Cómo añadir un segundo servidor PC

1. Agrega una entrada en `pc_bridge/services.json` (y pulsa *Recargar services.json* en la bandeja o desde la web):

```json
"mi-servidor-musica": {
  "name": "Mi Música Local",
  "executable": "D:\\ruta\\MiMusica.exe",
  "process_name": "MiMusica.exe",
  "url_hint": "http://192.168.1.50:8090"
}
```

2. Agrega el objeto en `TOOLS` dentro de `docs/js/registry.js`:

```js
{ id: "mi-servidor-musica", name: "Mi Música Local", description: "Streaming de audio local.", category: "servers", icon: "🎵", renderer: "serverLauncher", serviceId: "mi-servidor-musica" }
```

---

## Integración futura con Samsung Now Bar (micro-APK)

- Todos los mensajes de `<topic_base>-status` incluyen el bloque `now_bar` estándar (`active`, `id`, `mode`, `title`, `subtitle`, `progress`, `max`, `accent`).
- En el frontend web, cuando exista un puente nativo inyectado en el WebView (`window.NavajaNative?.updateNowBar(payload)`), la app enviará automáticamente o bajo demanda el estado en vivo hacia la burbuja de Samsung Now Bar.
