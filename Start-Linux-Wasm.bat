@echo off
title Linux-in-Wasm Server
cd /d "%~dp0"
echo Starting Linux-in-Wasm (http://127.0.0.1:8080/ , PuTTY SSH: 127.0.0.1:2222)...
start "" "http://127.0.0.1:8080/"
node server.mjs
pause
