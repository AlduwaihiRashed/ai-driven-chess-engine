#!/usr/bin/env bash
# Launch the chess analysis GUI on http://localhost:8000
cd "$(dirname "$0")"
exec .venv/bin/uvicorn server:app --host 127.0.0.1 --port 8000 --loop asyncio
