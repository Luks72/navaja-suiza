# Navaja Suiza

Sistema personal **100% local, sin cuentas ni servicios externos**, compuesto por:

1. **Puente local ultraliviano en Python para Windows (`pc_bridge/`)**: corre silenciosamente en segundo plano (`pythonw.exe`, bandeja del sistema), levanta un micro-servidor **HTTP + SSE** en tu red local (`puerto 8765`), sirve directamente la interfaz web de `docs/`, y controla únicamente ejecutables permitidos en `services.json`.
2. **Interfaz web modular (`docs/`)**: HTML5 + CSS3 + ES Modules sin pasos de compilación ni CDNs externos, lista para abrirse en tu Wi-Fi local, preparada para agregar acceso desde otro Wi-Fi/4G más adelante (con **Tailscale** o **WireGuard** sin cambiar código) y lista para integrarse con una futura micro-APK Android para **Samsung Now Bar**.

---

## Estructura del proyecto

```text
.
├── .gitignore
├── README.md
├── pc_bridge/
│   ├── bridge.py                  # Micro-servidor HTTP + SSE local + bandeja de Windows
│   ├── service_manager.py         # Control seguro de procesos (lista blanca + psutil)
│   ├── services.json              # Registro editable de programas/servidores permitidos
│   ├── config.example.json        # Plantilla de configuración local (puerto + token secreto)
│   ├── requirements.txt           # Dependencias mínimas (psutil, pystray, pillow)
│   ├── install_windows.ps1        # Crea .venv, genera config.local.json, Firewall y autoarranque
│   └── uninstall_autostart.ps1    # Quita el autoarranque y detiene el puente
└── docs/                          # Interfaz web estática (servida por el puente local)
    ├── index.html
    ├── manifest.json
    ├── sw.js
    ├── icons/
    ├── css/
    │   └── styles.css
    └── js/
        ├── app.js                 # Router SPA (#/, #/tool/:id, #/settings) + estado reactivo
        ├── localClient.js         # Cliente HTTP + SSE local/remoto con failover + window.NavajaNative
        ├── registry.js            # Registro central de servidores y herramientas
        └── tools/
            ├── serverLauncher.js  # Vista genérica para cualquier servidor del PC
            └── exampleTool.js     # Monitor/Ping del PC + plantilla para herramientas nuevas
```

---

## Instalación rápida en Windows (100% local, cero cuentas)

1. Abre PowerShell en la raíz del proyecto (idealmente como Administrador la primera vez para crear la regla de Firewall en red Privada):

```powershell
powershell -ExecutionPolicy Bypass -File .\pc_bridge\install_windows.ps1
```

2. El instalador te mostrará:
   - Tu URL local (ej. `http://192.168.1.6:8765`).
   - Tu `token` secreto (guardado únicamente en `pc_bridge/config.local.json`).
3. En tu celular (conectado al mismo Wi-Fi), abre esa URL, entra a **⚙ Ajustes (`#/settings`)**, pega el **`token`** y pulsa **Guardar y conectar**.

Para quitar el autoarranque más adelante:

```powershell
powershell -ExecutionPolicy Bypass -File .\pc_bridge\uninstall_autostart.ps1
```

---

## Cómo agregar acceso desde otro Wi-Fi o 4G/5G más adelante (sin cambiar código)

Cuando quieras controlar el PC fuera de casa, el puente sigue siendo exactamente el mismo servidor local. Solo agregas una VPN privada entre tu PC y tu celular:

- **Opción 1: WireGuard en tu router** (cero cuentas externas) → te conectas por VPN desde el celular y entras a la misma IP local `http://192.168.1.6:8765`.
- **Opción 2: Tailscale** (sin abrir puertos en el router):
  - Instalas Tailscale en tu PC y en tu celular.
  - Puedes entrar por `http://<ip-tailscale>:8765`, o ejecutar `tailscale serve --bg 8765` para obtener una URL **HTTPS automática** (`https://<tu-pc>.<tu-tailnet>.ts.net`) que permite instalar la web como PWA y en el Panel Edge.
  - En **`#/settings`**, puedes guardar esa URL en el campo opcional **URL remota alternativa (`remote_url`)** para que la app cambie automáticamente entre tu Wi-Fi local y la conexión remota.

---

## Seguridad

- Todas las rutas `/api/status`, `/api/events` (SSE) y `/api/command` validan `token` en tiempo constante (`hmac.compare_digest`).
- El puente **nunca** usa `shell=True` ni ejecuta strings recibidos por red; solo controla IDs definidos en `pc_bridge/services.json`.
- `.gitignore` garantiza que `pc_bridge/config.local.json`, `pc_bridge/.venv/` y `pc_bridge/logs/` nunca se suban a GitHub.

---

## Cómo añadir un segundo servidor PC

1. Agrega una entrada en `pc_bridge/services.json` (y pulsa *Recargar services.json* en la bandeja o desde la web):

```json
"mi-servidor-musica": {
  "name": "Mi Música Local",
  "executable": "D:\\ruta\\MiMusica.exe",
  "process_name": "MiMusica.exe",
  "url_hint": "http://{host}:8090"
}
```
*(Tip: usar `{host}` en `url_hint` reemplaza automáticamente por la IP local en tu casa o tu host VPN cuando estés fuera).*

2. Agrega el objeto en `TOOLS` dentro de `docs/js/registry.js`:

```js
{ id: "mi-servidor-musica", name: "Mi Música Local", description: "Streaming de audio local.", category: "servers", icon: "🎵", renderer: "serverLauncher", serviceId: "mi-servidor-musica" }
```
