"""Read one execution-layer input and return its result."""

import json
import time
from pathlib import Path

OUT = Path("/out")


def write_json(name, value):
    temporary = OUT / f".{name}.tmp"
    temporary.write_text(json.dumps(value, ensure_ascii=True), encoding="utf-8")
    temporary.replace(OUT / name)


def main():
    payload = json.loads(Path("/in/input.json").read_text(encoding="utf-8"))
    total = payload.get("sleep_seconds", 0)
    for done in range(total):
        write_json("progress.json", {"step": "sleeping", "done": done, "total": total})
        time.sleep(1)
    if total:
        write_json("progress.json", {"step": "sleeping", "done": total, "total": total})

    if payload.get("fail"):
        print("Echo requested a test failure.")
        return 1

    question = payload.get("needs_judgment")
    result = {
        "status": "ok",
        "data": {"echo": payload},
        "needs_judgment": None,
        "evidence": [],
        "usage": None,
        "error": None,
    }
    if question:
        result.update(
            status="needs_judgment",
            data=None,
            needs_judgment=question,
            evidence=["Echo was asked to return a question for review."],
        )
    elif payload.get("bad_output"):
        result["data"] = {"echo": None}

    write_json("result.json", result)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
