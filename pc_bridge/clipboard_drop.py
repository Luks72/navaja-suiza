"""Portapapeles bidireccional de Windows (ctypes puro) + LAN Drop por streaming.

Cero dependencias externas adicionales:
- Usa user32/kernel32 con punteros seguros para Python 64-bit (CF_UNICODETEXT).
- LAN Drop transmite archivos en bloques de 64 KB para mantener RAM mínima
  incluso al transferir videos o ISOs grandes por Wi-Fi local.
"""

from __future__ import annotations

import ctypes
import ctypes.wintypes
import ntpath
import os
import re
import threading
import time
from collections import deque
from pathlib import Path
from typing import Any

CF_UNICODETEXT = 13
GMEM_MOVEABLE = 0x0002
MAX_CLIPBOARD_CHARS = 524_288  # 512 KB de texto máximo
DEFAULT_MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024  # 2 GiB
STREAM_CHUNK_SIZE = 65_536  # 64 KB

_INVALID_WIN_CHARS_RE = re.compile(r'[<>:"/\\|?*\x00-\x1f]')
_CLIPBOARD_LOCK = threading.Lock()
_CLIPBOARD_HISTORY: deque[dict[str, Any]] = deque(maxlen=8)

if os.name == "nt":
    _user32 = ctypes.WinDLL("user32", use_last_error=True)
    _kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

    _user32.OpenClipboard.argtypes = [ctypes.wintypes.HWND]
    _user32.OpenClipboard.restype = ctypes.wintypes.BOOL
    _user32.CloseClipboard.argtypes = []
    _user32.CloseClipboard.restype = ctypes.wintypes.BOOL
    _user32.EmptyClipboard.argtypes = []
    _user32.EmptyClipboard.restype = ctypes.wintypes.BOOL
    _user32.IsClipboardFormatAvailable.argtypes = [ctypes.wintypes.UINT]
    _user32.IsClipboardFormatAvailable.restype = ctypes.wintypes.BOOL
    _user32.GetClipboardData.argtypes = [ctypes.wintypes.UINT]
    _user32.GetClipboardData.restype = ctypes.c_void_p
    _user32.SetClipboardData.argtypes = [ctypes.wintypes.UINT, ctypes.c_void_p]
    _user32.SetClipboardData.restype = ctypes.c_void_p

    _kernel32.GlobalAlloc.argtypes = [ctypes.wintypes.UINT, ctypes.c_size_t]
    _kernel32.GlobalAlloc.restype = ctypes.c_void_p
    _kernel32.GlobalLock.argtypes = [ctypes.c_void_p]
    _kernel32.GlobalLock.restype = ctypes.c_void_p
    _kernel32.GlobalUnlock.argtypes = [ctypes.c_void_p]
    _kernel32.GlobalUnlock.restype = ctypes.wintypes.BOOL
    _kernel32.GlobalFree.argtypes = [ctypes.c_void_p]
    _kernel32.GlobalFree.restype = ctypes.c_void_p


def _open_clipboard_with_retry(attempts: int = 8, delay: float = 0.025) -> bool:
    for _ in range(attempts):
        if _user32.OpenClipboard(None):
            return True
        time.sleep(delay)
    return False


def _record_history(text: str, source: str) -> None:
    cleaned = text.strip()
    if not cleaned:
        return
    preview = text if len(text) <= 4096 else text[:4096]
    if _CLIPBOARD_HISTORY and _CLIPBOARD_HISTORY[0]["text"] == preview:
        _CLIPBOARD_HISTORY[0]["timestamp"] = int(time.time())
        return
    _CLIPBOARD_HISTORY.appendleft(
        {
            "text": preview,
            "truncated": len(text) > 4096,
            "source": source,
            "timestamp": int(time.time()),
        }
    )


def get_clipboard_history() -> list[dict[str, Any]]:
    with _CLIPBOARD_LOCK:
        return list(_CLIPBOARD_HISTORY)


def get_clipboard_text() -> str:
    """Lee el texto Unicode actual del portapapeles de Windows."""
    if os.name != "nt":
        raise RuntimeError("El portapapeles nativo solo está soportado en Windows.")

    with _CLIPBOARD_LOCK:
        if not _open_clipboard_with_retry():
            raise OSError("No se pudo abrir el portapapeles de Windows (ocupado por otra app).")
        try:
            if not _user32.IsClipboardFormatAvailable(CF_UNICODETEXT):
                return ""
            handle = _user32.GetClipboardData(CF_UNICODETEXT)
            if not handle:
                return ""
            ptr = _kernel32.GlobalLock(handle)
            if not ptr:
                return ""
            try:
                text = ctypes.wstring_at(ptr)
            finally:
                _kernel32.GlobalUnlock(handle)
        finally:
            _user32.CloseClipboard()

        if len(text) > MAX_CLIPBOARD_CHARS:
            text = text[:MAX_CLIPBOARD_CHARS]
        if text:
            _record_history(text, source="pc")
        return text


def set_clipboard_text(text: str) -> str:
    """Escribe texto Unicode en el portapapeles de Windows."""
    if os.name != "nt":
        raise RuntimeError("El portapapeles nativo solo está soportado en Windows.")

    if not isinstance(text, str):
        raise ValueError("El contenido del portapapeles debe ser texto.")
    if len(text) > MAX_CLIPBOARD_CHARS:
        raise ValueError(f"El texto excede el máximo permitido ({MAX_CLIPBOARD_CHARS} caracteres).")

    # Normaliza saltos de línea a CRLF para compatibilidad con apps de Windows
    normalized = text.replace("\r\n", "\n").replace("\r", "\n").replace("\n", "\r\n")
    raw_utf16 = (normalized + "\x00").encode("utf-16-le")

    with _CLIPBOARD_LOCK:
        if not _open_clipboard_with_retry():
            raise OSError("No se pudo abrir el portapapeles de Windows (ocupado por otra app).")
        try:
            if not _user32.EmptyClipboard():
                raise OSError("No se pudo limpiar el portapapeles de Windows.")

            h_mem = _kernel32.GlobalAlloc(GMEM_MOVEABLE, len(raw_utf16))
            if not h_mem:
                raise MemoryError("GlobalAlloc falló al asignar memoria del portapapeles.")

            ptr = _kernel32.GlobalLock(h_mem)
            if not ptr:
                _kernel32.GlobalFree(h_mem)
                raise OSError("GlobalLock falló al preparar el portapapeles.")

            try:
                ctypes.memmove(ptr, raw_utf16, len(raw_utf16))
            finally:
                _kernel32.GlobalUnlock(h_mem)

            if not _user32.SetClipboardData(CF_UNICODETEXT, h_mem):
                _kernel32.GlobalFree(h_mem)
                raise OSError("SetClipboardData falló al escribir en el portapapeles.")
        finally:
            _user32.CloseClipboard()

        _record_history(text, source="mobile")
        return text


def sanitize_filename(raw_name: str) -> str:
    """Sanea un nombre de archivo eliminando rutas, caracteres ilegales y colisiones."""
    name = ntpath.basename(str(raw_name or "").replace("/", "\\")).strip()
    name = _INVALID_WIN_CHARS_RE.sub("_", name).strip(" .")
    if not name or name in (".", ".."):
        name = f"archivo_{int(time.time())}.bin"
    if len(name) > 180:
        stem, ext = os.path.splitext(name)
        name = f"{stem[:180 - len(ext)]}{ext}"
    return name


class LanDropManager:
    """Gestiona la carpeta compartida LAN Drop con streaming seguro de archivos."""

    def __init__(
        self,
        drop_dir: Path | None = None,
        max_upload_bytes: int = DEFAULT_MAX_UPLOAD_BYTES,
    ) -> None:
        default_dir = Path.home() / "Downloads" / "NavajaSuizaDrop"
        self.drop_dir = (drop_dir or default_dir).resolve()
        self.max_upload_bytes = max(1_048_576, int(max_upload_bytes))
        self._lock = threading.Lock()
        self.drop_dir.mkdir(parents=True, exist_ok=True)

    def ensure_dir(self) -> Path:
        self.drop_dir.mkdir(parents=True, exist_ok=True)
        return self.drop_dir

    def _unique_target_path(self, safe_name: str) -> Path:
        self.ensure_dir()
        candidate = (self.drop_dir / safe_name).resolve()
        if not candidate.is_relative_to(self.drop_dir):
            raise ValueError("Nombre de archivo fuera del directorio permitido.")
        if not candidate.exists():
            return candidate

        stem = candidate.stem
        suffix = candidate.suffix
        counter = 1
        while True:
            alt = (self.drop_dir / f"{stem} ({counter}){suffix}").resolve()
            if not alt.exists():
                return alt
            counter += 1

    def resolve_existing_file(self, raw_name: str) -> Path | None:
        """Resuelve de forma segura un archivo existente dentro de drop_dir."""
        self.ensure_dir()
        clean = ntpath.basename(str(raw_name or "").replace("/", "\\"))
        if not clean or clean in (".", ".."):
            return None
        candidate = (self.drop_dir / clean).resolve()
        if not candidate.is_relative_to(self.drop_dir):
            return None
        if not candidate.is_file():
            return None
        return candidate

    def list_files(self) -> list[dict[str, Any]]:
        """Lista los archivos en LAN Drop ordenados del más reciente al más antiguo."""
        self.ensure_dir()
        items: list[dict[str, Any]] = []
        try:
            for entry in self.drop_dir.iterdir():
                if not entry.is_file() or entry.name.endswith(".part"):
                    continue
                try:
                    stat = entry.stat()
                except OSError:
                    continue
                items.append(
                    {
                        "name": entry.name,
                        "size": int(stat.st_size),
                        "modified": int(stat.st_mtime),
                    }
                )
        except OSError:
            return []

        items.sort(key=lambda item: item["modified"], reverse=True)
        return items

    def save_stream(self, raw_name: str, stream: Any, content_length: int) -> dict[str, Any]:
        """Guarda un archivo leyendo exactamente content_length bytes en bloques de 64 KB."""
        if content_length < 0 or content_length > self.max_upload_bytes:
            raise ValueError(
                f"Tamaño inválido (máximo {self.max_upload_bytes // (1024 * 1024)} MB)."
            )

        safe_name = sanitize_filename(raw_name)
        with self._lock:
            target = self._unique_target_path(safe_name)
            temp_path = target.with_name(f".{target.name}.{int(time.time() * 1000)}.part")

        written = 0
        try:
            with temp_path.open("wb") as out_fh:
                remaining = content_length
                while remaining > 0:
                    chunk = stream.read(min(STREAM_CHUNK_SIZE, remaining))
                    if not chunk:
                        raise IOError("Conexión interrumpida antes de completar el archivo.")
                    out_fh.write(chunk)
                    written += len(chunk)
                    remaining -= len(chunk)
            temp_path.replace(target)
        except Exception:
            try:
                if temp_path.exists():
                    temp_path.unlink()
            except OSError:
                pass
            raise

        stat = target.stat()
        return {
            "name": target.name,
            "size": int(stat.st_size),
            "modified": int(stat.st_mtime),
            "path": str(target),
        }

    def delete_file(self, raw_name: str) -> bool:
        target = self.resolve_existing_file(raw_name)
        if target is None:
            return False
        try:
            target.unlink()
            return True
        except OSError:
            return False
