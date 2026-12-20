"""Navaja Suiza — Puente ultraliviano de Windows hacia ntfy.sh.

Escucha comandos en tiempo real vía SSE en <topic_base>-cmd, valida el token
secreto y ejecuta únicamente servicios definidos en services.json.
Publica estado, métricas del PC y bloque now_bar en <topic_base>-status.
"""

from __future__ import annotations

import argparse
import collections
import ctypes
import gc
import hashlib
import hmac
import json
import logging
import logging.handlers
import os
import random
import signal
import sys
import threading
import time
from pathlib import Path
from typing import Any

import psutil
import requests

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


def load_config(config_path: Path) -> dict[str, Any]:
    """Carga y valida config.local.json."""
    if not config_path.is_file():
        raise FileNotFoundError(
            f"No existe {config_path}. Ejecuta install_windows.ps1 o copia config.example.json."
        )

    data = json.loads(config_path.read_text(encoding="utf-8-sig"))
    if not isinstance(data, dict):
        raise ValueError("config.local.json debe contener un objeto JSON.")

    topic_base = str(data.get("topic_base", "")).strip()
    token = str(data.get("token", "")).strip()
    if not topic_base or not token:
        raise ValueError("config.local.json debe definir 'topic_base' y 'token' no vacíos.")

    ntfy_base_url = str(data.get("ntfy_base_url", "https://ntfy.sh")).strip().rstrip("/")
    return {
        "topic_base": topic_base,
        "token": token,
        "ntfy_base_url": ntfy_base_url or "https://ntfy.sh",
        "enable_tray": bool(data.get("enable_tray", True)),
        "sse_read_timeout_seconds": max(30, int(data.get("sse_read_timeout_seconds", 90))),
        "reconnect_initial_delay_seconds": max(
            1, int(data.get("reconnect_initial_delay_seconds", 2))
        ),
        "reconnect_max_delay_seconds": max(
            10, int(data.get("reconnect_max_delay_seconds", 60))
        ),
    }


def compute_status_auth(token: str, event: str, timestamp: int) -> str:
    """Firma HMAC-SHA256 para autenticar mensajes -status sin exponer el token."""
    message = f"{event}:{timestamp}".encode("utf-8")
    return hmac.new(token.encode("utf-8"), message, hashlib.sha256).hexdigest()


class NavajaBridge:
    """Motor principal SSE + despacho seguro de comandos + telemetría."""

    def __init__(self, config: dict[str, Any], logger: logging.Logger) -> None:
        self.config = config
        self.logger = logger
        self.service_manager = ServiceManager(SERVICES_PATH)

        self.topic_base: str = config["topic_base"]
        self.token: str = config["token"]
        self.ntfy_base_url: str = config["ntfy_base_url"]
        self.cmd_sse_url = f"{self.ntfy_base_url}/{self.topic_base}-cmd/sse"
        self.status_pub_url = f"{self.ntfy_base_url}/{self.topic_base}-status"

        self.stop_event = threading.Event()
        self._publish_lock = threading.Lock()
        self._response_lock = threading.Lock()
        self._active_response: requests.Response | None = None

        self._publish_session = requests.Session()
        self._publish_session.headers.update({"User-Agent": "NavajaSuiza-PCBridge/1.0"})
        self._publish_session_closed = False

        self._seen_ids_order: collections.deque[str] = collections.deque(maxlen=128)
        self._seen_ids_set: set[str] = set()

        self._connection_state = "Iniciando..."
        self._tray_icon: Any = None
        self._worker_thread: threading.Thread | None = None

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
                icon.title = f"Navaja Suiza — {state}"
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
    ) -> bool:
        """Publica estado completo + bloque now_bar en <topic_base>-status."""
        timestamp = int(time.time())
        statuses = self.service_manager.get_all_statuses() if pc_online else {}
        metrics = self._get_system_metrics() if pc_online else {"cpu_percent": 0, "ram_percent": 0}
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

        body = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")

        with self._publish_lock:
            if self._publish_session_closed:
                return False
            try:
                resp = self._publish_session.post(
                    self.status_pub_url,
                    data=body,
                    headers={"Content-Type": "text/plain; charset=utf-8"},
                    timeout=(5, 10),
                )
                resp.raise_for_status()
                return True
            except requests.RequestException as exc:
                self.logger.warning("No se pudo publicar estado en ntfy: %s", exc)
                return False

    def _is_valid_token(self, received_token: Any) -> bool:
        if not isinstance(received_token, str) or not received_token:
            return False
        return hmac.compare_digest(received_token, self.token)

    def _remember_message_id(self, msg_id: str) -> bool:
        """Devuelve True si el mensaje es nuevo, False si es duplicado."""
        if not msg_id:
            return True
        if msg_id in self._seen_ids_set:
            return False
        if len(self._seen_ids_order) == self._seen_ids_order.maxlen:
            oldest = self._seen_ids_order.popleft()
            self._seen_ids_set.discard(oldest)
        self._seen_ids_order.append(msg_id)
        self._seen_ids_set.add(msg_id)
        return True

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

    def _handle_sse_data(self, data_str: str) -> bool:
        """Procesa una línea 'data:' del stream SSE. Devuelve True si llegó tráfico válido."""
        try:
            envelope = json.loads(data_str)
        except json.JSONDecodeError:
            return False

        if not isinstance(envelope, dict):
            return False

        event_type = envelope.get("event")
        if event_type == "open":
            self.logger.info("Conexión SSE abierta en %s-cmd", self.topic_base)
            self._set_connection_state("Conectado")
            self.publish_status(event="service_status", action="bridge_online")
            trim_idle_memory()
            return True

        if event_type == "keepalive":
            return True

        if event_type == "message":
            msg_id = str(envelope.get("id") or "")
            if not self._remember_message_id(msg_id):
                return True
            raw_message = envelope.get("message")
            if isinstance(raw_message, str):
                self.handle_command_payload(raw_message)
            return True

        return False

    def _sse_loop(self) -> None:
        """Bucle resiliente SSE con backoff exponencial (ideal tras suspensión/caídas)."""
        initial_delay = float(self.config["reconnect_initial_delay_seconds"])
        max_delay = float(self.config["reconnect_max_delay_seconds"])
        read_timeout = int(self.config["sse_read_timeout_seconds"])
        delay = initial_delay

        sse_session = requests.Session()
        sse_session.headers.update(
            {
                "User-Agent": "NavajaSuiza-PCBridge/1.0",
                "Accept": "text/event-stream",
                "Cache-Control": "no-cache",
            }
        )

        try:
            while not self.stop_event.is_set():
                self._set_connection_state("Conectando...")
                try:
                    self.logger.info("Conectando al canal SSE de comandos...")
                    with sse_session.get(
                        self.cmd_sse_url,
                        stream=True,
                        timeout=(10, read_timeout),
                    ) as response:
                        response.raise_for_status()
                        with self._response_lock:
                            self._active_response = response

                        for raw_line in response.iter_lines(
                            chunk_size=1024, decode_unicode=True
                        ):
                            if self.stop_event.is_set():
                                break
                            if not raw_line:
                                continue
                            if raw_line.startswith("data:"):
                                data_part = raw_line[5:].strip()
                                if data_part and self._handle_sse_data(data_part):
                                    delay = initial_delay
                except requests.RequestException as exc:
                    if not self.stop_event.is_set():
                        self.logger.warning("Conexión SSE interrumpida: %s", exc)
                except Exception as exc:
                    if not self.stop_event.is_set():
                        self.logger.exception("Error inesperado en bucle SSE: %s", exc)
                finally:
                    with self._response_lock:
                        self._active_response = None

                if self.stop_event.is_set():
                    break

                self._set_connection_state(f"Reconectando en {int(delay)}s...")
                jitter = random.uniform(0.0, 0.5)
                self.stop_event.wait(delay + jitter)
                delay = min(delay * 2.0, max_delay)
        finally:
            sse_session.close()
            self.logger.info("Bucle SSE finalizado.")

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
        """Detiene limpiamente el stream SSE, notifica offline y cierra la bandeja."""
        if self.stop_event.is_set():
            return
        self.logger.info("Cerrando Navaja Suiza PC Bridge...")
        self.stop_event.set()

        # Notificación rápida de desconexión antes de cerrar
        try:
            self.publish_status(
                event="service_status",
                pc_online=False,
                action="bridge_offline",
                message="Puente PC detenido.",
            )
        except Exception:
            pass

        with self._response_lock:
            if self._active_response is not None:
                try:
                    self._active_response.close()
                except Exception:
                    pass

        icon = self._tray_icon
        if icon is not None:
            try:
                icon.stop()
            except Exception:
                pass

        with self._publish_lock:
            self._publish_session_closed = True
            self._publish_session.close()

    def start(self, enable_tray: bool) -> None:
        """Arranca el puente con o sin icono en bandeja del sistema."""
        self._worker_thread = threading.Thread(
            target=self._sse_loop,
            name="ntfy-sse-listener",
            daemon=True,
        )
        self._worker_thread.start()

        if enable_tray:
            try:
                self._run_tray()
                return
            except Exception as exc:
                self.logger.warning(
                    "No se pudo iniciar el icono en bandeja (%s); continuando sin bandeja.",
                    exc,
                )

        # Modo sin bandeja: espera hasta señal o interrupción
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

        # Escudo/insignia redondeada estilo Navaja Suiza
        draw.rounded_rectangle(
            (4, 4, size - 4, size - 4),
            radius=14,
            fill=(220, 38, 38, 255),
            outline=(255, 255, 255, 220),
            width=2,
        )
        # Cruz blanca central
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
            "Navaja Suiza — Iniciando...",
            menu,
        )
        trim_idle_memory()
        self._tray_icon.run()


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Navaja Suiza PC Bridge (ntfy SSE)")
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
        # Validación rápida de servicios y dependencias (incluso sin config.local.json)
        manager = ServiceManager(SERVICES_PATH)
        statuses = manager.get_all_statuses()
        logger.info("Check OK — Servicios cargados: %s", list(statuses.keys()))
        if CONFIG_PATH.is_file():
            cfg = load_config(CONFIG_PATH)
            logger.info("config.local.json válido (topic_base=%s).", cfg["topic_base"])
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
            "Iniciando Navaja Suiza PC Bridge (tray=%s, servicios=%s).",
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
