$ErrorActionPreference = 'Stop'
$version = $env:HW_WIN_VERSION
$installerSha = $env:HW_WIN_INSTALLER_SHA
$webSha = $env:HW_WIN_WEB_SHA
if ($version -cnotmatch '\A(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\z') { throw 'Expected candidate X.Y.Z' }
if ($installerSha -cnotmatch '\A[0-9a-f]{64}\z' -or $webSha -cnotmatch '\A[0-9a-f]{64}\z') { throw 'Expected lowercase SHA-256 digests' }
if ($env:GITHUB_REPOSITORY -cne 'lukeckprobierts/hemmingway-desktop-releases' -or $env:RUNNER_ENVIRONMENT -cne 'github-hosted' -or $env:RUNNER_OS -cne 'Windows') { throw 'Run on the existing public Windows runner' }

function Get-PinnedAsset([string] $Name, [string] $Digest) {
  $asset = Join-Path $work $Name
  Invoke-WebRequest -Uri "$releaseBase/$Name" -OutFile $asset -TimeoutSec 100
  if ((Get-FileHash -LiteralPath $asset -Algorithm SHA256).Hash.ToLowerInvariant() -cne $Digest) { throw "SHA-256 mismatch for $Name" }
  return $asset
}
$work = Join-Path $env:RUNNER_TEMP 'hemmingway-unlocked-qa'
$releaseBase = "https://github.com/lukeckprobierts/hemmingway-desktop-releases/releases/download/desktop-unlocked-preview-v$version"
$null = New-Item -ItemType Directory -Path $work
Write-Host 'Windows QA phase: fetch pinned installer and web snapshot'
$installer = Get-PinnedAsset "Hemmingway_${version}_x64-setup.exe" $installerSha
$web = Get-PinnedAsset 'windows-unlocked-web.zip' $webSha
$env:HW_WIN_SITE = Join-Path $work 'site'
Expand-Archive -LiteralPath $web -DestinationPath $env:HW_WIN_SITE
if (!(Test-Path -LiteralPath (Join-Path $env:HW_WIN_SITE 'app/index.html'))) { throw 'Expected generated public app/index.html in the web snapshot' }

$install = Join-Path $work 'installed'
Write-Host 'Windows QA phase: install NSIS package'
$process = Start-Process -FilePath $installer -ArgumentList @('/S', "/D=$install") -PassThru
if (!$process.WaitForExit(90000)) {
  Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue
  throw 'NSIS installer exceeded 90 seconds'
}
if ($process.ExitCode -notin @(0, 3010)) { throw "NSIS install failed with $($process.ExitCode)" }
$exe = Join-Path $install 'hemmingway.exe'
$installedVersion = (Get-Item -LiteralPath $exe).VersionInfo.ProductVersion
if ($installedVersion -cnotin @($version, "$version.0")) { throw "Wrong installed product version: $installedVersion" }
Get-Process hemmingway -ErrorAction SilentlyContinue | Stop-Process -Force
$env:HW_WIN_EXE = $exe
$env:HW_WIN_EXE_SHA = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant()

$env:APPDATA = Join-Path $work 'appdata'
$profile = Join-Path $env:APPDATA 'Hemmingway'
$null = New-Item -ItemType Directory -Path $profile
@{
  base = 'http://127.0.0.1:48851/v1'
  model = 'fixture-only'
  user = 'Windows QA'
  server = 'http://127.0.0.1:48851'
  own_server = $false
  onboarding = 'done'
} | ConvertTo-Json -Compress | Set-Content -LiteralPath (Join-Path $profile 'config.json') -Encoding utf8NoBOM

$env:WEBVIEW2_USER_DATA_FOLDER = Join-Path $work 'webview-profile'
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--remote-debugging-port=9222 --remote-debugging-address=127.0.0.1'
$debugPolicy = 'HKLM:\Software\Policies\Microsoft\Edge\WebView2\AdditionalBrowserArguments'
$null = New-Item -Path $debugPolicy -Force
if ((Get-Item $debugPolicy).GetValueNames() -contains 'hemmingway.exe') { throw 'An existing debugging policy is already present' }

$certificate = $null
$installedPolicy = $false
try {
  Write-Host 'Windows QA phase: prepare isolated WebView2 profile and localhost TLS'
  $certificate = New-SelfSignedCertificate -DnsName @('wise.localhost', 'localhost') -CertStoreLocation 'Cert:\CurrentUser\My' -NotAfter (Get-Date).AddDays(1)
  $password = ConvertTo-SecureString 'isolated-windows-qa-loopback' -AsPlainText -Force
  $env:HW_WIN_TEST_PFX = Join-Path $work 'loopback.pfx'
  $cer = Join-Path $work 'loopback.cer'
  $null = Export-PfxCertificate -Cert $certificate -FilePath $env:HW_WIN_TEST_PFX -Password $password
  $null = Export-Certificate -Cert $certificate -FilePath $cer
  $null = Import-Certificate -FilePath $cer -CertStoreLocation 'Cert:\CurrentUser\Root'
  $null = New-ItemProperty -Path $debugPolicy -Name 'hemmingway.exe' -Value $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS -PropertyType String
  $installedPolicy = $true

  Copy-Item "$PSScriptRoot/windows-unlocked.cjs" "$work/windows-unlocked.cjs"
  Push-Location $work
  try {
    Write-Host 'Windows QA phase: install the pinned Playwright CDP client'
    npm install --no-save --no-audit --no-fund --fetch-retries=1 --fetch-timeout=15000 playwright-core@1.64.0
    if ($LASTEXITCODE -ne 0) { throw 'Windows WebView2 CDP test dependency could not be installed' }
    Write-Host 'Windows QA phase: run the native WebView2 acceptance script'
    $stdout = Join-Path $work 'acceptance.stdout.log'
    $stderr = Join-Path $work 'acceptance.stderr.log'
    $node = Start-Process -FilePath (Get-Command node).Source -ArgumentList './windows-unlocked.cjs' -RedirectStandardOutput $stdout -RedirectStandardError $stderr -PassThru
    $completed = $node.WaitForExit(180000)
    if (!$completed) {
      Stop-Process -Id $node.Id -Force -ErrorAction SilentlyContinue
      $null = $node.WaitForExit(5000)
    }
    Get-Content -LiteralPath $stdout,$stderr -ErrorAction SilentlyContinue | Write-Host
    if (!$completed) { throw 'Windows Unlocked acceptance exceeded 180 seconds' }
    if ($node.ExitCode -ne 0) { throw "Installed Windows Unlocked acceptance exited $($node.ExitCode)" }
  } finally {
    Pop-Location
  }
} finally {
  Get-Process hemmingway -ErrorAction SilentlyContinue | Stop-Process -Force
  if ($installedPolicy) { Remove-ItemProperty -Path $debugPolicy -Name 'hemmingway.exe' -ErrorAction SilentlyContinue }
  if ($certificate) {
    Remove-Item "Cert:\CurrentUser\Root\$($certificate.Thumbprint)" -ErrorAction SilentlyContinue
    Remove-Item "Cert:\CurrentUser\My\$($certificate.Thumbprint)" -ErrorAction SilentlyContinue
  }
}
