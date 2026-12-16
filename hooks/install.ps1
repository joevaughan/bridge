# Thin wrapper (Windows PowerShell 5.1 compatible): finds Python 3 and runs bridge_hooks.py.
# Usage: .\install.ps1 install --host fyre --url http://fawkes.8ty20.net:8700 --token-file $HOME\.bridge-token
$script = Join-Path $PSScriptRoot 'bridge_hooks.py'
$candidates = @(@('py', '-3'), @('python'), @('python3'))
foreach ($c in $candidates) {
    $cmd = Get-Command $c[0] -ErrorAction SilentlyContinue
    if (-not $cmd) { continue }
    $pre = @()
    if ($c.Count -gt 1) { $pre = @($c[1..($c.Count - 1)]) }
    & $cmd.Source @pre -c 'import sys; sys.exit(0 if sys.version_info[0] >= 3 else 1)' 2>$null
    if ($LASTEXITCODE -ne 0) { continue }
    & $cmd.Source @pre $script @args
    exit $LASTEXITCODE
}
Write-Error 'install.ps1: Python 3 not found (tried py -3, python, python3)'
exit 1
