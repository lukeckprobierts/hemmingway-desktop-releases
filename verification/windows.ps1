$ErrorActionPreference = 'Stop'
$work = Join-Path $env:RUNNER_TEMP 'hemmingway-native-0237'
New-Item -ItemType Directory -Force $work | Out-Null
$installer = Join-Path $work 'Hemmingway_0.2.37_x64-setup.exe'
Invoke-WebRequest 'https://hemmingway.io/download/0.2.37/Hemmingway_0.2.37_x64-setup.exe' -OutFile $installer
$hash = (Get-FileHash $installer -Algorithm SHA256).Hash.ToLowerInvariant()
if ($hash -ne 'e25e5841fa3c19664b451c1cec93b96ac8365e8bb3666cfc72c81ef9155c8a01') { throw 'Published installer digest mismatch' }
Write-Host "Verified published installer SHA256 $hash"
$install = Join-Path $work 'installed'
$process = Start-Process $installer -ArgumentList @('/S', "/D=$install") -Wait -PassThru
if ($process.ExitCode -notin @(0, 3010)) { throw "NSIS installation failed with $($process.ExitCode)" }
$exe = Join-Path $install 'hemmingway.exe'
if (!(Test-Path $exe)) { throw 'The installer did not create hemmingway.exe' }
Get-Process hemmingway -ErrorAction SilentlyContinue | Stop-Process -Force
$version = (Get-Item $exe).VersionInfo.ProductVersion
if ($version -notmatch '^0\.2\.37') { throw "Installed product version mismatch $version" }
$selftest = Join-Path $work 'selftest.log'
$errors = Join-Path $work 'selftest-stderr.log'
$test = Start-Process $exe -ArgumentList '--selftest' -RedirectStandardOutput $selftest -RedirectStandardError $errors -Wait -PassThru
Get-Content $selftest | Write-Host
if ($test.ExitCode -ne 0) { throw "Installed selftest failed with $($test.ExitCode)" }
$log = Get-Content $selftest -Raw
foreach ($required in @('all checks passed', 'updates: on', 'packaged: false', 'webview2: yes')) {
  if (!$log.Contains($required)) { throw "Missing installed-runtime evidence $required" }
}
if ($log -cmatch '(?m)^\s*FAIL(?:ED)?\b') { throw 'A selftest check failed' }
Write-Host 'Installed native Windows selftest passed with WebView2 and automatic updates enabled'
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--remote-debugging-port=9222 --remote-debugging-address=127.0.0.1'
$env:WEBVIEW2_USER_DATA_FOLDER = Join-Path $work 'webview-profile'
$env:HEMMINGWAY_TEST_EXE = $exe
$env:HEMMINGWAY_TEST_DIR = $work
$env:HEMMINGWAY_INSTALLER_SHA256 = $hash
Set-Location $work
npm install --no-save --no-audit --no-fund playwright-core@1.64.0
if ($LASTEXITCODE -ne 0) { throw 'The WebView2 CDP test dependency could not be installed' }
Copy-Item (Join-Path $env:GITHUB_WORKSPACE 'verification/windows-ui.cjs') (Join-Path $work 'windows-ui.cjs')
# The elevated GitHub Windows host requires WebView2's per-executable machine policy.
$debugPolicy = 'HKLM:\Software\Policies\Microsoft\Edge\WebView2\AdditionalBrowserArguments'
New-Item -Path $debugPolicy -Force | Out-Null
if ((Get-Item $debugPolicy).GetValueNames() -contains 'hemmingway.exe') { throw 'A debugging policy already exists for this app' }
New-ItemProperty -Path $debugPolicy -Name 'hemmingway.exe' -Value $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS -PropertyType String | Out-Null
$app = $null
try {
  $app = Start-Process $exe -PassThru
  node (Join-Path $work 'windows-ui.cjs')
  if ($LASTEXITCODE -ne 0) { throw 'The installed WebView2 interface checks failed' }
  $webviews = Get-CimInstance Win32_Process -Filter "name='msedgewebview2.exe'"
  if (!$webviews) { throw 'No real WebView2 process was present' }
  Write-Host "Native Windows $([System.Environment]::OSVersion.VersionString) x64, installed 0.2.37 and WebView2 UI verified"
} finally {
  Remove-ItemProperty -Path $debugPolicy -Name 'hemmingway.exe' -ErrorAction SilentlyContinue
  Get-Process hemmingway -ErrorAction SilentlyContinue | Stop-Process -Force
}
