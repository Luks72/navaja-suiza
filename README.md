# Navaja Suiza

Sistema personal ultraliviano compuesto por:

1. **Puente PC en Python para Windows (`pc_bridge/`)**: corre silenciosamente en segundo plano (`pythonw.exe`, bandeja del sistema), conectado por **MQTT sobre TLS (puerto 8883)** a tu despliegue gratuito de **EMQX Cloud Serverless**, con reconexión automática, **Last Will (LWT)** automático si el PC se apaga, y ejecución estrictamente limitada a `services.json`.
2. **Interfaz web PWA estática (`docs/`)**: HTML5 + CSS3 + ES Modules sin pasos de compilación ni CDNs externos, lista para GitHub Pages (`/docs`), conectada por **MQTT sobre WebSockets seguros (WSS, puerto 8084)** y preparada para una futura micro-APK Android con **Samsung Now Bar**.

---

## Estructura del proyecto

```text
.
├── .gitignore
├── README.md
├── pc_bridge/
│   ├── bridge.py                  # Motor MQTT TLS ultraliviano + LWT + icono en bandeja
│   ├── service_manager.py         # Control seguro de procesos (lista blanca + psutil)
│   ├── services.json              # Registro editable de programas/servidores permitidos
│   ├── config.example.json        # Plantilla de configuración MQTT + token secreto
│   ├── requirements.txt           # Dependencias mínimas (paho-mqtt, certifi, psutil, pystray, pillow)
│   ├── install_windows.ps1        # Crea .venv, configura config.local.json y registra autoarranque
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
        ├── mqttClient.js          # Cliente MQTT 3.1.1 sobre WSS en JS puro + HMAC + window.NavajaNative
        ├── registry.js            # Registro central de servidores y herramientas
        └── tools/
            ├── serverLauncher.js  # Vista genérica para cualquier servidor del PC
            └── exampleTool.js     # Monitor/Ping del PC + plantilla para herramientas nuevas
```

---

## Configuración rápida con EMQX Cloud Serverless (gratis para siempre, sin tarjeta)

1. Crea una cuenta gratuita en [cloud.emqx.com](https://cloud.emqx.com/) y crea un despliegue **Serverless** (**Free**: 1 millón de minutos de sesión y 1 GB/mes gratis sin tarjeta).
2. En **Overview**, copia la dirección **Address** (ej. `abc123.ala.us-east-1.emqxsl.com`).
3. En **Access Control → Authentication**, crea un usuario y contraseña (ej. `navaja` / tu clave).
4. En tu PC (PowerShell en la raíz del proyecto), ejecuta:

```powershell
powershell -ExecutionPolicy Bypass -File .\pc_bridge\install_windows.ps1 -MqttHost "TU_ADDRESS.emqxsl.com" -MqttUsername "TU_USUARIO" -MqttPassword "TU_CLAVE"
```

5. Abre la web en tu celular (`#/settings`) e importa el JSON de `pc_bridge\config.local.json` (o ingresa los campos manualmente).

Para quitar el autoarranque más adelante:

```powershell
powershell -ExecutionPolicy Bypass -File .\pc_bridge\uninstall_autostart.ps1
```

---

## Seguridad y canales

- **Capa 1 (Transporte):** Conexión TLS cifrada con usuario/contraseña privados en tu despliegue de EMQX Cloud Serverless (MQTTS `:8883` desde el PC, WSS `:8084/mqtt` desde el navegador).
- **Capa 2 (Aplicación):**
  - **Comandos (Web → PC)**: `<topic_base>/cmd`. Cada mensaje incluye `token`, validado en tiempo constante con `hmac.compare_digest`. Nunca se ejecutan comandos arbitrarios ni `shell=True`.
  - **Estados y telemetría (PC → Web / Now Bar)**: `<topic_base>/status` (retenido + Last Will). Incluye firma `auth = HMAC-SHA256(token, "<event>:<timestamp>")` sin exponer el token en el canal de estado.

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
