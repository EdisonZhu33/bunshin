@echo off
rem bunshin dev launcher: run bunshin from a repo checkout.
setlocal
set "BUNSHIN_N=node"
if defined BUNSHIN_NODE if exist "%BUNSHIN_NODE%" set "BUNSHIN_N=%BUNSHIN_NODE%"
"%BUNSHIN_N%" "%~dp0bunshin.mjs" %*
exit /b %ERRORLEVEL%
