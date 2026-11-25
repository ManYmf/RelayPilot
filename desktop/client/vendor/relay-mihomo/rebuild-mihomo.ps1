param(
    [string]$Go = "go",
    [string]$Output
)
$ErrorActionPreference = "Stop"
$upstream = "3f27ef39f8c96bbfbc8b0b9bb10f5c9ef60149d8"
$archive = Join-Path $PSScriptRoot "mihomo-upstream.zip"
if ((Get-FileHash -LiteralPath $archive).Hash -ne "030A128DE8BE6D70DDFD6FA4C229F1158D5C42A96451FFFDEA929331D3CBE5B8") {
    throw "Unexpected upstream source archive."
}
$env:GOTOOLCHAIN = "local"
if ((& $Go version) -ne "go version go1.26.10 windows/amd64") {
    throw "This build requires Go 1.26.10 for Windows amd64."
}
$work = Join-Path ([IO.Path]::GetTempPath()) ("relaypilot-mihomo-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $work | Out-Null
if (-not $Output) { $Output = Join-Path $work "mihomo.exe" }
$binary = [IO.Path]::GetFullPath($Output)
if (Test-Path -LiteralPath $binary) { throw "Choose a new output path." }
Expand-Archive -LiteralPath $archive -DestinationPath $work
Push-Location -LiteralPath (Join-Path $work "mihomo-$upstream")
try {
    & git apply --whitespace=nowarn (Join-Path $PSScriptRoot "mihomo-site-usage.patch")
    if ($LASTEXITCODE -ne 0) { throw "Could not apply the site usage patch." }
    $env:CGO_ENABLED = "0"
    $env:GOOS = "windows"
    $env:GOARCH = "amd64"
    $env:GOAMD64 = "v2"
    $env:GOWORK = "off"
    $env:GOFLAGS = ""
    $env:GOEXPERIMENT = ""
    $linkFlags = "-s -w -buildid= -X github.com/metacubex/mihomo/constant.Version=v1.19.33-relaypilot.1 -X github.com/metacubex/mihomo/constant.BuildTime=2026-11-10T00:00:00Z"
    & $Go build -mod=readonly -buildvcs=false -tags with_gvisor -trimpath -ldflags $linkFlags -o $binary .
    if ($LASTEXITCODE -ne 0) { throw "Mihomo build failed." }
    if ((Get-FileHash -LiteralPath $binary).Hash -ne "1CFF3D87F91D73DE76892A92081642EAB7B22EA3586287BFAAEDF5F4EF465A24") {
        throw "Rebuilt core differs from the pinned release."
    }
    Write-Output $binary
} finally {
    Pop-Location
}
