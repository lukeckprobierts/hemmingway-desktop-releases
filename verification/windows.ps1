$ErrorActionPreference = 'Stop'
$releaseBase = 'https://github.com/lukeckprobierts/hemmingway-desktop-releases/releases/download'
$versionPattern = '\A(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\z'
$shaPattern = '\A[0-9a-fA-F]{64}\z'

function Assert-Version([string]$Value, [string]$Label) {
  if ($Value -cnotmatch $versionPattern) { throw "$Label must be an X.Y.Z release version without leading zeroes" }
  $parsed = $null
  if (![version]::TryParse($Value, [ref]$parsed)) { throw "$Label is outside the Windows version range" }
}

function Assert-Digest([string]$Value, [string]$Label) {
  if ($Value -cnotmatch $shaPattern) { throw "$Label must contain exactly 64 hexadecimal characters" }
}

function Receive-Installer([string]$Release, [string]$Digest) {
  $name = "Hemmingway_${Release}_x64-setup.exe"
  $file = Join-Path $work $name
  Invoke-WebRequest -Uri "$releaseBase/v$Release/$name" -OutFile $file -TimeoutSec 120
  $actual = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actual -ne $Digest) { throw "Published $Release installer digest mismatch" }
  Write-Host "Verified published $Release installer SHA256 $actual"
  return $file
}

function Read-InstalledVersion([string]$Exe) {
  $file = Get-Item -LiteralPath $Exe -ErrorAction SilentlyContinue
  if ($file) { return $file.VersionInfo.ProductVersion }
  return ''
}

function Test-InstalledVersion([string]$Observed, [string]$Expected) {
  # Windows file resources may report an additional zero revision component.
  return ($Observed -ceq $Expected -or $Observed -ceq "$Expected.0")
}

$candidate = $env:HEMMINGWAY_TEST_VERSION
$hash = $env:HEMMINGWAY_TEST_INSTALLER_SHA256
$baseline = $env:HEMMINGWAY_TEST_BASELINE_VERSION
$baselineHash = $env:HEMMINGWAY_TEST_BASELINE_SHA256
$upgradeRequested = $env:HEMMINGWAY_TEST_UPGRADE -eq 'true'
Assert-Version $candidate 'Candidate version'
Assert-Digest $hash 'Candidate installer SHA-256'
$hash = $hash.ToLowerInvariant()
if ($upgradeRequested) {
  Assert-Version $baseline 'Baseline version'
  Assert-Digest $baselineHash 'Baseline installer SHA-256'
  $baselineHash = $baselineHash.ToLowerInvariant()
  if ([version]$baseline -ge [version]$candidate) { throw 'The baseline must be strictly older than the candidate' }
} elseif ($baseline -or $baselineHash) {
  throw 'Supply baseline inputs only for an upgrade run'
}

$work = Join-Path $env:RUNNER_TEMP "hemmingway-native-$candidate"
New-Item -ItemType Directory -Force $work | Out-Null
$installer = Receive-Installer $candidate $hash
$install = Join-Path $work 'installed'
$toInstall = if ($upgradeRequested) { Receive-Installer $baseline $baselineHash } else { $installer }
$process = Start-Process $toInstall -ArgumentList @('/S', "/D=$install") -Wait -PassThru
if ($process.ExitCode -notin @(0, 3010)) { throw "NSIS installation failed with $($process.ExitCode)" }
$exe = Join-Path $install 'hemmingway.exe'
if (!(Test-Path -LiteralPath $exe)) { throw 'The installer did not create hemmingway.exe' }
Get-Process hemmingway -ErrorAction SilentlyContinue | Stop-Process -Force

if ($upgradeRequested) {
  if (!(Test-InstalledVersion (Read-InstalledVersion $exe) $baseline)) {
    throw "Upgrade baseline must install $baseline"
  }
  $manifestUrl = "$releaseBase/v$candidate/latest.json"
  $manifest = Invoke-RestMethod -Uri $manifestUrl -TimeoutSec 120
  if ($manifest.version -cne $candidate -or !$manifest.platforms.'windows-x86_64'.signature) {
    throw "The candidate manifest does not identify a signed Windows $candidate update"
  }
  $installerName = "Hemmingway_${candidate}_x64-setup.exe"
  $manifestInstaller = $manifest.platforms.'windows-x86_64'.url
  $githubInstaller = "$releaseBase/v$candidate/$installerName"
  $siteInstaller = "https://hemmingway.io/download/$candidate/$installerName"
  if ($manifestInstaller -cnotin @($githubInstaller, $siteInstaller)) {
    throw 'The candidate manifest points outside its canonical versioned installer URLs'
  }
  if ($manifestInstaller -ceq $siteInstaller) {
    $manifestBinary = Join-Path $work 'manifest-installer.exe'
    Invoke-WebRequest -Uri $siteInstaller -OutFile $manifestBinary -TimeoutSec 120
    if ((Get-FileHash -LiteralPath $manifestBinary -Algorithm SHA256).Hash.ToLowerInvariant() -ne $hash) {
      throw 'The installer at the signed manifest URL does not match the pinned candidate'
    }
  }
  $upgradeLog = Join-Path $work 'signed-upgrade.log'
  $upgradeErrors = Join-Path $work 'signed-upgrade-errors.log'
  $upgrade = Start-Process $exe -ArgumentList @('--update-from', $manifestUrl) -RedirectStandardOutput $upgradeLog -RedirectStandardError $upgradeErrors -PassThru
  if (!$upgrade.WaitForExit(180000)) {
    Stop-Process -Id $upgrade.Id -Force -ErrorAction SilentlyContinue
    throw 'Signed updater timed out'
  }
  Get-Content $upgradeLog -ErrorAction SilentlyContinue | Write-Host
  if ($upgrade.ExitCode -ne 0) {
    Get-Content $upgradeErrors -ErrorAction SilentlyContinue | Write-Host
    throw "Signed updater failed with exit code $($upgrade.ExitCode)"
  }
  $deadline = (Get-Date).AddMinutes(3)
  do {
    Start-Sleep -Milliseconds 500
    $installedVersion = Read-InstalledVersion $exe
  } while (!(Test-InstalledVersion $installedVersion $candidate) -and (Get-Date) -lt $deadline)
  if (!(Test-InstalledVersion $installedVersion $candidate)) {
    throw "Signed upgrade did not install ${candidate}: $installedVersion"
  }
  Get-Process hemmingway -ErrorAction SilentlyContinue | Stop-Process -Force
  Write-Host "Signed updater migration $baseline -> $candidate passed"
}
$installedVersion = Read-InstalledVersion $exe
if (!(Test-InstalledVersion $installedVersion $candidate)) { throw "Installed product version mismatch $installedVersion" }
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
  Write-Host "Native Windows $([System.Environment]::OSVersion.VersionString) x64, installed $candidate and WebView2 UI verified"
} finally {
  Remove-ItemProperty -Path $debugPolicy -Name 'hemmingway.exe' -ErrorAction SilentlyContinue
  Get-Process hemmingway -ErrorAction SilentlyContinue | Stop-Process -Force
}
$evidence = @{
  version = $candidate
  installer_sha256 = $hash
  binary_sha256 = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant()
  host = [System.Environment]::OSVersion.VersionString
  selftest = 'passed'
  webview2 = 'yes'
  updates = 'on'
}
Write-Host ('NATIVE_EVIDENCE ' + ($evidence | ConvertTo-Json -Compress))
