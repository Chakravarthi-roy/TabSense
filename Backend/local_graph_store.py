import json
import os
import tempfile
from pathlib import Path

# Always resolve relative to this file, not the working directory
GRAPH_FILE = Path(__file__).parent / "outputs" / "graph.json"


def save_graph(data: dict) -> None:
    """Atomically write graph to disk — safe against mid-write crashes."""
    GRAPH_FILE.parent.mkdir(parents=True, exist_ok=True)
    tmp_fd, tmp_path = tempfile.mkstemp(dir=GRAPH_FILE.parent, suffix=".tmp")
    try:
        with os.fdopen(tmp_fd, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=2, default=str)  # default=str handles non-serializable types
        os.replace(tmp_path, GRAPH_FILE)  # atomic swap
    except Exception:
        os.unlink(tmp_path)  # clean up temp file on failure
        raise


def load_graph() -> dict | None:
    """Load graph from disk, returning None if missing or corrupt."""
    if not GRAPH_FILE.exists():
        return None
    try:
        with open(GRAPH_FILE, "r", encoding="utf-8") as f:
            return json.load(f)
    except (json.JSONDecodeError, OSError):
        return None  # corrupt file — start fresh