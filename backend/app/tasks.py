from __future__ import annotations

import io
import json
import logging
import queue
import re
import shutil
import threading
import time
import uuid
import zipfile
from concurrent.futures import Future, ThreadPoolExecutor
from pathlib import Path
from typing import Annotated, Any

from fastapi import Depends, Request

from app.auth import get_settings
from app.converter import (
    ConversionOptions,
    EngineChoice,
    TaskCancelledError,
    _build_frontmatter,
    convert_file,
)
from app.config import Settings
from app.db import LOCAL_USER_ID, Database, now_iso
from app.vlm import VlmConfig, validate_vlm_target

logger = logging.getLogger(__name__)


class TaskQuotaError(Exception):
    def __init__(self, status_code: int, detail: str) -> None:
        super().__init__(detail)
        self.status_code = status_code


def _safe_stem(filename: str, fallback: str) -> str:
    stem = Path(filename).stem or fallback
    cleaned = re.sub(r'[<>:"/\\|?*\x00-\x1f]+', "_", stem).strip(" .")
    return cleaned or fallback


def _extract_snippet(text: str, query: str, radius: int = 48) -> str | None:
    lower_text = text.lower()
    lower_q = query.lower()
    idx = lower_text.find(lower_q)
    if idx < 0:
        return None
    start = max(0, idx - radius)
    end = min(len(text), idx + len(query) + radius)
    snippet = text[start:end].replace("\r", " ").replace("\n", " ")
    snippet = re.sub(r"\s{2,}", " ", snippet).strip()
    if start > 0:
        snippet = f"…{snippet}"
    if end < len(text):
        snippet = f"{snippet}…"
    return snippet


class TaskManager:
    def __init__(self, data_dir: Path, max_workers: int = 2, *, db: Database | None = None,
                 settings: Settings | None = None) -> None:
        self.data_dir = data_dir.resolve()
        self.tasks_dir = self.data_dir / "tasks"
        self.tasks_dir.mkdir(parents=True, exist_ok=True)
        self.db = db or Database(self.data_dir / "app.db")
        self._lock = threading.RLock()
        self._futures: dict[str, Future[Any]] = {}
        self._cancel_events: dict[str, threading.Event] = {}
        self._subscribers_lock = threading.Lock()
        self._subscribers: dict[queue.Queue[dict[str, Any]], str] = {}
        self._executor = ThreadPoolExecutor(max_workers=max_workers)
        self._recover_tasks(settings)

    def close(self) -> None:
        self._executor.shutdown(wait=True)

    def subscribe(self, owner_id: str = LOCAL_USER_ID) -> queue.Queue[dict[str, Any]]:
        q: queue.Queue[dict[str, Any]] = queue.Queue(maxsize=256)
        with self._subscribers_lock:
            self._subscribers[q] = owner_id
        return q

    def unsubscribe(self, q: queue.Queue[dict[str, Any]]) -> None:
        with self._subscribers_lock:
            self._subscribers.pop(q, None)

    def _emit_event(self, event_type: str, payload: dict[str, Any], owner_id: str) -> None:
        message = {"type": event_type, "task": payload, "ts": now_iso()}
        with self._subscribers_lock:
            subs = [q for q, owner in self._subscribers.items() if owner == owner_id]
        for q in subs:
            try:
                q.put_nowait(message)
            except queue.Full:
                try:
                    q.get_nowait()
                    q.put_nowait(message)
                except queue.Empty:
                    pass

    def _import_legacy_tasks(self) -> None:
        with self.db.connect(write=True) as conn:
            for task_dir in self.tasks_dir.iterdir():
                legacy = task_dir / "meta.json"
                if not legacy.is_file() or task_dir.is_symlink():
                    continue
                task_id = task_dir.name
                if conn.execute("SELECT 1 FROM tasks WHERE task_id = ?", (task_id,)).fetchone():
                    continue
                deleted = conn.execute(
                    "SELECT 1 FROM audit_logs WHERE action = 'task.delete' AND resource_id = ?", (task_id,)
                ).fetchone()
                if deleted:
                    continue
                try:
                    meta = json.loads(legacy.read_text(encoding="utf-8"))
                except (OSError, ValueError):
                    continue
                if not isinstance(meta, dict) or not all(
                    isinstance(meta.get(key), str) for key in ("filename", "engine_requested", "status", "created_at")
                ):
                    continue
                meta.update(task_id=task_id, owner_id=LOCAL_USER_ID)
                self.db.insert_task(conn, meta)
                self.db.audit(conn, "task.create", 202, user_id=LOCAL_USER_ID, resource_type="task",
                              resource_id=task_id, created_at=meta["created_at"])

    def _recover_tasks(self, settings: Settings | None) -> None:
        """Import v3 task metadata and re-queue interrupted conversions."""
        self._import_legacy_tasks()
        to_recover: list[tuple[str, Path, EngineChoice, ConversionOptions]] = []
        for meta in self.db.list_tasks():
            if meta.get("status") not in ("queued", "processing"):
                continue
            task_id = meta["task_id"]
            source_path = self._find_source_path(task_id)
            if source_path is None:
                meta["status"] = "failed"
                meta["error"] = "Source file missing after server restart"
                meta["finished_at"] = now_iso()
                meta["progress_stage"] = "源文件丢失"
                self.db.update_task(meta)
                continue

            meta["status"] = "queued"
            meta["progress_pct"] = 0
            meta["progress_stage"] = "服务重启后重新排队"
            self.db.update_task(meta)
            engine: EngineChoice = meta.get("engine_requested", "auto")
            opts = self._options_from_meta(meta, settings)
            to_recover.append((task_id, source_path, engine, opts))

        for task_id, source_path, engine, opts in to_recover:
            self._submit_task(task_id, source_path, engine, opts)

    def _options_from_meta(self, meta: dict[str, Any], settings: Settings | None = None) -> ConversionOptions:
        raw = meta.get("options") or {}
        return ConversionOptions(
            page_range=str(raw.get("page_range") or ""),
            ocr_mode=raw.get("ocr_mode") or "auto",
            extract_images=bool(raw.get("extract_images", True)),
            use_vlm=bool(raw.get("use_vlm", False)),
            frontmatter=bool(raw.get("frontmatter", False)),
            vlm=VlmConfig.from_dict_or_env(settings=settings, db=self.db if settings is not None else None),
        )

    def _result_path(self, task_id: str) -> Path:
        return self.tasks_dir / task_id / "result.md"

    def _original_result_path(self, task_id: str) -> Path:
        return self.tasks_dir / task_id / "original.md"

    def _engine_snapshot_path(self, task_id: str, engine_name: str) -> Path:
        return self.tasks_dir / task_id / f"result_{engine_name}.md"

    def _assets_dir(self, task_id: str) -> Path:
        return self.tasks_dir / task_id / "assets"

    def _find_source_path(self, task_id: str) -> Path | None:
        task_dir = self.tasks_dir / task_id
        if not task_dir.exists():
            return None
        for child in task_dir.iterdir():
            if child.is_file() and child.name.startswith("source"):
                return child
        return None

    def _submit_task(
        self,
        task_id: str,
        source_path: Path,
        engine: EngineChoice,
        options: ConversionOptions,
    ) -> None:
        cancel_event = threading.Event()
        with self._lock:
            previous = self._futures.get(task_id)
            if previous is not None:
                self._cancel_events[task_id].set()
            self._cancel_events[task_id] = cancel_event
            fut = self._executor.submit(self._run_task, task_id, source_path, engine, options, cancel_event, previous)
            self._futures[task_id] = fut

    def create_task(
        self,
        filename: str,
        content: bytes | Path,
        engine: EngineChoice,
        options: ConversionOptions | None = None,
        source_url: str | None = None,
        *,
        owner_id: str = LOCAL_USER_ID,
        enforce_quotas: bool = False,
        ip: str | None = None,
    ) -> dict[str, Any]:
        opts = options or ConversionOptions()
        task_id = uuid.uuid4().hex[:12]
        task_dir = self.tasks_dir / task_id
        safe_suffix = Path(filename).suffix or ".bin"
        source_path = task_dir / f"source{safe_suffix}"

        meta: dict[str, Any] = {
            "task_id": task_id,
            "owner_id": owner_id,
            "filename": filename,
            "file_size": content.stat().st_size if isinstance(content, Path) else len(content),
            "engine_requested": engine,
            "engine_used": None,
            "status": "queued",
            "progress_pct": 0,
            "progress_stage": "等待解析队列",
            "created_at": now_iso(),
            "finished_at": None,
            "duration_ms": None,
            "error": None,
            "markdown_length": 0,
            "pinned": False,
            "edited": False,
            "assets": [],
            "engine_snapshots": [],
            "options": opts.to_meta_dict(),
            "source_url": source_url,
        }
        with self._lock:
            created_dir = False
            try:
                with self.db.connect(write=True) as conn:
                    if enforce_quotas:
                        used, count = self.db.task_usage(conn, owner_id)
                        user = conn.execute("SELECT * FROM users WHERE id = ?", (owner_id,)).fetchone()
                        if user is None or not user["is_active"]:
                            raise TaskQuotaError(403, "账号已被停用，请联系管理员")
                        if used + meta["file_size"] > user["storage_quota_mb"] * 1024**2:
                            raise TaskQuotaError(413, "已超过个人存储配额，请清理历史文档或联系管理员扩容")
                        if count >= user["daily_task_limit"]:
                            raise TaskQuotaError(429, "已达到今日转换次数上限，请明天再试或联系管理员提额")
                    task_dir.mkdir()
                    created_dir = True
                    if isinstance(content, Path):
                        content.replace(source_path)
                    else:
                        source_path.write_bytes(content)
                    self.db.insert_task(conn, meta)
                    self.db.audit(conn, "task.create", 202, user_id=owner_id, ip=ip, resource_type="task",
                                  resource_id=task_id, created_at=meta["created_at"])
            except Exception:
                if created_dir:
                    self._remove_task_dir(task_id)
                raise
            self._emit_event("task_created", dict(meta), owner_id)
            self._submit_task(task_id, source_path, engine, opts)
        return meta

    def retry_task(
        self,
        task_id: str,
        engine: EngineChoice | None = None,
        options: ConversionOptions | None = None,
        *,
        owner_id: str | None = None,
        settings: Settings | None = None,
    ) -> dict[str, Any] | None:
        if options is not None and options.use_vlm:
            if self.db.get_task(task_id, owner_id) is None:
                return None
            validate_vlm_target(options.vlm)
        with self._lock:
            meta = self.db.get_task(task_id, owner_id)
            if meta is None:
                return None
            source_path = self._find_source_path(task_id)
            if source_path is None:
                return None
            chosen_engine: EngineChoice = engine or meta.get("engine_requested", "auto")
            opts = options or self._options_from_meta(meta, settings)
            meta["engine_requested"] = chosen_engine
            meta["engine_used"] = None
            meta["status"] = "queued"
            meta["progress_pct"] = 0
            meta["progress_stage"] = "等待重新解析"
            meta["finished_at"] = None
            meta["duration_ms"] = None
            meta["error"] = None
            meta["options"] = opts.to_meta_dict()
            self.db.update_task(meta)
            self._emit_event("task_updated", dict(meta), meta["owner_id"])
            self._submit_task(task_id, source_path, chosen_engine, opts)
        return meta

    def cancel_task(self, task_id: str, *, owner_id: str | None = None) -> dict[str, Any] | None:
        with self._lock:
            meta = self.db.get_task(task_id, owner_id)
            if meta is None:
                return None
            if meta.get("status") not in ("queued", "processing"):
                return dict(meta)

            ev = self._cancel_events.get(task_id)
            if ev is not None:
                ev.set()
            meta["status"] = "cancelled"
            meta["progress_stage"] = "已取消"
            meta["finished_at"] = now_iso()
            meta["error"] = "任务已被用户取消"
            self.db.update_task(meta)
            result = dict(meta)
            self._emit_event("task_cancelled", result, meta["owner_id"])
        return result

    def update_markdown(
        self,
        task_id: str,
        markdown: str,
        *,
        owner_id: str | None = None,
        enforce_quotas: bool = False,
    ) -> dict[str, Any] | None:
        with self._lock:
            meta = self.db.get_task(task_id, owner_id)
            if meta is None or meta.get("status") != "completed":
                return None
            new_bytes = len(markdown.encode("utf-8"))
            if enforce_quotas and owner_id is not None:
                with self.db.connect() as conn:
                    user_row = conn.execute("SELECT storage_quota_mb FROM users WHERE id = ?", (owner_id,)).fetchone()
                    if user_row is not None:
                        used_bytes, _ = Database.task_usage(conn, owner_id)
                        delta = max(0, new_bytes - int(meta.get("markdown_length") or 0))
                        if used_bytes + delta > int(user_row["storage_quota_mb"]) * 1024 * 1024:
                            raise TaskQuotaError(413, "已超过个人存储配额，请清理历史文档或联系管理员扩容")
            self._result_path(task_id).write_text(markdown, encoding="utf-8")
            orig_path = self._original_result_path(task_id)
            orig_md = orig_path.read_text(encoding="utf-8") if orig_path.exists() else markdown
            meta["markdown_length"] = new_bytes
            meta["edited"] = markdown != orig_md
            self.db.update_task(meta)
            data = self._attach_markdown_fields(task_id, meta, markdown, orig_md)
            self._emit_event("task_updated", dict(meta), meta["owner_id"])
        return data

    def _attach_markdown_fields(
        self,
        task_id: str,
        meta: dict[str, Any],
        md: str,
        orig_md: str,
    ) -> dict[str, Any]:
        data = dict(meta)
        data["markdown"] = md
        data["original_markdown"] = orig_md
        engine_results: dict[str, str] = {}
        for eng in ("markitdown", "docling"):
            snap = self._engine_snapshot_path(task_id, eng)
            if snap.exists():
                try:
                    engine_results[eng] = snap.read_text(encoding="utf-8")
                except OSError:
                    pass
        if engine_results:
            data["engine_results"] = engine_results
        return data

    def _update_progress(self, task_id: str, pct: int, stage: str, cancel_event: threading.Event) -> None:
        with self._lock:
            if cancel_event.is_set():
                return
            meta = self.db.get_task(task_id)
            if meta is None or meta.get("status") != "processing":
                return
            if meta.get("progress_pct") == pct and meta.get("progress_stage") == stage:
                return
            meta["progress_pct"] = pct
            meta["progress_stage"] = stage
            self.db.update_task(meta)
            self._emit_event("task_progress", dict(meta), meta["owner_id"])

    def _run_task(
        self,
        task_id: str,
        source_path: Path,
        engine: EngineChoice,
        options: ConversionOptions,
        cancel_event: threading.Event,
        previous: Future[Any] | None,
    ) -> None:
        try:
            if previous is not None:
                previous.result()
            self._convert_task(task_id, source_path, engine, options, cancel_event)
        except Exception:
            logger.exception("Unable to persist conversion state for task %s", task_id)
        finally:
            with self._lock:
                if self._cancel_events.get(task_id) is cancel_event:
                    self._futures.pop(task_id, None)
                    self._cancel_events.pop(task_id, None)

    def _convert_task(
        self,
        task_id: str,
        source_path: Path,
        engine: EngineChoice,
        options: ConversionOptions,
        cancel_event: threading.Event,
    ) -> None:
        started = time.perf_counter()
        with self._lock:
            meta = self.db.get_task(task_id)
            if meta is None or meta.get("status") == "cancelled" or cancel_event.is_set():
                return
            meta["status"] = "processing"
            meta["progress_pct"] = 5
            meta["progress_stage"] = "准备解析环境"
            filename = meta.get("filename", source_path.name)
            source_url = meta.get("source_url")
            self.db.update_task(meta)
            self._emit_event("task_progress", dict(meta), meta["owner_id"])

        try:
            markdown, used_engine, assets = convert_file(
                source_path,
                engine,
                options=options,
                assets_dir=self._assets_dir(task_id),
                source_filename=filename,
                source_url=source_url,
                progress_cb=lambda pct, stage: self._update_progress(task_id, pct, stage, cancel_event),
                cancel_event=cancel_event,
            )
            if cancel_event.is_set():
                raise TaskCancelledError("任务已被用户取消")

            elapsed_ms = int((time.perf_counter() - started) * 1000)
            with self._lock:
                meta = self.db.get_task(task_id)
                if meta is None or cancel_event.is_set():
                    return
                self._result_path(task_id).write_text(markdown, encoding="utf-8")
                self._original_result_path(task_id).write_text(markdown, encoding="utf-8")
                self._engine_snapshot_path(task_id, used_engine).write_text(markdown, encoding="utf-8")
                snapshots = list(meta.get("engine_snapshots") or [])
                if used_engine not in snapshots:
                    snapshots.append(used_engine)
                meta["status"] = "completed"
                meta["engine_used"] = used_engine
                meta["finished_at"] = now_iso()
                meta["duration_ms"] = elapsed_ms
                meta["markdown_length"] = len(markdown)
                meta["edited"] = False
                meta["progress_pct"] = 100
                meta["progress_stage"] = "解析完成"
                meta["assets"] = assets
                meta["engine_snapshots"] = snapshots
                self.db.update_task(meta)
                self._emit_event("task_completed", dict(meta), meta["owner_id"])
        except TaskCancelledError:
            elapsed_ms = int((time.perf_counter() - started) * 1000)
            with self._lock:
                meta = self.db.get_task(task_id)
                if meta is None or cancel_event.is_set():
                    return
                meta["status"] = "cancelled"
                meta["finished_at"] = now_iso()
                meta["duration_ms"] = elapsed_ms
                meta["progress_stage"] = "已取消"
                meta["error"] = "任务已被用户取消"
                self.db.update_task(meta)
                self._emit_event("task_cancelled", dict(meta), meta["owner_id"])
        except Exception as exc:
            elapsed_ms = int((time.perf_counter() - started) * 1000)
            with self._lock:
                meta = self.db.get_task(task_id)
                if meta is None or cancel_event.is_set():
                    return
                meta["status"] = "failed"
                meta["finished_at"] = now_iso()
                meta["duration_ms"] = elapsed_ms
                meta["progress_stage"] = "解析失败"
                meta["error"] = str(exc)
                self.db.update_task(meta)
                self._emit_event("task_failed", dict(meta), meta["owner_id"])

    def get_task(self, task_id: str, include_markdown: bool = True, *, owner_id: str | None = None) -> dict[str, Any] | None:
        with self._lock:
            meta = self.db.get_task(task_id, owner_id)
            if meta is not None and include_markdown and meta.get("status") == "completed":
                result_path = self._result_path(task_id)
                orig_path = self._original_result_path(task_id)
                md = result_path.read_text(encoding="utf-8") if result_path.exists() else ""
                orig_md = orig_path.read_text(encoding="utf-8") if orig_path.exists() else md
                return self._attach_markdown_fields(task_id, meta, md, orig_md)
            return meta

    def list_tasks(self, limit: int = 100, q: str | None = None) -> list[dict[str, Any]]:
        tasks, _ = self.list_task_page(limit=limit, q=q)
        return tasks

    def list_task_page(
        self, *, limit: int, q: str | None = None, status: str | None = None,
        offset: int = 0, owner_id: str | None = None,
    ) -> tuple[list[dict[str, Any]], int]:
        all_items = self.db.list_tasks(owner_id=owner_id, status=status)
        query = (q or "").strip()
        if not query:
            return all_items[offset:offset + limit], len(all_items)

        lower_q = query.lower()
        matched: list[dict[str, Any]] = []
        for meta in all_items:
            name_hit = lower_q in str(meta.get("filename", "")).lower()
            snippet: str | None = None
            content_hit = False
            if meta.get("status") == "completed":
                res_path = self._result_path(meta["task_id"])
                if res_path.exists():
                    try:
                        text = res_path.read_text(encoding="utf-8")
                        snippet = _extract_snippet(text, query)
                        content_hit = snippet is not None
                    except OSError:
                        pass
            if name_hit or content_hit:
                item = dict(meta)
                if snippet:
                    item["match_snippet"] = snippet
                item["match_source"] = (
                    "both" if (name_hit and content_hit) else ("filename" if name_hit else "content")
                )
                matched.append(item)

        # Keep newest first within same match priority
        matched.sort(key=lambda x: 0 if x.get("match_source") in ("filename", "both") else 1)
        return matched[offset:offset + limit], len(matched)

    def get_result_file(self, task_id: str, *, owner_id: str | None = None) -> tuple[Path, str] | None:
        meta = self.db.get_task(task_id, owner_id)
        if not meta or meta.get("status") != "completed":
            return None
        result_path = self._result_path(task_id)
        if not result_path.exists():
            return None
        stem = Path(meta["filename"]).stem or task_id
        return result_path, f"{stem}.md"

    def read_result(self, task_id: str, *, owner_id: str) -> tuple[str, str] | None:
        with self._lock:
            found = self.get_result_file(task_id, owner_id=owner_id)
            if found is None:
                return None
            path, download_name = found
            try:
                return path.read_text(encoding="utf-8"), download_name
            except FileNotFoundError:
                return None

    def get_source_file(self, task_id: str, *, owner_id: str | None = None) -> tuple[Path, str] | None:
        meta = self.db.get_task(task_id, owner_id)
        if not meta:
            return None
        source_path = self._find_source_path(task_id)
        if not source_path or not source_path.exists():
            return None
        return source_path, meta["filename"]

    def get_asset_file(self, task_id: str, filename: str, *, owner_id: str | None = None) -> Path | None:
        if self.db.get_task(task_id, owner_id) is None or Path(filename).name != filename:
            return None
        assets_dir = self._assets_dir(task_id).resolve()
        if not assets_dir.exists():
            return None
        candidate = (assets_dir / Path(filename).name).resolve()
        if candidate.parent != assets_dir or not candidate.exists() or not candidate.is_file():
            return None
        return candidate

    def build_export_zip(self, task_ids: list[str] | None = None, *, owner_id: str | None = None) -> bytes | None:
        tasks = self.db.list_tasks(owner_id=owner_id, status="completed")
        selected_set = set(task_ids) if task_ids else None

        eligible: list[dict[str, Any]] = []
        for meta in tasks:
            tid = meta["task_id"]
            if selected_set is not None and tid not in selected_set:
                continue
            if not self._result_path(tid).exists():
                continue
            eligible.append(meta)

        if not eligible:
            return None

        buf = io.BytesIO()
        used_names: dict[str, int] = {}
        multi = len(eligible) > 1

        with zipfile.ZipFile(buf, mode="w", compression=zipfile.ZIP_DEFLATED) as zf:
            for meta in eligible:
                tid = meta["task_id"]
                result_path = self._result_path(tid)
                stem = _safe_stem(meta["filename"], tid)
                idx = used_names.get(stem, 0)
                used_names[stem] = idx + 1
                doc_stem = stem if idx == 0 else f"{stem}_{idx}"
                md_content = result_path.read_text(encoding="utf-8")

                assets_dir = self._assets_dir(tid)
                asset_files = (
                    sorted(p for p in assets_dir.iterdir() if p.is_file())
                    if assets_dir.exists()
                    else []
                )

                if asset_files:
                    if multi:
                        # Namespace assets per document so multiple docs never collide
                        asset_prefix = f"assets/{doc_stem}"
                        md_content = re.sub(
                            r"(!\[[^\]]*\]\()assets/([^)\s]+\))",
                            rf"\1{asset_prefix}/\2",
                            md_content,
                        )
                        for asset in asset_files:
                            zf.write(asset, arcname=f"{asset_prefix}/{asset.name}")
                    else:
                        for asset in asset_files:
                            zf.write(asset, arcname=f"assets/{asset.name}")

                zf.writestr(f"{doc_stem}.md", md_content)

        return buf.getvalue()

    def export_to_vault(
        self,
        task_id: str,
        vault_path: str,
        *,
        subfolder: str = "MarkItDown",
        include_frontmatter: bool = True,
        markdown_override: str | None = None,
        owner_id: str | None = None,
    ) -> dict[str, Any]:
        meta = self.db.get_task(task_id, owner_id)
        if not meta or meta.get("status") != "completed":
            raise FileNotFoundError("Completed task not found")

        vault_root = Path(vault_path).expanduser().resolve()
        if not vault_root.exists() or not vault_root.is_dir():
            raise ValueError(f"知识库目录不存在：{vault_root}")

        sub = subfolder.strip().strip("/\\")
        target_dir = (vault_root / sub).resolve() if sub else vault_root
        # Guard against escaping vault_root via '..'
        if vault_root != target_dir and vault_root not in target_dir.parents:
            raise ValueError("非法的子目录路径")
        target_dir.mkdir(parents=True, exist_ok=True)

        result_path = self._result_path(task_id)
        md_text = markdown_override if markdown_override is not None else result_path.read_text(encoding="utf-8")
        doc_stem = _safe_stem(meta["filename"], task_id)

        assets_dir = self._assets_dir(task_id)
        asset_files = (
            sorted(p for p in assets_dir.iterdir() if p.is_file())
            if assets_dir.exists()
            else []
        )

        assets_copied = 0
        if asset_files:
            dest_assets_dir = target_dir / "assets" / doc_stem
            dest_assets_dir.mkdir(parents=True, exist_ok=True)
            for asset in asset_files:
                shutil.copy2(asset, dest_assets_dir / asset.name)
                assets_copied += 1
            md_text = re.sub(
                r"(!\[[^\]]*\]\()assets/([^)\s]+\))",
                rf"\1assets/{doc_stem}/\2",
                md_text,
            )

        if include_frontmatter and not md_text.lstrip().startswith("---\n"):
            fm = _build_frontmatter(
                filename=meta["filename"],
                engine_used=meta.get("engine_used") or meta.get("engine_requested", "auto"),
                assets_count=assets_copied,
                source_url=meta.get("source_url"),
            )
            md_text = f"{fm}{md_text.lstrip()}"

        md_path = target_dir / f"{doc_stem}.md"
        md_path.write_text(md_text, encoding="utf-8")

        return {
            "md_path": str(md_path),
            "assets_dir": str(target_dir / "assets" / doc_stem) if assets_copied else None,
            "assets_copied": assets_copied,
        }

    def rename_task(self, task_id: str, filename: str) -> dict[str, Any] | None:
        return self.update_task_meta(task_id, filename=filename)

    def update_task_meta(
        self,
        task_id: str,
        filename: str | None = None,
        pinned: bool | None = None,
        *,
        owner_id: str | None = None,
    ) -> dict[str, Any] | None:
        with self._lock:
            meta = self.db.get_task(task_id, owner_id)
            if meta is None:
                return None
            if filename is not None:
                meta["filename"] = filename
            if pinned is not None:
                meta["pinned"] = pinned
            self.db.update_task(meta)
            updated = dict(meta)
            self._emit_event("task_updated", updated, meta["owner_id"])
        return updated

    def _remove_task_dir(self, task_id: str) -> None:
        task_dir = self.tasks_dir / task_id
        if task_dir.resolve().parent == self.tasks_dir.resolve():
            shutil.rmtree(task_dir, ignore_errors=True)

    def delete_task(self, task_id: str, *, owner_id: str | None = None, ip: str | None = None) -> bool:
        with self._lock:
            meta = self.db.get_task(task_id, owner_id)
            if meta is None:
                return False
            with self.db.connect(write=True) as conn:
                conn.execute("DELETE FROM tasks WHERE task_id = ? AND owner_id = ?", (task_id, meta["owner_id"]))
                self.db.audit(conn, "task.delete", 200, user_id=meta["owner_id"], ip=ip, resource_type="task",
                              resource_id=task_id)
            ev = self._cancel_events.get(task_id)
            if ev is not None:
                ev.set()
            fut = self._futures.get(task_id)
            if fut is not None:
                fut.add_done_callback(lambda _: self._remove_task_dir(task_id))
            else:
                self._remove_task_dir(task_id)
            self._emit_event("task_deleted", {"task_id": task_id, "owner_id": meta["owner_id"]}, meta["owner_id"])
        return True


def get_task_manager(request: Request) -> TaskManager:
    return request.app.state.get_runtime(get_settings(request))


Tasks = Annotated[TaskManager, Depends(get_task_manager)]
