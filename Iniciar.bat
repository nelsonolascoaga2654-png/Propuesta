@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo No se encontro Node.js. Instala Node.js 22.13 o posterior y vuelve a intentar.
  pause
  exit /b 1
)

node -e "const [major, minor] = process.versions.node.split('.').map(Number); process.exit(major < 22 || (major === 22 && minor < 13) ? 1 : 0)"
if errorlevel 1 (
  echo Se requiere Node.js 22.13 o posterior.
  pause
  exit /b 1
)

if not exist "node_modules\vite" (
  echo Instalando dependencias de la aplicacion...
  call npm install
  if errorlevel 1 (
    echo No se pudieron instalar las dependencias.
    pause
    exit /b 1
  )
)

node -e "fetch('http://127.0.0.1:5173/').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
if errorlevel 1 (
  start "ControlPagos" /D "%~dp0" cmd /k "npm run dev"
  set "READY="
  for /l %%i in (1,1,30) do (
    node -e "fetch('http://127.0.0.1:5173/').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
    if not errorlevel 1 set "READY=1"
    if defined READY goto open_app
    timeout /t 1 /nobreak >nul
  )
  echo No se pudo iniciar la aplicacion. Revisa los errores en la ventana ControlPagos.
  pause
  exit /b 1
)

:open_app
start "" "http://127.0.0.1:5173/"
endlocal
