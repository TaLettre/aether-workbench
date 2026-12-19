param([switch]$Rebuild)
$ErrorActionPreference="Stop"
Set-Location (Split-Path -Parent $PSScriptRoot)
$py=".\.venv-aether\Scripts\python.exe"
if (-not (Test-Path -LiteralPath $py)) {throw "请先运行 py -3.12 -m venv .venv-aether 并安装 backend/requirements.lock 里的依赖。"}
if ($Rebuild -or -not (Test-Path -LiteralPath "apps\web\dist\index.html")) {
    npm run build
    if ($LASTEXITCODE -ne 0) {throw "前端构建失败"}
}
$env:PYTHONUTF8="1"
& $py -m uvicorn aether.main:app --app-dir backend --host 127.0.0.1 --port 8765
