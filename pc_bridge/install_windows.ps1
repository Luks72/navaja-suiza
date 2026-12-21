<#
.SYNOPSIS
    Instala el entorno virtual, dependencias, configuración local MQTT (HiveMQ Cloud)
    y autoarranque silencioso en Windows para el puente PC de Navaja Suiza.

.PARAMETER MqttHost
    (Opcional) Dirección del broker MQTT (ej. abc123.ala.us-east-1.emqxsl.com).

.PARAMETER MqttUsername
    (Opcional) Usuario creado en Access Control / Authentication del broker.

.PARAMETER MqttPassword
    (Opcional) Contraseña del usuario MQTT.

.PARAMETER MqttWsPort
    (Opcional) Puerto WebSocket TLS (8084 en EMQX Cloud Serverless, 8884 en HiveMQ).

.PARAMETER NoStart
    Configura todo pero no lanza el puente automáticamente al finalizar.

.PARAMETER SkipAutostart
    Instala .venv y config.local.json sin registrar el autoarranque en Startup.
#>
[CmdletBinding()]
param(
    [string]$MqttHost = "",
    [string]$MqttUsername = "",
    [string]$MqttPassword = "",
    [int]$MqttWsPort = 0,
    [switch]$NoStart,
    [switch]$SkipAutostart
)

$ErrorActionPreference = "Stop"

$BridgeDir = $PSScriptRoot
$VenvDir = Join-Path $BridgeDir ".venv"
$VenvPython = Join-Path $VenvDir "Scripts\python.exe"
$VenvPythonw = Join-Path $VenvDir "Scripts\pythonw.exe"
$RequirementsPath = Join-Path $BridgeDir "requirements.txt"
$ConfigExamplePath = Join-Path $BridgeDir "config.example.json"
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

function Normalize-MqttHost {
    param([string]$RawHost)
    $h = ($RawHost -replace "^[a-zA-Z][a-zA-Z0-9+.-]*://", "").Trim()
    $h = ($h.Split("/")[0]).Split(":")[0]
    return $h.Trim()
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

Write-Host ""
Write-Host "==============================================" -ForegroundColor Cyan
Write-Host "  Navaja Suiza - Instalador de Puente PC      " -ForegroundColor Cyan
Write-Host "==============================================" -ForegroundColor Cyan

# 1. Crear entorno virtual (.venv) si no existe
if (-not (Test-Path $VenvPython)) {
    $pyInfo = Find-PythonCommand
    Write-Host "[1/4] Creando entorno virtual con Python $($pyInfo.Version)..." -ForegroundColor Yellow
    $venvArgs = $pyInfo.Prefix + @("-m", "venv", $VenvDir)
    & $pyInfo.Exe @venvArgs
    if ($LASTEXITCODE -ne 0) {
        throw "Falló la creación del entorno virtual en $VenvDir."
    }
}
else {
    Write-Host "[1/4] Entorno virtual existente detectado en .venv" -ForegroundColor Green
}

# 2. Instalar dependencias mínimas
Write-Host "[2/4] Instalando dependencias desde requirements.txt..." -ForegroundColor Yellow
& $VenvPython -m pip install --disable-pip-version-check -r $RequirementsPath
if ($LASTEXITCODE -ne 0) {
    throw "Error al instalar dependencias de requirements.txt."
}

# 3. Crear o migrar config.local.json conservando topic_base y token
$exampleCfg = Get-Content -Path $ConfigExamplePath -Raw -Encoding UTF8 | ConvertFrom-Json
$needsSave = $false

if (-not (Test-Path $ConfigLocalPath)) {
    Write-Host "[3/4] Generando config.local.json con topic_base y token seguros..." -ForegroundColor Yellow
    $cfg = [ordered]@{
        mqtt_host         = $exampleCfg.mqtt_host
        mqtt_port         = 8883
        mqtt_ws_port      = 8084
        mqtt_username     = $exampleCfg.mqtt_username
        mqtt_password     = $exampleCfg.mqtt_password
        topic_base        = "navaja-suiza-" + (Get-RandomHex -NumBytes 8)
        token             = Get-RandomHex -NumBytes 24
        enable_tray       = $true
        keepalive_seconds = 45
    }
    $needsSave = $true
}
else {
    Write-Host "[3/4] Revisando config.local.json existente..." -ForegroundColor Green
    $existing = Get-Content -Path $ConfigLocalPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $cfg = [ordered]@{
        mqtt_host         = if ($existing.PSObject.Properties["mqtt_host"] -and $existing.mqtt_host) { [string]$existing.mqtt_host } else { [string]$exampleCfg.mqtt_host }
        mqtt_port         = if ($existing.PSObject.Properties["mqtt_port"] -and $existing.mqtt_port) { [int]$existing.mqtt_port } else { 8883 }
        mqtt_ws_port      = if ($existing.PSObject.Properties["mqtt_ws_port"] -and $existing.mqtt_ws_port) { [int]$existing.mqtt_ws_port } else { 8084 }
        mqtt_username     = if ($existing.PSObject.Properties["mqtt_username"] -and $existing.mqtt_username) { [string]$existing.mqtt_username } else { [string]$exampleCfg.mqtt_username }
        mqtt_password     = if ($existing.PSObject.Properties["mqtt_password"] -and $existing.mqtt_password) { [string]$existing.mqtt_password } else { [string]$exampleCfg.mqtt_password }
        topic_base        = if ($existing.PSObject.Properties["topic_base"] -and $existing.topic_base) { [string]$existing.topic_base } else { "navaja-suiza-" + (Get-RandomHex -NumBytes 8) }
        token             = if ($existing.PSObject.Properties["token"] -and $existing.token) { [string]$existing.token } else { Get-RandomHex -NumBytes 24 }
        enable_tray       = if ($existing.PSObject.Properties["enable_tray"]) { [bool]$existing.enable_tray } else { $true }
        keepalive_seconds = if ($existing.PSObject.Properties["keepalive_seconds"] -and $existing.keepalive_seconds) { [int]$existing.keepalive_seconds } else { 45 }
    }
    if (-not $existing.PSObject.Properties["mqtt_host"]) {
        Write-Host "      Migrando config.local.json al formato MQTT (se conservaron tu topic_base y token)." -ForegroundColor Yellow
        $needsSave = $true
    }
}

if ($MqttHost.Trim()) {
    $cfg.mqtt_host = Normalize-MqttHost -RawHost $MqttHost
    if ($MqttWsPort -gt 0) {
        $cfg.mqtt_ws_port = $MqttWsPort
    }
    elseif ($cfg.mqtt_host -match "emqx") {
        $cfg.mqtt_ws_port = 8084
    }
    elseif ($cfg.mqtt_host -match "hivemq") {
        $cfg.mqtt_ws_port = 8884
    }
    $needsSave = $true
}
elseif ($MqttWsPort -gt 0) {
    $cfg.mqtt_ws_port = $MqttWsPort
    $needsSave = $true
}
if ($MqttUsername.Trim()) {
    $cfg.mqtt_username = $MqttUsername.Trim()
    $needsSave = $true
}
if ($MqttPassword.Trim()) {
    $cfg.mqtt_password = $MqttPassword.Trim()
    $needsSave = $true
}

if ($needsSave) {
    $jsonContent = $cfg | ConvertTo-Json -Depth 6
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($ConfigLocalPath, $jsonContent + [Environment]::NewLine, $utf8NoBom)
}

$mqttReady = (
    $cfg.mqtt_host -and (-not $cfg.mqtt_host.StartsWith("tu-cluster")) -and
    $cfg.mqtt_username -and (-not $cfg.mqtt_username.StartsWith("tu-usuario")) -and
    $cfg.mqtt_password -and (-not $cfg.mqtt_password.StartsWith("tu-password"))
)

# 4. Configurar autoarranque silencioso en Windows Startup
if (-not $SkipAutostart) {
    Write-Host "[4/4] Configurando autoarranque silencioso en Windows Startup..." -ForegroundColor Yellow
    if (-not (Test-Path $VenvPythonw)) {
        throw "No se encontró pythonw.exe en $VenvPythonw."
    }

    $wsh = New-Object -ComObject WScript.Shell
    $shortcut = $wsh.CreateShortcut($ShortcutPath)
    $shortcut.TargetPath = $VenvPythonw
    $shortcut.Arguments = "`"$BridgeScript`""
    $shortcut.WorkingDirectory = $BridgeDir
    $shortcut.WindowStyle = 7
    $shortcut.Description = "Navaja Suiza PC Bridge (MQTT TLS)"
    $shortcut.Save()

    Write-Host "      Acceso directo creado en: $ShortcutPath" -ForegroundColor Green
}
else {
    Write-Host "[4/4] Autoarranque omitido por parámetro -SkipAutostart." -ForegroundColor DarkYellow
}

# 5. Reiniciar/iniciar puente solo si las credenciales MQTT ya están configuradas
if (-not $NoStart) {
    Stop-RunningBridge
    if ($mqttReady) {
        Write-Host ""
        Write-Host "Iniciando Navaja Suiza PC Bridge en segundo plano (bandeja del sistema)..." -ForegroundColor Yellow
        Start-Sleep -Milliseconds 400
        Start-Process -FilePath $VenvPythonw -ArgumentList "`"$BridgeScript`"" -WorkingDirectory $BridgeDir -WindowStyle Hidden
        Start-Sleep -Milliseconds 700
        Write-Host "Puente iniciado. Revisa el icono rojo con cruz blanca en tu bandeja del sistema." -ForegroundColor Green
    }
    else {
        Write-Host ""
        Write-Host "[!] Aún faltan tus datos del broker MQTT (EMQX Cloud Serverless) en config.local.json." -ForegroundColor Yellow
        Write-Host "    Complétalos o vuelve a ejecutar este script pasando:" -ForegroundColor Yellow
        Write-Host "    -MqttHost <cluster> -MqttUsername <usuario> -MqttPassword <clave>" -ForegroundColor White
    }
}

Write-Host ""
Write-Host "==============================================" -ForegroundColor Cyan
Write-Host "  Resumen de configuración local" -ForegroundColor Green
Write-Host "==============================================" -ForegroundColor Cyan
Write-Host "Archivo (NO subir a Git): $ConfigLocalPath"
Write-Host ""
Write-Host "  mqtt_host     : $($cfg.mqtt_host)" -ForegroundColor White
Write-Host "  mqtt_ws_port  : $($cfg.mqtt_ws_port)" -ForegroundColor White
Write-Host "  mqtt_username : $($cfg.mqtt_username)" -ForegroundColor White
Write-Host "  topic_base    : $($cfg.topic_base)" -ForegroundColor White
Write-Host "  token         : $($cfg.token)" -ForegroundColor White
Write-Host ""
Write-Host "Tip: puedes importar el contenido completo de config.local.json en #/settings de la web." -ForegroundColor DarkGray
Write-Host ""
