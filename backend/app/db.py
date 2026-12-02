from __future__ import annotations

import json
import sqlite3
from collections.abc import Iterator
from contextlib import closing, contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from uuid import uuid4

LOCAL_USER_ID = "local-user"

SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    display_name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
    is_active INTEGER NOT NULL DEFAULT 1,
    storage_quota_mb INTEGER NOT NULL DEFAULT 1024,
    daily_task_limit INTEGER NOT NULL DEFAULT 200,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_login_at TEXT
);
CREATE TABLE IF NOT EXISTS refresh_tokens (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    expires_at TEXT NOT NULL,
    revoked_at TEXT,
    created_at TEXT NOT NULL,
    user_agent TEXT,
    ip_address TEXT
);
CREATE INDEX IF NOT EXISTS idx_refresh_user ON refresh_tokens(user_id);
CREATE TABLE IF NOT EXISTS tasks (
    task_id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    filename TEXT NOT NULL,
    file_size INTEGER NOT NULL DEFAULT 0,
    engine_requested TEXT NOT NULL,
    engine_used TEXT,
    status TEXT NOT NULL,
    progress_pct INTEGER NOT NULL DEFAULT 0,
    progress_stage TEXT,
    created_at TEXT NOT NULL,
    finished_at TEXT,
    duration_ms INTEGER,
    error TEXT,
    markdown_length INTEGER NOT NULL DEFAULT 0,
    pinned INTEGER NOT NULL DEFAULT 0,
    edited INTEGER NOT NULL DEFAULT 0,
    assets_json TEXT NOT NULL DEFAULT '[]',
    engine_snapshots_json TEXT NOT NULL DEFAULT '[]',
    options_json TEXT NOT NULL DEFAULT '{}',
    source_url TEXT
);
CREATE INDEX IF NOT EXISTS idx_tasks_owner_created ON tasks(owner_id, created_at DESC);
CREATE TABLE IF NOT EXISTS audit_logs (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    action TEXT NOT NULL,
    resource_type TEXT,
    resource_id TEXT,
    ip_address TEXT,
    status_code INTEGER NOT NULL,
    detail TEXT,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_user_action_created ON audit_logs(user_id, action, created_at);
"""

TASK_DEFAULTS = {
    "file_size": 0, "engine_used": None, "progress_pct": 0, "progress_stage": None,
    "finished_at": None, "duration_ms": None, "error": None, "markdown_length": 0,
    "pinned": False, "edited": False, "source_url": None,
}
TASK_JSON_DEFAULTS: dict[str, list | dict] = {"assets": [], "engine_snapshots": [], "options": {}}
TASK_FIELDS = ("task_id", "owner_id", "filename", "engine_requested", "status", "created_at", *TASK_DEFAULTS)
TASK_COLUMNS = (*TASK_FIELDS, *(f"{key}_json" for key in TASK_JSON_DEFAULTS))


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def decode_task(row: sqlite3.Row) -> dict[str, Any]:
    meta = dict(row)
    for key in TASK_JSON_DEFAULTS:
        meta[key] = json.loads(meta.pop(f"{key}_json"))
    meta["pinned"] = bool(meta["pinned"])
    meta["edited"] = bool(meta["edited"])
    return meta


class Database:
    def __init__(self, path: Path) -> None:
        self.path = path
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self.connect() as conn:
            conn.execute("PRAGMA journal_mode=WAL")
            conn.executescript(SCHEMA)

    @contextmanager
    def connect(self, *, write: bool = False) -> Iterator[sqlite3.Connection]:
        with closing(sqlite3.connect(self.path, timeout=5)) as conn:
            conn.row_factory = sqlite3.Row
            conn.execute("PRAGMA busy_timeout=5000")
            conn.execute("PRAGMA foreign_keys=ON")
            with conn:
                if write:
                    conn.execute("BEGIN IMMEDIATE")
                yield conn

    @staticmethod
    def audit(
        conn: sqlite3.Connection, action: str, status_code: int, *, user_id: str | None = None,
        ip: str | None = None, resource_type: str | None = None, resource_id: str | None = None,
        created_at: str | None = None,
    ) -> None:
        conn.execute(
            """INSERT INTO audit_logs (id, user_id, action, resource_type, resource_id, ip_address,
                                       status_code, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
            (uuid4().hex, user_id, action, resource_type, resource_id, ip, status_code, created_at or now_iso()),
        )

    @staticmethod
    def task_usage(conn: sqlite3.Connection, owner_id: str) -> tuple[int, int]:
        start = datetime.now(timezone.utc).replace(hour=0, minute=0, second=0, microsecond=0)
        end = start + timedelta(days=1)
        row = conn.execute(
            """SELECT (SELECT COALESCE(SUM(file_size + markdown_length), 0) FROM tasks WHERE owner_id = ?),
                      (SELECT COUNT(*) FROM (
                           SELECT task_id FROM tasks WHERE owner_id = ? AND created_at >= ? AND created_at < ?
                           UNION
                           SELECT resource_id FROM audit_logs WHERE user_id = ? AND action = 'task.create'
                           AND status_code = 202 AND resource_id IS NOT NULL AND created_at >= ? AND created_at < ?
                       ))""",
            (owner_id, owner_id, start.isoformat(), end.isoformat(), owner_id, start.isoformat(), end.isoformat()),
        ).fetchone()
        return row[0], row[1]

    @staticmethod
    def insert_task(conn: sqlite3.Connection, meta: dict[str, Any]) -> None:
        values = [meta.get(key, TASK_DEFAULTS.get(key)) for key in TASK_FIELDS]
        values += [json.dumps(meta.get(key, default), ensure_ascii=False) for key, default in TASK_JSON_DEFAULTS.items()]
        columns = ", ".join(TASK_COLUMNS)
        placeholders = ", ".join("?" for _ in TASK_COLUMNS)
        conn.execute(f"INSERT INTO tasks ({columns}) VALUES ({placeholders})", values)

    def update_task(self, meta: dict[str, Any]) -> None:
        fields = TASK_FIELDS[2:]
        values = [meta[key] for key in fields]
        values += [json.dumps(meta[key], ensure_ascii=False) for key in TASK_JSON_DEFAULTS]
        assignments = ", ".join(f"{key} = ?" for key in TASK_COLUMNS[2:])
        with self.connect(write=True) as conn:
            conn.execute(f"UPDATE tasks SET {assignments} WHERE task_id = ?", (*values, meta["task_id"]))

    def get_task(self, task_id: str, owner_id: str | None = None) -> dict[str, Any] | None:
        with self.connect() as conn:
            if owner_id is None:
                row = conn.execute("SELECT * FROM tasks WHERE task_id = ?", (task_id,)).fetchone()
            else:
                row = conn.execute("SELECT * FROM tasks WHERE task_id = ? AND owner_id = ?", (task_id, owner_id)).fetchone()
            return decode_task(row) if row is not None else None

    def list_tasks(self, owner_id: str | None = None, status: str | None = None) -> list[dict[str, Any]]:
        clauses = []
        values = []
        if owner_id is not None:
            clauses.append("owner_id = ?")
            values.append(owner_id)
        if status:
            clauses.append("status = ?")
            values.append(status)
        where = f" WHERE {' AND '.join(clauses)}" if clauses else ""
        with self.connect() as conn:
            rows = conn.execute(f"SELECT * FROM tasks{where} ORDER BY created_at DESC, task_id DESC", values)
            return [decode_task(row) for row in rows]
