@echo off
setlocal
cd /d "%~dp0"
for /f "tokens=1,* delims==" %%A in (gradle\wrapper\gradle-wrapper.properties) do if "%%A"=="distributionUrl" set "DIST_URL=%%B"
for %%A in (%DIST_URL%) do set "DIST_FILE=%%~nxA"
set "DIST_DIR=.gradle-bootstrap\%DIST_FILE:-bin.zip=%"
if exist "%DIST_DIR%\bin\gradle.bat" goto launch
powershell -NoProfile -Command "$ErrorActionPreference='Stop'; $dst=New-Item -Force -ItemType Directory '.gradle-bootstrap'; $zip=Join-Path $dst ([guid]::NewGuid().ToString()+'.zip'); try { Invoke-WebRequest -UseBasicParsing $env:DIST_URL -OutFile $zip; $sum=(Invoke-RestMethod ($env:DIST_URL+'.sha256')).Trim(); if ((Get-FileHash $zip).Hash -ne $sum) { throw 'Gradle distribution checksum mismatch' }; Expand-Archive -LiteralPath $zip -DestinationPath $dst -Force } finally { if (Test-Path -LiteralPath $zip) { Remove-Item -LiteralPath $zip } }"
if errorlevel 1 exit /b 1
:launch
call "%DIST_DIR%\bin\gradle.bat" -p "%CD%" %*
exit /b %ERRORLEVEL%
