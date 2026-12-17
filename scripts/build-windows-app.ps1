param(
    [string]$OutDir = ""
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$RepoDir = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
if ([string]::IsNullOrWhiteSpace($OutDir)) {
    $OutDir = (Resolve-Path (Join-Path $RepoDir "..")).Path
}

$BundleDir = Join-Path $OutDir "AIHealthDoctor-Windows-x64"
if (Test-Path $BundleDir) {
    Remove-Item -Recurse -Force $BundleDir
}
New-Item -ItemType Directory -Force -Path (Join-Path $BundleDir "app") | Out-Null

Write-Host "Building native Windows Always-on-Top Floating App in: $BundleDir ..."

# 1. Generate multi-resolution AppIcon.ico using built-in .NET System.Drawing (zero Python/3rd-party dependency)
Add-Type -AssemblyName System.Drawing
$IcoPath = Join-Path $env:TEMP "agent-ctx-doctor-icon.ico"

$sizes = @(32, 256)
$pngBuffers = New-Object System.Collections.Generic.List[byte[]]

foreach ($sz in $sizes) {
    $bmp = New-Object System.Drawing.Bitmap($sz, $sz)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.Clear([System.Drawing.Color]::Transparent)

    $pad = [float]($sz * 0.06)
    $box = [float]($sz - 2 * $pad)
    $bgBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 11, 16, 30))
    $borderPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(240, 56, 189, 248), [float]([Math]::Max(1.8, $sz * 0.045)))
    $ringPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 16, 185, 129), [float]([Math]::Max(2.5, $sz * 0.08)))
    $crossBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 241, 245, 249))

    $g.FillEllipse($bgBrush, $pad, $pad, $box, $box)
    $g.DrawEllipse($borderPen, $pad, $pad, $box, $box)

    $rPad = [float]($sz * 0.19)
    $rBox = [float]($sz - 2 * $rPad)
    $g.DrawArc($ringPen, $rPad, $rPad, $rBox, $rBox, -60, 295)

    $barThick = [float]([Math]::Max(3, $sz * 0.11))
    $barLen = [float]([Math]::Max(10, $sz * 0.34))
    $center = [float]($sz / 2.0)
    $g.FillRectangle($crossBrush, [float]($center - $barThick / 2.0), [float]($center - $barLen / 2.0), $barThick, $barLen)
    $g.FillRectangle($crossBrush, [float]($center - $barLen / 2.0), [float]($center - $barThick / 2.0), $barLen, $barThick)

    $ms = New-Object System.IO.MemoryStream
    $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
    $pngBuffers.Add($ms.ToArray())

    $ms.Dispose()
    $crossBrush.Dispose()
    $ringPen.Dispose()
    $borderPen.Dispose()
    $bgBrush.Dispose()
    $g.Dispose()
    $bmp.Dispose()
}

$fs = [System.IO.File]::Open($IcoPath, [System.IO.FileMode]::Create)
$bw = New-Object System.IO.BinaryWriter($fs)
# ICO Header: Reserved (0), Type (1 = ICO), Count
$bw.Write([uint16]0)
$bw.Write([uint16]1)
$bw.Write([uint16]$sizes.Count)

$offset = 6 + (16 * $sizes.Count)
for ($i = 0; $i -lt $sizes.Count; $i++) {
    $sz = $sizes[$i]
    $bytes = $pngBuffers[$i]
    $dimByte = if ($sz -ge 256) { [byte]0 } else { [byte]$sz }
    $bw.Write($dimByte)          # Width
    $bw.Write($dimByte)          # Height
    $bw.Write([byte]0)           # ColorCount
    $bw.Write([byte]0)           # Reserved
    $bw.Write([uint16]1)         # Planes
    $bw.Write([uint16]32)        # BitCount
    $bw.Write([uint32]$bytes.Length)
    $bw.Write([uint32]$offset)
    $offset += $bytes.Length
}
for ($i = 0; $i -lt $pngBuffers.Count; $i++) {
    $bw.Write($pngBuffers[$i])
}
$bw.Flush()
$bw.Dispose()
$fs.Dispose()

# 2. Locate built-in Windows .NET Framework csc.exe compiler
$CscCandidates = @(
    (Join-Path $env:WINDIR "Microsoft.NET\Framework64\v4.0.30319\csc.exe"),
    (Join-Path $env:WINDIR "Microsoft.NET\Framework\v4.0.30319\csc.exe")
)
$CscExe = $CscCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $CscExe) {
    throw "Could not find built-in .NET Framework csc.exe compiler."
}

$ZhName = "AI" + [char]0x5065 + [char]0x5eb7 + [char]0x5c0f + [char]0x533b + [char]0x751f + ".exe"
$CsSource = Join-Path $RepoDir "desktop\windows\FloatingDoctorApp.cs"
$OutExeEn = Join-Path $BundleDir "AIHealthDoctor.exe"
$OutExeZh = Join-Path $BundleDir $ZhName

& $CscExe /nologo /target:winexe /optimize+ /platform:anycpu "/win32icon:$IcoPath" `
    /r:System.dll /r:System.Drawing.dll /r:System.Windows.Forms.dll `
    "/out:$OutExeEn" "$CsSource"

if ($LASTEXITCODE -ne 0 -or -not (Test-Path $OutExeEn)) {
    throw "csc.exe failed to compile FloatingDoctorApp.cs"
}

Copy-Item -Force $OutExeEn $OutExeZh

# 3. Bundle self-contained Node engine inside app/
Copy-Item -Recurse -Force (Join-Path $RepoDir "bin") (Join-Path $BundleDir "app")
Copy-Item -Recurse -Force (Join-Path $RepoDir "src") (Join-Path $BundleDir "app")
Copy-Item -Force (Join-Path $RepoDir "package.json") (Join-Path $BundleDir "app\package.json")
Copy-Item -Force (Join-Path $RepoDir "LICENSE") (Join-Path $BundleDir "LICENSE")
Copy-Item -Force (Join-Path $RepoDir "README.md") (Join-Path $BundleDir "README.md")
Copy-Item -Force (Join-Path $RepoDir "README.zh-CN.md") (Join-Path $BundleDir "README.zh-CN.md")

# 4. Run binary smoke test
$proc = Start-Process -FilePath $OutExeEn -ArgumentList "--smoke-test" -Wait -PassThru -NoNewWindow
if ($proc.ExitCode -ne 0) {
    throw "Windows Floating HUD binary smoke test failed with exit code $($proc.ExitCode)"
}

Write-Host "Successfully built Windows Native Floating HUD package: $BundleDir"
