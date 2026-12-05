@echo off
setlocal
set "HERE=%~dp0.."
set "NODE=%HERE%\vendor\windows-x64\node\node.exe"
if not exist "%NODE%" set "NODE=node"
"%NODE%" "%HERE%\dist\cli.js" %*
