$ErrorActionPreference="Stop"
Set-Location (Split-Path -Parent $PSScriptRoot)
$py=".\.venv-aether\Scripts\python.exe"
$tauri="apps\desktop\src-tauri"
$opts=@(
  "--noconfirm","--clean","--onedir","--console","--name","aether-api","--paths","backend","--distpath",".local\dist","--workpath",".local\pybuild","--specpath",".",
  "--collect-all","psycopg_binary","--hidden-import","psycopg","--hidden-import","pymysql","--hidden-import","sqlalchemy.dialects.mysql.pymysql","--hidden-import","sqlalchemy.dialects.postgresql.psycopg","--hidden-import","sqlalchemy.dialects.mssql.pyodbc","--hidden-import","sqlalchemy.dialects.sqlite.pysqlite",
  "--collect-all","sqlglot","--collect-all","wasmtime","--collect-all","_polars_runtime_32", "--collect-data","matplotlib","--hidden-import","matplotlib.backends.backend_agg","--hidden-import","matplotlib.backends.backend_pdf","--hidden-import","matplotlib.backends.backend_svg",
  "--copy-metadata","duckdb","--copy-metadata","polars","--hidden-import","keyring.backends.Windows",
  "--add-data","apps/web/dist:apps/web/dist",
  "--add-data","node_modules/@antonz/python-wasi/dist/python.wasm:node_modules/@antonz/python-wasi/dist",
  "--add-data","node_modules/@antonz/python-wasi/LICENSE:node_modules/@antonz/python-wasi",
  "backend/desktop_server.py"
)
& $py -m PyInstaller @opts
if ($LASTEXITCODE -ne 0) {throw "PyInstaller failed"}
New-Item -ItemType Directory -Force -Path "$tauri\server" | Out-Null
Copy-Item -Path '.local\dist\aether-api\*' -Destination "$tauri\server" -Recurse -Force
