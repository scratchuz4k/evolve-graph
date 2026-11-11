# Adds an "evolve-graph" entry to the Windows Start menu that launches the desktop app.
# Run:     npm run shortcut      (or: powershell -ExecutionPolicy Bypass -File scripts\install-shortcut.ps1)
# Remove:  powershell -ExecutionPolicy Bypass -File scripts\install-shortcut.ps1 -Uninstall
param([switch]$Uninstall)
$ErrorActionPreference = 'Stop'

$desktop = Split-Path -Parent $PSScriptRoot
$exe = Join-Path $desktop 'node_modules\electron\dist\electron.exe'
$programs = [Environment]::GetFolderPath('Programs')
$lnk = Join-Path $programs 'evolve-graph.lnk'
$old = Join-Path $programs 'git-graph.lnk' # the app's name before the rename

if (Test-Path $old) { Remove-Item $old; "Removed old $old" }
if ($Uninstall) {
    Remove-Item $lnk -ErrorAction SilentlyContinue
    "Removed $lnk"
    return
}
if (-not (Test-Path $exe)) { throw "Electron is not installed. Run npm install in $desktop first." }

$s = (New-Object -ComObject WScript.Shell).CreateShortcut($lnk)
$s.TargetPath = $exe
$s.Arguments = '"' + $desktop + '"'
$s.WorkingDirectory = $desktop
$s.IconLocation = (Join-Path $desktop 'build\icon.ico') + ',0'
$s.Description = 'evolve-graph commit graph viewer'
$s.Save()
"Created $lnk"
