"""
Her memory: long-term recall with ChromaDB (offline after the first run).

Setup (once):  uv python install 3.12
               uv venv --python 3.12 .venv
               uv pip install --python .venv\\Scripts\\python.exe chromadb
First run downloads the small embedding model (~80 MB, all-MiniLM-L6-v2)
into your user cache. After that no internet is needed.

Memories are stored in ./her_memory/ next to this file.
"""

import os
import time
import uuid
from pathlib import Path

# ChromaDB sends anonymous telemetry by default. Turn it off so nothing
# ever leaves this machine (the model download below is the only network use).
os.environ.setdefault("ANONYMIZED_TELEMETRY", "FALSE")

import chromadb

# Store the database next to this script, so it works from any directory.
# HER_MEMORY_PATH lets the test script use a throw-away database instead.
DB_PATH = Path(
    os.environ.get("HER_MEMORY_PATH", Path(__file__).resolve().parent / "her_memory")
)

# Cosine distance = 1 - similarity (0 = identical meaning, 2 = opposite).
# With all-MiniLM-L6-v2, related sentences usually land below ~0.7 while
# unrelated ones sit near 0.9-1.0. 0.6 was too strict (it dropped "Who made
# you?" at 0.66), so 0.75 is a safer cut-off. Lower it to be more selective.
DEFAULT_MAX_DISTANCE = 0.75

client = chromadb.PersistentClient(path=str(DB_PATH))
memories = client.get_or_create_collection(
    name="memories",
    metadata={"hnsw:space": "cosine"},
)


def remember(text: str, kind: str = "fact") -> str:
    """Store one memory and return its id (needed by forget)."""
    mem_id = str(uuid.uuid4())
    memories.add(
        ids=[mem_id],
        documents=[text],
        metadatas=[{"kind": kind, "time": time.time()}],
    )
    return mem_id


def recall(query: str, n: int = 4, max_distance: float = DEFAULT_MAX_DISTANCE) -> list[str]:
    """Return up to n memories whose meaning is close to the query."""
    if memories.count() == 0:
        return []

    result = memories.query(
        query_texts=[query],
        n_results=min(n, memories.count()),
        include=["documents", "distances"],
    )

    # Lower distance = closer meaning. Skip weak matches.
    found = []
    for doc, dist in zip(result["documents"][0], result["distances"][0]):
        if dist <= max_distance:
            found.append(doc)
    return found


def forget(mem_id: str) -> None:
    """Remove one memory by its id."""
    memories.delete(ids=[mem_id])


def all_memories() -> list[tuple[str, str, str]]:
    """Return (id, text, kind) for every stored memory - used by the CLI."""
    rows = memories.get(include=["documents", "metadatas"])
    return [
        (mid, doc, meta.get("kind", "fact") if meta else "fact")
        for mid, doc, meta in zip(rows["ids"], rows["documents"], rows["metadatas"])
    ]


def build_prompt(question: str) -> str:
    """Put relevant memories in front of the question for her language model."""
    recalled = recall(question)
    if not recalled:
        return question
    context = "\n".join(f"- {m}" for m in recalled)
    return (
        "Things you remember that may help:\n"
        f"{context}\n\n"
        f"Question: {question}"
    )


def _seed_if_empty() -> None:
    """Give the CLI something to recall the very first time it is run."""
    if memories.count() == 0:
        remember("My creator built me to work alongside them on their computer.")
        remember("My cursor and keyboard are my hands on the computer.", "fact")
        remember("Chrome is opened with the shortcut Win, then typing chrome.", "action")
        print("(Store was empty; added 3 sample memories.)")


def _cli() -> None:
    """Tiny command loop - no web framework, just stdin/stdout."""
    _seed_if_empty()
    print("Type a question to see its prompt. Commands: add, list, forget, quit")
    print("  add <text>                 store a memory as a 'fact'")
    print("  add kind=<kind> <text>     store with a custom kind")
    print("  forget <id>                delete a memory (see 'list' for ids)")
    print("  list                       show stored memories\n")

    while True:
        try:
            line = input("memory> ").strip()
        except (EOFError, KeyboardInterrupt):
            print()
            break

        if line.lower() in ("quit", "exit"):
            break
        if not line:
            continue

        if line.lower() == "list":
            rows = all_memories()
            if not rows:
                print("(no memories stored)")
            for mid, doc, kind in rows:
                print(f"[{mid}] ({kind}) {doc}")
            continue

        if line.lower().startswith("add "):
            rest = line[4:].strip()
            kind = "fact"
            if rest.startswith("kind="):
                kind, _, rest = rest[5:].partition(" ")
            if not rest:
                print("usage: add <text>  or  add kind=<kind> <text>")
                continue
            print("stored id:", remember(rest, kind))
            continue

        if line.lower().startswith("forget "):
            forget(line[7:].strip())
            print("forgot it.")
            continue

        # Anything else is treated as a question for the language model.
        print(build_prompt(line))
        print()


if __name__ == "__main__":
    _cli()
