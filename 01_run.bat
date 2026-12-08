@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"

set "MODE=%~1"
if "%MODE%"=="" (
    echo ==============================================================
    echo   Office of Agents Launcher
    echo ==============================================================
    echo   [1] Web Mode       ^(Browser http://localhost:5173 + Node server^)
    echo   [2] Desktop Dev    ^(Tauri window with Vite hot-reload^)
    echo   [3] Desktop Exe    ^(Launch built office-of-agents-desktop.exe^)
    echo   [4] Build Desktop  ^(Compile release .exe + .msi installers^)
    echo   [5] Run Tests      ^(Rust + Node test suites^)
    echo ==============================================================
    set /p "CHOICE=Select [1-5] (default 1): "
    if "!CHOICE!"=="" set "CHOICE=1"
    if "!CHOICE!"=="1" set "MODE=web"
    if "!CHOICE!"=="2" set "MODE=dev"
    if "!CHOICE!"=="3" set "MODE=run"
    if "!CHOICE!"=="4" set "MODE=build"
    if "!CHOICE!"=="5" set "MODE=test"
)

if /I "%MODE%"=="web" (
    echo [Web] Starting Vite ^(:5173^) + Node Bridge ^(:4310^)...
    echo [Web] Open http://localhost:5173 in your browser.
    start "" "http://localhost:5173"
    call npm run dev
    exit /b %ERRORLEVEL%
)

if /I "%MODE%"=="run" (
    set "EXE_PATH=%~dp0src-tauri\target\release\office-of-agents-desktop.exe"
    if not exist "!EXE_PATH!" (
        echo [ERROR] Release binary not found: !EXE_PATH!
        echo Run "01_run.bat build" first.
        exit /b 1
    )
    start "" "!EXE_PATH!"
    exit /b 0
)

if /I not "%MODE%"=="dev" if /I not "%MODE%"=="build" if /I not "%MODE%"=="test" if /I not "%MODE%"=="check" (
    echo Usage: 01_run.bat [web^|dev^|run^|build^|test^|check]
    echo   web   - Start Web UI ^(http://localhost:5173^) + Node backend ^(:4310^)
    echo   dev   - Start Tauri desktop app in hot-reload dev mode
    echo   run   - Launch prebuilt release desktop binary ^(.exe^)
    echo   build - Build release desktop binary and Windows installers ^(.exe / .msi^)
    echo   test  - Run Rust + Node test suites
    echo   check - Print resolved Cargo, Rustc, and MSVC toolchain paths
    exit /b 1
)

REM --- 1. Resolve Cargo / Rustup ---
if exist "%USERPROFILE%\.cargo\bin\cargo.exe" (
    set "PATH=%USERPROFILE%\.cargo\bin;%PATH%"
)

REM --- 2. Resolve Visual Studio 2022 MSVC + Windows SDK environment ---
set "VCVARS="
for %%E in (Community Professional Enterprise BuildTools) do (
    if exist "C:\Program Files\Microsoft Visual Studio\2022\%%E\VC\Auxiliary\Build\vcvars64.bat" (
        set "VCVARS=C:\Program Files\Microsoft Visual Studio\2022\%%E\VC\Auxiliary\Build\vcvars64.bat"
    )
    if not defined VCVARS if exist "C:\Program Files (x86)\Microsoft Visual Studio\2022\%%E\VC\Auxiliary\Build\vcvars64.bat" (
        set "VCVARS=C:\Program Files (x86)\Microsoft Visual Studio\2022\%%E\VC\Auxiliary\Build\vcvars64.bat"
    )
)

if defined VCVARS (
    call "!VCVARS!" >nul 2>&1
)

REM --- 3. Pin MSVC link.exe & cl.exe explicitly so Git Bash link.exe never shadows them ---
set "VC_BIN="
for %%E in (Community Professional Enterprise BuildTools) do (
    set "MSVC_ROOT=C:\Program Files\Microsoft Visual Studio\2022\%%E\VC\Tools\MSVC"
    if exist "!MSVC_ROOT!" (
        for /f "delims=" %%V in ('dir /b /ad /o-n "!MSVC_ROOT!" 2^>nul') do (
            if not defined VC_BIN if exist "!MSVC_ROOT!\%%V\bin\Hostx64\x64\link.exe" (
                set "VC_BIN=!MSVC_ROOT!\%%V\bin\Hostx64\x64"
            )
        )
    )
)

if defined VC_BIN (
    set "PATH=!VC_BIN!;%USERPROFILE%\.cargo\bin;!PATH!"
    set "CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER=!VC_BIN!\link.exe"
    set "CC=!VC_BIN!\cl.exe"
) else (
    echo [WARN] Visual Studio 2022 MSVC x64 toolchain not found automatically.
)

if /I "%MODE%"=="check" (
    echo === Office of Agents Desktop Toolchain Check ===
    where cargo
    where rustc
    where link.exe
    echo LINKER=%CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER%
    echo CC=%CC%
    exit /b 0
)

if /I "%MODE%"=="test" (
    echo === Running Rust Backend Tests ===
    cargo test --manifest-path src-tauri\Cargo.toml
    if errorlevel 1 exit /b %ERRORLEVEL%
    echo === Running Node Tests ===
    call npm test
    exit /b %ERRORLEVEL%
)

if /I "%MODE%"=="build" (
    echo === Building Office of Agents Release Bundles ^(.exe / .msi^) ===
    call npm run build:tauri
    exit /b %ERRORLEVEL%
)

echo === Starting Office of Agents Tauri Desktop ^(Dev Hot-Reload^) ===
call npm run dev:tauri
exit /b %ERRORLEVEL%
