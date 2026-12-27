<#
.SYNOPSIS
    Instala el entorno virtual, dependencias, configuración 100% local (HTTP+SSE),
    regla de Firewall en red privada y autoarranque silencioso en Windows para
    Navaja Suiza PC Bridge.

.PARAMETER Port
    Puerto TCP local en el que escuchará el puente (por defecto 8765).

.PARAMETER NoStart
    Configura todo pero no lanza el puente automáticamente al finalizar.

.PARAMETER SkipAutostart
    Instala .venv y config.local.json sin registrar el autoarranque en Startup.
#>
[CmdletBinding()]
param(
    [int]$Port = 0,
    [switch]$NoStart,
    [switch]$SkipAutostart
)

$ErrorActionPreference = "Stop"

$BridgeDir = $PSScriptRoot
$VenvDir = Join-Path $BridgeDir ".venv"
$VenvPython = Join-Path $VenvDir "Scripts\python.exe"
$VenvPythonw = Join-Path $VenvDir "Scripts\pythonw.exe"
$RequirementsPath = Join-Path $BridgeDir "requirements.txt"
$ConfigLocalPath = Join-Path $BridgeDir "config.local.json"
$BridgeScript = Join-Path $BridgeDir "bridge.py"
$StartupDir = [Environment]::GetFolderPath("Startup")
$ShortcutPath = Join-Path $StartupDir "NavajaSuizaBridge.lnk"

function Get-RandomHex {
    param([int]$NumBytes)
    $bytes = New-Object byte[] $NumBytes
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try {
        $rng.GetBytes($bytes)
    }
    finally {
        $rng.Dispose()
    }
    return ([System.BitConverter]::ToString($bytes) -replace "-", "").ToLowerInvariant()
}

function Find-PythonCommand {
    $candidates = @(
        @{ Exe = "python"; Prefix = @() },
        @{ Exe = "py"; Prefix = @("-3") }
    )

    foreach ($cand in $candidates) {
        $cmd = Get-Command $cand.Exe -ErrorAction SilentlyContinue
        if (-not $cmd) { continue }

        try {
            $checkArgs = $cand.Prefix + @("-c", "import sys; print(f'{sys.version_info.major}.{sys.version_info.minor}')")
            $verOutput = & $cand.Exe @checkArgs 2>$null
            if ($LASTEXITCODE -eq 0 -and $verOutput) {
                $verText = ($verOutput | Select-Object -First 1).Trim()
                $parts = $verText.Split(".")
                if ([int]$parts[0] -ge 3 -and [int]$parts[1] -ge 10) {
                    return @{
                        Exe     = $cand.Exe
                        Prefix  = $cand.Prefix
                        Version = $verText
                    }
                }
            }
        }
        catch {
            continue
        }
    }

    throw "No se encontró Python 3.10 o superior en el PATH. Instálalo desde python.org y vuelve a ejecutar este script."
}

function Stop-RunningBridge {
    $normalizedScript = $BridgeScript.ToLowerInvariant()
    $procs = Get-CimInstance Win32_Process -Filter "Name = 'pythonw.exe' OR Name = 'python.exe'" -ErrorAction SilentlyContinue |
        Where-Object {
            $_.CommandLine -and (
                $_.CommandLine.ToLowerInvariant().Contains($normalizedScript) -or
                ($_.CommandLine.ToLowerInvariant().Contains("bridge.py") -and $_.CommandLine.ToLowerInvariant().Contains($BridgeDir.ToLowerInvariant()))
            )
        }
    foreach ($p in $procs) {
        try {
            Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
        }
        catch {
        }
    }
}

function Get-PrimaryLanIp {
    $sock = $null
    try {
        $sock = New-Object System.Net.Sockets.Socket(
            [System.Net.Sockets.AddressFamily]::InterNetwork,
            [System.Net.Sockets.SocketType]::Dgram,
            [System.Net.Sockets.ProtocolType]::Udp
        )
        $sock.Connect("10.255.255.255", 1)
        $ip = ([System.Net.IPEndPoint]$sock.LocalEndPoint).Address.IPAddressToString
        if ($ip -and -not $ip.StartsWith("127.")) { return $ip }
    }
    catch {
    }
    finally {
        if ($sock) { $sock.Dispose() }
    }
    return "127.0.0.1"
}

function Test-IsAdmin {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

Write-Host ""
Write-Host "==============================================" -ForegroundColor Cyan
Write-Host "  Navaja Suiza - Instalador Local (HTTP+SSE)  " -ForegroundColor Cyan
Write-Host "==============================================" -ForegroundColor Cyan

# 1. Crear entorno virtual (.venv) si no existe
if (-not (Test-Path $VenvPython)) {
    $pyInfo = Find-PythonCommand
    Write-Host "[1/5] Creando entorno virtual con Python $($pyInfo.Version)..." -ForegroundColor Yellow
    $venvArgs = $pyInfo.Prefix + @("-m", "venv", $VenvDir)
    & $pyInfo.Exe @venvArgs
    if ($LASTEXITCODE -ne 0) {
        throw "Falló la creación del entorno virtual en $VenvDir."
    }
}
else {
    Write-Host "[1/5] Entorno virtual existente detectado en .venv" -ForegroundColor Green
}

# 2. Instalar dependencias mínimas (psutil, pystray, pillow)
Write-Host "[2/5] Instalando dependencias mínimas desde requirements.txt..." -ForegroundColor Yellow
& $VenvPython -m pip install --disable-pip-version-check -r $RequirementsPath
if ($LASTEXITCODE -ne 0) {
    throw "Error al instalar dependencias de requirements.txt."
}

# 3. Crear o migrar config.local.json conservando el token existente
$activePort = if ($Port -ge 1024 -and $Port -le 65535) { $Port } else { 8765 }
$needsSave = $false

if (-not (Test-Path $ConfigLocalPath)) {
    Write-Host "[3/5] Generando config.local.json con token aleatorio seguro..." -ForegroundColor Yellow
    $cfg = [ordered]@{
        host            = "0.0.0.0"
        port            = $activePort
        token           = Get-RandomHex -NumBytes 24
        enable_tray     = $true
        allowed_origins = @("*")
    }
    $needsSave = $true
}
else {
    Write-Host "[3/5] Revisando config.local.json existente..." -ForegroundColor Green
    $existing = Get-Content -Path $ConfigLocalPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $resolvedPort = if ($Port -ge 1024 -and $Port -le 65535) {
        $Port
    }
    elseif ($existing.PSObject.Properties["port"] -and $existing.port) {
        [int]$existing.port
    }
    else {
        8765
    }
    $resolvedHost = if ($existing.PSObject.Properties["host"] -and $existing.host) {
        [string]$existing.host
    }
    else {
        "0.0.0.0"
    }
    $resolvedToken = if ($existing.PSObject.Properties["token"] -and $existing.token) {
        [string]$existing.token
    }
    else {
        Get-RandomHex -NumBytes 24
    }
    $resolvedTray = if ($existing.PSObject.Properties["enable_tray"]) {
        [bool]$existing.enable_tray
    }
    else {
        $true
    }
    $resolvedOrigins = if ($existing.PSObject.Properties["allowed_origins"] -and $existing.allowed_origins) {
        @($existing.allowed_origins)
    }
    else {
        @("*")
    }

    $cfg = [ordered]@{
        host            = $resolvedHost
        port            = $resolvedPort
        token           = $resolvedToken
        enable_tray     = $resolvedTray
        allowed_origins = $resolvedOrigins
    }

    if (-not $existing.PSObject.Properties["port"] -or $Port -gt 0) {
        Write-Host "      Migrando config.local.json a modo 100% local (se conservó tu token)." -ForegroundColor Yellow
        $needsSave = $true
    }
}

if ($needsSave) {
    $jsonContent = $cfg | ConvertTo-Json -Depth 6
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($ConfigLocalPath, $jsonContent + [Environment]::NewLine, $utf8NoBom)
}

$activePort = [int]$cfg.port

# 4. Configurar regla de Windows Firewall para red Privada (permite acceso desde tu celular en el mismo Wi-Fi)
$fwRuleName = "NavajaSuiza-LocalBridge-TCP-$activePort"
Write-Host "[4/5] Verificando Firewall de Windows (puerto TCP $activePort en red Privada)..." -ForegroundColor Yellow
$existingRule = Get-NetFirewallRule -DisplayName $fwRuleName -ErrorAction SilentlyContinue
if ($existingRule) {
    Write-Host "      Regla de Firewall ya existe: $fwRuleName" -ForegroundColor Green
}
elseif (Test-IsAdmin) {
    New-NetFirewallRule -DisplayName $fwRuleName -Direction Inbound -Protocol TCP -LocalPort $activePort -Profile Private -Action Allow | Out-Null
    Write-Host "      Regla de Firewall creada (solo red Privada): $fwRuleName" -ForegroundColor Green
}
else {
    Write-Host "      [!] Ejecutado sin permisos de Administrador; no se pudo crear la regla de Firewall automáticamente." -ForegroundColor Yellow
    Write-Host "          Si tu celular no logra abrir la web en tu Wi-Fi, abre PowerShell como Administrador y ejecuta:" -ForegroundColor Yellow
    Write-Host "          New-NetFirewallRule -DisplayName `"$fwRuleName`" -Direction Inbound -Protocol TCP -LocalPort $activePort -Profile Private -Action Allow" -ForegroundColor White
}

# 5. Configurar autoarranque silencioso en Windows Startup
if (-not $SkipAutostart) {
    Write-Host "[5/5] Configurando autoarranque silencioso en Windows Startup..." -ForegroundColor Yellow
    if (-not (Test-Path $VenvPythonw)) {
        throw "No se encontró pythonw.exe en $VenvPythonw."
    }

    $wsh = New-Object -ComObject WScript.Shell
    $shortcut = $wsh.CreateShortcut($ShortcutPath)
    $shortcut.TargetPath = $VenvPythonw
    $shortcut.Arguments = "`"$BridgeScript`""
    $shortcut.WorkingDirectory = $BridgeDir
    $shortcut.WindowStyle = 7
    $shortcut.Description = "Navaja Suiza Local PC Bridge (HTTP+SSE)"
    $shortcut.Save()

    Write-Host "      Acceso directo creado en: $ShortcutPath" -ForegroundColor Green
}
else {
    Write-Host "[5/5] Autoarranque omitido por parámetro -SkipAutostart." -ForegroundColor DarkYellow
}

# Reiniciar y arrancar puente local en segundo plano
if (-not $NoStart) {
    Stop-RunningBridge
    Write-Host ""
    Write-Host "Iniciando Navaja Suiza Local Bridge en segundo plano (bandeja del sistema)..." -ForegroundColor Yellow
    Start-Sleep -Milliseconds 350
    Start-Process -FilePath $VenvPythonw -ArgumentList "`"$BridgeScript`"" -WorkingDirectory $BridgeDir -WindowStyle Hidden
    Start-Sleep -Milliseconds 700
    Write-Host "Puente local activo. Revisa el icono rojo con cruz blanca en tu bandeja del sistema." -ForegroundColor Green
}

$lanIp = Get-PrimaryLanIp
$hostName = $env:COMPUTERNAME

Write-Host ""
Write-Host "==============================================" -ForegroundColor Cyan
Write-Host "  Navaja Suiza 100% Local - Listo para usar" -ForegroundColor Green
Write-Host "==============================================" -ForegroundColor Cyan
Write-Host "Abre en tu celular (mismo Wi-Fi):" -ForegroundColor Cyan
Write-Host "  http://${lanIp}:${activePort}" -ForegroundColor White
Write-Host "  (alternativa mDNS: http://${hostName}.local:${activePort})" -ForegroundColor DarkGray
Write-Host ""
Write-Host "Token para pegar en #/settings:" -ForegroundColor Cyan
Write-Host "  $($cfg.token)" -ForegroundColor White
Write-Host ""
Write-Host "Configuración guardada en (NO subir a Git):"
Write-Host "  $ConfigLocalPath" -ForegroundColor DarkGray
Write-Host ""
