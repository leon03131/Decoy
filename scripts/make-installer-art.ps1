# Generates the installer artwork (NSIS wants 24-bit BMP files):
#   src-tauri/windows/sidebar.bmp   164x314  Welcome / Finish pages
#   src-tauri/windows/header.bmp    150x57   header of the other pages
# Run from the repository root:  powershell -File scripts/make-installer-art.ps1
#
# Both bitmaps are rendered to temporary files first and only then swapped in. If rendering or either swap fails,
# the previous pair is restored, so the directory never ends up with one old and one new image.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$out = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\src-tauri\windows'))
[System.IO.Directory]::CreateDirectory($out) | Out-Null
$out = (Resolve-Path -LiteralPath $out -ErrorAction Stop).Path

$violet = [System.Drawing.Color]::FromArgb(124, 108, 246)
$cyan = [System.Drawing.Color]::FromArgb(56, 208, 255)

function New-Canvas($w, $h, $scale) {
    $bmp = New-Object System.Drawing.Bitmap ($w * $scale), ($h * $scale), ([System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = $null
    try {
        $g = [System.Drawing.Graphics]::FromImage($bmp)
        $g.SmoothingMode = 'AntiAlias'
        $g.TextRenderingHint = 'AntiAliasGridFit'
        $g.InterpolationMode = 'HighQualityBicubic'
        $g.ScaleTransform($scale, $scale)
        return @{ Bmp = $bmp; G = $g }
    } catch {
        if ($null -ne $g) { $g.Dispose() }
        $bmp.Dispose()
        throw
    }
}

function Save-Bmp24($src, $w, $h, $path) {
    # downscale the supersampled canvas to its real size, 24 bit, no alpha
    $dst = New-Object System.Drawing.Bitmap $w, $h, ([System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
    try {
        $g = [System.Drawing.Graphics]::FromImage($dst)
        try {
            $g.InterpolationMode = 'HighQualityBicubic'
            $g.PixelOffsetMode = 'HighQuality'
            $g.SmoothingMode = 'HighQuality'
            $g.DrawImage($src, 0, 0, $w, $h)
        } finally {
            $g.Dispose()
        }
        $dst.Save($path, [System.Drawing.Imaging.ImageFormat]::Bmp)
    } finally {
        $dst.Dispose()
    }
}

function Assert-Bmp24($path, $w, $h, $label) {
    $bytes = [System.IO.File]::ReadAllBytes($path)
    if ($bytes.Length -lt 2 -or $bytes[0] -ne 0x42 -or $bytes[1] -ne 0x4D) {
        throw "$label is not a BMP file: $path"
    }
    $image = [System.Drawing.Image]::FromFile($path)
    try {
        if ($image.Width -ne $w -or $image.Height -ne $h) {
            throw "$label is $($image.Width)x$($image.Height), expected ${w}x${h}: $path"
        }
        if ($image.PixelFormat -ne [System.Drawing.Imaging.PixelFormat]::Format24bppRgb) {
            throw "$label is not 24-bit RGB: $path"
        }
    } finally {
        $image.Dispose()
    }
}

function Rounded($x, $y, $w, $h, $r) {
    $p = New-Object System.Drawing.Drawing2D.GraphicsPath
    try {
        $d = $r * 2
        $p.AddArc($x, $y, $d, $d, 180, 90)
        $p.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
        $p.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
        $p.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
        $p.CloseFigure()
        return $p
    } catch {
        $p.Dispose()
        throw
    }
}

function Draw-Logo($g, $x, $y, $size) {
    $rect = New-Object System.Drawing.RectangleF $x, $y, $size, $size
    $brush = $null
    $path = $null
    $font = $null
    $fmt = $null
    try {
        $brush = New-Object System.Drawing.Drawing2D.LinearGradientBrush $rect, $violet, $cyan, 45
        $path = Rounded $x $y $size $size ($size * 0.26)
        $g.FillPath($brush, $path)
        $font = New-Object System.Drawing.Font 'Segoe UI Black', ($size * 0.5), ([System.Drawing.FontStyle]::Bold), ([System.Drawing.GraphicsUnit]::Pixel)
        $fmt = New-Object System.Drawing.StringFormat
        $fmt.Alignment = 'Center'; $fmt.LineAlignment = 'Center'
        $g.DrawString('D', $font, [System.Drawing.Brushes]::White, (New-Object System.Drawing.RectangleF $x, ($y + $size * 0.03), $size, $size), $fmt)
    } finally {
        if ($null -ne $fmt) { $fmt.Dispose() }
        if ($null -ne $font) { $font.Dispose() }
        if ($null -ne $path) { $path.Dispose() }
        if ($null -ne $brush) { $brush.Dispose() }
    }
}

$token = [guid]::NewGuid().ToString('N')
$sidebarTemp = Join-Path $out ".sidebar.bmp.$token.tmp"
$headerTemp = Join-Path $out ".header.bmp.$token.tmp"
$sidebarBackup = Join-Path $out ".sidebar.bmp.$token.bak"
$headerBackup = Join-Path $out ".header.bmp.$token.bak"
$sidebarDest = Join-Path $out 'sidebar.bmp'
$headerDest = Join-Path $out 'header.bmp'
$sidebarBackedUp = $false
$headerBackedUp = $false
$sidebarReplaced = $false
$headerReplaced = $false

try {
    # ---------------------------------------------------------------- sidebar 164x314
    $W = 164; $H = 314
    $c = New-Canvas $W $H 4
    $bg = $null
    $ringPen = $null
    $arc = $null
    $arcPen = $null
    $dot = $null
    $f1 = $null
    $f2 = $null
    $subBrush = $null
    try {
        $g = $c.G

        $bg = New-Object System.Drawing.Drawing2D.LinearGradientBrush (New-Object System.Drawing.Rectangle 0, 0, $W, $H), ([System.Drawing.Color]::FromArgb(10, 10, 16)), ([System.Drawing.Color]::FromArgb(27, 20, 66)), 90
        $g.FillRectangle($bg, 0, 0, $W, $H)

        # soft glows
        foreach ($glow in @(@(-30, -40, 150, $violet, 70), @(40, 200, 170, $cyan, 38))) {
            $gp = $null
            $pb = $null
            try {
                $gp = New-Object System.Drawing.Drawing2D.GraphicsPath
                $gp.AddEllipse($glow[0], $glow[1], $glow[2], $glow[2])
                $pb = New-Object System.Drawing.Drawing2D.PathGradientBrush $gp
                $pb.CenterColor = [System.Drawing.Color]::FromArgb($glow[4], $glow[3])
                $pb.SurroundColors = @([System.Drawing.Color]::FromArgb(0, $glow[3]))
                $g.FillPath($pb, $gp)
            } finally {
                if ($null -ne $pb) { $pb.Dispose() }
                if ($null -ne $gp) { $gp.Dispose() }
            }
        }

        # timer-ring motif, bottom
        $ringPen = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(36, 255, 255, 255)), 6
        $g.DrawEllipse($ringPen, 22, 176, 120, 120)
        $arc = New-Object System.Drawing.Drawing2D.LinearGradientBrush (New-Object System.Drawing.Rectangle 22, 176, 120, 120), $violet, $cyan, 45
        $arcPen = New-Object System.Drawing.Pen $arc, 6
        $arcPen.StartCap = 'Round'; $arcPen.EndCap = 'Round'
        $g.DrawArc($arcPen, 22, 176, 120, 120, -90, 250)
        $dot = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(230, 255, 255, 255))
        $g.FillEllipse($dot, 79, 171, 8, 8)

        Draw-Logo $g 22 26 52

        $f1 = New-Object System.Drawing.Font 'Segoe UI Semibold', 23, ([System.Drawing.FontStyle]::Regular), ([System.Drawing.GraphicsUnit]::Pixel)
        $g.DrawString('Decoy', $f1, [System.Drawing.Brushes]::White, 20, 88)
        $f2 = New-Object System.Drawing.Font 'Segoe UI', 10.5, ([System.Drawing.FontStyle]::Regular), ([System.Drawing.GraphicsUnit]::Pixel)
        $subBrush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(170, 205, 205, 235))
        $g.DrawString("Stand-in game processes", $f2, $subBrush, 22, 122)

        Save-Bmp24 $c.Bmp $W $H $sidebarTemp
    } finally {
        if ($null -ne $subBrush) { $subBrush.Dispose() }
        if ($null -ne $f2) { $f2.Dispose() }
        if ($null -ne $f1) { $f1.Dispose() }
        if ($null -ne $dot) { $dot.Dispose() }
        if ($null -ne $arcPen) { $arcPen.Dispose() }
        if ($null -ne $arc) { $arc.Dispose() }
        if ($null -ne $ringPen) { $ringPen.Dispose() }
        if ($null -ne $bg) { $bg.Dispose() }
        $c.G.Dispose(); $c.Bmp.Dispose()
    }
    Assert-Bmp24 $sidebarTemp 164 314 'sidebar.bmp'

    # ---------------------------------------------------------------- header 150x57
    $W = 150; $H = 57
    $c = New-Canvas $W $H 4
    try {
        $g = $c.G
        $g.Clear([System.Drawing.Color]::White)
        Draw-Logo $g 98 10 38
        Save-Bmp24 $c.Bmp $W $H $headerTemp
    } finally {
        $c.G.Dispose(); $c.Bmp.Dispose()
    }
    Assert-Bmp24 $headerTemp 150 57 'header.bmp'

    # ---------------------------------------------------------------- swap both files
    if (Test-Path -LiteralPath $sidebarDest) {
        $item = Get-Item -LiteralPath $sidebarDest -Force -ErrorAction Stop
        if ($item.PSIsContainer) { throw "sidebar destination is a directory: $sidebarDest" }
        Move-Item -LiteralPath $sidebarDest -Destination $sidebarBackup -ErrorAction Stop
        $sidebarBackedUp = $true
    }
    Move-Item -LiteralPath $sidebarTemp -Destination $sidebarDest -ErrorAction Stop
    $sidebarReplaced = $true

    if (Test-Path -LiteralPath $headerDest) {
        $item = Get-Item -LiteralPath $headerDest -Force -ErrorAction Stop
        if ($item.PSIsContainer) { throw "header destination is a directory: $headerDest" }
        Move-Item -LiteralPath $headerDest -Destination $headerBackup -ErrorAction Stop
        $headerBackedUp = $true
    }
    Move-Item -LiteralPath $headerTemp -Destination $headerDest -ErrorAction Stop
    $headerReplaced = $true

    # The new pair is in place. Old-image cleanup happens below, outside the rollback-critical section: a failed
    # deletion must not trigger a rollback after one of the backups has already been removed.
} catch {
    $failure = $_
    $rollbackErrors = New-Object System.Collections.Generic.List[string]

    # Restore the header first, then the sidebar. A failed swap must leave the previous pair, not a mixture.
    if ($headerReplaced) {
        try {
            if (Test-Path -LiteralPath $headerDest) { Remove-Item -LiteralPath $headerDest -Force -ErrorAction Stop }
            $headerReplaced = $false
        } catch {
            $rollbackErrors.Add("cannot remove the new header: $($_.Exception.Message)")
        }
    }
    if ($headerBackedUp) {
        try {
            if (-not (Test-Path -LiteralPath $headerBackup -PathType Leaf)) { throw 'backup is missing' }
            Move-Item -LiteralPath $headerBackup -Destination $headerDest -Force -ErrorAction Stop
            $headerBackedUp = $false
        } catch {
            $rollbackErrors.Add("cannot restore the previous header: $($_.Exception.Message)")
        }
    }
    if ($sidebarReplaced) {
        try {
            if (Test-Path -LiteralPath $sidebarDest) { Remove-Item -LiteralPath $sidebarDest -Force -ErrorAction Stop }
            $sidebarReplaced = $false
        } catch {
            $rollbackErrors.Add("cannot remove the new sidebar: $($_.Exception.Message)")
        }
    }
    if ($sidebarBackedUp) {
        try {
            if (-not (Test-Path -LiteralPath $sidebarBackup -PathType Leaf)) { throw 'backup is missing' }
            Move-Item -LiteralPath $sidebarBackup -Destination $sidebarDest -Force -ErrorAction Stop
            $sidebarBackedUp = $false
        } catch {
            $rollbackErrors.Add("cannot restore the previous sidebar: $($_.Exception.Message)")
        }
    }
    foreach ($temp in @($sidebarTemp, $headerTemp)) {
        if (Test-Path -LiteralPath $temp) {
            try { Remove-Item -LiteralPath $temp -Force -ErrorAction Stop } catch {
                $rollbackErrors.Add("cannot remove temporary file ${temp}: $($_.Exception.Message)")
            }
        }
    }

    if ($rollbackErrors.Count -gt 0) {
        $kept = @()
        if ($sidebarBackedUp) { $kept += $sidebarBackup }
        if ($headerBackedUp) { $kept += $headerBackup }
        throw ("Installer art failed: " + $failure.Exception.Message + "`nRollback failed:`n  - " +
            ($rollbackErrors -join "`n  - ") + "`nBackups kept at: " + ($kept -join ', '))
    }
    throw $failure
}

# Both new images are live. Removing the old backups is best-effort: if one is locked, the output is still a complete
# new pair, and the leftover backup is harmless.
foreach ($backup in @($sidebarBackup, $headerBackup)) {
    if (Test-Path -LiteralPath $backup) {
        try {
            Remove-Item -LiteralPath $backup -Force -ErrorAction Stop
        } catch {
            Write-Warning "Could not remove old artwork backup ${backup}: $($_.Exception.Message)"
        }
    }
}

Get-ChildItem -LiteralPath $out -Filter '*.bmp' | Sort-Object Name | ForEach-Object { '{0}  {1} bytes' -f $_.Name, $_.Length }
