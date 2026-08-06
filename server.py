"""Chess analysis GUI — FastAPI backend.

Serves the static frontend, runs UCI engines (Stockfish / lc0) with live
MultiPV-5 analysis over a WebSocket, and proxies chat to a local ollama
instance with the current position + engine lines injected as context.
"""

import asyncio
import json
import os
import time
from pathlib import Path

import chess
import chess.engine
import httpx
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.responses import StreamingResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

BASE = Path(__file__).parent

CONFIG_PATH = BASE / "config.json"
if not CONFIG_PATH.exists():
    raise SystemExit(
        "config.json not found — copy config.example.json to config.json "
        "and set your engine paths."
    )
CONFIG = json.loads(CONFIG_PATH.read_text())

ENGINE_CONFIG: dict = CONFIG.get("engines", {})
if not ENGINE_CONFIG:
    raise SystemExit("config.json defines no engines.")
OLLAMA_URL = os.environ.get("OLLAMA_URL") or CONFIG.get("ollama_url", "http://localhost:11434")
DEFAULT_MODEL = CONFIG.get("default_model", "gemma4:e4b")
MULTIPV = int(CONFIG.get("multipv", 5))

app = FastAPI()

_engines: dict[str, chess.engine.Protocol] = {}
_engine_locks: dict[str, asyncio.Lock] = {}


async def get_engine(name: str) -> chess.engine.Protocol:
    if name not in ENGINE_CONFIG:
        raise ValueError(f"unknown engine {name!r}")
    lock = _engine_locks.setdefault(name, asyncio.Lock())
    async with lock:
        engine = _engines.get(name)
        if engine is not None and not engine.returncode.done():
            return engine
        cfg = ENGINE_CONFIG[name]
        _, engine = await chess.engine.popen_uci(cfg["path"])
        opts = {}
        for key, value in cfg.get("options", {}).items():
            if key not in engine.options:
                continue
            if value == "auto" and key.lower() == "threads":
                value = max(1, (os.cpu_count() or 4) - 2)
            opts[key] = value
        await engine.configure(opts)
        _engines[name] = engine
        return engine


@app.on_event("shutdown")
async def shutdown() -> None:
    for engine in _engines.values():
        try:
            await engine.quit()
        except Exception:
            pass


# ---------------------------------------------------------------- position API


class StateRequest(BaseModel):
    start_fen: str = chess.STARTING_FEN
    moves: list[str] = []  # UCI moves from start_fen
    ply: int | None = None  # view pointer; default = end of line


@app.post("/api/state")
async def state(req: StateRequest):
    try:
        board = chess.Board(req.start_fen)
    except ValueError:
        return JSONResponse({"error": "invalid FEN"}, status_code=400)

    sans = []
    ply = len(req.moves) if req.ply is None else max(0, min(req.ply, len(req.moves)))
    view_board = None
    try:
        for i, uci in enumerate(req.moves):
            if i == ply:
                view_board = board.copy()
            move = chess.Move.from_uci(uci)
            if move not in board.legal_moves:
                return JSONResponse(
                    {"error": f"illegal move {uci} at ply {i}"}, status_code=400
                )
            sans.append(board.san(move))
            board.push(move)
    except ValueError:
        return JSONResponse({"error": f"bad move string {uci!r}"}, status_code=400)
    if view_board is None:
        view_board = board

    last_move = None
    if ply > 0:
        m = chess.Move.from_uci(req.moves[ply - 1])
        last_move = [chess.square_name(m.from_square), chess.square_name(m.to_square)]

    return {
        "fen": view_board.fen(),
        "turn": "white" if view_board.turn else "black",
        "legal": [m.uci() for m in view_board.legal_moves],
        "sans": sans,
        "ply": ply,
        "last_move": last_move,
        "check_square": (
            chess.square_name(view_board.king(view_board.turn))
            if view_board.is_check()
            else None
        ),
        "game_over": view_board.is_game_over(),
        "result": view_board.result() if view_board.is_game_over() else None,
    }


# ------------------------------------------------------------------- analysis


def _format_info(board: chess.Board, info: chess.engine.InfoDict) -> dict | None:
    pv = info.get("pv")
    score = info.get("score")
    if not pv or score is None:
        return None
    white_score = score.white()
    try:
        san_line = board.variation_san(pv)
    except (ValueError, AssertionError):
        return None
    return {
        "multipv": info.get("multipv", 1),
        "depth": info.get("depth", 0),
        "cp": white_score.score(),  # None if mate
        "mate": white_score.mate(),
        "san": san_line,
        "uci_first": pv[0].uci(),
    }


async def run_analysis(ws: WebSocket, engine_name: str, fen: str) -> None:
    board = chess.Board(fen)
    engine = await get_engine(engine_name)
    lines: dict[int, dict] = {}
    last_sent = 0.0
    stats: dict = {}

    async def send_snapshot() -> None:
        await ws.send_text(
            json.dumps(
                {
                    "type": "analysis",
                    "engine": engine_name,
                    "fen": fen,
                    "lines": [lines[k] for k in sorted(lines)],
                    **stats,
                }
            )
        )

    try:
        if board.is_game_over():
            await ws.send_text(
                json.dumps({"type": "analysis", "engine": engine_name, "fen": fen,
                            "lines": [], "game_over": True})
            )
            return
        with await engine.analysis(
            board, multipv=min(MULTIPV, board.legal_moves.count())
        ) as analysis:
            async for info in analysis:
                formatted = _format_info(board, info)
                if formatted:
                    lines[formatted["multipv"]] = formatted
                if "nodes" in info:
                    stats["nodes"] = info["nodes"]
                if "nps" in info:
                    stats["nps"] = info["nps"]
                if "time" in info:
                    stats["time"] = info["time"]
                now = time.monotonic()
                if lines and now - last_sent > 0.25:
                    last_sent = now
                    await send_snapshot()
    except asyncio.CancelledError:
        raise
    except (chess.engine.EngineError, chess.engine.EngineTerminatedError) as exc:
        _engines.pop(engine_name, None)
        try:
            await ws.send_text(json.dumps({"type": "error", "message": str(exc)}))
        except Exception:
            pass


@app.websocket("/ws")
async def ws_endpoint(ws: WebSocket) -> None:
    await ws.accept()
    task: asyncio.Task | None = None

    async def cancel_task() -> None:
        nonlocal task
        if task is not None:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            task = None

    try:
        while True:
            msg = json.loads(await ws.receive_text())
            if msg.get("type") == "analyze":
                await cancel_task()
                task = asyncio.create_task(
                    run_analysis(ws, msg.get("engine", "stockfish"), msg["fen"])
                )
            elif msg.get("type") == "stop":
                await cancel_task()
    except (WebSocketDisconnect, RuntimeError):
        pass
    finally:
        if task is not None:
            task.cancel()


# ----------------------------------------------------------------------- chat


class ChatRequest(BaseModel):
    model: str = DEFAULT_MODEL
    messages: list[dict]  # [{role, content}] prior conversation + new question
    fen: str = chess.STARTING_FEN
    sans: list[str] = []  # SAN history up to current view
    engine: str = "stockfish"
    lines: list[dict] = []  # current engine lines as sent to the client


def _eval_str(line: dict) -> str:
    if line.get("mate") is not None:
        return f"#{line['mate']}"
    cp = line.get("cp")
    return f"{cp / 100:+.2f}" if cp is not None else "?"


def build_system_prompt(req: ChatRequest) -> str:
    board = chess.Board(req.fen)
    move_text = "(starting position, no moves played)"
    if req.sans:
        parts = []
        for i, san in enumerate(req.sans):
            if i % 2 == 0:
                parts.append(f"{i // 2 + 1}. {san}")
            else:
                parts[-1] += f" {san}"
        move_text = " ".join(parts)
    engine_text = "No engine analysis available yet."
    if req.lines:
        rows = [
            f"  {i + 1}. {line.get('san', '?')}  (eval {_eval_str(line)}, depth {line.get('depth', '?')})"
            for i, line in enumerate(req.lines)
        ]
        engine_name = ENGINE_CONFIG.get(req.engine, {}).get("label", req.engine)
        engine_text = f"Top engine lines from {engine_name} (evals from White's point of view):\n" + "\n".join(rows)
    return (
        "You are a strong chess coach helping the user analyze a position. "
        "Be concrete and concise; explain in terms of plans, threats, piece activity, "
        "pawn structure and king safety. Ground your explanation in the engine lines "
        "given below — do not invent evaluations or claim tactics the engine lines do "
        "not support. Use SAN notation.\n\n"
        f"Current position (FEN): {board.fen()}\n"
        f"Side to move: {'White' if board.turn else 'Black'}\n"
        f"Moves so far: {move_text}\n\n"
        f"{engine_text}"
    )


@app.post("/api/chat")
async def chat(req: ChatRequest):
    messages = [{"role": "system", "content": build_system_prompt(req)}] + [
        {"role": m["role"], "content": m["content"]} for m in req.messages
    ]

    async def stream():
        try:
            async with httpx.AsyncClient(timeout=None) as client:
                async with client.stream(
                    "POST",
                    f"{OLLAMA_URL}/api/chat",
                    json={"model": req.model, "messages": messages, "stream": True},
                ) as resp:
                    if resp.status_code != 200:
                        body = await resp.aread()
                        yield f"[ollama error {resp.status_code}: {body.decode(errors='replace')[:300]}]"
                        return
                    async for raw_line in resp.aiter_lines():
                        if not raw_line.strip():
                            continue
                        chunk = json.loads(raw_line)
                        content = chunk.get("message", {}).get("content", "")
                        if content:
                            yield content
        except httpx.ConnectError:
            yield "[cannot reach ollama — is `ollama serve` running?]"

    return StreamingResponse(stream(), media_type="text/plain")


@app.get("/api/engines")
async def engines():
    return {
        "engines": [
            {"id": name, "label": cfg.get("label", name)}
            for name, cfg in ENGINE_CONFIG.items()
        ]
    }


@app.get("/api/models")
async def models():
    try:
        async with httpx.AsyncClient(timeout=5) as client:
            resp = await client.get(f"{OLLAMA_URL}/api/tags")
            names = [m["name"] for m in resp.json().get("models", [])]
    except Exception:
        names = []
    if DEFAULT_MODEL in names:
        names.remove(DEFAULT_MODEL)
        names.insert(0, DEFAULT_MODEL)
    return {"models": names, "default": DEFAULT_MODEL}


app.mount("/", StaticFiles(directory=BASE / "static", html=True), name="static")
