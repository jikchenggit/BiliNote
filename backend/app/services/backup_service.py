"""
知识库清理/导入导出 & 全量应用备份/恢复/出厂初始化服务。

所有长耗时操作均通过 `task_center` 实时上报进度，支持：
- Wiki 清理（单课程或全课程，可选是否同时清除 raw/）
- 知识库全量清理（wiki_store + uploads + note_results + screenshots + video_tasks 表）
- 知识库导出 / 安全导入（内置 Zip-Slip 防护）
- 全量应用备份 / 恢复 / 初始化（3 作用域：config | courses | all）
"""
from __future__ import annotations

import contextlib
import json
import os
import shutil
import sqlite3
import threading
import zipfile
from datetime import datetime
from pathlib import Path
from typing import Any, Optional

from app.services import task_center
from app.services.storage_config_manager import StorageConfigManager
from app.services.wiki.store import get_wiki_store, safe_slug
from app.utils.logger import get_logger

logger = get_logger(__name__)

VALID_SCOPES = ("config", "courses", "all")
CONFIG_TABLES = ("providers", "models", "auth_users")


@contextlib.contextmanager
def _sqlite_tx(db_file: Path):
    conn = sqlite3.connect(str(db_file), timeout=30.0)
    try:
        try:
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute("PRAGMA busy_timeout=30000")
        except Exception:
            pass
        with conn:
            yield conn
    finally:
        conn.close()
COURSE_TABLES = ("video_tasks", "course_comments", "study_progress", "chat_feedback")


def _backups_dir() -> Path:
    base = Path(os.getenv("BACKUPS_DIR", "./data/backups"))
    base.mkdir(parents=True, exist_ok=True)
    return base


def _config_dir() -> Path:
    return Path(os.getenv("CONFIG_DIR", "config"))


def _storage_dirs() -> dict[str, Path]:
    cfg = StorageConfigManager().get_raw_config()
    return {
        "uploads_dir": Path(os.getenv("UPLOADS_DIR", cfg["uploads_dir"])),
        "note_output_dir": Path(os.getenv("NOTE_OUTPUT_DIR", cfg["note_output_dir"])),
        "wiki_store_dir": Path(os.getenv("WIKI_STORE_DIR", cfg["wiki_store_dir"])),
        "screenshots_dir": Path(os.getenv("OUT_DIR", cfg["screenshots_dir"])),
    }


def _wiki_scope() -> str:
    """Wiki 知识库范围（与 wiki_ext._wiki_scope 同口径）：course | global。"""
    scope = StorageConfigManager().get_raw_config().get("wiki_scope", "course")
    return scope if scope in ("course", "global") else "course"


from app.brand import default_database_url


def _db_path() -> Path:
    db_url = os.getenv("DATABASE_URL") or default_database_url()
    raw = db_url.replace("sqlite:///", "")
    p = Path(raw)
    p.parent.mkdir(parents=True, exist_ok=True)
    return p


def _clear_dir_contents(directory: Path) -> int:
    """删除目录下所有文件与子目录（保留目录本身），返回删除的文件数。"""
    removed = 0
    if not directory.exists() or not directory.is_dir():
        directory.mkdir(parents=True, exist_ok=True)
        return 0
    for child in list(directory.iterdir()):
        try:
            if child.is_dir():
                for f in child.rglob("*"):
                    if f.is_file():
                        removed += 1
                shutil.rmtree(child, ignore_errors=False)
            else:
                child.unlink()
                removed += 1
        except Exception as exc:
            logger.warning(f"清理路径失败 {child}: {exc}")
    return removed


def _validate_zip_members(zf: zipfile.ZipFile) -> None:
    """严格防御 Zip-Slip 路径穿越（拒绝绝对路径、驱动器前缀和 `..`）。"""
    for info in zf.infolist():
        raw_name = info.filename.replace("\\", "/")
        if not raw_name or raw_name.startswith("/") or ":" in raw_name.split("/")[0]:
            raise ValueError(f"压缩包包含非法路径: {info.filename}")
        parts = Path(raw_name).parts
        if any(p == ".." for p in parts):
            raise ValueError(f"压缩包包含路径穿越成员: {info.filename}")


def _safe_extract_member(zf: zipfile.ZipFile, info: zipfile.ZipInfo, target_file: Path, root_dir: Path) -> None:
    resolved_root = root_dir.resolve()
    resolved_target = target_file.resolve()
    if not str(resolved_target).startswith(str(resolved_root) + os.sep) and resolved_target != resolved_root:
        raise ValueError(f"拒绝写入目标目录之外的路径: {info.filename}")
    resolved_target.parent.mkdir(parents=True, exist_ok=True)
    with zf.open(info, "r") as src, open(resolved_target, "wb") as dst:
        shutil.copyfileobj(src, dst)


def _dump_tables(conn: sqlite3.Connection, tables: tuple[str, ...]) -> dict[str, list[dict[str, Any]]]:
    conn.row_factory = sqlite3.Row
    result: dict[str, list[dict[str, Any]]] = {}
    existing = {
        row[0]
        for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
    }
    for tbl in tables:
        if tbl not in existing:
            result[tbl] = []
            continue
        rows = conn.execute(f"SELECT * FROM {tbl}").fetchall()
        result[tbl] = [dict(r) for r in rows]
    return result


def _restore_tables(conn: sqlite3.Connection, data: dict[str, list[dict[str, Any]]], allowed_tables: tuple[str, ...]) -> None:
    existing = {
        row[0]
        for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
    }
    for tbl in allowed_tables:
        if tbl not in existing or tbl not in data:
            continue
        col_rows = conn.execute(f"PRAGMA table_info({tbl})").fetchall()
        valid_cols = [r[1] for r in col_rows]
        conn.execute(f"DELETE FROM {tbl}")
        rows = data.get(tbl) or []
        for row in rows:
            if not isinstance(row, dict):
                continue
            cols = [c for c in valid_cols if c in row]
            if not cols:
                continue
            placeholders = ", ".join(["?"] * len(cols))
            col_list = ", ".join(cols)
            values = [row[c] for c in cols]
            conn.execute(f"INSERT INTO {tbl} ({col_list}) VALUES ({placeholders})", values)


def _add_dir_to_zip(zf: zipfile.ZipFile, src_dir: Path, arc_prefix: str) -> int:
    count = 0
    if not src_dir.exists() or not src_dir.is_dir():
        return 0
    for f in sorted(src_dir.rglob("*")):
        if f.is_file():
            rel = f.relative_to(src_dir).as_posix()
            zf.write(f, f"{arc_prefix}/{rel}")
            count += 1
    return count


# ==================== Wiki / KB 管理任务 ====================


def run_wiki_clear(
    job_id: str,
    course: Optional[str] = None,
    clear_all_courses: bool = False,
    include_raw: bool = False,
) -> None:
    try:
        task_center.update_job(job_id, stage="clearing", progress=15, message="正在定位 Wiki 知识库目录...")
        dirs = _storage_dirs()
        wiki_base = dirs["wiki_store_dir"]
        removed_files = 0
        cleared_courses: list[str] = []

        if clear_all_courses:
            targets: list[tuple[str, Path]] = [("kcsm", wiki_base)]
            courses_dir = wiki_base / "courses"
            if courses_dir.exists() and courses_dir.is_dir():
                for sub in sorted(courses_dir.iterdir()):
                    if sub.is_dir():
                        targets.append((sub.name, sub))
        else:
            if _wiki_scope() == "global":
                raise ValueError("全局共享模式不支持按课程清空，请使用全量清理")
            target_course = (course or "kcsm").strip() or "kcsm"
            paths = get_wiki_store(wiki_base, target_course)
            targets = [(target_course, paths.store)]

        total_targets = max(1, len(targets))
        for idx, (cname, store_root) in enumerate(targets, 1):
            pct = 20 + int((idx - 1) / total_targets * 70)
            task_center.update_job(job_id, stage="clearing", progress=pct, message=f"正在清理课程「{cname}」Wiki...")
            wiki_dir = store_root / "wiki"
            removed_files += _clear_dir_contents(wiki_dir)
            if include_raw:
                raw_dir = store_root / "raw"
                removed_files += _clear_dir_contents(raw_dir)
            # 重新初始化空 index.md / log.md / schema/config.md
            get_wiki_store(wiki_base, cname)
            cleared_courses.append(cname)

        task_center.update_job(
            job_id,
            stage="done",
            status="done",
            progress=100,
            message=f"Wiki 清理完成，共清理 {len(cleared_courses)} 个课程、删除 {removed_files} 个文件",
            extra={"cleared_courses": cleared_courses, "removed_files": removed_files, "include_raw": include_raw},
        )
    except Exception as exc:
        logger.error(f"Wiki 清理失败: {exc}", exc_info=True)
        task_center.update_job(job_id, stage="failed", status="failed", progress=100, message=f"Wiki 清理失败: {exc}")


def clear_all_kb_sync() -> dict:
    """同步清空全部知识库磁盘产物（wiki_store / uploads / note_results / screenshots）与 video_tasks 表。"""
    dirs = _storage_dirs()
    removed = 0
    for dpath in (
        dirs["wiki_store_dir"],
        dirs["uploads_dir"],
        dirs["note_output_dir"],
        dirs["screenshots_dir"],
    ):
        removed += _clear_dir_contents(dpath)

    # 重建默认空 Wiki 骨架
    get_wiki_store(dirs["wiki_store_dir"], "kcsm")

    # 清理 video_tasks 数据库记录
    db_file = _db_path()
    if db_file.exists():
        with _sqlite_tx(db_file) as conn:
            exists = conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name='video_tasks'"
            ).fetchone()
            if exists:
                conn.execute("DELETE FROM video_tasks")
                conn.commit()

    # 清理内存中可能残留的视频任务暂停状态
    try:
        from app.services.task_control import task_control
        task_control.resume_all()
    except Exception:
        pass

    return {"removed_files": removed}


def run_kb_clear(job_id: str) -> None:
    try:
        task_center.update_job(job_id, stage="clearing", progress=10, message="正在清理全部知识库与音视频产物...")
        res = clear_all_kb_sync()
        removed = res["removed_files"]
        task_center.update_job(
            job_id,
            stage="done",
            status="done",
            progress=100,
            message=f"全部知识库已清空（删除 {removed} 个磁盘文件并重置任务记录）",
            extra={"removed_files": removed},
        )
    except Exception as exc:
        logger.error(f"知识库全量清理失败: {exc}", exc_info=True)
        task_center.update_job(job_id, stage="failed", status="failed", progress=100, message=f"清理失败: {exc}")


def run_kb_export(job_id: str, course: Optional[str] = None) -> None:
    try:
        task_center.update_job(job_id, stage="packing", progress=10, message="正在准备知识库导出包...")
        dirs = _storage_dirs()
        ts = datetime.now().strftime("%Y%m%d_%H%M%S")
        suffix = safe_slug(course) if course else "all"
        filename = f"knote_kb_{suffix}_{ts}_{job_id}.zip"
        zip_path = _backups_dir() / filename

        file_count = 0
        with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as zf:
            manifest = {
                "type": "kb_export",
                "version": "1.0",
                "course": course or "",
                "created_at": datetime.now().isoformat(),
            }
            zf.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2))

            if course:
                # 全局共享模式下课程参数指向根库（与 _wiki_paths 同口径）
                eff_course = "kcsm" if _wiki_scope() == "global" else course
                paths = get_wiki_store(dirs["wiki_store_dir"], eff_course)
                task_center.update_job(job_id, stage="packing", progress=40, message=f"正在打包课程「{course}」Wiki 与课件...")
                file_count += _add_dir_to_zip(zf, paths.wiki_dir, "wiki")
                file_count += _add_dir_to_zip(zf, paths.raw_dir, "raw")
            else:
                task_center.update_job(job_id, stage="packing", progress=30, message="正在打包 Wiki 知识库...")
                file_count += _add_dir_to_zip(zf, dirs["wiki_store_dir"], "wiki_store")
                task_center.update_job(job_id, stage="packing", progress=60, message="正在打包笔记结果...")
                file_count += _add_dir_to_zip(zf, dirs["note_output_dir"], "note_results")
                task_center.update_job(job_id, stage="packing", progress=85, message="正在打包上传课件与视频...")
                file_count += _add_dir_to_zip(zf, dirs["uploads_dir"], "uploads")

        download_url = f"/api/admin/kb/download/{job_id}"
        task_center.update_job(
            job_id,
            stage="done",
            status="done",
            progress=100,
            message=f"知识库导出完成（共 {file_count} 个文件）",
            download_url=download_url,
            extra={
                "file_path": str(zip_path),
                "filename": filename,
                "file_count": file_count,
                "size_bytes": zip_path.stat().st_size,
            },
        )
    except Exception as exc:
        logger.error(f"知识库导出失败: {exc}", exc_info=True)
        task_center.update_job(job_id, stage="failed", status="failed", progress=100, message=f"导出失败: {exc}")


def run_kb_import(job_id: str, zip_path: Path, course: Optional[str] = None) -> None:
    try:
        task_center.update_job(job_id, stage="validating", progress=10, message="正在校验知识库压缩包安全性...")
        dirs = _storage_dirs()
        extracted = 0

        with zipfile.ZipFile(zip_path, "r") as zf:
            _validate_zip_members(zf)
            members = [m for m in zf.infolist() if not m.is_dir()]
            total = max(1, len(members))

            target_course_paths = (
                get_wiki_store(dirs["wiki_store_dir"], "kcsm" if _wiki_scope() == "global" else course)
                if course
                else None
            )

            for idx, info in enumerate(members, 1):
                norm_name = info.filename.replace("\\", "/").lstrip("/")
                if norm_name == "manifest.json":
                    continue
                if idx % 10 == 0 or idx == total:
                    pct = 15 + int(idx / total * 80)
                    task_center.update_job(job_id, stage="extracting", progress=pct, message=f"正在导入文件 ({idx}/{total})...")

                if norm_name.startswith("wiki_store/"):
                    rel = norm_name[len("wiki_store/") :]
                    _safe_extract_member(zf, info, dirs["wiki_store_dir"] / rel, dirs["wiki_store_dir"])
                    extracted += 1
                elif norm_name.startswith("note_results/"):
                    rel = norm_name[len("note_results/") :]
                    _safe_extract_member(zf, info, dirs["note_output_dir"] / rel, dirs["note_output_dir"])
                    extracted += 1
                elif norm_name.startswith("uploads/"):
                    rel = norm_name[len("uploads/") :]
                    _safe_extract_member(zf, info, dirs["uploads_dir"] / rel, dirs["uploads_dir"])
                    extracted += 1
                elif norm_name.startswith("wiki/") or norm_name.startswith("raw/"):
                    dest_store = target_course_paths.store if target_course_paths else get_wiki_store(dirs["wiki_store_dir"], "kcsm").store
                    _safe_extract_member(zf, info, dest_store / norm_name, dest_store)
                    extracted += 1
                else:
                    # 兼容 <course_folder>/wiki/... 或 <course_folder>/raw/...（Obsidian 导出包）
                    parts = norm_name.split("/")
                    if len(parts) >= 3 and parts[1] in ("wiki", "raw"):
                        sub_rel = "/".join(parts[1:])
                        if target_course_paths:
                            dest_store = target_course_paths.store
                        elif _wiki_scope() == "global":
                            dest_store = get_wiki_store(dirs["wiki_store_dir"], "kcsm").store
                        else:
                            dest_store = get_wiki_store(dirs["wiki_store_dir"], parts[0]).store
                        _safe_extract_member(zf, info, dest_store / sub_rel, dest_store)
                        extracted += 1

        task_center.update_job(
            job_id,
            stage="done",
            status="done",
            progress=100,
            message=f"知识库导入完成（共导入 {extracted} 个文件）",
            extra={"imported_files": extracted, "course": course or ""},
        )
    except Exception as exc:
        logger.error(f"知识库导入失败: {exc}", exc_info=True)
        task_center.update_job(job_id, stage="failed", status="failed", progress=100, message=f"导入失败: {exc}")
    finally:
        try:
            if zip_path.exists():
                zip_path.unlink()
        except OSError:
            pass


# ==================== 全量应用备份 / 恢复 / 初始化 ====================


def run_backup_create(
    job_id: str,
    scope: str = "all",
    client_state: Optional[dict[str, Any]] = None,
) -> None:
    try:
        task_center.update_job(job_id, stage="preparing", progress=5, message=f"正在创建 {scope} 备份包...")
        dirs = _storage_dirs()
        cfg_dir = _config_dir()
        db_file = _db_path()
        ts = datetime.now().strftime("%Y%m%d_%H%M%S")
        filename = f"knote_backup_{scope}_{ts}_{job_id}.zip"
        zip_path = _backups_dir() / filename

        manifest = {
            "type": "app_backup",
            "version": "1.0",
            "scope": scope,
            "created_at": datetime.now().isoformat(),
            "client_state": client_state or {},
        }

        file_count = 0
        with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as zf:
            zf.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2))

            if scope in ("config", "all"):
                task_center.update_job(job_id, stage="packing_config", progress=25, message="正在备份系统配置与模型供应商...")
                if cfg_dir.exists() and cfg_dir.is_dir():
                    for f in sorted(cfg_dir.glob("*.json")):
                        if f.is_file():
                            zf.write(f, f"config/{f.name}")
                            file_count += 1
                if db_file.exists():
                    with _sqlite_tx(db_file) as conn:
                        cfg_dump = _dump_tables(conn, CONFIG_TABLES)
                    zf.writestr("db/config_db.json", json.dumps(cfg_dump, ensure_ascii=False, indent=2))
                    file_count += 1

            if scope in ("courses", "all"):
                task_center.update_job(job_id, stage="packing_courses", progress=50, message="正在备份 Wiki 知识库与课件...")
                file_count += _add_dir_to_zip(zf, dirs["wiki_store_dir"], "files/wiki_store")
                task_center.update_job(job_id, stage="packing_courses", progress=68, message="正在备份笔记与转写缓存...")
                file_count += _add_dir_to_zip(zf, dirs["note_output_dir"], "files/note_results")
                task_center.update_job(job_id, stage="packing_courses", progress=80, message="正在备份上传文件与截图...")
                file_count += _add_dir_to_zip(zf, dirs["uploads_dir"], "files/uploads")
                file_count += _add_dir_to_zip(zf, dirs["screenshots_dir"], "files/screenshots")
                if db_file.exists():
                    with _sqlite_tx(db_file) as conn:
                        course_dump = _dump_tables(conn, COURSE_TABLES)
                    zf.writestr("db/courses_db.json", json.dumps(course_dump, ensure_ascii=False, indent=2))
                    file_count += 1

            if scope == "all" and db_file.exists():
                task_center.update_job(job_id, stage="packing_db", progress=92, message="正在归档 SQLite 完整库快照...")
                zf.write(db_file, "db/knote.db")
                file_count += 1

        download_url = f"/api/admin/backup/download/{job_id}"
        size_bytes = zip_path.stat().st_size
        task_center.update_job(
            job_id,
            stage="done",
            status="done",
            progress=100,
            message=f"备份完成（作用域：{scope}，共 {file_count} 项）",
            download_url=download_url,
            extra={
                "scope": scope,
                "file_path": str(zip_path),
                "filename": filename,
                "file_count": file_count,
                "size_bytes": size_bytes,
            },
        )
    except Exception as exc:
        logger.error(f"创建备份失败: {exc}", exc_info=True)
        task_center.update_job(job_id, stage="failed", status="failed", progress=100, message=f"备份失败: {exc}")


def run_backup_restore(job_id: str, zip_path: Path, scope: str = "all") -> None:
    try:
        task_center.update_job(job_id, stage="validating", progress=10, message="正在校验备份包结构与路径安全...")
        dirs = _storage_dirs()
        cfg_dir = _config_dir()
        db_file = _db_path()
        restored_client_state: dict[str, Any] = {}

        # 确保表结构存在
        from app.db.init_db import init_db
        from app.routers.auth_comments import init_auth_and_comments_db

        init_db()
        init_auth_and_comments_db()

        with zipfile.ZipFile(zip_path, "r") as zf:
            _validate_zip_members(zf)
            names = set(zf.namelist())
            if "manifest.json" in names:
                manifest = json.loads(zf.read("manifest.json").decode("utf-8"))
                if isinstance(manifest, dict) and isinstance(manifest.get("client_state"), dict):
                    restored_client_state = manifest["client_state"]

            if scope in ("config", "all"):
                task_center.update_job(job_id, stage="restoring_config", progress=30, message="正在恢复配置文件与供应商数据...")
                cfg_dir.mkdir(parents=True, exist_ok=True)
                for info in zf.infolist():
                    if info.is_dir():
                        continue
                    norm = info.filename.replace("\\", "/").lstrip("/")
                    if norm.startswith("config/") and norm.endswith(".json"):
                        rel = norm[len("config/") :]
                        _safe_extract_member(zf, info, cfg_dir / rel, cfg_dir)
                if "db/config_db.json" in names:
                    cfg_data = json.loads(zf.read("db/config_db.json").decode("utf-8"))
                    with _sqlite_tx(db_file) as conn:
                        _restore_tables(conn, cfg_data, CONFIG_TABLES)
                        conn.commit()

            if scope in ("courses", "all"):
                task_center.update_job(job_id, stage="restoring_courses", progress=55, message="正在恢复课程知识库、笔记与上传文件...")
                prefix_map = [
                    ("files/wiki_store/", dirs["wiki_store_dir"]),
                    ("files/note_results/", dirs["note_output_dir"]),
                    ("files/uploads/", dirs["uploads_dir"]),
                    ("files/screenshots/", dirs["screenshots_dir"]),
                ]
                has_any_course_files = any(
                    not info.is_dir() and any(info.filename.replace("\\", "/").startswith(p) for p, _ in prefix_map)
                    for info in zf.infolist()
                )
                if has_any_course_files:
                    for _, target_dir in prefix_map:
                        _clear_dir_contents(target_dir)
                    for info in zf.infolist():
                        if info.is_dir():
                            continue
                        norm = info.filename.replace("\\", "/").lstrip("/")
                        for prefix, target_dir in prefix_map:
                            if norm.startswith(prefix):
                                rel = norm[len(prefix) :]
                                _safe_extract_member(zf, info, target_dir / rel, target_dir)
                                break
                get_wiki_store(dirs["wiki_store_dir"], "kcsm")

                if "db/courses_db.json" in names:
                    task_center.update_job(job_id, stage="restoring_db", progress=85, message="正在恢复课程任务与评论数据库...")
                    course_data = json.loads(zf.read("db/courses_db.json").decode("utf-8"))
                    with _sqlite_tx(db_file) as conn:
                        _restore_tables(conn, course_data, COURSE_TABLES)
                        conn.commit()

        # 保证至少有一个可用管理员
        init_auth_and_comments_db()

        task_center.update_job(
            job_id,
            stage="done",
            status="done",
            progress=100,
            message=f"备份恢复完成（作用域：{scope}）",
            extra={
                "scope": scope,
                "client_state": restored_client_state,
            },
        )
    except Exception as exc:
        logger.error(f"备份恢复失败: {exc}", exc_info=True)
        task_center.update_job(job_id, stage="failed", status="failed", progress=100, message=f"恢复失败: {exc}")
    finally:
        try:
            if zip_path.exists():
                zip_path.unlink()
        except OSError:
            pass


def run_system_init(job_id: str, scope: str = "all") -> None:
    try:
        task_center.update_job(job_id, stage="initializing", progress=10, message=f"正在执行系统初始化（作用域：{scope}）...")
        dirs = _storage_dirs()
        cfg_dir = _config_dir()
        db_file = _db_path()

        from app.db.init_db import init_db
        from app.db.provider_dao import seed_default_providers
        from app.routers.auth_comments import init_auth_and_comments_db

        init_db()
        init_auth_and_comments_db()

        if scope in ("courses", "all"):
            task_center.update_job(job_id, stage="resetting_courses", progress=35, message="正在重置所有课程知识库与笔记文件...")
            for dpath in (
                dirs["wiki_store_dir"],
                dirs["note_output_dir"],
                dirs["uploads_dir"],
                dirs["screenshots_dir"],
            ):
                _clear_dir_contents(dpath)
            get_wiki_store(dirs["wiki_store_dir"], "kcsm")

            if db_file.exists():
                with _sqlite_tx(db_file) as conn:
                    existing = {
                        r[0]
                        for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
                    }
                    for tbl in COURSE_TABLES:
                        if tbl in existing:
                            conn.execute(f"DELETE FROM {tbl}")
                    conn.commit()

        if scope in ("config", "all"):
            task_center.update_job(job_id, stage="resetting_config", progress=65, message="正在重置系统配置、供应商与账号...")
            if cfg_dir.exists() and cfg_dir.is_dir():
                for f in list(cfg_dir.glob("*.json")):
                    try:
                        f.unlink()
                    except OSError:
                        pass
            if db_file.exists():
                with _sqlite_tx(db_file) as conn:
                    existing = {
                        r[0]
                        for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
                    }
                    for tbl in CONFIG_TABLES:
                        if tbl in existing:
                            conn.execute(f"DELETE FROM {tbl}")
                    conn.commit()

            task_center.update_job(job_id, stage="reseeding", progress=85, message="正在重新初始化默认管理员与内置供应商...")
            init_auth_and_comments_db()
            seed_default_providers()

        task_center.update_job(
            job_id,
            stage="done",
            status="done",
            progress=100,
            message=f"系统初始化完成（作用域：{scope}）",
            extra={"scope": scope},
        )
    except Exception as exc:
        logger.error(f"系统初始化失败: {exc}", exc_info=True)
        task_center.update_job(job_id, stage="failed", status="failed", progress=100, message=f"初始化失败: {exc}")


# ==================== 备份内容分类（列表徽章用，只读派生，不碰写路径） ====================

# zip 条目前缀 -> 内容类别；截图是笔记产物，归入 notes
_CONTENT_PREFIXES: list[tuple[str, str]] = [
    ("config/", "config"),
    ("db/config_db.json", "config"),
    ("db/courses_db.json", "courses"),
    ("db/knote.db", "courses"),
    ("files/wiki_store/", "wiki"),
    ("files/note_results/", "notes"),
    ("files/screenshots/", "notes"),
    ("files/uploads/", "uploads"),
]
_CONTENT_ORDER = ["config", "courses", "wiki", "notes", "uploads"]

# 进程内缓存：键=绝对路径，值=(mtime_ns, size, contents, inferred)。
# 备份文件不可变，mtime_ns+size 即失效信号；不落盘、不做 TTL。
_contents_cache: dict[str, tuple[int, int, list[str], bool]] = {}
_contents_cache_lock = threading.Lock()


def _infer_contents_from_scope(scope: str) -> list[str]:
    if scope == "config":
        return ["config"]
    if scope == "courses":
        return ["courses", "wiki", "notes", "uploads"]
    return list(_CONTENT_ORDER)


def _classify_backup_contents(path: Path, stat: os.stat_result, scope: str) -> tuple[list[str], bool]:
    """从 zip 中央目录只读派生内容类别（成本∝条目数，与体积无关）；
    坏包/空包回退按 scope 推断，绝不抛异常拖垮列表。"""
    key = str(path.resolve())
    with _contents_cache_lock:
        hit = _contents_cache.get(key)
        if hit and hit[0] == stat.st_mtime_ns and hit[1] == stat.st_size:
            return hit[2], hit[3]
    contents: list[str] = []
    inferred = False
    try:
        with zipfile.ZipFile(path) as zf:
            found: set[str] = set()
            for name in zf.namelist():
                norm = name.replace("\\", "/")
                if norm.endswith("/"):
                    continue
                for prefix, cat in _CONTENT_PREFIXES:
                    if norm.startswith(prefix):
                        found.add(cat)
                        break
        contents = [c for c in _CONTENT_ORDER if c in found]
    except Exception:
        contents = []
    if not contents:
        contents = _infer_contents_from_scope(scope)
        inferred = True
    with _contents_cache_lock:
        _contents_cache[key] = (stat.st_mtime_ns, stat.st_size, contents, inferred)
    return contents, inferred


def list_saved_backups() -> list[dict[str, Any]]:
    bdir = _backups_dir()
    items: list[dict[str, Any]] = []
    for f in sorted(set(bdir.glob("knote_backup_*.zip")) | set(bdir.glob("bilinote_backup_*.zip")), key=lambda p: p.stat().st_mtime, reverse=True):
        if not f.is_file():
            continue
        stem = f.stem
        parts = stem.split("_")
        # bilinote_backup_{scope}_{YYYYMMDD}_{HHMMSS}_{job_id}
        scope = parts[2] if len(parts) >= 3 else "all"
        job_id = parts[-1] if len(parts) >= 6 else stem
        if len(parts) >= 7 and parts[-2] == "tc":
            job_id = f"tc_{parts[-1]}"
        stat = f.stat()
        contents, contents_inferred = _classify_backup_contents(f, stat, scope)
        items.append(
            {
                "filename": f.name,
                "job_id": job_id,
                "scope": scope,
                "size_bytes": stat.st_size,
                "created_at": datetime.fromtimestamp(stat.st_mtime).strftime("%Y-%m-%d %H:%M:%S"),
                "download_url": f"/api/admin/backup/download/{job_id}",
                "contents": contents,
                "contents_inferred": contents_inferred,
            }
        )
    # 顺手剔除已不存在文件的缓存项（删除/外部清理后防泄漏）
    with _contents_cache_lock:
        for key in [k for k in _contents_cache if not Path(k).is_file()]:
            _contents_cache.pop(key, None)
    return items


def delete_saved_backup(filename: str) -> dict[str, Any]:
    """删除指定的历史系统备份 ZIP（仅限 backups 目录内的纯文件名，防路径穿越）。

    只允许删除 `bilinote_backup_*.zip`（与 list_saved_backups 同口径），
    不波及知识库导出包（bilinote_kb_*）与 _incoming 临时文件。
    """
    name = (filename or "").strip()
    if not name or "/" in name or "\\" in name or name != Path(name).name:
        raise ValueError("非法的备份文件名")
    if not (name.startswith("knote_backup_") or name.startswith("bilinote_backup_")) or not name.endswith(".zip"):
        raise ValueError("仅支持删除系统备份文件（knote_backup_*.zip / 旧名 bilinote_backup_*.zip）")
    bdir = _backups_dir().resolve()
    target = (bdir / name).resolve()
    if target.parent != bdir:
        raise ValueError("非法的备份文件名")
    if not target.is_file():
        raise FileNotFoundError(name)
    size = target.stat().st_size
    target.unlink()
    with _contents_cache_lock:
        _contents_cache.pop(str(target), None)
    logger.info(f"[backup] 已删除系统备份: {name} ({size} bytes)")
    return {"filename": name, "size_bytes": size}


def find_download_file(job_id: str, prefix: str) -> Optional[Path]:
    job = task_center.get_job(job_id)
    if job:
        fp = (job.get("extra") or {}).get("file_path")
        if fp:
            p = Path(fp)
            if p.exists() and p.is_file():
                return p
    bdir = _backups_dir()
    safe_id = Path(job_id).name
    for f in bdir.glob(f"{prefix}*{safe_id}*.zip"):
        if f.is_file():
            return f
    # 兼容旧前缀包（knote_ -> bilinote_）
    if prefix.startswith("knote_"):
        legacy = "bilinote_" + prefix[len("knote_"):]
        for f in bdir.glob(f"{legacy}*{safe_id}*.zip"):
            if f.is_file():
                return f
    return None
