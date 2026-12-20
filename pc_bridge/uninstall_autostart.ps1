<#
.SYNOPSIS
    Elimina el autoarranque de Navaja Suiza PC Bridge en Windows y detiene
    cualquier instancia activa del puente.

.PARAMETER KeepRunning
    Quita solo el autoarranque sin detener la instancia actualmente en ejecución.
#>
[CmdletBinding()]
param(
    [switch]$KeepRunning
)

$ErrorActionPreference = "Stop"

$BridgeDir = $PSScriptRoot
$BridgeScript = Join-Path $BridgeDir "bridge.py"
$StartupDir = [Environment]::GetFolderPath("Startup")
$ShortcutPath = Join-Path $StartupDir "NavajaSuizaBridge.lnk"
$ScheduledTaskName = "NavajaSuizaBridge"

Write-Host ""
Write-Host "==============================================" -ForegroundColor Cyan
Write-Host "  Navaja Suiza - Desinstalar autoarranque     " -ForegroundColor Cyan
Write-Host "==============================================" -ForegroundColor Cyan

# 1. Quitar acceso directo de Startup
if (Test-Path $ShortcutPath) {
    Remove-Item -Path $ShortcutPath -Force
    Write-Host "[OK] Acceso directo eliminado: $ShortcutPath" -ForegroundColor Green
}
else {
    Write-Host "[--] No existía acceso directo en Startup." -ForegroundColor DarkGray
}

# 2. Quitar tarea programada si existiera
try {
    $task = Get-ScheduledTask -TaskName $ScheduledTaskName -ErrorAction SilentlyContinue
    if ($task) {
        Unregister-ScheduledTask -TaskName $ScheduledTaskName -Confirm:$false
        Write-Host "[OK] Tarea programada '$ScheduledTaskName' eliminada." -ForegroundColor Green
    }
}
catch {
    # Ignorar si el módulo ScheduledTasks no está disponible o no existe la tarea
}

# 3. Detener instancia activa de bridge.py de esta carpeta (si no se pasó -KeepRunning)
if (-not $KeepRunning) {
    $normalizedScript = $BridgeScript.ToLowerInvariant()
    $procs = Get-CimInstance Win32_Process -Filter "Name = 'pythonw.exe' OR Name = 'python.exe'" -ErrorAction SilentlyContinue |
        Where-Object {
            $_.CommandLine -and (
                $_.CommandLine.ToLowerInvariant().Contains($normalizedScript) -or
                ($_.CommandLine.ToLowerInvariant().Contains("bridge.py") -and $_.CommandLine.ToLowerInvariant().Contains($BridgeDir.ToLowerInvariant()))
            )
        }

    if ($procs) {
        foreach ($p in $procs) {
            try {
                Stop-Process -Id $p.ProcessId -Force -ErrorAction Stop
                Write-Host "[OK] Proceso del puente detenido (PID $($p.ProcessId))." -ForegroundColor Green
            }
            catch {
                Write-Host "[!] No se pudo detener PID $($p.ProcessId): $_" -ForegroundColor Yellow
            }
        }
    }
    else {
        Write-Host "[--] No había instancias activas de Navaja Suiza PC Bridge." -ForegroundColor DarkGray
    }
}

Write-Host ""
Write-Host "Listo. Tus archivos config.local.json, services.json y .venv fueron conservados." -ForegroundColor Cyan
Write-Host ""
