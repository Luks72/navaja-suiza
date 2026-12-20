<#
.SYNOPSIS
    Instala el entorno virtual, dependencias, configuración local y autoarranque
    silencioso en Windows para el puente PC de Navaja Suiza.

.PARAMETER NoStart
    Configura todo pero no lanza el puente automáticamente al finalizar.

.PARAMETER SkipAutostart
    Instala .venv y config.local.json sin registrar el autoarranque en Startup.
#>
[CmdletBinding()]
param(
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

# 3. Crear config.local.json con topic_base y token seguros si no existe
$generatedNewConfig = $false
if (-not (Test-Path $ConfigLocalPath)) {
    Write-Host "[3/4] Generando config.local.json con credenciales aleatorias seguras..." -ForegroundColor Yellow
    $cfg = Get-Content -Path $ConfigExamplePath -Raw -Encoding UTF8 | ConvertFrom-Json
    $cfg.topic_base = "navaja-suiza-" + (Get-RandomHex -NumBytes 8)
    $cfg.token = Get-RandomHex -NumBytes 24

    $jsonContent = $cfg | ConvertTo-Json -Depth 6
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($ConfigLocalPath, $jsonContent + [Environment]::NewLine, $utf8NoBom)
    $generatedNewConfig = $true
}
else {
    Write-Host "[3/4] Se conserva config.local.json existente (no se sobrescribió)." -ForegroundColor Green
}

$activeConfig = Get-Content -Path $ConfigLocalPath -Raw -Encoding UTF8 | ConvertFrom-Json

# 4. Configurar autoarranque silencioso en la carpeta Startup del usuario (sin ventana de consola)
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
    $shortcut.Description = "Navaja Suiza PC Bridge (ntfy.sh)"
    $shortcut.Save()

    Write-Host "      Acceso directo creado en: $ShortcutPath" -ForegroundColor Green
}
else {
    Write-Host "[4/4] Autoarranque omitido por parámetro -SkipAutostart." -ForegroundColor DarkYellow
}

# 5. Lanzar el puente en segundo plano (opcional)
if (-not $NoStart) {
    Write-Host ""
    Write-Host "Iniciando Navaja Suiza PC Bridge en segundo plano (bandeja del sistema)..." -ForegroundColor Yellow
    Start-Process -FilePath $VenvPythonw -ArgumentList "`"$BridgeScript`"" -WorkingDirectory $BridgeDir -WindowStyle Hidden
    Start-Sleep -Milliseconds 600
    Write-Host "Puente iniciado. Revisa el icono rojo con cruz blanca en tu bandeja del sistema." -ForegroundColor Green
}

Write-Host ""
Write-Host "==============================================" -ForegroundColor Cyan
Write-Host "  Instalación completada" -ForegroundColor Green
Write-Host "==============================================" -ForegroundColor Cyan
Write-Host "Archivo de configuración local (NO subir a Git):"
Write-Host "  $ConfigLocalPath" -ForegroundColor White
Write-Host ""
Write-Host "Datos para pegar en la web (#/settings):" -ForegroundColor Cyan
Write-Host "  topic_base : $($activeConfig.topic_base)" -ForegroundColor White
Write-Host "  token      : $($activeConfig.token)" -ForegroundColor White
if ($generatedNewConfig) {
    Write-Host ""
    Write-Host "Tip: guarda estos datos o usa Exportar JSON desde #/settings." -ForegroundColor DarkGray
}
Write-Host ""
