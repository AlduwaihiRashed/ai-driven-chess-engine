# Chess Analysis GUI

Personal lichess-style analysis board: board + live engine analysis (top 5
lines) + LLM coach chat + move history.

## Run

```bash
./run.sh          # then open http://localhost:8000
```

Requires `ollama serve` running for the chat panel (engines work without it).

## Layout

- **Board** — click a piece, then a destination. Legal moves are dotted;
  promotions pop a picker. Arrow keys / Home / End navigate, `f` flips.
- **Analysis** — engine dropdown (Stockfish 18 / Lc0 BT4), continuous
  infinite analysis of the viewed position, top-5 lines with evals from
  White's POV (+ = White better, `#n` = mate in n). Click a line to play its
  first move.
- **Moves** — click any move to jump there. Playing a move while viewing the
  past replaces the rest of the line.
- **Coach** — chat with an ollama model (default `gemma4:e4b`). Every message
  automatically includes the current FEN, move history, and the engine's
  top-5 lines, so answers are grounded in real analysis. Quick-prompt buttons
  cover the common questions.
- **FEN box** — paste a FEN + Enter to start from any position; **New**
  resets to the initial position.

## Config

Engine paths, network file, syzygy path, threads/hash: top of `server.py`
(`ENGINE_CONFIG`). Ollama URL via `OLLAMA_URL` env var (default
`http://localhost:11434`).

Note: Lc0 (CUDA) and ollama share the GPU — if VRAM is tight, use Stockfish
while chatting.
