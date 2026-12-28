"""Navaja Suiza — Puente local ultraliviano para Windows (HTTP + SSE).

100% local, sin cuentas ni servicios externos:
- Sirve la interfaz web estática desde ../docs/ en tu red local (y futura VPN WireGuard/Tailscale).
- Expone API JSON (/api/status, /api/command) y eventos en tiempo real por SSE (/api/events).
- Valida el token secreto en tiempo constante y ejecuta solo servicios de services.json.
- Mantiene el contrato JSON now_bar para la futura micro-APK de Samsung Now Bar.
"""

from __future__ import annotations

import argparse
import ctypes
import ctypes.wintypes
import gc
import hmac
import json
import logging
import logging.handlers
import mimetypes
import os
import queue
import signal
import socket
import subprocess
import sys
import threading
import time
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.error import URLError
from urllib.parse import parse_qs, quote, unquote, urlparse
from urllib.request import urlopen

import psutil

from clipboard_drop import (
    DEFAULT_MAX_UPLOAD_BYTES,
    STREAM_CHUNK_SIZE,
    LanDropManager,
    get_clipboard_history,
    get_clipboard_text,
    set_clipboard_text,
)
from service_manager import ServiceManager

BASE_DIR = Path(__file__).resolve().parent
DOCS_DIR = (BASE_DIR.parent / "docs").resolve()
CONFIG_PATH = BASE_DIR / "config.local.json"
SERVICES_PATH = BASE_DIR / "services.json"
LOGS_DIR = BASE_DIR / "logs"
LOG_FILE = LOGS_DIR / "bridge.log"
MUTEX_NAME = "Global\\NavajaSuizaPCBridgeMutex"

MAX_BODY_BYTES = 16_384
MAX_CLIPBOARD_BODY_BYTES = 1_048_576
SSE_KEEPALIVE_SECONDS = 20.0

ALLOWED_ACTIONS = frozenset(
    {
        "ping",
        "status_all",
        "start_service",
        "stop_service",
        "reload_services",
        "display_off",
        "shutdown_pc",
        "cancel_shutdown",
    }
)

HWND_BROADCAST = 0xFFFF
WM_SYSCOMMAND = 0x0112
SC_MONITORPOWER = 0xF170
MONITOR_POWER_OFF = 2

# Asegurar MIME types correctos en Windows (algunos registros marcan .js como text/plain)
mimetypes.add_type("application/javascript; charset=utf-8", ".js")
mimetypes.add_type("application/javascript; charset=utf-8", ".mjs")
mimetypes.add_type("text/css; charset=utf-8", ".css")
mimetypes.add_type("application/manifest+json; charset=utf-8", ".json")
mimetypes.add_type("image/svg+xml", ".svg")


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


def turn_off_display() -> None:
    """Apaga únicamente los monitores de Windows sin suspender el PC."""
    if os.name != "nt":
        raise RuntimeError("Apagar pantalla solo está soportado en Windows.")
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    user32.PostMessageW.argtypes = [
        ctypes.wintypes.HWND,
        ctypes.wintypes.UINT,
        ctypes.wintypes.WPARAM,
        ctypes.wintypes.LPARAM,
    ]
    user32.PostMessageW.restype = ctypes.wintypes.BOOL
    ok = user32.PostMessageW(
        HWND_BROADCAST,
        WM_SYSCOMMAND,
        SC_MONITORPOWER,
        MONITOR_POWER_OFF,
    )
    if not ok:
        raise OSError("Windows rechazó el comando para apagar la pantalla.")


def trigger_pc_shutdown(delay_seconds: int = 5) -> None:
    """Ejecuta shutdown.exe de Windows de forma segura (sin shell=True)."""
    if os.name != "nt":
        raise RuntimeError("Apagar PC solo está soportado en Windows.")
    shutdown_exe = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32" / "shutdown.exe"
    delay = max(0, min(60, int(delay_seconds)))
    subprocess.run(
        [
            str(shutdown_exe),
            "/s",
            "/t",
            str(delay),
            "/c",
            "Apagado solicitado desde Navaja Suiza",
        ],
        check=True,
        shell=False,
        creationflags=subprocess.CREATE_NO_WINDOW,
    )


def cancel_pc_shutdown() -> None:
    """Cancela un apagado programado pendiente (shutdown /a)."""
    if os.name != "nt":
        raise RuntimeError("Solo soportado en Windows.")
    shutdown_exe = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32" / "shutdown.exe"
    subprocess.run(
        [str(shutdown_exe), "/a"],
        check=True,
        shell=False,
        creationflags=subprocess.CREATE_NO_WINDOW,
    )


def detect_lan_ip() -> str:
    """Detecta la IP LAN principal del PC consultando la tabla de rutas local (sin tráfico)."""
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.connect(("10.255.255.255", 1))
        ip = sock.getsockname()[0]
        if ip and not ip.startswith("127."):
            return ip
    except OSError:
        pass
    finally:
        sock.close()

    try:
        hostname_ip = socket.gethostbyname(socket.gethostname())
        if hostname_ip and not hostname_ip.startswith("127."):
            return hostname_ip
    except OSError:
        pass

    return "127.0.0.1"


def load_config(config_path: Path) -> dict[str, Any]:
    """Carga y valida config.local.json para el puente HTTP+SSE local."""
    if not config_path.is_file():
        raise FileNotFoundError(
            f"No existe {config_path}. Ejecuta install_windows.ps1 o copia config.example.json."
        )

    data = json.loads(config_path.read_text(encoding="utf-8-sig"))
    if not isinstance(data, dict):
        raise ValueError("config.local.json debe contener un objeto JSON.")

    token = str(data.get("token", "")).strip()
    if not token:
        raise ValueError("config.local.json debe definir un 'token' no vacío.")

    host = str(data.get("host", "0.0.0.0")).strip() or "0.0.0.0"
    port = int(data.get("port", 8765))
    if not (1024 <= port <= 65535):
        raise ValueError("El puerto 'port' debe estar entre 1024 y 65535.")

    allowed_origins_raw = data.get("allowed_origins", ["*"])
    if isinstance(allowed_origins_raw, list):
        allowed_origins = [str(o).strip() for o in allowed_origins_raw if str(o).strip()]
    else:
        allowed_origins = ["*"]

    drop_dir_raw = str(data.get("drop_dir", "")).strip()
    return {
        "host": host,
        "port": port,
        "token": token,
        "enable_tray": bool(data.get("enable_tray", True)),
        "allowed_origins": allowed_origins or ["*"],
        "drop_dir": Path(drop_dir_raw) if drop_dir_raw else None,
        "max_upload_bytes": int(data.get("max_upload_bytes", DEFAULT_MAX_UPLOAD_BYTES)),
    }


class LocalThreadingHTTPServer(ThreadingHTTPServer):
    """Servidor HTTP multihilo con cierre limpio y reuso inmediato de puerto."""

    allow_reuse_address = True
    daemon_threads = True

    def handle_error(self, request: Any, client_address: Any) -> None:
        _, exc_value, _ = sys.exc_info()
        if isinstance(exc_value, (ConnectionAbortedError, ConnectionResetError, BrokenPipeError)):
            return
        logging.getLogger("navaja_suiza.http").warning(
            "Error HTTP desde %s: %s", client_address, exc_value
        )


class NavajaBridge:
    """Motor local HTTP + SSE + control seguro de servicios + bandeja Windows."""

    def __init__(self, config: dict[str, Any], logger: logging.Logger) -> None:
        self.config = config
        self.logger = logger
        self.service_manager = ServiceManager(SERVICES_PATH)
        self.lan_drop = LanDropManager(
            drop_dir=config.get("drop_dir"),
            max_upload_bytes=int(config.get("max_upload_bytes", DEFAULT_MAX_UPLOAD_BYTES)),
        )

        self.host: str = config["host"]
        self.port: int = config["port"]
        self.token: str = config["token"]
        self.allowed_origins: list[str] = config["allowed_origins"]
        self.lan_ip: str = detect_lan_ip()
        self.hostname: str = socket.gethostname()

        self.stop_event = threading.Event()
        self._cmd_lock = threading.Lock()
        self._sse_lock = threading.Lock()
        self._sse_clients: set[queue.Queue[str | None]] = set()

        self._http_server: LocalThreadingHTTPServer | None = None
        self._server_thread: threading.Thread | None = None
        self._tray_icon: Any = None
        self._status_label = "Iniciando..."

        # Inicializa muestreo no bloqueante de CPU
        psutil.cpu_percent(interval=None)

    @property
    def local_url(self) -> str:
        return f"http://{self.lan_ip}:{self.port}"

    @property
    def loopback_url(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    @property
    def status_label(self) -> str:
        return self._status_label

    def _set_status_label(self, label: str) -> None:
        self._status_label = label
        icon = self._tray_icon
        if icon is not None:
            try:
                icon.title = f"Navaja Suiza - {label}"
                icon.update_menu()
            except Exception:
                pass

    def is_valid_token(self, received_token: Any) -> bool:
        if not isinstance(received_token, str) or not received_token:
            return False
        return hmac.compare_digest(received_token, self.token)

    def resolve_cors_origin(self, request_origin: str | None) -> str | None:
        if not request_origin:
            return None
        if "*" in self.allowed_origins:
            return request_origin
        if request_origin in self.allowed_origins:
            return request_origin
        return None

    def _get_system_metrics(self) -> dict[str, int]:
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
        """Construye el paquete JSON estándar + bloque now_bar."""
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
            "transport": "local_http_sse",
            "hostname": self.hostname,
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

    def register_sse_client(self) -> queue.Queue[str | None]:
        q: queue.Queue[str | None] = queue.Queue(maxsize=32)
        with self._sse_lock:
            self._sse_clients.add(q)
        return q

    def unregister_sse_client(self, q: queue.Queue[str | None]) -> None:
        with self._sse_lock:
            self._sse_clients.discard(q)

    def broadcast_payload(self, payload: dict[str, Any], event_name: str = "status") -> None:
        """Envía el evento JSON en tiempo real a todos los clientes SSE conectados."""
        serialized = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
        frame = f"event: {event_name}\ndata: {serialized}\n\n"
        with self._sse_lock:
            clients = list(self._sse_clients)

        for q in clients:
            try:
                q.put_nowait(frame)
            except queue.Full:
                try:
                    q.get_nowait()
                    q.put_nowait(frame)
                except Exception:
                    pass

    def fetch_service_telemetry(self, service_id: str) -> tuple[int, dict[str, Any]]:
        """Consulta el endpoint JSON local declarado en services.json (lista blanca)."""
        svc = self.service_manager.get_definition(service_id)
        if svc is None:
            return HTTPStatus.NOT_FOUND, {
                "ok": False,
                "available": False,
                "error": "unknown_service",
            }
        if not svc.telemetry_url:
            return HTTPStatus.BAD_REQUEST, {
                "ok": False,
                "available": False,
                "error": "telemetry_not_configured",
            }

        try:
            with urlopen(svc.telemetry_url, timeout=1.5) as resp:
                raw = resp.read().decode("utf-8", errors="replace")
                data = json.loads(raw)
            return HTTPStatus.OK, {
                "ok": True,
                "available": True,
                "service_id": service_id,
                "data": data,
            }
        except (URLError, TimeoutError, OSError, json.JSONDecodeError) as exc:
            return HTTPStatus.OK, {
                "ok": True,
                "available": False,
                "service_id": service_id,
                "reason": str(exc),
            }

    def execute_command(self, payload: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        """Ejecuta únicamente acciones de la lista blanca (ya autenticado)."""
        action = payload.get("action")
        if not isinstance(action, str) or action not in ALLOWED_ACTIONS:
            self.logger.warning("Acción desconocida o no permitida: %r", action)
            return HTTPStatus.BAD_REQUEST, {
                "ok": False,
                "error": "unknown_action",
                "message": f"Acción no permitida: {action!r}",
            }

        request_id = payload.get("request_id")
        if not isinstance(request_id, str):
            request_id = None

        with self._cmd_lock:
            self.logger.info("Comando local autenticado: action=%s", action)

            if action in ("ping", "status_all"):
                status_payload = self.build_status_payload(
                    event="service_status",
                    action=action,
                    request_id=request_id,
                    message="Estado del PC actualizado.",
                )
                self.broadcast_payload(status_payload)
                return HTTPStatus.OK, status_payload

            if action == "reload_services":
                ok, msg = self.service_manager.reload()
                status_payload = self.build_status_payload(
                    event="service_status",
                    action=action,
                    request_id=request_id,
                    message=msg,
                    ok=ok,
                )
                self.broadcast_payload(status_payload)
                return HTTPStatus.OK, status_payload

            if action == "display_off":
                try:
                    # Breve pausa en segundo plano para responder HTTP antes de apagar monitor
                    threading.Timer(0.25, turn_off_display).start()
                    status_payload = self.build_status_payload(
                        event="service_status",
                        action=action,
                        request_id=request_id,
                        message="Pantalla del PC apagada.",
                    )
                    self.broadcast_payload(status_payload)
                    return HTTPStatus.OK, status_payload
                except Exception as exc:
                    return HTTPStatus.INTERNAL_SERVER_ERROR, {
                        "ok": False,
                        "error": "display_off_failed",
                        "message": f"No se pudo apagar la pantalla: {exc}",
                    }

            if action == "shutdown_pc":
                if payload.get("confirm") is not True:
                    return HTTPStatus.BAD_REQUEST, {
                        "ok": False,
                        "error": "confirmation_required",
                        "message": "Se requiere confirmación explícita (confirm: true) para apagar el PC.",
                    }
                try:
                    trigger_pc_shutdown(delay_seconds=5)
                except Exception as exc:
                    return HTTPStatus.INTERNAL_SERVER_ERROR, {
                        "ok": False,
                        "error": "shutdown_failed",
                        "message": f"No se pudo iniciar el apagado: {exc}",
                    }
                status_payload = self.build_status_payload(
                    event="service_status",
                    pc_online=False,
                    action=action,
                    request_id=request_id,
                    message="El PC se apagará en 5 segundos.",
                )
                self.broadcast_payload(status_payload)
                return HTTPStatus.OK, status_payload

            if action == "cancel_shutdown":
                try:
                    cancel_pc_shutdown()
                    status_payload = self.build_status_payload(
                        event="service_status",
                        action=action,
                        request_id=request_id,
                        message="Apagado cancelado.",
                    )
                    self.broadcast_payload(status_payload)
                    return HTTPStatus.OK, status_payload
                except Exception as exc:
                    return HTTPStatus.BAD_REQUEST, {
                        "ok": False,
                        "error": "cancel_shutdown_failed",
                        "message": f"No había un apagado pendiente o no se pudo cancelar: {exc}",
                    }

            service_id = payload.get("service_id")
            if not isinstance(service_id, str) or not service_id.strip():
                return HTTPStatus.BAD_REQUEST, {
                    "ok": False,
                    "error": "missing_service_id",
                    "message": "Falta el campo 'service_id'.",
                }
            service_id = service_id.strip()

            if action == "start_service":
                result = self.service_manager.start_service(service_id)
                status_payload = self.build_status_payload(
                    event="service_status",
                    focus_service_id=service_id,
                    action=action,
                    request_id=request_id,
                    message=result.get("message"),
                    ok=bool(result.get("ok", False)),
                )
                self.broadcast_payload(status_payload)
                return HTTPStatus.OK, status_payload

            if action == "stop_service":
                result = self.service_manager.stop_service(service_id)
                status_payload = self.build_status_payload(
                    event="service_status",
                    focus_service_id=service_id,
                    action=action,
                    request_id=request_id,
                    message=result.get("message"),
                    ok=bool(result.get("ok", False)),
                )
                self.broadcast_payload(status_payload)
                return HTTPStatus.OK, status_payload

        return HTTPStatus.BAD_REQUEST, {"ok": False, "error": "unhandled_action"}

    def _make_handler_class(self) -> type[BaseHTTPRequestHandler]:
        bridge = self

        class NavajaHTTPHandler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format: str, *args: Any) -> None:
                # Evita ruido excesivo y fallos cuando sys.stderr es None bajo pythonw.exe
                return

            def _send_cors_headers(self) -> None:
                origin = bridge.resolve_cors_origin(self.headers.get("Origin"))
                if origin:
                    self.send_header("Access-Control-Allow-Origin", origin)
                    self.send_header("Vary", "Origin")
                    self.send_header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
                    self.send_header(
                        "Access-Control-Allow-Headers",
                        "Content-Type, X-Navaja-Token, X-File-Name",
                    )

            def _send_json(self, status_code: int, data: dict[str, Any]) -> None:
                body = json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
                self.send_response(status_code)
                self._send_cors_headers()
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def _extract_request_token(self, query_params: dict[str, list[str]]) -> str:
                header_token = self.headers.get("X-Navaja-Token")
                if header_token:
                    return header_token.strip()
                auth_header = self.headers.get("Authorization", "")
                if auth_header.lower().startswith("bearer "):
                    return auth_header[7:].strip()
                q_tokens = query_params.get("token")
                if q_tokens:
                    return q_tokens[0].strip()
                return ""

            def do_OPTIONS(self) -> None:
                self.send_response(HTTPStatus.NO_CONTENT)
                self._send_cors_headers()
                self.send_header("Content-Length", "0")
                self.end_headers()

            def do_GET(self) -> None:
                parsed = urlparse(self.path)
                path = parsed.path
                query_params = parse_qs(parsed.query)

                if path == "/api/health":
                    self._send_json(
                        HTTPStatus.OK,
                        {
                            "ok": True,
                            "app": "navaja-suiza",
                            "transport": "local_http_sse",
                            "hostname": bridge.hostname,
                        },
                    )
                    return

                if path == "/api/status":
                    token = self._extract_request_token(query_params)
                    if not bridge.is_valid_token(token):
                        self._send_json(
                            HTTPStatus.UNAUTHORIZED,
                            {"ok": False, "error": "unauthorized", "message": "Token inválido."},
                        )
                        return
                    self._send_json(HTTPStatus.OK, bridge.build_status_payload(action="status_all"))
                    return

                if path == "/api/events":
                    token = self._extract_request_token(query_params)
                    if not bridge.is_valid_token(token):
                        self._send_json(
                            HTTPStatus.UNAUTHORIZED,
                            {"ok": False, "error": "unauthorized", "message": "Token inválido."},
                        )
                        return
                    self._handle_sse()
                    return

                if path.startswith("/api/service/") and path.endswith("/telemetry"):
                    token = self._extract_request_token(query_params)
                    if not bridge.is_valid_token(token):
                        self._send_json(
                            HTTPStatus.UNAUTHORIZED,
                            {"ok": False, "error": "unauthorized", "message": "Token inválido."},
                        )
                        return
                    service_id = unquote(path[len("/api/service/") : -len("/telemetry")]).strip("/")
                    status_code, data = bridge.fetch_service_telemetry(service_id)
                    self._send_json(status_code, data)
                    return

                if path == "/api/clipboard":
                    token = self._extract_request_token(query_params)
                    if not bridge.is_valid_token(token):
                        self._send_json(
                            HTTPStatus.UNAUTHORIZED,
                            {"ok": False, "error": "unauthorized", "message": "Token inválido."},
                        )
                        return
                    try:
                        text = get_clipboard_text()
                        self._send_json(
                            HTTPStatus.OK,
                            {
                                "ok": True,
                                "text": text,
                                "history": get_clipboard_history(),
                                "timestamp": int(time.time()),
                            },
                        )
                    except Exception as exc:
                        self._send_json(
                            HTTPStatus.INTERNAL_SERVER_ERROR,
                            {"ok": False, "error": "clipboard_error", "message": str(exc)},
                        )
                    return

                if path == "/api/drop/files":
                    token = self._extract_request_token(query_params)
                    if not bridge.is_valid_token(token):
                        self._send_json(
                            HTTPStatus.UNAUTHORIZED,
                            {"ok": False, "error": "unauthorized", "message": "Token inválido."},
                        )
                        return
                    self._send_json(
                        HTTPStatus.OK,
                        {
                            "ok": True,
                            "drop_dir": str(bridge.lan_drop.drop_dir),
                            "files": bridge.lan_drop.list_files(),
                        },
                    )
                    return

                if path.startswith("/api/drop/files/"):
                    token = self._extract_request_token(query_params)
                    if not bridge.is_valid_token(token):
                        self._send_json(
                            HTTPStatus.UNAUTHORIZED,
                            {"ok": False, "error": "unauthorized", "message": "Token inválido."},
                        )
                        return
                    raw_name = unquote(path[len("/api/drop/files/") :])
                    self._stream_drop_file(raw_name)
                    return

                if path.startswith("/apps/"):
                    self._serve_mounted_app(path)
                    return

                self._serve_static(path)

            def do_DELETE(self) -> None:
                parsed = urlparse(self.path)
                path = parsed.path
                query_params = parse_qs(parsed.query)

                if not path.startswith("/api/drop/files/"):
                    self._send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "not_found"})
                    return

                token = self._extract_request_token(query_params)
                if not bridge.is_valid_token(token):
                    self._send_json(
                        HTTPStatus.UNAUTHORIZED,
                        {"ok": False, "error": "unauthorized", "message": "Token inválido."},
                    )
                    return

                raw_name = unquote(path[len("/api/drop/files/") :])
                deleted = bridge.lan_drop.delete_file(raw_name)
                if not deleted:
                    self._send_json(
                        HTTPStatus.NOT_FOUND,
                        {"ok": False, "error": "file_not_found", "message": "Archivo no encontrado."},
                    )
                    return

                files = bridge.lan_drop.list_files()
                bridge.broadcast_payload(
                    {"event": "drop_updated", "files": files, "timestamp": int(time.time())},
                    event_name="drop",
                )
                self._send_json(
                    HTTPStatus.OK,
                    {"ok": True, "message": "Archivo eliminado.", "files": files},
                )

            def do_POST(self) -> None:
                parsed = urlparse(self.path)
                query_params = parse_qs(parsed.query)

                if parsed.path == "/api/drop/upload":
                    self._handle_drop_upload(query_params)
                    return

                if parsed.path == "/api/clipboard":
                    self._handle_clipboard_post(query_params)
                    return

                if parsed.path != "/api/command":
                    self._send_json(
                        HTTPStatus.NOT_FOUND,
                        {"ok": False, "error": "not_found"},
                    )
                    return

                try:
                    content_length = int(self.headers.get("Content-Length", "0"))
                except ValueError:
                    self._send_json(
                        HTTPStatus.BAD_REQUEST,
                        {"ok": False, "error": "invalid_content_length"},
                    )
                    return

                if content_length <= 0 or content_length > MAX_BODY_BYTES:
                    self._send_json(
                        HTTPStatus.BAD_REQUEST,
                        {"ok": False, "error": "invalid_body_size"},
                    )
                    return

                raw_body = self.rfile.read(content_length)
                try:
                    payload = json.loads(raw_body.decode("utf-8"))
                except (UnicodeDecodeError, json.JSONDecodeError):
                    self._send_json(
                        HTTPStatus.BAD_REQUEST,
                        {"ok": False, "error": "invalid_json", "message": "JSON inválido."},
                    )
                    return

                if not isinstance(payload, dict):
                    self._send_json(
                        HTTPStatus.BAD_REQUEST,
                        {"ok": False, "error": "invalid_payload"},
                    )
                    return

                query_params = parse_qs(parsed.query)
                token = self._extract_request_token(query_params) or payload.get("token")
                if not bridge.is_valid_token(token):
                    bridge.logger.warning("POST /api/command rechazado: token inválido.")
                    self._send_json(
                        HTTPStatus.UNAUTHORIZED,
                        {"ok": False, "error": "unauthorized", "message": "Token inválido."},
                    )
                    return

                status_code, response_data = bridge.execute_command(payload)
                self._send_json(status_code, response_data)

            def _handle_sse(self) -> None:
                self.send_response(HTTPStatus.OK)
                self._send_cors_headers()
                self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                self.send_header("Cache-Control", "no-cache, no-store")
                self.send_header("Connection", "keep-alive")
                self.send_header("X-Accel-Buffering", "no")
                self.end_headers()

                client_queue = bridge.register_sse_client()
                try:
                    initial = bridge.build_status_payload(action="sse_connected")
                    initial_json = json.dumps(initial, ensure_ascii=False, separators=(",", ":"))
                    self.wfile.write(f"event: status\ndata: {initial_json}\n\n".encode("utf-8"))
                    self.wfile.flush()

                    last_send = time.monotonic()
                    while not bridge.stop_event.is_set():
                        try:
                            frame = client_queue.get(timeout=1.0)
                        except queue.Empty:
                            if time.monotonic() - last_send >= SSE_KEEPALIVE_SECONDS:
                                self.wfile.write(b": keepalive\n\n")
                                self.wfile.flush()
                                last_send = time.monotonic()
                            continue

                        if frame is None:
                            break
                        self.wfile.write(frame.encode("utf-8"))
                        self.wfile.flush()
                        last_send = time.monotonic()
                except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
                    pass
                finally:
                    bridge.unregister_sse_client(client_queue)

            def _handle_clipboard_post(self, query_params: dict[str, list[str]]) -> None:
                try:
                    content_length = int(self.headers.get("Content-Length", "0"))
                except ValueError:
                    self._send_json(
                        HTTPStatus.BAD_REQUEST,
                        {"ok": False, "error": "invalid_content_length"},
                    )
                    return

                if content_length <= 0 or content_length > MAX_CLIPBOARD_BODY_BYTES:
                    self._send_json(
                        HTTPStatus.REQUEST_ENTITY_TOO_LARGE,
                        {"ok": False, "error": "clipboard_too_large", "message": "Texto demasiado grande."},
                    )
                    return

                raw_body = self.rfile.read(content_length)
                try:
                    payload = json.loads(raw_body.decode("utf-8"))
                except (UnicodeDecodeError, json.JSONDecodeError):
                    self._send_json(
                        HTTPStatus.BAD_REQUEST,
                        {"ok": False, "error": "invalid_json", "message": "JSON inválido."},
                    )
                    return

                if not isinstance(payload, dict):
                    self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "invalid_payload"})
                    return

                token = self._extract_request_token(query_params) or payload.get("token")
                if not bridge.is_valid_token(token):
                    self._send_json(
                        HTTPStatus.UNAUTHORIZED,
                        {"ok": False, "error": "unauthorized", "message": "Token inválido."},
                    )
                    return

                text = payload.get("text")
                if not isinstance(text, str):
                    self._send_json(
                        HTTPStatus.BAD_REQUEST,
                        {"ok": False, "error": "missing_text", "message": "Falta el campo 'text'."},
                    )
                    return

                try:
                    saved_text = set_clipboard_text(text)
                except Exception as exc:
                    self._send_json(
                        HTTPStatus.INTERNAL_SERVER_ERROR,
                        {"ok": False, "error": "clipboard_error", "message": str(exc)},
                    )
                    return

                resp_data = {
                    "ok": True,
                    "text": saved_text,
                    "history": get_clipboard_history(),
                    "timestamp": int(time.time()),
                    "message": "Portapapeles del PC actualizado.",
                }
                bridge.broadcast_payload(
                    {"event": "clipboard_updated", "timestamp": resp_data["timestamp"]},
                    event_name="clipboard",
                )
                self._send_json(HTTPStatus.OK, resp_data)

            def _handle_drop_upload(self, query_params: dict[str, list[str]]) -> None:
                token = self._extract_request_token(query_params)
                if not bridge.is_valid_token(token):
                    self._send_json(
                        HTTPStatus.UNAUTHORIZED,
                        {"ok": False, "error": "unauthorized", "message": "Token inválido."},
                    )
                    return

                try:
                    content_length = int(self.headers.get("Content-Length", "-1"))
                except ValueError:
                    self._send_json(
                        HTTPStatus.BAD_REQUEST,
                        {"ok": False, "error": "invalid_content_length"},
                    )
                    return

                if content_length < 0 or content_length > bridge.lan_drop.max_upload_bytes:
                    self._send_json(
                        HTTPStatus.REQUEST_ENTITY_TOO_LARGE,
                        {"ok": False, "error": "file_too_large", "message": "Archivo demasiado grande."},
                    )
                    return

                raw_name = self.headers.get("X-File-Name", "")
                if raw_name:
                    raw_name = unquote(raw_name)
                elif query_params.get("name"):
                    raw_name = query_params["name"][0]

                try:
                    saved = bridge.lan_drop.save_stream(raw_name, self.rfile, content_length)
                except ValueError as exc:
                    self._send_json(
                        HTTPStatus.BAD_REQUEST,
                        {"ok": False, "error": "invalid_upload", "message": str(exc)},
                    )
                    return
                except Exception as exc:
                    bridge.logger.warning("Error subiendo archivo en LAN Drop: %s", exc)
                    self._send_json(
                        HTTPStatus.INTERNAL_SERVER_ERROR,
                        {"ok": False, "error": "upload_failed", "message": str(exc)},
                    )
                    return

                bridge.logger.info("LAN Drop recibido: %s (%d bytes)", saved["name"], saved["size"])
                files = bridge.lan_drop.list_files()
                bridge.broadcast_payload(
                    {"event": "drop_updated", "files": files, "timestamp": int(time.time())},
                    event_name="drop",
                )
                self._send_json(
                    HTTPStatus.OK,
                    {
                        "ok": True,
                        "file": saved,
                        "files": files,
                        "message": f"Guardado en el PC: {saved['name']}",
                    },
                )

            def _stream_drop_file(self, raw_name: str) -> None:
                target = bridge.lan_drop.resolve_existing_file(raw_name)
                if target is None:
                    self._send_json(
                        HTTPStatus.NOT_FOUND,
                        {"ok": False, "error": "file_not_found", "message": "Archivo no encontrado."},
                    )
                    return

                try:
                    file_size = target.stat().st_size
                except OSError:
                    self.send_error(HTTPStatus.INTERNAL_SERVER_ERROR, "No se pudo leer el archivo")
                    return

                ctype, _ = mimetypes.guess_type(str(target))
                if not ctype:
                    ctype = "application/octet-stream"

                ascii_fallback = target.name.encode("ascii", "ignore").decode("ascii").replace('"', "_") or "archivo"
                encoded_name = quote(target.name)

                self.send_response(HTTPStatus.OK)
                self._send_cors_headers()
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(file_size))
                self.send_header("Cache-Control", "no-store")
                self.send_header(
                    "Content-Disposition",
                    f'attachment; filename="{ascii_fallback}"; filename*=UTF-8\'\'{encoded_name}',
                )
                self.end_headers()

                try:
                    with target.open("rb") as fh:
                        while True:
                            chunk = fh.read(STREAM_CHUNK_SIZE)
                            if not chunk:
                                break
                            self.wfile.write(chunk)
                except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
                    pass

            def _serve_mounted_app(self, raw_path: str) -> None:
                rest = raw_path[len("/apps/") :]
                if "/" not in rest:
                    app_id = unquote(rest).strip()
                    if app_id and bridge.service_manager.get_static_app_dir(app_id) is not None:
                        self.send_response(HTTPStatus.MOVED_PERMANENTLY)
                        self.send_header("Location", f"/apps/{quote(app_id)}/")
                        self.send_header("Content-Length", "0")
                        self.end_headers()
                        return
                    self.send_error(HTTPStatus.NOT_FOUND, "App no registrada")
                    return

                app_id_part, rel_part = rest.split("/", 1)
                app_id = unquote(app_id_part).strip()
                app_dir = bridge.service_manager.get_static_app_dir(app_id)
                if app_dir is None or not app_dir.is_dir():
                    self.send_error(HTTPStatus.NOT_FOUND, "App no disponible")
                    return

                self._serve_file_from_root(app_dir, "/" + rel_part)

            def _serve_static(self, raw_path: str) -> None:
                if not DOCS_DIR.is_dir():
                    self._send_json(
                        HTTPStatus.NOT_FOUND,
                        {"ok": False, "error": "docs_dir_missing"},
                    )
                    return
                self._serve_file_from_root(DOCS_DIR, raw_path)

            def _serve_file_from_root(self, root_dir: Path, raw_path: str) -> None:
                clean_rel = unquote(raw_path).lstrip("/")
                if not clean_rel or clean_rel.endswith("/"):
                    clean_rel = f"{clean_rel}index.html"

                try:
                    candidate = (root_dir / clean_rel).resolve()
                    if not candidate.is_relative_to(root_dir):
                        self.send_error(HTTPStatus.FORBIDDEN, "Acceso denegado")
                        return
                except Exception:
                    self.send_error(HTTPStatus.BAD_REQUEST, "Ruta inválida")
                    return

                if not candidate.is_file():
                    self.send_error(HTTPStatus.NOT_FOUND, "Archivo no encontrado")
                    return

                try:
                    content = candidate.read_bytes()
                except OSError:
                    self.send_error(HTTPStatus.INTERNAL_SERVER_ERROR, "Error leyendo archivo")
                    return

                ctype, _ = mimetypes.guess_type(str(candidate))
                if not ctype:
                    ctype = "application/octet-stream"
                if ctype.startswith("text/") and "charset=" not in ctype:
                    ctype = f"{ctype}; charset=utf-8"

                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(content)))
                if candidate.name in ("sw.js", "index.html"):
                    self.send_header("Cache-Control", "no-cache")
                else:
                    self.send_header("Cache-Control", "public, max-age=300")
                self.end_headers()
                self.wfile.write(content)

        return NavajaHTTPHandler

    def reload_from_tray(self) -> None:
        ok, msg = self.service_manager.reload()
        self.logger.info("Recarga manual desde bandeja: %s", msg)
        payload = self.build_status_payload(
            action="reload_services",
            message=msg,
            ok=ok,
        )
        self.broadcast_payload(payload)

    def open_web_panel(self) -> None:
        try:
            if os.name == "nt":
                os.startfile(self.loopback_url)  # type: ignore[attr-defined]
        except OSError as exc:
            self.logger.error("No se pudo abrir el panel web: %s", exc)

    def open_drop_folder(self) -> None:
        drop_dir = self.lan_drop.ensure_dir()
        try:
            if os.name == "nt":
                os.startfile(str(drop_dir))  # type: ignore[attr-defined]
        except OSError as exc:
            self.logger.error("No se pudo abrir la carpeta LAN Drop: %s", exc)

    def open_logs_folder(self) -> None:
        LOGS_DIR.mkdir(parents=True, exist_ok=True)
        try:
            if os.name == "nt":
                os.startfile(str(LOGS_DIR))  # type: ignore[attr-defined]
        except OSError as exc:
            self.logger.error("No se pudo abrir la carpeta de logs: %s", exc)

    def start_http_server(self) -> None:
        handler_cls = self._make_handler_class()
        self._http_server = LocalThreadingHTTPServer((self.host, self.port), handler_cls)
        self._server_thread = threading.Thread(
            target=self._http_server.serve_forever,
            kwargs={"poll_interval": 0.5},
            name="navaja-local-http",
            daemon=True,
        )
        self._server_thread.start()
        self._set_status_label(f"Local ({self.local_url})")
        self.logger.info(
            "Servidor local escuchando en %s:%d (LAN: %s | Host: http://%s.local:%d)",
            self.host,
            self.port,
            self.local_url,
            self.hostname,
            self.port,
        )

    def shutdown(self) -> None:
        """Notifica offline a los clientes SSE, detiene el servidor HTTP y cierra la bandeja."""
        if self.stop_event.is_set():
            return
        self.logger.info("Cerrando Navaja Suiza Local Bridge...")
        self.stop_event.set()

        try:
            offline_payload = self.build_status_payload(
                pc_online=False,
                action="bridge_offline",
                message="Puente local detenido.",
            )
            self.broadcast_payload(offline_payload)
        except Exception:
            pass

        with self._sse_lock:
            for q in list(self._sse_clients):
                try:
                    q.put_nowait(None)
                except Exception:
                    pass

        server = self._http_server
        if server is not None:
            self._http_server = None
            try:
                server.shutdown()
                server.server_close()
            except Exception:
                pass

        icon = self._tray_icon
        if icon is not None:
            try:
                icon.stop()
            except Exception:
                pass

    def start(self, enable_tray: bool) -> None:
        """Arranca el servidor HTTP+SSE local y la bandeja del sistema."""
        self.start_http_server()

        if enable_tray:
            try:
                self._run_tray()
                return
            except Exception as exc:
                self.logger.warning(
                    "No se pudo iniciar el icono en bandeja (%s); continuando sin bandeja.",
                    exc,
                )

        trim_idle_memory()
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

        def on_open_web(icon: Any, item: Any) -> None:
            self.open_web_panel()

        def on_open_drop(icon: Any, item: Any) -> None:
            self.open_drop_folder()

        def on_open_logs(icon: Any, item: Any) -> None:
            self.open_logs_folder()

        def on_reload(icon: Any, item: Any) -> None:
            self.reload_from_tray()

        def on_exit(icon: Any, item: Any) -> None:
            self.shutdown()

        menu = pystray.Menu(
            pystray.MenuItem(
                lambda item: f"Estado: Navaja Suiza ({self.status_label})",
                None,
                enabled=False,
            ),
            pystray.Menu.SEPARATOR,
            pystray.MenuItem("Abrir panel web", on_open_web),
            pystray.MenuItem("Abrir carpeta LAN Drop", on_open_drop),
            pystray.MenuItem("Abrir carpeta de logs", on_open_logs),
            pystray.MenuItem("Recargar services.json", on_reload),
            pystray.Menu.SEPARATOR,
            pystray.MenuItem("Salir", on_exit),
        )

        self._tray_icon = pystray.Icon(
            "navaja_suiza_bridge",
            self._create_tray_image(),
            f"Navaja Suiza - {self.status_label}",
            menu,
        )
        trim_idle_memory()
        self._tray_icon.run()


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Navaja Suiza PC Bridge (100% Local HTTP + SSE)")
    parser.add_argument(
        "--no-tray",
        action="store_true",
        help="Ejecuta el puente sin icono en la bandeja del sistema.",
    )
    parser.add_argument(
        "--check",
        action="store_true",
        help="Valida importaciones, services.json y configuración sin abrir puertos.",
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
            cfg = load_config(CONFIG_PATH)
            logger.info(
                "config.local.json válido (listen=%s:%d, LAN=http://%s:%d).",
                cfg["host"],
                cfg["port"],
                detect_lan_ip(),
                cfg["port"],
            )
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
            "Iniciando Navaja Suiza Local Bridge (puerto=%d, tray=%s, servicios=%s).",
            config["port"],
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
