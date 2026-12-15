#Requires -Version 5.1
# Parse only the two functions; the COM entry point is never executed.
$ErrorActionPreference = 'Stop'
$file = Join-Path $PSScriptRoot '..\client\src-tauri\src\components\ssh-updates.ps1'
$errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($file,[ref]$null,[ref]$errors)
if ($errors) { throw $errors[0].Message }
foreach ($statement in $ast.EndBlock.Statements) {
    if ($statement -is [Management.Automation.Language.FunctionDefinitionAst] -and
        $statement.Name -in 'Test-WindowsProduct','Get-OpenSshUpdateStatus') {
        . ([scriptblock]::Create($statement.Extent.Text))
    }
}

function New-FixtureProduct($CompanyName) {
    $company = [pscustomobject]@{Name=$CompanyName;Type='Company';Parent=$null}
    return [pscustomobject]@{Name='Windows 11';Type='Product';Parent=$company}
}
function New-FixtureUpdate($Title, $Product) {
    return [pscustomobject]@{Title=$Title;IsBeta=$false;Categories=@($Product)}
}
function New-FixtureResult([int]$Code, [object[]]$Updates = @()) {
    return [pscustomobject]@{ResultCode=$Code;Updates=$Updates}
}
function New-FixtureSearcher($Result) {
    $searcher = [pscustomobject]@{Online=$null;CanAutomaticallyUpgradeService=$null;Query=$null;Result=$Result}
    $searcher | Add-Member ScriptMethod Search {
        param($Criteria)
        $this.Query = $Criteria
        return $this.Result
    }
    return $searcher
}
function Assert-Status($Searcher, $Client, $Server) {
    $status = Get-OpenSshUpdateStatus $Searcher
    if ($Searcher.Online -ne $true -or $Searcher.CanAutomaticallyUpgradeService -ne $false) {
        throw 'Searcher not configured for an online search.'
    }
    if ($Searcher.Query -cne "IsInstalled=0 AND IsHidden=0 AND Type='Software'") {
        throw 'Unexpected search criteria.'
    }
    if ($status['sshClient'] -cne $Client -or $status['sshServer'] -cne $Server) {
        throw "Unexpected status for $($Searcher.Result.Updates[0].Title)."
    }
}

$microsoft = New-FixtureProduct 'Microsoft Corporation'
$thirdParty = New-FixtureProduct 'Contoso'

Assert-Status (New-FixtureSearcher (New-FixtureResult 2)) 'notListed' 'notListed'
Assert-Status (New-FixtureSearcher (New-FixtureResult 2 @(
    New-FixtureUpdate '2026-12 Cumulative Update for Windows 11 Version 24H2 for x64-based Systems (KB1234567)' $microsoft
))) 'notListed' 'notListed'
Assert-Status (New-FixtureSearcher (New-FixtureResult 2 @(
    New-FixtureUpdate 'Contoso OpenSSH Helper' $thirdParty
    New-FixtureUpdate 'Cumulative Update for Windows 11 with OpenSSH' $microsoft
))) 'notListed' 'notListed'
Assert-Status (New-FixtureSearcher (New-FixtureResult 2 @(
    New-FixtureUpdate 'OpenSSH.Client for Windows Server 2025' $microsoft
    New-FixtureUpdate ([regex]::Unescape('OpenSSH \u5ba2\u6237\u7aef')) $microsoft
))) 'available' 'notListed'
Assert-Status (New-FixtureSearcher (New-FixtureResult 2 @(
    New-FixtureUpdate 'OpenSSH Server for Windows 11' $microsoft
    New-FixtureUpdate ([regex]::Unescape('OpenSSH \u670d\u52a1\u5668')) $microsoft
))) 'notListed' 'available'
Assert-Status (New-FixtureSearcher (New-FixtureResult 2 @(
    New-FixtureUpdate 'OpenSSH for Windows 11' $microsoft
))) 'available' 'available'

$partial = New-FixtureSearcher (New-FixtureResult 3 @(
    New-FixtureUpdate 'OpenSSH Client for Windows 11' $microsoft
))
try {
    $null = Get-OpenSshUpdateStatus $partial
    throw 'Expected incomplete search failure.'
} catch {
    if ($_.Exception.Message -ne 'Windows Update search incomplete.') { throw }
}

Write-Output 'PASS: Windows OpenSSH updates using mock search results.'
