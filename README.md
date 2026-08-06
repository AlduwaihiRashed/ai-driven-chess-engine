# Chess Analysis GUI

A self-hosted, lichess-style analysis board that combines classical engine
analysis with LLM-powered explanations — fully local, no accounts, no cloud.

Play through openings or load any position, watch a UCI engine's top five
candidate moves update live, and ask a local LLM *why* a move is good or bad —
with the engine's actual lines injected into the prompt so answers are grounded
in real analysis instead of hallucinated variations.

## Features

- **Interactive board** — drag & drop or click-to-move, legal-move hints,
  last-move / check highlights, promotion picker, board flipping, keyboard
  navigation (arrow keys, Home/End)
- **Live engine analysis** — continuous (infinite) MultiPV analysis of the
  currently viewed position; top 5 lines with centipawn/mate evaluations, an
  eval bar, and depth/nodes/nps stats; click any line to play its first move
- **Multiple engines** — switch between Stockfish and Lc0 (or any UCI engine)
  from a dropdown; syzygy tablebase support
- **LLM coach chat** — chat panel backed by [ollama](https://ollama.com). Each
  message automatically carries the current FEN, move history, and the live
  engine lines as context. Quick-prompt buttons for common questions
  ("Why is this best?", "Rate last move", "Plans?")
- **Position setup** — start from the initial position or paste any FEN
- **Move list** — click any move to jump; playing a different move from a past
  position starts a new line
- **Annotations** — lichess-style right-click circles and right-drag arrows
  (Shift/Alt/Ctrl for red/blue/yellow)
- **Themes** — dark/light UI and multiple board color schemes, persisted
  across sessions

## Requirements

- Python 3.11+
- One or more [UCI](https://en.wikipedia.org/wiki/Universal_Chess_Interface)
  engines, e.g. [Stockfish](https://stockfishchess.org/) and/or
  [Lc0](https://lczero.org/) (Lc0 also needs a network file)
- [ollama](https://ollama.com) running locally with at least one model pulled
  (optional — the analysis board works without it)
- Optional: [syzygy tablebases](https://syzygy-tables.info/) for perfect
  endgame evaluation

## Quick start

```bash
git clone <this-repo>
cd chess-gui

python3 -m venv .venv
.venv/bin/pip install fastapi 'uvicorn[standard]' python-chess httpx

cp config.example.json config.json
# edit config.json — point it at your engine binaries

./run.sh          # → open http://localhost:8000
```

## Configuration

Everything lives in `config.json` (gitignored; start from
`config.example.json`):

```json
{
  "ollama_url": "http://localhost:11434",
  "default_model": "gemma4:e4b",
  "multipv": 5,
  "engines": {
    "stockfish": {
      "label": "Stockfish",
      "path": "/usr/bin/stockfish",
      "options": { "Threads": "auto", "Hash": 1024, "SyzygyPath": "/path/to/syzygy" }
    },
    "lc0": {
      "label": "Lc0",
      "path": "/usr/local/bin/lc0",
      "options": { "WeightsFile": "/path/to/network.pb.gz" }
    }
  }
}
```

- **engines** — any number of UCI engines; the dropdown in the UI is built
  from this map. `options` are passed straight to the engine (unsupported
  options are filtered out); `"Threads": "auto"` means "all cores minus two".
- **default_model / ollama_url** — chat settings; the model dropdown is
  populated from whatever models your ollama instance has pulled.
  `OLLAMA_URL` env var overrides `ollama_url`.
- **multipv** — number of engine lines shown.
- Host/port live in `run.sh`.

## Architecture

```
static/            frontend — plain HTML/CSS/JS, no build step, no framework
  index.html       three-column layout: board · analysis+moves · chat
  app.js           board rendering, drag & drop, shapes, WebSocket client, chat
  style.css        themes via CSS variables
  pieces/          cburnett piece SVGs (lichess)
server.py          FastAPI backend
  /api/state       stateless position/move validation (python-chess)
  /ws              WebSocket streaming live MultiPV engine analysis
  /api/chat        streams ollama responses, injecting FEN + moves + engine
                   lines into the system prompt
  /api/engines     lists configured engines (drives the UI dropdown)
  /api/models      lists available ollama models
config.json        engines, ollama, and analysis settings (see Configuration)
```

Design notes for extending:

- The server is **stateless** — the client owns the game (start FEN + UCI move
  list) and sends it with each request, so features like variation trees, PGN
  import/export, or multi-board support only need frontend + one endpoint each.
- Engine processes are **spawned lazily and kept alive**; each new position
  cancels the previous analysis task. Adding engines is pure configuration.
- The LLM layer is **prompt-based** (see `build_system_prompt`) — swapping
  ollama for any OpenAI-compatible endpoint is a small change in `/api/chat`.

## Ideas / roadmap

- PGN import & export
- Variation trees instead of single-line history
- Opening book / opening explorer panel
- Per-move accuracy annotations (blunder/mistake/inaccuracy)
- Engine-vs-engine or play-vs-engine mode

## Notes

- GPU-backed Lc0 and ollama share VRAM — if memory is tight, analyze with
  Stockfish while chatting.
- Piece graphics are the *cburnett* set from
  [lichess](https://github.com/lichess-org/lila) (CC0 / GPL-compatible
  licensing per upstream).
