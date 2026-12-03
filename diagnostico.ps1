# diagnostico.ps1 - ControlAsistencia
# Solo consulta: no modifica archivos, contenedores, volumenes ni datos.

$ErrorActionPreference = "Continue"
$Container = "asistencia_db"
$ExpectedPort = 5433
$Errors = 0
$Warnings = 0

function Section($s) { Write-Host "`n===== $s =====" -ForegroundColor Cyan }
function OK($s) { Write-Host "[OK] $s" -ForegroundColor Green }
function Warn($s) { $script:Warnings++; Write-Host "[AVISO] $s" -ForegroundColor Yellow }
function Fail($s) { $script:Errors++; Write-Host "[ERROR] $s" -ForegroundColor Red }

Write-Host "DIAGNOSTICO CONTROLASISTENCIA - $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')" -ForegroundColor Cyan
Write-Host "Modo de solo lectura: no se aplicaran reparaciones."

Section "1. DOCKER"
$docker = Get-Command docker -ErrorAction SilentlyContinue
$dockerOk = $false
if ($docker) {
    docker --version
    if ($LASTEXITCODE -eq 0) { $dockerOk = $true; OK "Docker disponible." }
    else { Fail "Docker no responde. Abre Docker Desktop y vuelve a probar." }
} else { Fail "No se encuentra el comando docker." }

Section "2. CONTENEDOR POSTGRESQL"
$running = $false
if ($dockerOk) {
    $state = docker inspect -f '{{.State.Status}}' $Container 2>$null
    if ($LASTEXITCODE -ne 0) {
        Fail "No existe el contenedor '$Container'. Contenedores encontrados:"
        docker ps -a --format "table {{.Names}}\t{{.Image}}\t{{.Status}}\t{{.Ports}}"
    } elseif ($state -eq "running") {
        $running = $true
        OK "Contenedor $Container activo."
        docker ps --filter "name=^/$Container$" --format "Nombre: {{.Names}} | Estado: {{.Status}} | Puertos: {{.Ports}}"
    } else {
        Fail "El contenedor existe, pero esta en estado: $state"
        docker logs --tail 30 $Container
    }
}

Section "3. PUERTO PUBLICADO Y CONEXION TCP"
if ($running) {
    $published = docker port $Container 5432/tcp 2>$null
    if ($published) {
        Write-Host "Publicacion: $published"
        $portMatch = [regex]::Match([string]$published, ':(\d+)(?:\s|$)')

if ($portMatch.Success) {
    $ExpectedPort = [int]$portMatch.Groups[1].Value
    Write-Host "Puerto detectado: $ExpectedPort" -ForegroundColor Green
}
else {
    Write-Host "No se pudo identificar el puerto publicado." -ForegroundColor Red
}
        OK "Puerto externo detectado: $ExpectedPort"
        $tcp = Test-NetConnection 127.0.0.1 -Port $ExpectedPort -WarningAction SilentlyContinue
        if ($tcp.TcpTestSucceeded) { OK "127.0.0.1:$ExpectedPort acepta conexiones TCP." }
        else { Fail "No responde 127.0.0.1:$ExpectedPort." }
    } else { Fail "No se detecto el mapeo del puerto interno 5432." }
} else { Warn "Se omite la prueba TCP porque el contenedor no esta activo." }

Section "4. DISPONIBILIDAD DE POSTGRESQL"
if ($running) {
    $ready = docker exec $Container pg_isready 2>&1
    if ($LASTEXITCODE -eq 0) { OK "PostgreSQL responde: $ready" }
    else { Fail "PostgreSQL no confirma disponibilidad: $ready" }
} else { Warn "No se puede ejecutar pg_isready." }

Section "5. DATABASE_URL (SIN MOSTRAR CREDENCIALES)"
$dbUrl = $env:DATABASE_URL
$source = "variable de entorno de esta terminal"
if (-not $dbUrl) {
    $files = @((Join-Path (Get-Location) ".env"), (Join-Path (Get-Location) "backend\.env"))
    foreach ($f in $files) {
        if (Test-Path $f) {
            $line = Get-Content $f | Where-Object { $_ -match '^\s*DATABASE_URL\s*=' } | Select-Object -First 1
            if ($line) {
                $dbUrl = ($line -replace '^\s*DATABASE_URL\s*=\s*', '').Trim().Trim('"').Trim("'")
                $source = $f
                break
            }
        }
    }
}
if ($dbUrl) {
    try {
        $clean = $dbUrl -replace '^postgresql\+[^:]+://', 'postgresql://'
        $u = [uri]$clean
        Write-Host "Origen: $source"
        Write-Host "Host: $($u.Host) | Puerto: $($u.Port) | Base: $($u.AbsolutePath.TrimStart('/'))"
        if ($u.Port -eq $ExpectedPort) { OK "El puerto coincide con Docker." }
        else { Fail "DATABASE_URL usa puerto $($u.Port), pero Docker publica $ExpectedPort." }
    } catch { Warn "Se encontro DATABASE_URL, pero no se pudo interpretar. Su contenido se oculta por seguridad." }
} else {
    Warn "No se encontro DATABASE_URL en la terminal ni en .env de la carpeta actual/backend. Puede cargarse desde otro archivo."
}

Section "6. BACKEND FASTAPI"
try {
    $r = Invoke-WebRequest "http://127.0.0.1:8000/docs" -UseBasicParsing -TimeoutSec 4
    OK "FastAPI responde en /docs: HTTP $($r.StatusCode)."
} catch { Fail "FastAPI no responde en http://127.0.0.1:8000/docs. Comprueba Uvicorn." }

Section "7. FRONTEND VITE"
try {
    $r = Invoke-WebRequest "http://127.0.0.1:5173" -UseBasicParsing -TimeoutSec 4
    OK "Frontend responde en puerto 5173: HTTP $($r.StatusCode)."
} catch { Warn "No se detecto Vite en puerto 5173. Puede estar detenido o usar otro puerto." }

Section "RESUMEN"
Write-Host "Errores: $Errors | Avisos: $Warnings"
Write-Host "Comparte el resultado para analizarlo. No ejecutes comandos destructivos."
Write-Host "Este script no valida contrasenas ni modifica la base de datos."
