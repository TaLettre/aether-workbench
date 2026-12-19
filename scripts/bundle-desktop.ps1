param([switch]$SkipBackend, [switch]$PortableOnly)
$ErrorActionPreference="Stop"
$root=Split-Path -Parent $PSScriptRoot
Set-Location $root
# A checkout can use an existing system toolchain. This workspace also
# has an isolated GNU toolchain that does not require global PATH changes.
if ((Test-Path -LiteralPath ".local\rust\bin\cargo.exe") -and (Test-Path -LiteralPath ".local\mingw64\bin\windres.exe")) {
    $short = & ".\.venv-aether\Scripts\python.exe" -c "import ctypes,os; b=ctypes.create_unicode_buffer(32768); ctypes.windll.kernel32.GetShortPathNameW(os.getcwd(),b,len(b)); print(b.value)"
    if (-not $short) { throw "Could not locate isolated toolchain" }
    $tools=Join-Path $short ".local"
    $env:CARGO_HOME=Join-Path $tools "cargo"
    $env:PATH="$tools\mingw64\bin;$tools\rust\bin;$tools\rust\lib\rustlib\x86_64-pc-windows-gnu\bin\self-contained;$env:PATH"
    $env:RUSTFLAGS="-C link-self-contained=yes --sysroot=$tools\rust"
    $env:CARGO_BUILD_JOBS="6"
    $env:CARGO_PROFILE_RELEASE_OPT_LEVEL="1"
}
if (-not $SkipBackend) {
    npm run build
    if ($LASTEXITCODE -ne 0) {throw "Web build failed"}
    & "$PSScriptRoot\bundle-backend.ps1"
}
# Keep all compiler inputs in an ASCII-only staging location for GNU windres.
$stage=Join-Path $env:TEMP "aether-01a286a2"
$env:CARGO_TARGET_DIR=Join-Path $stage "target"
$source="apps\desktop\src-tauri"
$stagingApps=Join-Path $stage ("apps-v22-"+[Guid]::NewGuid().ToString("N"))
$work=Join-Path $stagingApps "desktop\src-tauri"
# Vite generates content-hashed names. Do not ship JavaScript left over from older builds.
function Clear-AetherStaleAssets([string]$outputRoot, [string]$assetDir) {
    if (-not (Test-Path -LiteralPath $assetDir)) {return}
    $base=(Resolve-Path -LiteralPath $outputRoot).Path.TrimEnd('\')+'\'
    $folder=(Resolve-Path -LiteralPath $assetDir).Path
    if (-not $folder.StartsWith($base,[StringComparison]::OrdinalIgnoreCase)) { throw "Unexpected asset destination" }
    foreach ($asset in Get-ChildItem -LiteralPath $folder -File) {
        if ($asset.Name -match '-[\w-]{8}\.(js|css|ttf|svg|wasm)$' -and -not (Test-Path -LiteralPath (Join-Path "$root\apps\web\dist\assets" $asset.Name))) {
            Remove-Item -LiteralPath $asset.FullName
        }
    }
}
New-Item -ItemType Directory -Path $work,"$stagingApps\web","$root\.local\windows-v22" -Force | Out-Null
Clear-AetherStaleAssets "$root\.local\windows-v22" "$root\.local\windows-v22\server\_internal\apps\web\dist\assets"
foreach($item in @("src","icons","installer.nsh","build.rs","Cargo.toml","Cargo.lock","tauri.conf.json")){
    Copy-Item -LiteralPath "$source\$item" -Destination $work -Recurse -Force
}
Copy-Item -LiteralPath "$root\apps\web\dist" -Destination "$stagingApps\web" -Recurse -Force
# Use the current PyInstaller output without obsolete files left in src-tauri/server.
New-Item -ItemType Directory -Path "$work\server" -Force | Out-Null
Copy-Item -Path "$root\.local\dist\aether-api\*" -Destination "$work\server" -Recurse -Force
Push-Location $work
try {
    cargo build --release --locked
    if ($LASTEXITCODE -ne 0) {throw "Tauri compilation failed"}
    Copy-Item -LiteralPath "$env:CARGO_TARGET_DIR\release\aether.exe" -Destination "$root\.local\windows-v22\Aether.exe" -Force
    if (Test-Path "$env:CARGO_TARGET_DIR\release\WebView2Loader.dll") {
        Copy-Item -LiteralPath "$env:CARGO_TARGET_DIR\release\WebView2Loader.dll" -Destination "$root\.local\windows-v22" -Force
    }
    Copy-Item -LiteralPath "$work\server" -Destination "$root\.local\windows-v22" -Recurse -Force
    if (-not $PortableOnly) {
        & "$root\node_modules\.bin\tauri.cmd" bundle --bundles nsis
        if ($LASTEXITCODE -ne 0) {throw "NSIS packaging failed"}
        $version = (Get-Content -Raw -LiteralPath "tauri.conf.json" | ConvertFrom-Json).version
        Copy-Item -LiteralPath "$env:CARGO_TARGET_DIR\release\bundle\nsis\Aether_${version}_x64-setup.exe" -Destination "$root\.local" -Force
    }
} finally {Pop-Location}
