"""Navaja Suiza — Puente ultraliviano de Windows hacia MQTT TLS (HiveMQ Cloud).

Escucha comandos en tiempo real en <topic_base>/cmd, valida el token secreto
en tiempo constante y ejecuta únicamente servicios permitidos en services.json.
Publica estado retenido, métricas del PC, Last Will (LWT) y bloque now_bar
en <topic_base>/status.
"""

from __future__ import annotations

import argparse
import ctypes
import gc
import hashlib
import hmac
import json
import logging
import logging.handlers
import os
import re
import signal
import ssl
import sys
import threading
import time
import uuid
from pathlib import Path
from typing import Any

import certifi
import paho.mqtt.client as mqtt
import psutil

from service_manager import ServiceManager

BASE_DIR = Path(__file__).resolve().parent
CONFIG_PATH = BASE_DIR / "config.local.json"
SERVICES_PATH = BASE_DIR / "services.json"
LOGS_DIR = BASE_DIR / "logs"
LOG_FILE = LOGS_DIR / "bridge.log"
MUTEX_NAME = "Global\\NavajaSuizaPCBridgeMutex"

ALLOWED_ACTIONS = frozenset(
    {"ping", "status_all", "start_service", "stop_service", "reload_services"}
)


def setup_logging() -> logging.Logger:
    """Configura log rotativo (máx. 1 MB, 3 respaldos) seguro para pythonw.exe."""
    LOGS_DIR.mkdir(parents=True, exist_ok=True)
    root_logger = logging.getLogger("navaja_suiza")
    root_logger.setLevel(logging.INFO)
    root_logger.handlers.clear()

    formatter = logging.Formatter(
        fmt="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
        datefmt="%Y-%m-%d %H:%M:%S",
    )

    file_handler = logging.handlers.RotatingFileHandler(
        LOG_FILE,
        maxBytes=1_048_576,
        backupCount=3,
        encoding="utf-8",
    )
    file_handler.setFormatter(formatter)
    root_logger.addHandler(file_handler)

    # Bajo pythonw.exe, sys.stderr es None; solo adjuntamos consola cuando existe.
    if sys.stderr is not None:
        stream_handler = logging.StreamHandler(sys.stderr)
        stream_handler.setFormatter(formatter)
        root_logger.addHandler(stream_handler)

    return root_logger


def acquire_single_instance_mutex() -> Any:
    """Evita instancias duplicadas del puente en Windows usando un Mutex con nombre."""
    if os.name != "nt":
        return None
    kernel32 = ctypes.windll.kernel32
    handle = kernel32.CreateMutexW(None, False, MUTEX_NAME)
    if not handle:
        return None
    error_already_exists = 183
    if kernel32.GetLastError() == error_already_exists:
        kernel32.CloseHandle(handle)
        return False
    return handle


def release_single_instance_mutex(handle: Any) -> None:
    if os.name == "nt" and handle:
        ctypes.windll.kernel32.CloseHandle(handle)


def trim_idle_memory() -> None:
    """Libera páginas inactivas en Windows tras la carga inicial (ej. Pillow/pystray)."""
    gc.collect()
    if os.name == "nt":
        try:
            ctypes.windll.kernel32.SetProcessWorkingSetSize(
                ctypes.c_void_p(-1),
                ctypes.c_size_t(-1),
                ctypes.c_size_t(-1),
            )
        except Exception:
            pass


def normalize_mqtt_host(raw_host: str) -> str:
    """Limpia esquemas, puertos o rutas si el usuario pegó una URL completa."""
    host = str(raw_host or "").strip()
    host = re.sub(r"^[a-zA-Z][a-zA-Z0-9+.-]*://", "", host)
    host = host.split("/", 1)[0]
    host = host.split(":", 1)[0]
    return host.strip()


def load_config(config_path: Path) -> dict[str, Any]:
    """Carga y valida config.local.json para MQTT sobre TLS."""
    if not config_path.is_file():
        raise FileNotFoundError(
            f"No existe {config_path}. Ejecuta install_windows.ps1 o copia config.example.json."
        )

    data = json.loads(config_path.read_text(encoding="utf-8-sig"))
    if not isinstance(data, dict):
        raise ValueError("config.local.json debe contener un objeto JSON.")

    mqtt_host = normalize_mqtt_host(str(data.get("mqtt_host", "")))
    mqtt_username = str(data.get("mqtt_username", "")).strip()
    mqtt_password = str(data.get("mqtt_password", "")).strip()
    topic_base = str(data.get("topic_base", "")).strip().strip("/")
    token = str(data.get("token", "")).strip()

    if not mqtt_host or mqtt_host.startswith("tu-cluster"):
        raise ValueError(
            "Debes configurar 'mqtt_host' con el Cluster URL de tu HiveMQ Cloud en config.local.json."
        )
    if not mqtt_username or mqtt_username.startswith("tu-usuario"):
        raise ValueError(
            "Debes configurar 'mqtt_username' en config.local.json."
        )
    if not mqtt_password or mqtt_password.startswith("tu-password"):
        raise ValueError(
            "Debes configurar 'mqtt_password' en config.local.json."
        )
    if not topic_base or not token:
        raise ValueError("config.local.json debe definir 'topic_base' y 'token' no vacíos.")

    return {
        "mqtt_host": mqtt_host,
        "mqtt_port": int(data.get("mqtt_port", 8883)),
        "mqtt_ws_port": int(data.get("mqtt_ws_port", 8084)),
        "mqtt_ca_file": str(data.get("mqtt_ca_file", "")).strip(),
        "mqtt_username": mqtt_username,
        "mqtt_password": mqtt_password,
        "topic_base": topic_base,
        "token": token,
        "enable_tray": bool(data.get("enable_tray", True)),
        "keepalive_seconds": max(20, min(120, int(data.get("keepalive_seconds", 45)))),
    }


def compute_status_auth(token: str, event: str, timestamp: int) -> str:
    """Firma HMAC-SHA256 para autenticar mensajes de estado sin exponer el token."""
    message = f"{event}:{timestamp}".encode("utf-8")
    return hmac.new(token.encode("utf-8"), message, hashlib.sha256).hexdigest()


class NavajaBridge:
    """Motor principal MQTT TLS + despacho seguro de comandos + telemetría."""

    def __init__(self, config: dict[str, Any], logger: logging.Logger) -> None:
        self.config = config
        self.logger = logger
        self.service_manager = ServiceManager(SERVICES_PATH)

        self.mqtt_host: str = config["mqtt_host"]
        self.mqtt_port: int = config["mqtt_port"]
        self.mqtt_username: str = config["mqtt_username"]
        self.mqtt_password: str = config["mqtt_password"]
        self.topic_base: str = config["topic_base"]
        self.token: str = config["token"]
        self.keepalive: int = config["keepalive_seconds"]

        self.cmd_topic = f"{self.topic_base}/cmd"
        self.status_topic = f"{self.topic_base}/status"

        self.stop_event = threading.Event()
        self._cmd_lock = threading.Lock()
        self._connection_state = "Iniciando..."
        self._tray_icon: Any = None
        self._mqtt_client: mqtt.Client | None = None

        # Inicializa el muestreo no bloqueante de CPU
        psutil.cpu_percent(interval=None)

    @property
    def connection_state(self) -> str:
        return self._connection_state

    def _set_connection_state(self, state: str) -> None:
        self._connection_state = state
        icon = self._tray_icon
        if icon is not None:
            try:
                icon.title = f"Navaja Suiza - {state}"
                icon.update_menu()
            except Exception:
                pass

    def _get_system_metrics(self) -> dict[str, int]:
        """Lectura rápida y liviana de CPU y RAM sin bloquear el hilo."""
        cpu = round(psutil.cpu_percent(interval=None))
        ram = round(psutil.virtual_memory().percent)
        return {
            "cpu_percent": max(0, min(100, int(cpu))),
            "ram_percent": max(0, min(100, int(ram))),
        }

    def build_status_payload(
        self,
        *,
        event: str = "service_status",
        pc_online: bool = True,
        focus_service_id: str | None = None,
        action: str | None = None,
        request_id: str | None = None,
        message: str | None = None,
        ok: bool = True,
    ) -> dict[str, Any]:
        """Construye el paquete JSON estándar + bloque now_bar + firma HMAC."""
        timestamp = int(time.time())
        statuses = self.service_manager.get_all_statuses() if pc_online else {}
        metrics = (
            self._get_system_metrics()
            if pc_online
            else {"cpu_percent": 0, "ram_percent": 0}
        )
        now_bar = self.service_manager.build_now_bar_payload(
            statuses,
            focus_service_id=focus_service_id,
            pc_online=pc_online,
        )

        payload: dict[str, Any] = {
            "event": event,
            "timestamp": timestamp,
            "pc_online": pc_online,
            "metrics": metrics,
            "services": statuses,
            "now_bar": now_bar,
            "auth": compute_status_auth(self.token, event, timestamp),
        }
        if action:
            payload["action"] = action
        if request_id:
            payload["request_id"] = request_id
        if focus_service_id:
            payload["target_service"] = focus_service_id
        if message:
            payload["message"] = message
        if not ok:
            payload["ok"] = False

        return payload

    def publish_status(
        self,
        *,
        event: str = "service_status",
        pc_online: bool = True,
        focus_service_id: str | None = None,
        action: str | None = None,
        request_id: str | None = None,
        message: str | None = None,
        ok: bool = True,
        wait_for_publish: bool = False,
    ) -> bool:
        """Publica el estado retenido (retain=True, QoS 1) en <topic_base>/status."""
        client = self._mqtt_client
        if client is None:
            return False

        payload = self.build_status_payload(
            event=event,
            pc_online=pc_online,
            focus_service_id=focus_service_id,
            action=action,
            request_id=request_id,
            message=message,
            ok=ok,
        )
        body = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))

        try:
            info = client.publish(self.status_topic, payload=body, qos=1, retain=True)
            if wait_for_publish:
                info.wait_for_publish(timeout=3.0)
            return info.rc == mqtt.MQTT_ERR_SUCCESS
        except Exception as exc:
            self.logger.warning("No se pudo publicar estado en MQTT: %s", exc)
            return False

    def _is_valid_token(self, received_token: Any) -> bool:
        if not isinstance(received_token, str) or not received_token:
            return False
        return hmac.compare_digest(received_token, self.token)

    def handle_command_payload(self, raw_message: str) -> None:
        """Valida estrictamente el payload JSON y ejecuta solo acciones permitidas."""
        try:
            payload = json.loads(raw_message)
        except json.JSONDecodeError:
            self.logger.warning("Mensaje ignorado: payload no es JSON válido.")
            return

        if not isinstance(payload, dict):
            self.logger.warning("Mensaje ignorado: payload no es un objeto JSON.")
            return

        if not self._is_valid_token(payload.get("token")):
            self.logger.warning("Mensaje rechazado: token ausente o inválido.")
            return

        action = payload.get("action")
        if not isinstance(action, str) or action not in ALLOWED_ACTIONS:
            self.logger.warning("Acción desconocida o no permitida: %r", action)
            return

        request_id = payload.get("request_id")
        if not isinstance(request_id, str):
            request_id = None

        with self._cmd_lock:
            self.logger.info("Comando autenticado recibido: action=%s", action)

            if action in ("ping", "status_all"):
                self.publish_status(
                    event="service_status",
                    action=action,
                    request_id=request_id,
                    message="Estado del PC actualizado.",
                )
                return

            if action == "reload_services":
                ok, msg = self.service_manager.reload()
                self.publish_status(
                    event="service_status",
                    action=action,
                    request_id=request_id,
                    message=msg,
                    ok=ok,
                )
                return

            service_id = payload.get("service_id")
            if not isinstance(service_id, str) or not service_id.strip():
                self.logger.warning("Acción '%s' ignorada: falta 'service_id'.", action)
                return
            service_id = service_id.strip()

            if action == "start_service":
                result = self.service_manager.start_service(service_id)
                self.publish_status(
                    event="service_status",
                    focus_service_id=service_id,
                    action=action,
                    request_id=request_id,
                    message=result.get("message"),
                    ok=bool(result.get("ok", False)),
                )
                return

            if action == "stop_service":
                result = self.service_manager.stop_service(service_id)
                self.publish_status(
                    event="service_status",
                    focus_service_id=service_id,
                    action=action,
                    request_id=request_id,
                    message=result.get("message"),
                    ok=bool(result.get("ok", False)),
                )

    def _create_mqtt_client(self) -> mqtt.Client:
        """Crea y configura el cliente paho-mqtt sobre TLS con Last Will."""
        client_id = f"navaja-pc-{uuid.uuid4().hex[:10]}"
        client = mqtt.Client(
            callback_api_version=mqtt.CallbackAPIVersion.VERSION2,
            client_id=client_id,
            protocol=mqtt.MQTTv311,
            clean_session=True,
        )

        client.username_pw_set(self.mqtt_username, self.mqtt_password)

        ca_file = self.config.get("mqtt_ca_file") or certifi.where()
        ssl_ctx = ssl.create_default_context(cafile=ca_file)
        client.tls_set_context(ssl_ctx)
        client.reconnect_delay_set(min_delay=2, max_delay=60)

        # Last Will and Testament (LWT): si el PC se apaga o pierde red abruptamente,
        # HiveMQ publica automáticamente pc_online=false en <topic_base>/status.
        lwt_payload = json.dumps(
            self.build_status_payload(
                event="service_status",
                pc_online=False,
                action="bridge_offline",
                message="PC desconectado inesperadamente.",
            ),
            ensure_ascii=False,
            separators=(",", ":"),
        )
        client.will_set(self.status_topic, payload=lwt_payload, qos=1, retain=True)

        client.on_connect = self._on_connect
        client.on_disconnect = self._on_disconnect
        client.on_message = self._on_message
        return client

    def _on_connect(
        self,
        client: mqtt.Client,
        userdata: Any,
        flags: Any,
        reason_code: Any,
        properties: Any = None,
    ) -> None:
        if reason_code == 0 or not getattr(reason_code, "is_failure", False):
            self.logger.info(
                "Conectado a MQTT TLS (%s:%d). Suscribiendo a %s",
                self.mqtt_host,
                self.mqtt_port,
                self.cmd_topic,
            )
            client.subscribe(self.cmd_topic, qos=1)
            self._set_connection_state("Conectado")
            self.publish_status(event="service_status", action="bridge_online")
            trim_idle_memory()
        else:
            self.logger.error("Conexión MQTT rechazada: %s", reason_code)
            self._set_connection_state(f"Error auth ({reason_code})")

    def _on_disconnect(
        self,
        client: mqtt.Client,
        userdata: Any,
        disconnect_flags: Any,
        reason_code: Any,
        properties: Any = None,
    ) -> None:
        if not self.stop_event.is_set():
            self.logger.warning("Desconectado de MQTT (%s). Reconectando...", reason_code)
            self._set_connection_state("Reconectando...")

    def _on_message(
        self,
        client: mqtt.Client,
        userdata: Any,
        msg: mqtt.MQTTMessage,
    ) -> None:
        if msg.topic != self.cmd_topic:
            return
        try:
            raw_text = msg.payload.decode("utf-8")
        except UnicodeDecodeError:
            self.logger.warning("Mensaje ignorado: payload no es UTF-8 válido.")
            return
        # Ejecutamos en hilo ligero para no bloquear el bucle de red/keepalive MQTT
        threading.Thread(
            target=self.handle_command_payload,
            args=(raw_text,),
            name="navaja-cmd",
            daemon=True,
        ).start()

    def reload_from_tray(self) -> None:
        ok, msg = self.service_manager.reload()
        self.logger.info("Recarga manual desde bandeja: %s", msg)
        threading.Thread(
            target=self.publish_status,
            kwargs={
                "event": "service_status",
                "action": "reload_services",
                "message": msg,
                "ok": ok,
            },
            daemon=True,
        ).start()

    def open_logs_folder(self) -> None:
        LOGS_DIR.mkdir(parents=True, exist_ok=True)
        try:
            if os.name == "nt":
                os.startfile(str(LOGS_DIR))  # type: ignore[attr-defined]
        except OSError as exc:
            self.logger.error("No se pudo abrir la carpeta de logs: %s", exc)

    def shutdown(self) -> None:
        """Detiene limpiamente MQTT, publica offline y cierra la bandeja."""
        if self.stop_event.is_set():
            return
        self.logger.info("Cerrando Navaja Suiza PC Bridge...")
        self.stop_event.set()

        client = self._mqtt_client
        if client is not None:
            try:
                self.publish_status(
                    event="service_status",
                    pc_online=False,
                    action="bridge_offline",
                    message="Puente PC detenido.",
                    wait_for_publish=True,
                )
            except Exception:
                pass
            try:
                client.disconnect()
            except Exception:
                pass
            try:
                client.loop_stop()
            except Exception:
                pass
            self._mqtt_client = None

        icon = self._tray_icon
        if icon is not None:
            try:
                icon.stop()
            except Exception:
                pass

    def start(self, enable_tray: bool) -> None:
        """Arranca el cliente MQTT TLS y la bandeja del sistema."""
        self._set_connection_state("Conectando...")
        self._mqtt_client = self._create_mqtt_client()
        try:
            self._mqtt_client.connect_async(
                self.mqtt_host,
                self.mqtt_port,
                keepalive=self.keepalive,
            )
            self._mqtt_client.loop_start()
        except Exception as exc:
            self.logger.exception("Error iniciando cliente MQTT: %s", exc)
            self._set_connection_state("Error de conexión")

        if enable_tray:
            try:
                self._run_tray()
                return
            except Exception as exc:
                self.logger.warning(
                    "No se pudo iniciar el icono en bandeja (%s); continuando sin bandeja.",
                    exc,
                )

        try:
            while not self.stop_event.is_set():
                self.stop_event.wait(1.0)
        except KeyboardInterrupt:
            self.shutdown()

    def _create_tray_image(self) -> Any:
        """Genera un icono minimalista en memoria (sin archivos externos)."""
        from PIL import Image, ImageDraw

        size = 64
        img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
        draw = ImageDraw.Draw(img)

        draw.rounded_rectangle(
            (4, 4, size - 4, size - 4),
            radius=14,
            fill=(220, 38, 38, 255),
            outline=(255, 255, 255, 220),
            width=2,
        )
        draw.rounded_rectangle((26, 15, 38, 49), radius=3, fill=(255, 255, 255, 255))
        draw.rounded_rectangle((15, 26, 49, 38), radius=3, fill=(255, 255, 255, 255))
        return img

    def _run_tray(self) -> None:
        import pystray

        def on_open_logs(icon: Any, item: Any) -> None:
            self.open_logs_folder()

        def on_reload(icon: Any, item: Any) -> None:
            self.reload_from_tray()

        def on_exit(icon: Any, item: Any) -> None:
            self.shutdown()

        menu = pystray.Menu(
            pystray.MenuItem(
                lambda item: f"Estado: Navaja Suiza ({self.connection_state})",
                None,
                enabled=False,
            ),
            pystray.Menu.SEPARATOR,
            pystray.MenuItem("Abrir carpeta de logs", on_open_logs),
            pystray.MenuItem("Recargar services.json", on_reload),
            pystray.Menu.SEPARATOR,
            pystray.MenuItem("Salir", on_exit),
        )

        self._tray_icon = pystray.Icon(
            "navaja_suiza_bridge",
            self._create_tray_image(),
            "Navaja Suiza - Iniciando...",
            menu,
        )
        trim_idle_memory()
        self._tray_icon.run()


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Navaja Suiza PC Bridge (MQTT TLS)")
    parser.add_argument(
        "--no-tray",
        action="store_true",
        help="Ejecuta el puente sin icono en la bandeja del sistema.",
    )
    parser.add_argument(
        "--check",
        action="store_true",
        help="Valida importaciones, services.json y configuración sin conectarse a la red.",
    )
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    logger = setup_logging()

    if args.check:
        manager = ServiceManager(SERVICES_PATH)
        statuses = manager.get_all_statuses()
        logger.info("Check OK - Servicios cargados: %s", list(statuses.keys()))
        if CONFIG_PATH.is_file():
            try:
                cfg = load_config(CONFIG_PATH)
                logger.info(
                    "config.local.json válido (host=%s, topic_base=%s).",
                    cfg["mqtt_host"],
                    cfg["topic_base"],
                )
            except Exception as exc:
                logger.warning("config.local.json pendiente de completar: %s", exc)
        else:
            logger.info("config.local.json aún no existe (se generará con install_windows.ps1).")
        return 0

    mutex_handle = acquire_single_instance_mutex()
    if mutex_handle is False:
        logger.info("Ya existe una instancia activa de Navaja Suiza PC Bridge. Saliendo.")
        return 0

    try:
        config = load_config(CONFIG_PATH)
    except Exception as exc:
        logger.error("Error de configuración: %s", exc)
        release_single_instance_mutex(mutex_handle)
        return 1

    bridge = NavajaBridge(config=config, logger=logger)

    def _signal_handler(signum: int, frame: Any) -> None:
        bridge.shutdown()

    try:
        signal.signal(signal.SIGINT, _signal_handler)
        signal.signal(signal.SIGTERM, _signal_handler)
    except Exception:
        pass

    try:
        use_tray = bool(config["enable_tray"]) and not args.no_tray
        logger.info(
            "Iniciando Navaja Suiza PC Bridge (MQTT=%s:%d, tray=%s, servicios=%s).",
            config["mqtt_host"],
            config["mqtt_port"],
            use_tray,
            bridge.service_manager.list_service_ids(),
        )
        bridge.start(enable_tray=use_tray)
    finally:
        bridge.shutdown()
        release_single_instance_mutex(mutex_handle)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
