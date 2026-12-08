@echo off
rem Start the GiSuN checker (Windows). Keep this window open while you use ChatGPT.
cd /d "%~dp0"
set PY=python
if exist .venv\Scripts\python.exe set PY=.venv\Scripts\python.exe
echo Starting GiSuN on http://localhost:8000 (press Ctrl+C to stop)
%PY% -m uvicorn server:app --port 8000
pause
