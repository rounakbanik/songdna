"""Small SQLite transport for the dependency-free local Node development server.

The production API uses Cloudflare D1. Local development executes that exact
same API handler and SQL against SQLite; no Python web framework is needed.
"""
import json
from pathlib import Path
import sqlite3
import sys

payload = json.load(sys.stdin)
database = Path(payload["database"])
database.parent.mkdir(parents=True, exist_ok=True)
with sqlite3.connect(database, timeout=15) as connection:
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA foreign_keys = ON")
    if "migration" in payload:
        connection.executescript(payload["migration"])
        result = []
    else:
        result = []
        for statement in payload["statements"]:
            cursor = connection.execute(statement["sql"], statement.get("params", []))
            rows = [dict(row) for row in cursor.fetchall()] if cursor.description else []
            result.append({"results": rows, "success": True, "meta": {"changes": max(cursor.rowcount, 0)}})
print(json.dumps(result))
