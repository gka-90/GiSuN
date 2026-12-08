#!/bin/sh
# Start the GiSuN checker (macOS / Linux). Keep this window open while you use ChatGPT.
cd "$(dirname "$0")" || exit 1
if [ -x .venv/bin/python ]; then PY=.venv/bin/python
elif [ -n "$CONDA_PREFIX" ]; then PY="$CONDA_PREFIX/bin/python"
else PY=python3; fi
if ! "$PY" -c "import uvicorn, fastapi" 2>/dev/null; then
  echo "GiSuN isn't installed yet. Do Step 2 of the README (Set up Python) first."; exit 1
fi
echo "Starting GiSuN on http://localhost:8000 (press Ctrl+C to stop)"
exec "$PY" -m uvicorn server:app --port 8000
