"""Gestión segura de servicios permitidos en lista blanca (services.json).

Este módulo nunca ejecuta comandos arbitrarios ni utiliza shell=True.
Solo controla ejecutables explícitamente declarados en pc_bridge/services.json.
"""

from __future__ import annotations

import json
import logging
import os
import subprocess
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import psutil

logger = logging.getLogger("navaja_suiza.services")

# Intérpretes genéricos en los que también validamos los argumentos para evitar
# confundir dos servicios distintos que usen el mismo runtime (ej. python.exe).
GENERIC_RUNTIMES = frozenset(
    {
        "python.exe",
        "pythonw.exe",
        "node.exe",
        "java.exe",
        "javaw.exe",
        "pwsh.exe",
        "powershell.exe",
        "cmd.exe",
    }
)


@dataclass(frozen=True)
class ServiceDefinition:
    """Representa un servicio registrado en la lista blanca."""

    service_id: str
    name: str
    executable: Path
    cwd: Path
    process_name: str
    args: tuple[str, ...] = field(default_factory=tuple)
    url_hint: str = ""
    telemetry_url: str = ""
    hide_console: bool = False
    now_bar: dict[str, Any] = field(default_factory=dict)


def _norm_path(path_value: str | Path) -> str:
    """Normaliza rutas para comparaciones insensibles a mayúsculas en Windows."""
    try:
        return os.path.normcase(os.path.normpath(str(path_value)))
    except Exception:
        return str(path_value).lower()


class ServiceManager:
    """Administra el ciclo de vida y estado de los servicios de services.json."""

    def __init__(self, services_path: Path) -> None:
        self._services_path = services_path
        self._lock = threading.RLock()
        self._services: dict[str, ServiceDefinition] = {}
        self._static_apps: dict[str, Path] = {}
        self._launched_pids: dict[str, int] = {}
        self.reload()

    @property
    def services_path(self) -> Path:
        return self._services_path

    def reload(self) -> tuple[bool, str]:
        """Recarga services.json manteniendo el registro anterior si hay error."""
        with self._lock:
            try:
                raw = json.loads(self._services_path.read_text(encoding="utf-8-sig"))
            except FileNotFoundError:
                msg = f"No se encontró el archivo {self._services_path}"
                logger.error(msg)
                return False, msg
            except json.JSONDecodeError as exc:
                msg = f"Error de sintaxis en services.json: {exc}"
                logger.error(msg)
                return False, msg
            except OSError as exc:
                msg = f"No se pudo leer services.json: {exc}"
                logger.error(msg)
                return False, msg

            if not isinstance(raw, dict) or not isinstance(raw.get("services"), dict):
                msg = "Formato inválido en services.json: se esperaba una clave 'services'."
                logger.error(msg)
                return False, msg

            loaded: dict[str, ServiceDefinition] = {}
            for service_id, entry in raw["services"].items():
                if not isinstance(service_id, str) or not service_id.strip():
                    logger.warning("Se ignoró una entrada con service_id vacío.")
                    continue
                if not isinstance(entry, dict):
                    logger.warning("Se ignoró '%s': definición no es un objeto.", service_id)
                    continue

                executable_raw = str(entry.get("executable", "")).strip()
                if not executable_raw:
                    logger.warning("Se ignoró '%s': falta la ruta 'executable'.", service_id)
                    continue

                executable_path = Path(executable_raw)
                cwd_raw = str(entry.get("cwd", "")).strip()
                cwd_path = Path(cwd_raw) if cwd_raw else executable_path.parent

                process_name = str(entry.get("process_name", "")).strip() or executable_path.name
                name = str(entry.get("name", "")).strip() or service_id

                args_raw = entry.get("args", [])
                if isinstance(args_raw, list) and all(isinstance(a, str) for a in args_raw):
                    args = tuple(args_raw)
                else:
                    logger.warning("Argumentos inválidos en '%s'; se usarán vacíos.", service_id)
                    args = ()

                url_hint = str(entry.get("url_hint", "")).strip()
                telemetry_url = str(entry.get("telemetry_url", "")).strip()
                hide_console = bool(entry.get("hide_console", False))
                now_bar_cfg = entry.get("now_bar", {})
                if not isinstance(now_bar_cfg, dict):
                    now_bar_cfg = {}

                loaded[service_id] = ServiceDefinition(
                    service_id=service_id,
                    name=name,
                    executable=executable_path,
                    cwd=cwd_path,
                    process_name=process_name,
                    args=args,
                    url_hint=url_hint,
                    telemetry_url=telemetry_url,
                    hide_console=hide_console,
                    now_bar=now_bar_cfg,
                )

            loaded_apps: dict[str, Path] = {}
            raw_apps = raw.get("static_apps", {})
            if isinstance(raw_apps, dict):
                for app_id, app_entry in raw_apps.items():
                    if not isinstance(app_id, str) or not app_id.strip():
                        continue
                    if not isinstance(app_entry, dict):
                        continue
                    dir_raw = str(app_entry.get("directory", "")).strip()
                    if dir_raw:
                        loaded_apps[app_id.strip()] = Path(dir_raw).resolve()

            self._services = loaded
            self._static_apps = loaded_apps
            # Limpiar PIDs rastreados de servicios que ya no existan
            self._launched_pids = {
                sid: pid for sid, pid in self._launched_pids.items() if sid in loaded
            }
            logger.info(
                "services.json cargado correctamente (%d servicios, %d apps estáticas).",
                len(loaded),
                len(loaded_apps),
            )
            return True, f"Servicios recargados ({len(loaded)})."

    def get_static_app_dir(self, app_id: str) -> Path | None:
        with self._lock:
            return self._static_apps.get(app_id)

    def list_service_ids(self) -> list[str]:
        with self._lock:
            return list(self._services.keys())

    def get_definition(self, service_id: str) -> ServiceDefinition | None:
        with self._lock:
            return self._services.get(service_id)

    def _matches_process(self, proc: psutil.Process, svc: ServiceDefinition) -> bool:
        """Verifica de forma segura si un proceso de psutil corresponde al servicio."""
        if proc.pid == os.getpid():
            return False

        target_exe = _norm_path(svc.executable)
        target_name = svc.process_name.lower()
        is_generic = target_name in GENERIC_RUNTIMES

        try:
            info = proc.info
            status = info.get("status")
            if status == psutil.STATUS_ZOMBIE:
                return False

            proc_name = (info.get("name") or "").lower()
            proc_exe = info.get("exe")
            norm_proc_exe = _norm_path(proc_exe) if proc_exe else ""

            if is_generic and svc.args:
                if proc_name != target_name and norm_proc_exe != target_exe:
                    return False
                try:
                    cmdline = proc.cmdline()
                except (psutil.NoSuchProcess, psutil.AccessDenied, psutil.ZombieProcess):
                    return False
                cmd_args = [part.strip() for part in cmdline[1:]]
                cmd_args_lower = [part.lower() for part in cmd_args]
                cmd_args_norm = [_norm_path(part) for part in cmd_args]

                # 1. Verificar coincidencia del script principal (ruta absoluta o relativa en svc.cwd)
                primary_arg = svc.args[0]
                primary_norm = _norm_path(primary_arg)
                primary_name = Path(primary_arg).name.lower()
                script_matched = primary_norm in cmd_args_norm
                if not script_matched and primary_name in cmd_args_lower:
                    try:
                        proc_cwd = _norm_path(proc.cwd())
                        script_matched = proc_cwd == _norm_path(svc.cwd)
                    except (psutil.NoSuchProcess, psutil.AccessDenied, psutil.ZombieProcess):
                        script_matched = False
                if not script_matched:
                    return False

                # 2. Verificar coincidencia exacta de flags adicionales (ej. --mock vs modo real)
                expected_flags = {a.lower() for a in svc.args[1:] if a.startswith("-")}
                actual_flags = {a for a in cmd_args_lower if a.startswith("-")}
                return expected_flags == actual_flags

            if norm_proc_exe and norm_proc_exe == target_exe:
                return True
            if target_name and proc_name == target_name:
                return True
        except (psutil.NoSuchProcess, psutil.AccessDenied, psutil.ZombieProcess):
            return False
        return False

    def _find_matching_processes(self, svc: ServiceDefinition) -> list[psutil.Process]:
        """Devuelve todos los procesos activos coincidentes ordenados por antigüedad."""
        matches: list[tuple[float, psutil.Process]] = []
        seen_pids: set[int] = set()

        for proc in psutil.process_iter(["pid", "name", "exe", "create_time", "status"]):
            if proc.pid in seen_pids:
                continue
            if self._matches_process(proc, svc):
                seen_pids.add(proc.pid)
                create_time = proc.info.get("create_time") or 0.0
                matches.append((float(create_time), proc))

        matches.sort(key=lambda item: item[0])
        return [proc for _, proc in matches]

    def get_service_status(self, service_id: str) -> dict[str, Any] | None:
        """Consulta el estado actual de un servicio registrado."""
        with self._lock:
            svc = self._services.get(service_id)
            if svc is None:
                return None

            procs = self._find_matching_processes(svc)
            running = len(procs) > 0
            primary_pid = procs[0].pid if running else None
            if running and primary_pid is not None:
                self._launched_pids[service_id] = primary_pid
            else:
                self._launched_pids.pop(service_id, None)

            status: dict[str, Any] = {
                "running": running,
                "pid": primary_pid,
                "name": svc.name,
            }
            if svc.url_hint:
                status["url_hint"] = svc.url_hint
            return status

    def get_all_statuses(self) -> dict[str, dict[str, Any]]:
        """Consulta el estado en vivo de todos los servicios de la lista blanca."""
        with self._lock:
            result: dict[str, dict[str, Any]] = {}
            for service_id in self._services:
                st = self.get_service_status(service_id)
                if st is not None:
                    result[service_id] = st
            return result

    def start_service(self, service_id: str) -> dict[str, Any]:
        """Inicia un servicio de la lista blanca si aún no está en ejecución."""
        with self._lock:
            svc = self._services.get(service_id)
            if svc is None:
                logger.warning("Intento de iniciar servicio no registrado: %r", service_id)
                return {
                    "ok": False,
                    "service_id": service_id,
                    "running": False,
                    "pid": None,
                    "message": f"Servicio '{service_id}' no existe en services.json.",
                }

            existing = self._find_matching_processes(svc)
            if existing:
                pid = existing[0].pid
                self._launched_pids[service_id] = pid
                logger.info("Servicio '%s' ya estaba en ejecución (PID %d).", service_id, pid)
                return {
                    "ok": True,
                    "service_id": service_id,
                    "running": True,
                    "pid": pid,
                    "already_running": True,
                    "message": f"{svc.name} ya estaba en ejecución (PID {pid}).",
                }

            if not svc.executable.is_file():
                msg = f"No se encontró el ejecutable de '{svc.name}': {svc.executable}"
                logger.error(msg)
                return {
                    "ok": False,
                    "service_id": service_id,
                    "running": False,
                    "pid": None,
                    "message": msg,
                }

            cwd = svc.cwd if svc.cwd.is_dir() else svc.executable.parent
            command = [str(svc.executable), *svc.args]

            creationflags = 0
            if os.name == "nt":
                creationflags |= subprocess.CREATE_NEW_PROCESS_GROUP
                if svc.hide_console:
                    creationflags |= subprocess.CREATE_NO_WINDOW

            popen_kwargs: dict[str, Any] = {
                "cwd": str(cwd),
                "shell": False,
                "close_fds": True,
                "creationflags": creationflags,
            }
            if svc.hide_console:
                popen_kwargs["stdin"] = subprocess.DEVNULL
                popen_kwargs["stdout"] = subprocess.DEVNULL
                popen_kwargs["stderr"] = subprocess.DEVNULL

            try:
                proc = subprocess.Popen(command, **popen_kwargs)
            except OSError as exc:
                msg = f"Error al iniciar '{svc.name}': {exc}"
                logger.exception(msg)
                return {
                    "ok": False,
                    "service_id": service_id,
                    "running": False,
                    "pid": None,
                    "message": msg,
                }

            # Pequeña espera para confirmar arranque y capturar posibles procesos hijos
            time.sleep(0.35)
            exit_code = proc.poll()
            active_procs = self._find_matching_processes(svc)

            if active_procs:
                pid = active_procs[0].pid
                self._launched_pids[service_id] = pid
                logger.info("Servicio '%s' iniciado correctamente (PID %d).", service_id, pid)
                return {
                    "ok": True,
                    "service_id": service_id,
                    "running": True,
                    "pid": pid,
                    "already_running": False,
                    "message": f"{svc.name} iniciado (PID {pid}).",
                }

            if exit_code is None:
                self._launched_pids[service_id] = proc.pid
                logger.info("Servicio '%s' lanzado (PID %d).", service_id, proc.pid)
                return {
                    "ok": True,
                    "service_id": service_id,
                    "running": True,
                    "pid": proc.pid,
                    "already_running": False,
                    "message": f"{svc.name} iniciado (PID {proc.pid}).",
                }

            msg = f"{svc.name} finalizó inmediatamente tras iniciar (código {exit_code})."
            logger.warning(msg)
            return {
                "ok": False,
                "service_id": service_id,
                "running": False,
                "pid": None,
                "message": msg,
            }

    def stop_service(self, service_id: str, timeout_seconds: float = 5.0) -> dict[str, Any]:
        """Detiene ordenadamente un servicio y sus subprocesos."""
        with self._lock:
            svc = self._services.get(service_id)
            if svc is None:
                logger.warning("Intento de detener servicio no registrado: %r", service_id)
                return {
                    "ok": False,
                    "service_id": service_id,
                    "running": False,
                    "pid": None,
                    "message": f"Servicio '{service_id}' no existe en services.json.",
                }

            matches = self._find_matching_processes(svc)
            if not matches:
                self._launched_pids.pop(service_id, None)
                logger.info("Servicio '%s' ya estaba detenido.", service_id)
                return {
                    "ok": True,
                    "service_id": service_id,
                    "running": False,
                    "pid": None,
                    "already_stopped": True,
                    "message": f"{svc.name} ya estaba detenido.",
                }

            # Recolectar procesos coincidentes y sus subprocesos hijos (excluyendo este puente)
            targets_by_pid: dict[int, psutil.Process] = {}
            self_pid = os.getpid()
            for proc in matches:
                try:
                    for child in proc.children(recursive=True):
                        if child.pid != self_pid:
                            targets_by_pid[child.pid] = child
                except (psutil.NoSuchProcess, psutil.AccessDenied, psutil.ZombieProcess):
                    pass
                if proc.pid != self_pid:
                    targets_by_pid[proc.pid] = proc

            targets = list(targets_by_pid.values())

            for proc in targets:
                try:
                    proc.terminate()
                except (psutil.NoSuchProcess, psutil.AccessDenied, psutil.ZombieProcess):
                    pass

            _, alive = psutil.wait_procs(targets, timeout=timeout_seconds)

            if alive:
                logger.warning(
                    "Forzando cierre de %d proceso(s) restantes de '%s'.",
                    len(alive),
                    service_id,
                )
                for proc in alive:
                    try:
                        proc.kill()
                    except (psutil.NoSuchProcess, psutil.AccessDenied, psutil.ZombieProcess):
                        pass
                psutil.wait_procs(alive, timeout=2.0)

            remaining = self._find_matching_processes(svc)
            still_running = len(remaining) > 0
            if not still_running:
                self._launched_pids.pop(service_id, None)
                logger.info("Servicio '%s' detenido correctamente.", service_id)
                return {
                    "ok": True,
                    "service_id": service_id,
                    "running": False,
                    "pid": None,
                    "already_stopped": False,
                    "message": f"{svc.name} detenido correctamente.",
                }

            pid = remaining[0].pid
            msg = f"No se pudieron detener todos los procesos de {svc.name} (PID {pid})."
            logger.error(msg)
            return {
                "ok": False,
                "service_id": service_id,
                "running": True,
                "pid": pid,
                "message": msg,
            }

    def build_now_bar_payload(
        self,
        statuses: dict[str, dict[str, Any]],
        focus_service_id: str | None = None,
        pc_online: bool = True,
    ) -> dict[str, Any]:
        """Construye el bloque JSON now_bar compatible con la futura micro-APK."""
        if not pc_online:
            return {
                "active": False,
                "id": "pc-bridge",
                "mode": "metric",
                "title": "Navaja Suiza",
                "subtitle": "PC desconectado",
                "progress": None,
                "max": None,
                "accent": "#64748b",
            }

        with self._lock:
            target_id: str | None = None
            running_ids = [sid for sid, st in statuses.items() if st.get("running")]

            if focus_service_id and focus_service_id in self._services:
                target_id = focus_service_id
            elif running_ids:
                target_id = running_ids[0]

            if target_id and target_id in self._services:
                svc = self._services[target_id]
                is_running = bool(statuses.get(target_id, {}).get("running", False))
                nb = svc.now_bar
                title = str(nb.get("title") or svc.name)
                mode = str(nb.get("mode") or "metric")
                accent = str(nb.get("accent") or ("#22c55e" if is_running else "#64748b"))

                if is_running:
                    subtitle = str(nb.get("subtitle_running") or "Servidor activo en PC")
                    if focus_service_id is None and len(running_ids) > 1:
                        subtitle = f"{subtitle} (+{len(running_ids) - 1} más)"
                else:
                    subtitle = str(nb.get("subtitle_stopped") or "Servidor detenido")
                    accent = "#64748b"

                return {
                    "active": is_running,
                    "id": target_id,
                    "mode": mode,
                    "title": title,
                    "subtitle": subtitle,
                    "progress": None,
                    "max": None,
                    "accent": accent,
                }

            return {
                "active": False,
                "id": "pc-bridge",
                "mode": "metric",
                "title": "Navaja Suiza",
                "subtitle": "PC en línea · Sin servicios activos",
                "progress": None,
                "max": None,
                "accent": "#38bdf8",
            }
