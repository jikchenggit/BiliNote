"""中断恢复策略回归测试（进程崩溃 / Ctrl-C / 服务重启按钮）。

覆盖三件事：
1. 视频任务：断点元数据落盘 → 重启后自动重新入队；PAUSED 保持暂停；终态清理元数据；
2. 视频任务：没有元数据的「幽灵状态」要收敛成 FAILED，不能永远显示进行中；
3. 课件 Wiki：持久化队列重启后自动续跑，paused 保持暂停，原始文件缺失的记录被丢弃。
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

from app.enmus.task_status_enums import TaskStatus
from app.routers import backup as backup_router
from app.routers import note as note_router
from app.routers import wiki_ext

_META = {
    "video_url": "https://www.bilibili.com/video/BV1xx411c7mD",
    "platform": "bilibili",
    "model_name": "gpt-4o-mini",
    "provider_id": "prov-1",
    "quality": "medium",
}


@pytest.fixture()
def note_dir(tmp_path, monkeypatch):
    monkeypatch.setattr(note_router, "NOTE_OUTPUT_DIR", str(tmp_path))
    note_router._active_video_tasks.clear()
    yield tmp_path
    note_router._active_video_tasks.clear()


def _write_status(directory: Path, task_id: str, status: str, message: str = "") -> None:
    payload: dict = {"status": status}
    if message:
        payload["message"] = message
    (directory / f"{task_id}.status.json").write_text(json.dumps(payload), encoding="utf-8")


def _read_status(directory: Path, task_id: str) -> dict:
    return json.loads((directory / f"{task_id}.status.json").read_text(encoding="utf-8"))


def test_recover_requeues_interrupted_video_task(note_dir, monkeypatch):
    """崩溃前停在 DOWNLOADING 的任务，重启后要自动重新排队。"""
    submitted: list[str] = []
    monkeypatch.setattr(
        note_router,
        "_submit_video_task_from_meta",
        lambda tid, meta: submitted.append(tid) or True,
    )
    note_router._save_video_task_meta("t1", dict(_META))
    _write_status(note_dir, "t1", TaskStatus.DOWNLOADING.value)

    assert note_router.recover_unfinished_video_tasks() == 1
    assert submitted == ["t1"]
    assert _read_status(note_dir, "t1")["status"] == TaskStatus.PENDING.value


def test_recover_drops_meta_of_finished_task(note_dir):
    note_router._save_video_task_meta("t2", dict(_META))
    _write_status(note_dir, "t2", TaskStatus.SUCCESS.value)

    assert note_router.recover_unfinished_video_tasks() == 0
    assert not (note_dir / "t2.meta.json").exists()
    assert _read_status(note_dir, "t2")["status"] == TaskStatus.SUCCESS.value


def test_recover_keeps_paused_task(note_dir, monkeypatch):
    """暂停态是用户显式意图，重启后不能偷偷续跑。"""
    submitted: list[str] = []
    monkeypatch.setattr(
        note_router,
        "_submit_video_task_from_meta",
        lambda tid, meta: submitted.append(tid) or True,
    )
    note_router._save_video_task_meta("t3", dict(_META))
    _write_status(note_dir, "t3", TaskStatus.PAUSED.value)

    assert note_router.recover_unfinished_video_tasks() == 0
    assert submitted == []
    assert note_router.task_control.is_paused("t3")
    note_router.task_control.clear_task("t3")


def test_recover_marks_orphan_status_failed(note_dir):
    """没有断点元数据的非终态任务收敛成 FAILED，避免任务中心出现僵尸行。"""
    _write_status(note_dir, "t4", TaskStatus.TRANSCRIBING.value)

    note_router.recover_unfinished_video_tasks()

    payload = _read_status(note_dir, "t4")
    assert payload["status"] == TaskStatus.FAILED.value
    assert "断点" in payload["message"]


def test_recover_marks_incomplete_meta_failed(note_dir):
    """断点字段不完整的任务不能无限重试，直接收敛为失败。"""
    note_router._save_video_task_meta("t7", {"platform": "bilibili"})
    _write_status(note_dir, "t7", TaskStatus.PENDING.value)

    assert note_router.recover_unfinished_video_tasks() == 0
    assert not (note_dir / "t7.meta.json").exists()
    assert _read_status(note_dir, "t7")["status"] == TaskStatus.FAILED.value


def test_recover_converges_missing_local_source(note_dir, monkeypatch, tmp_path):
    """本地源文件已删除/替换的任务注定失败：收敛为 FAILED，不再每次启动重跑。"""
    submitted: list[str] = []
    monkeypatch.setattr(
        note_router,
        "_submit_video_task_from_meta",
        lambda tid, meta: submitted.append(tid) or True,
    )
    meta = dict(_META, platform="local", video_url=str(tmp_path / "gone.mp4"))
    note_router._save_video_task_meta("t11", meta)
    _write_status(note_dir, "t11", TaskStatus.DOWNLOADING.value)

    assert note_router.recover_unfinished_video_tasks() == 0
    assert submitted == []
    assert not (note_dir / "t11.meta.json").exists()
    payload = _read_status(note_dir, "t11")
    assert payload["status"] == TaskStatus.FAILED.value
    assert "源文件已不存在" in payload["message"]


def test_recover_requeues_existing_local_source(note_dir, monkeypatch, tmp_path):
    """源文件还在的本地任务不受前置校验影响，正常续跑。"""
    src = tmp_path / "ok.mp4"
    src.write_bytes(b"video")
    submitted: list[str] = []
    monkeypatch.setattr(
        note_router,
        "_submit_video_task_from_meta",
        lambda tid, meta: submitted.append(tid) or True,
    )
    note_router._save_video_task_meta("t12", dict(_META, platform="local", video_url=str(src)))
    _write_status(note_dir, "t12", TaskStatus.DOWNLOADING.value)

    assert note_router.recover_unfinished_video_tasks() == 1
    assert submitted == ["t12"]


def test_resume_with_meta_requeues(note_dir, monkeypatch):
    submitted: list[str] = []
    monkeypatch.setattr(
        note_router,
        "_submit_video_task_from_meta",
        lambda tid, meta: submitted.append(tid) or True,
    )
    note_router._save_video_task_meta("t10", dict(_META))
    _write_status(note_dir, "t10", TaskStatus.PAUSED.value)

    body = json.loads(note_router.resume_task("t10").body.decode("utf-8"))

    assert body["code"] == 0
    assert submitted == ["t10"]
    assert _read_status(note_dir, "t10")["status"] == TaskStatus.PENDING.value
    note_router.task_control.clear_task("t10")


def test_resume_without_meta_marks_failed(note_dir):
    """重启后残留的 PAUSED 但没有断点：点「恢复」应明确失败，而不是永远排队。"""
    _write_status(note_dir, "t8", TaskStatus.PAUSED.value)

    resp = note_router.resume_task("t8")
    body = json.loads(resp.body.decode("utf-8"))

    assert body["code"] != 0
    assert _read_status(note_dir, "t8")["status"] == TaskStatus.FAILED.value
    note_router.task_control.clear_task("t8")


def test_shutdown_saves_breakpoints(note_dir):
    note_router._save_video_task_meta("t5", dict(_META))
    _write_status(note_dir, "t5", TaskStatus.TRANSCRIBING.value)
    note_router._save_video_task_meta("t6", dict(_META))
    _write_status(note_dir, "t6", TaskStatus.SUCCESS.value)

    assert note_router.mark_interrupted_video_tasks_on_shutdown() == 1
    assert _read_status(note_dir, "t5")["status"] == TaskStatus.PENDING.value
    assert not (note_dir / "t6.meta.json").exists()


@pytest.fixture()
def wiki_queue(tmp_path, monkeypatch):
    queue_path = tmp_path / "_ingest_queue.json"
    monkeypatch.setattr(wiki_ext, "_wiki_queue_path", lambda: queue_path)
    monkeypatch.setattr(wiki_ext, "_ingest_jobs", [])
    wiki_ext._paused_wiki_jobs.clear()
    wiki_ext._active_wiki_jobs.clear()
    yield queue_path
    wiki_ext._paused_wiki_jobs.clear()
    wiki_ext._active_wiki_jobs.clear()


def test_wiki_recovery_requeues_queued_and_keeps_paused(wiki_queue, tmp_path, monkeypatch):
    raw = tmp_path / "course.pdf"
    raw.write_bytes(b"%PDF-1.4")
    items = [
        {"id": "w1", "filename": "a.pdf", "raw_path": str(raw), "course": "kcsm", "stage": "queued"},
        {"id": "w2", "filename": "b.pdf", "raw_path": str(raw), "course": "kcsm", "stage": "paused"},
        {"id": "w3", "filename": "c.pdf", "raw_path": str(tmp_path / "gone.pdf"), "course": "kcsm", "stage": "queued"},
    ]
    wiki_queue.write_text(json.dumps(items), encoding="utf-8")

    submitted: list[str] = []
    monkeypatch.setattr(
        wiki_ext,
        "_submit_wiki_job_from_record",
        lambda rec: submitted.append(rec["id"]) or True,
    )

    assert wiki_ext.recover_unfinished_wiki_jobs() == 1
    assert submitted == ["w1"]
    assert wiki_ext._paused_wiki_jobs == {"w2"}

    saved = json.loads(wiki_queue.read_text(encoding="utf-8"))
    assert {x["id"] for x in saved} == {"w1", "w2"}
    assert any(j["id"] == "w2" and j["stage"] == "paused" for j in wiki_ext._ingest_jobs)


def test_wiki_shutdown_resets_running_jobs_to_queued(wiki_queue, tmp_path):
    raw = tmp_path / "course.pdf"
    raw.write_bytes(b"%PDF-1.4")
    items = [
        {"id": "w1", "filename": "a.pdf", "raw_path": str(raw), "course": "kcsm", "stage": "compiling"},
        {"id": "w2", "filename": "b.pdf", "raw_path": str(raw), "course": "kcsm", "stage": "done"},
    ]
    wiki_queue.write_text(json.dumps(items), encoding="utf-8")

    assert wiki_ext.mark_interrupted_wiki_jobs_on_shutdown() == 1
    saved = json.loads(wiki_queue.read_text(encoding="utf-8"))
    assert [(x["id"], x["stage"]) for x in saved] == [("w1", "queued")]


def test_restart_argv_wraps_python_script(monkeypatch):
    monkeypatch.setattr(sys, "argv", ["main.py"])
    assert backup_router._restart_argv() == [sys.executable, "main.py"]


def test_restart_argv_rejects_unknown_command(monkeypatch):
    monkeypatch.setattr(sys, "argv", ["totally-unknown-cmd-xyz"])
    monkeypatch.setattr(backup_router.shutil, "which", lambda _name: None)
    assert backup_router._restart_argv() is None


def test_restart_endpoint_saves_breakpoints(note_dir, monkeypatch):
    """重启接口要先落盘断点再退出进程，并把旧进程的 boot_id 回给前端。"""
    scheduled: list[tuple] = []
    monkeypatch.setattr(backup_router, "_perform_process_restart", lambda *a, **k: scheduled.append(a))
    monkeypatch.setattr(backup_router, "_restart_in_progress", False)
    # 固定托管模式：否则测试结果取决于跑 pytest 的宿主环境（Windows 下 argv 无法还原会走 400 分支）
    monkeypatch.setattr(backup_router, "_detect_restart_mode", lambda: "supervisor")
    # 必须 mock：Linux 服务器上真实执行会扫描 /proc 杀掉生产 vite 并拉起孤儿替身
    monkeypatch.setattr(
        backup_router, "_restart_frontend_dev", lambda: {"status": "not_detected", "message": "test隔离"}
    )
    monkeypatch.setattr(wiki_ext, "mark_interrupted_wiki_jobs_on_shutdown", lambda: 0)

    note_router._save_video_task_meta("t9", dict(_META))
    _write_status(note_dir, "t9", TaskStatus.DOWNLOADING.value)

    resp = backup_router.restart_system(_admin={"role": "admin"})

    assert resp["status"] == "restarting"
    assert resp["boot_id"]
    assert resp["recovered_saved"]["video"] == 1
    assert _read_status(note_dir, "t9")["status"] == TaskStatus.PENDING.value


def test_restart_endpoint_requires_admin():
    """重启服务是管理员能力：路由依赖里必须挂着管理员校验。"""
    found = False
    for route in backup_router.router.routes:
        if getattr(route, "path", "") != "/api/admin/system/restart":
            continue
        dependant = getattr(route, "dependant", None)
        calls: list = []

        def collect(dep):
            calls.append(dep.call)
            for sub in dep.dependencies:
                collect(sub)

        if dependant is not None:
            collect(dependant)
        assert wiki_ext.require_admin_dep in calls
        found = True
    assert found, "未找到 /api/admin/system/restart 路由"


def test_wiki_recovery_keeps_failed_for_retry(wiki_queue, tmp_path, monkeypatch):
    """失败是终态：重启后不自动续跑，但要恢复成可重试的失败任务。"""
    raw = tmp_path / "course.pdf"
    raw.write_bytes(b"%PDF-1.4")
    items = [
        {"id": "w9", "filename": "f.pdf", "raw_path": str(raw), "course": "kcsm", "stage": "failed"},
    ]
    wiki_queue.write_text(json.dumps(items), encoding="utf-8")

    submitted: list[str] = []
    monkeypatch.setattr(
        wiki_ext,
        "_submit_wiki_job_from_record",
        lambda rec: submitted.append(rec["id"]) or True,
    )

    assert wiki_ext.recover_unfinished_wiki_jobs() == 0
    assert submitted == []
    job = next(j for j in wiki_ext._ingest_jobs if j["id"] == "w9")
    assert job["stage"] == "failed"
    assert "重试" in job["message"]
    saved = json.loads(wiki_queue.read_text(encoding="utf-8"))
    assert [x["id"] for x in saved] == ["w9"]


def test_wiki_shutdown_keeps_failed_record(wiki_queue, tmp_path):
    raw = tmp_path / "course.pdf"
    raw.write_bytes(b"%PDF-1.4")
    items = [
        {"id": "w1", "filename": "a.pdf", "raw_path": str(raw), "course": "kcsm", "stage": "failed"},
        {"id": "w2", "filename": "b.pdf", "raw_path": str(raw), "course": "kcsm", "stage": "cancelled"},
    ]
    wiki_queue.write_text(json.dumps(items), encoding="utf-8")

    assert wiki_ext.mark_interrupted_wiki_jobs_on_shutdown() == 1
    saved = json.loads(wiki_queue.read_text(encoding="utf-8"))
    assert [(x["id"], x["stage"]) for x in saved] == [("w1", "failed")]


def test_wiki_worker_failure_keeps_queue_record(wiki_queue, tmp_path, monkeypatch):
    """摄入抛错时队列记录必须保留（stage=failed），否则「重试」无参数可用。"""
    monkeypatch.setattr(
        wiki_ext._storage_mgr,
        "get_raw_config",
        lambda: {"wiki_store_dir": str(tmp_path / "ws")},
    )
    raw = tmp_path / "bad.pdf"
    raw.write_bytes(b"%PDF-1.4")
    wiki_ext._persist_wiki_queue_item(
        {"id": "wf", "filename": "bad.pdf", "raw_path": str(raw), "course": "kcsm", "stage": "queued"}
    )
    wiki_ext._ingest_jobs.insert(
        0,
        {
            "id": "wf",
            "course": "kcsm",
            "filename": "bad.pdf",
            "stage": "queued",
            "progress": 10,
            "message": "",
            "touched_pages": [],
            "error": "",
            "created_at": "",
            "updated_at": "",
        },
    )

    def boom(_path, progress=None, on_poll=None):
        raise RuntimeError("parse boom")

    monkeypatch.setattr(wiki_ext, "parse_courseware", boom)

    with pytest.raises(RuntimeError):
        wiki_ext.bg_ingest_doc(
            "bad.pdf", "", None, None, "", "kcsm", "wf", ("courseware",), False, raw_path=raw
        )

    job = wiki_ext._ingest_jobs[0]
    assert job["stage"] == "failed"
    assert "parse boom" in job["error"]
    saved = json.loads(wiki_queue.read_text(encoding="utf-8"))
    assert [(x["id"], x["stage"]) for x in saved] == [("wf", "failed")]
    # 真因必须随队列落盘，重启恢复后任务中心才看得到失败原因
    assert "parse boom" in saved[0].get("error", "")
    assert "wf" not in wiki_ext._active_wiki_jobs


def test_wiki_recovery_restores_failed_error(wiki_queue, tmp_path, monkeypatch):
    """重启恢复失败任务时必须回填落盘的真因，不能重建出 error 空串。"""
    raw = tmp_path / "course.pdf"
    raw.write_bytes(b"%PDF-1.4")
    items = [
        {"id": "we", "filename": "e.pdf", "raw_path": str(raw), "course": "kcsm",
         "stage": "failed", "error": "调用大模型失败：429 用量上限"},
    ]
    wiki_queue.write_text(json.dumps(items), encoding="utf-8")
    monkeypatch.setattr(wiki_ext, "_submit_wiki_job_from_record", lambda rec: True)

    assert wiki_ext.recover_unfinished_wiki_jobs() == 0
    job = next(j for j in wiki_ext._ingest_jobs if j["id"] == "we")
    assert job["error"] == "调用大模型失败：429 用量上限"
    assert "429" in job["message"]


def test_wiki_pause_releases_concurrency_slot(wiki_queue, tmp_path, monkeypatch):
    """暂停任务在检查点让出并发名额：其它任务立即能跑，恢复后从断点续跑。

    旧实现暂停阻塞等待占着 2 并发线程池槽位，两个暂停任务就把池堵死，
    恢复/排队任务永远拿不到线程（「继续后迟迟不开始」）。
    """
    import threading
    import time
    import types

    raw = tmp_path / "course.pdf"
    raw.write_bytes(b"%PDF-1.4")
    monkeypatch.setattr(
        wiki_ext._storage_mgr,
        "get_raw_config",
        lambda: {"wiki_store_dir": str(tmp_path / "ws")},
    )
    monkeypatch.setattr(wiki_ext, "parse_courseware", lambda path, progress=None, on_poll=None: "text")
    monkeypatch.setattr(wiki_ext, "_gateway", lambda *a, **k: (None, "stub-model"))
    monkeypatch.setattr(wiki_ext, "load_schema", lambda store, course: "")
    stub_result = types.SimpleNamespace(created=[], updated=[], skipped=False, reason="")
    monkeypatch.setattr(wiki_ext.wiki_ingest, "ingest_source", lambda *a, **k: stub_result)
    monkeypatch.setattr(wiki_ext.wiki_ingest, "finalize_ingest", lambda *a, **k: None)

    ja = wiki_ext._create_job("kcsm", "a.pdf")
    jb = wiki_ext._create_job("kcsm", "b.pdf")
    with wiki_ext._wiki_pause_cond:
        wiki_ext._paused_wiki_jobs.add(ja)
    ta = threading.Thread(
        target=wiki_ext.bg_ingest_doc,
        kwargs={"filename": "a.pdf", "course": "kcsm", "job_id": ja, "raw_path": raw},
        daemon=True,
    )
    ta.start()
    job_a = None
    for _ in range(100):
        job_a = next(j for j in wiki_ext._ingest_jobs if j["id"] == ja)
        if job_a["stage"] == "paused":
            break
        time.sleep(0.05)
    assert job_a["stage"] == "paused", "A 应进入暂停等待"

    # B 在 A 暂停期间必须能跑完：若名额被 A 占着，B 会永远饿死
    tb = threading.Thread(
        target=wiki_ext.bg_ingest_doc,
        kwargs={"filename": "b.pdf", "course": "kcsm", "job_id": jb, "raw_path": raw},
        daemon=True,
    )
    tb.start()
    tb.join(timeout=5)
    assert not tb.is_alive(), "暂停任务占用并发名额，其它任务被饿死"
    assert next(j for j in wiki_ext._ingest_jobs if j["id"] == jb)["stage"] == "done"

    # 恢复 A：从断点续跑并完成
    with wiki_ext._wiki_pause_cond:
        wiki_ext._paused_wiki_jobs.discard(ja)
        wiki_ext._wiki_pause_cond.notify_all()
    ta.join(timeout=5)
    assert not ta.is_alive(), "恢复后 A 应续跑完成"
    assert next(j for j in wiki_ext._ingest_jobs if j["id"] == ja)["stage"] == "done"


def test_wiki_queue_stage_update_can_clear_error(wiki_queue):
    wiki_ext._persist_wiki_queue_item(
        {"id": "wc", "filename": "c.pdf", "course": "kcsm", "stage": "failed", "error": "old boom"}
    )
    wiki_ext._update_wiki_queue_stage("wc", "queued", error="")
    saved = json.loads(wiki_queue.read_text(encoding="utf-8"))
    assert saved[0]["stage"] == "queued"
    assert saved[0]["error"] == ""
    # 不传 error 时保留原值（停机同步等路径不应抹掉真因）
    wiki_ext._update_wiki_queue_stage("wc", "failed")
    saved = json.loads(wiki_queue.read_text(encoding="utf-8"))
    assert saved[0]["error"] == ""
