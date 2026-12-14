<#
.SYNOPSIS
  FocusLink 正式发布（本机执行）：校验发布记录 → annotated tag → 推 main/tag → 创建 GitHub Release 并回读。

.DESCRIPTION
  2026-10-17 用户拍板：安装包永不进 Git，只作为 GitHub Release 附件。因此发布由本机在
  三设备安装门禁通过后执行（CI 只跑 .github/workflows/release.yml 的记录与源码门禁）。

  顺序固定，任何一步失败立即退出且不打印成功：
    1. 工作区必须干净（git status --porcelain 为空）。
    2. version 必须与 FocusLink/package.json 一致。
    3. VERIFICATION: `node scripts/release/verify-release-record.mjs` 必须通过。
    4. release notes 必须是「发布类型：正式版」。
    5. installer / portable / SHA256SUMS 必须存在，哈希与 SHA256SUMS 和 notes 表格一致。
    6. annotated tag `v<version>`：不存在则创建；已存在则复用且不得移动（必须指向 HEAD）。
    7. 推送 main 与 tag，`gh release create`，再用 `gh api` 回读 tag/target/正文/资产名与大小。

.EXAMPLE
  pwsh -File FocusLink/scripts/release/publish.ps1 -Version 1.6.6 `
    -NotesFile ..\release-v166\RELEASE_NOTES.md `
    -Installer ..\release-v166\FocusLink-1.6.6-x64.exe `
    -Portable ..\release-v166\FocusLink-1.6.6-x64-portable.exe `
    -Sha256File ..\release-v166\SHA256SUMS.txt

.EXAMPLE
  pwsh -File FocusLink/scripts/release/publish.ps1 -Version 1.6.6 ... -DryRun
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$Version,
  [Parameter(Mandatory = $true)][string]$NotesFile,
  [Parameter(Mandatory = $true)][string]$Installer,
  [Parameter(Mandatory = $true)][string]$Portable,
  [Parameter(Mandatory = $true)][string]$Sha256File,
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

function Invoke-Step {
  param([string]$Description, [scriptblock]$Action)
  Write-Host "==> $Description"
  if ($DryRun) {
    Write-Host '    (dry-run: 未执行)'
    return $null
  }
  return & $Action
}

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..')).Path
$sourceRoot = Join-Path $repoRoot 'FocusLink'
$tag = "v$Version"

function Resolve-FullPath([string]$relative) {
  if ([System.IO.Path]::IsPathRooted($relative)) { return (Resolve-Path -LiteralPath $relative).Path }
  return (Resolve-Path -LiteralPath (Join-Path $repoRoot $relative)).Path
}

$notesPath = Resolve-FullPath $NotesFile
$installerPath = Resolve-FullPath $Installer
$portablePath = Resolve-FullPath $Portable
$checksumPath = Resolve-FullPath $Sha256File

Write-Host "[publish] repo=$repoRoot version=$Version tag=$tag"

# 1. version 与 package.json 一致
$packageVersion = (Get-Content -Raw -LiteralPath (Join-Path $sourceRoot 'package.json') | ConvertFrom-Json).version
if ($packageVersion -ne $Version) {
  throw "package.json version $packageVersion does not match -Version $Version"
}

# 2. 工作区干净
$status = @(git -C $repoRoot status --porcelain)
if ($status.Count -ne 0) {
  throw "Working tree is not clean; commit the release record first:`n$($status -join "`n")"
}

# 3. 发布记录校验
Invoke-Step 'verify release record' {
  node (Join-Path $sourceRoot 'scripts/release/verify-release-record.mjs') --version $Version --repo-root $repoRoot
  if ($LASTEXITCODE -ne 0) { throw 'verify-release-record.mjs failed' }
} | Out-Null

# 4. notes 必须是正式版
$notesText = Get-Content -Raw -LiteralPath $notesPath
if ($notesText -notmatch '(?m)^>\s*发布类型：正式版\s*$') {
  throw "Release notes must declare 发布类型：正式版 before a GitHub Release can be created: $notesPath"
}
if ($notesText -notmatch '(?m)^>\s*验证状态：已通过\s*$') {
  throw "Release notes must declare 验证状态：已通过 (all gates passed): $notesPath"
}

# 5. 资产存在且哈希一致
foreach ($file in @($installerPath, $portablePath, $checksumPath, $notesPath)) {
  if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing release asset: $file" }
}
$installerHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $installerPath).Hash.ToLowerInvariant()
$portableHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $portablePath).Hash.ToLowerInvariant()
$checksumLines = @(Get-Content -LiteralPath $checksumPath | ForEach-Object { $_.Trim().ToLowerInvariant() } | Where-Object { $_ })
$expectedChecksumLines = @(
  "$installerHash *$([System.IO.Path]::GetFileName($installerPath))".ToLowerInvariant()
  "$portableHash *$([System.IO.Path]::GetFileName($portablePath))".ToLowerInvariant()
)
foreach ($line in $expectedChecksumLines) {
  if ($line -notin $checksumLines) { throw "SHA256SUMS.txt does not contain: $line" }
}
$notesLower = $notesText.ToLowerInvariant()
if (-not $notesLower.Contains($installerHash) -or -not $notesLower.Contains($portableHash)) {
  throw 'Release notes do not contain both verified SHA256 values'
}

# 6. tag：不存在则创建 annotated tag；已存在必须指向 HEAD
$existingTag = @(git -C $repoRoot tag --list $tag)
if ($existingTag.Count -eq 0) {
  Invoke-Step "create annotated tag $tag" {
    git -C $repoRoot tag -a $tag -m "FocusLink $tag"
    if ($LASTEXITCODE -ne 0) { throw "git tag failed" }
  } | Out-Null
} else {
  $tagType = (git -C $repoRoot cat-file -t "refs/tags/$tag").Trim()
  if ($tagType -ne 'tag') { throw "Existing tag $tag is not annotated" }
  $tagCommit = (git -C $repoRoot rev-list -n 1 $tag).Trim()
  $headCommit = (git -C $repoRoot rev-parse HEAD).Trim()
  if ($tagCommit -ne $headCommit) {
    throw "Existing tag $tag points to $tagCommit, not HEAD $headCommit; refusing to move a published tag"
  }
}

# 7. 推送 + 创建 Release + 回读
Invoke-Step 'push main and tag' {
  git -C $repoRoot push origin main
  if ($LASTEXITCODE -ne 0) { throw 'git push origin main failed' }
  git -C $repoRoot push origin $tag
  if ($LASTEXITCODE -ne 0) { throw "git push origin $tag failed" }
} | Out-Null

Invoke-Step 'create GitHub Release' {
  gh release create $tag $installerPath $portablePath $checksumPath `
    --verify-tag `
    --title "FocusLink $tag" `
    --notes-file $notesPath
  if ($LASTEXITCODE -ne 0) { throw 'gh release create failed' }
} | Out-Null

Invoke-Step 'read back published release' {
  $release = gh release view $tag --json tagName,isDraft,isPrerelease,body,assets,url | ConvertFrom-Json
  if ($release.tagName -ne $tag) { throw "Published tag mismatch: $($release.tagName)" }
  if ($release.isDraft -or $release.isPrerelease) { throw 'Published release is draft or prerelease' }
  $expectedNames = @(
    [System.IO.Path]::GetFileName($installerPath)
    [System.IO.Path]::GetFileName($portablePath)
    [System.IO.Path]::GetFileName($checksumPath)
  )
  $actualNames = @($release.assets | ForEach-Object { $_.name })
  foreach ($name in $expectedNames) {
    if ($name -notin $actualNames) { throw "Published release is missing asset: $name" }
  }
  foreach ($asset in $release.assets) {
    $localPath = @($installerPath, $portablePath, $checksumPath) | Where-Object { [System.IO.Path]::GetFileName($_) -eq $asset.name } | Select-Object -First 1
    if (-not $localPath) { throw "Published release has unexpected asset: $($asset.name)" }
    $localSize = (Get-Item -LiteralPath $localPath).Length
    if ([long]$asset.size -ne [long]$localSize) {
      throw "Asset size mismatch for $($asset.name): remote=$($asset.size) local=$localSize"
    }
    Write-Host "    asset ok: $($asset.name) size=$($asset.size)"
  }
  Write-Host "    release url: $($release.url)"
} | Out-Null

Write-Host "[publish] PASS $tag"
