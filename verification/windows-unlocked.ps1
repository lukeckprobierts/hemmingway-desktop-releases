$ErrorActionPreference = 'Stop'
$version = $env:HW_WIN_VERSION
$installerSha = $env:HW_WIN_INSTALLER_SHA
$webSha = $env:HW_WIN_WEB_SHA
if ($version -cnotmatch '\A(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\z') { throw 'Expected candidate X.Y.Z' }
if ($installerSha -cnotmatch '\A[0-9a-f]{64}\z' -or $webSha -cnotmatch '\A[0-9a-f]{64}\z') { throw 'Expected lowercase SHA-256 digests' }
if ($env:GITHUB_REPOSITORY -cne 'lukeckprobierts/hemmingway-desktop-releases' -or $env:RUNNER_ENVIRONMENT -cne 'github-hosted' -or $env:RUNNER_OS -cne 'Windows') { throw 'Run on the existing public Windows runner' }

function Receive-HttpsFile([string] $Uri, [string] $Destination) {
  & curl.exe --fail --silent --show-error --location --retry 0 --connect-timeout 10 --max-time 30 --output $Destination $Uri
  if ($LASTEXITCODE -ne 0) { throw "HTTPS download exited $LASTEXITCODE" }
}

function Get-PinnedAsset([string] $Name, [string] $Digest) {
  $asset = Join-Path $work $Name
  Write-Host "Windows QA downloading $Name"
  $base = if ($Name -eq 'windows-unlocked-web.zip') { $webReleaseBase } else { $releaseBase }
  Receive-HttpsFile "$base/$Name" $asset
  if ((Get-FileHash -LiteralPath $asset -Algorithm SHA256).Hash.ToLowerInvariant() -cne $Digest) { throw "SHA-256 mismatch for $Name" }
  return $asset
}
$work = Join-Path $env:RUNNER_TEMP 'hemmingway-unlocked-qa'
$releaseBase = "https://github.com/lukeckprobierts/hemmingway-desktop-releases/releases/download/v$version"
$webReleaseBase = "https://github.com/lukeckprobierts/hemmingway-desktop-releases/releases/download/desktop-unlocked-preview-v$version"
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

$key = $certificate = $publicCertificate = $trust = $null
$trustInstalled = $false
$installedPolicy = $false
try {
  # Generate in memory with .NET. The Windows CurrentUser Root import can open
  # a security dialog on the noninteractive hosted runner.
  Write-Host 'Windows QA TLS: generate a short-lived localhost server certificate'
  $key = [System.Security.Cryptography.RSA]::Create(2048)
  $request = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new(
    'CN=wise.localhost', $key, [System.Security.Cryptography.HashAlgorithmName]::SHA256,
    [System.Security.Cryptography.RSASignaturePadding]::Pkcs1
  )
  $san = [System.Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new()
  $san.AddDnsName('wise.localhost')
  $san.AddDnsName('localhost')
  $request.CertificateExtensions.Add($san.Build())
  $request.CertificateExtensions.Add(
    [System.Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($false, $false, 0, $true)
  )
  $usage = [System.Security.Cryptography.OidCollection]::new()
  $null = $usage.Add([System.Security.Cryptography.Oid]::new('1.3.6.1.5.5.7.3.1'))
  $request.CertificateExtensions.Add(
    [System.Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension]::new($usage, $true)
  )
  $now = [DateTimeOffset]::UtcNow
  $certificate = $request.CreateSelfSigned($now.AddMinutes(-2), $now.AddHours(2))

  Write-Host 'Windows QA TLS: export the fixture private key only to temporary runner storage'
  $env:HW_WIN_TEST_PFX = Join-Path $work 'loopback.pfx'
  [System.IO.File]::WriteAllBytes($env:HW_WIN_TEST_PFX, $certificate.Export('Pfx', 'isolated-windows-qa-loopback'))
  $publicCertificate = [System.Security.Cryptography.X509Certificates.X509Certificate2]::new($certificate.RawData)
  if ($publicCertificate.HasPrivateKey) { throw 'Only the public loopback certificate may be trusted' }

  Write-Host 'Windows QA TLS: trust only this public loopback certificate on the ephemeral runner'
  $trust = [System.Security.Cryptography.X509Certificates.X509Store]::new('Root', 'LocalMachine')
  $trust.Open([System.Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite)
  $trust.Add($publicCertificate)
  $trustInstalled = $true
  if (!$trust.Certificates.Contains($publicCertificate)) { throw 'The runner did not record the loopback certificate' }

  Write-Host 'Windows QA TLS: install the isolated WebView2 CDP policy'
  $null = New-ItemProperty -Path $debugPolicy -Name 'hemmingway.exe' -Value $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS -PropertyType String
  $installedPolicy = $true

  Copy-Item "$PSScriptRoot/windows-unlocked.cjs" "$work/windows-unlocked.cjs"
  Push-Location $work
  try {
    Write-Host 'Windows QA phase: fetch the SHA-512-pinned Playwright CDP client'
    $tgz = Join-Path $work 'playwright-core-1.64.0.tgz'
    Receive-HttpsFile 'https://registry.npmjs.org/playwright-core/-/playwright-core-1.64.0.tgz' $tgz
    $integrity = [Convert]::ToBase64String([Convert]::FromHexString((Get-FileHash -LiteralPath $tgz -Algorithm SHA512).Hash))
    if ($integrity -cne 'T9r+MZkTECl2+oUcZ26YgZzTrYidTsIhYYkJix+6iDOymOb1FB2RLLSOxRGnZGv5DStt+aduIVbt+E8WygXYpg==') {
      throw 'Playwright tarball SHA-512 differs from the reviewed registry package'
    }
    $playwright = Join-Path $work 'node_modules/playwright-core'
    $null = New-Item -ItemType Directory -Force -Path $playwright
    & tar.exe -xzf $tgz -C $playwright --strip-components=1
    if ($LASTEXITCODE -ne 0) { throw 'The pinned Playwright package could not be extracted' }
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
  try {
    if ($trustInstalled) {
      Write-Host 'Windows QA TLS: remove the dedicated loopback trust entry'
      $trust.Remove($publicCertificate)
    }
  } finally {
    if ($trust) { $trust.Dispose() }
    if ($publicCertificate) { $publicCertificate.Dispose() }
    if ($certificate) { $certificate.Dispose() }
    if ($key) { $key.Dispose() }
    if ($env:HW_WIN_TEST_PFX) { Remove-Item -LiteralPath $env:HW_WIN_TEST_PFX -ErrorAction SilentlyContinue }
  }
}
