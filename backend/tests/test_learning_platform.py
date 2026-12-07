"""Phase 4A 智能学习平台能力测试：鉴权隔离 / 教学模式 / FSRS / 随堂测验与错题本 / 跨模态搜索。"""
import importlib
import json
from datetime import datetime, timedelta
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.services.learning import fsrs
from app.services.learning.teaching_modes import compose_system_prompt


class _FakeGateway:
    def __init__(self, payload):
        self.payload = payload

    def json(self, *_args, **_kwargs):
        return self.payload


@pytest.fixture()
def learning_env(tmp_path, monkeypatch):
    db_file = tmp_path / "learning_test.db"
    db_url = f"sqlite:///{db_file}"
    monkeypatch.setenv("DATABASE_URL", db_url)

    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker
    from app.db import engine as db_engine
    from app.db import init_db as db_init
    from app.routers import auth_comments, learning, note as note_router, wiki_ext

    test_engine = create_engine(db_url, connect_args={"check_same_thread": False})
    monkeypatch.setattr(db_engine, "engine", test_engine)
    monkeypatch.setattr(
        db_engine,
        "SessionLocal",
        sessionmaker(autocommit=False, autoflush=False, bind=test_engine),
    )

    importlib.reload(auth_comments)
    db_init.init_db()
    auth_comments.init_auth_and_comments_db()

    # 隔离笔记目录与 Wiki 目录
    note_dir = tmp_path / "note_results"
    note_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(note_router, "NOTE_OUTPUT_DIR", str(note_dir))

    wiki_base = tmp_path / "wiki_base"
    wiki_base.mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(wiki_ext, "_store_base", lambda: wiki_base)

    app = FastAPI()
    app.include_router(auth_comments.router)
    app.include_router(learning.router)

    client = TestClient(app)
    return SimpleNamespace(
        client=client,
        note_dir=note_dir,
        wiki_base=wiki_base,
        wiki_ext=wiki_ext,
    )


def _register_headers(client: TestClient, email: str, name: str = "学员") -> dict[str, str]:
    res = client.post(
        "/api/auth/register",
        json={"email": email, "password": "password123", "name": name},
    )
    assert res.status_code == 200, res.text
    token = res.json()["token"]
    return {"Authorization": f"Bearer {token}"}


def test_learning_endpoints_require_auth(learning_env):
    c = learning_env.client
    assert c.get("/api/learning/search?q=tcp").status_code == 401
    assert c.post("/api/learning/quiz/generate", json={"course": "kcsm"}).status_code == 401
    assert c.get("/api/learning/wrongbook").status_code == 401
    assert c.get("/api/learning/flashcards").status_code == 401


def test_teaching_mode_prompt_composition():
    assert compose_system_prompt("direct", "") == ""
    assert compose_system_prompt("direct", "自定义指令") == "自定义指令"
    socratic = compose_system_prompt("socratic", "请简短回答")
    assert "苏格拉底" in socratic
    assert "请简短回答" in socratic
    assert "费曼" in compose_system_prompt("feynman")
    assert "考点" in compose_system_prompt("exam")


def test_fsrs_schedule_monotonic_and_preview():
    now = datetime(2026, 12, 7, 10, 0, 0)
    previews = fsrs.preview_intervals(
        {"state": 0, "stability": 0.0, "difficulty": 0.0, "reps": 0, "lapses": 0},
        now,
    )
    assert set(previews.keys()) == {1, 2, 3, 4}
    assert all(isinstance(v, str) and len(v) > 0 for v in previews.values())

    r_again = fsrs.schedule_card(
        state=0, stability=0.0, difficulty=0.0, reps=0, lapses=0,
        last_review_at=None, now=now, rating=1,
    )
    r_hard = fsrs.schedule_card(
        state=0, stability=0.0, difficulty=0.0, reps=0, lapses=0,
        last_review_at=None, now=now, rating=2,
    )
    r_good = fsrs.schedule_card(
        state=0, stability=0.0, difficulty=0.0, reps=0, lapses=0,
        last_review_at=None, now=now, rating=3,
    )
    r_easy = fsrs.schedule_card(
        state=0, stability=0.0, difficulty=0.0, reps=0, lapses=0,
        last_review_at=None, now=now, rating=4,
    )
    assert r_again.due_at < r_hard.due_at < r_good.due_at < r_easy.due_at
    assert r_good.state == fsrs.STATE_REVIEW
    assert r_good.reps == 1

    # Review 状态再次按 Again 应触发 lapses += 1 并进入 Relearning
    later = now + timedelta(days=int(r_good.scheduled_days))
    lapsed = fsrs.schedule_card(
        state=r_good.state,
        stability=r_good.stability,
        difficulty=r_good.difficulty,
        reps=r_good.reps,
        lapses=r_good.lapses,
        last_review_at=r_good.last_review_at,
        now=later,
        rating=1,
    )
    assert lapsed.state == fsrs.STATE_RELEARNING
    assert lapsed.lapses == 1


def test_quiz_wrongbook_and_user_isolation(learning_env, monkeypatch):
    c = learning_env.client
    h_a = _register_headers(c, "stu_a@knote.local", "学员A")
    h_b = _register_headers(c, "stu_b@knote.local", "学员B")

    from app.services.learning import quiz_service

    fake_questions = {
        "questions": [
            {
                "id": "q1",
                "type": "single",
                "stem": "TCP 建立连接需要几次握手？",
                "options": ["A. 2 次", "B. 3 次", "C. 4 次", "D. 1 次"],
                "answer": "B",
                "explanation": "TCP 采用三次握手建立可靠连接。",
                "concept": "TCP 握手",
            },
            {
                "id": "q2",
                "type": "judge",
                "stem": "UDP 是无连接的传输层协议。",
                "options": ["A. 正确", "B. 错误"],
                "answer": "A",
                "explanation": "UDP 发送前无需建立连接。",
                "concept": "UDP 特性",
            },
        ]
    }
    monkeypatch.setattr(
        quiz_service,
        "_gateway",
        lambda *_args, **_kwargs: (_FakeGateway(fake_questions), "mock-model"),
    )

    gen_res = c.post(
        "/api/learning/quiz/generate",
        json={
            "task_id": "task-net-1",
            "course": "kcsm",
            "chapter_title": "传输层协议",
            "note_context": "TCP 三次握手与 UDP 无连接特性。",
            "count": 2,
            "difficulty": "medium",
        },
        headers=h_a,
    )
    assert gen_res.status_code == 200, gen_res.text
    gen_data = gen_res.json()
    sid = gen_data["session_id"]
    assert len(gen_data["questions"]) == 2
    assert "answer" not in gen_data["questions"][0]

    # 学员 B 不能提交学员 A 的测验
    assert (
        c.post(
            f"/api/learning/quiz/{sid}/submit",
            json={"answers": {"q1": "B", "q2": "A"}},
            headers=h_b,
        ).status_code
        == 404
    )

    # 学员 A 提交：q1 答错，q2 答对
    sub_res = c.post(
        f"/api/learning/quiz/{sid}/submit",
        json={"answers": {"q1": "A", "q2": "A"}},
        headers=h_a,
    )
    assert sub_res.status_code == 200, sub_res.text
    sub_data = sub_res.json()
    assert sub_data["score"] == 50
    assert sub_data["correct_count"] == 1
    assert sub_data["total_count"] == 2

    # 错题本里仅有 1 条（q1），且学员 B 看不到
    wb_a = c.get("/api/learning/wrongbook", headers=h_a).json()["items"]
    assert len(wb_a) == 1
    assert wb_a[0]["wrong_count"] == 1
    assert c.get("/api/learning/wrongbook", headers=h_b).json()["items"] == []

    wrong_id = wb_a[0]["id"]
    # 再错一次同一个题干，wrong_count 递增为 2
    gen2 = c.post(
        "/api/learning/quiz/generate",
        json={
            "task_id": "task-net-1",
            "course": "kcsm",
            "note_context": "TCP 三次握手。",
            "count": 2,
        },
        headers=h_a,
    ).json()
    c.post(
        f"/api/learning/quiz/{gen2['session_id']}/submit",
        json={"answers": {"q1": "C", "q2": "A"}},
        headers=h_a,
    )
    wb_a2 = c.get("/api/learning/wrongbook", headers=h_a).json()["items"]
    assert wb_a2[0]["wrong_count"] == 2

    # 一键转记忆卡片
    conv = c.post(f"/api/learning/wrongbook/{wrong_id}/to-flashcard", headers=h_a)
    assert conv.status_code == 200, conv.text
    cards_a = c.get("/api/learning/flashcards", headers=h_a).json()
    assert cards_a["total_count"] == 1

    # 标记已掌握后默认列表过滤掉
    m_res = c.patch(
        f"/api/learning/wrongbook/{wrong_id}",
        json={"mastered": True},
        headers=h_a,
    )
    assert m_res.status_code == 200
    assert m_res.json()["mastered"] is True
    assert c.get("/api/learning/wrongbook", headers=h_a).json()["items"] == []
    assert len(c.get("/api/learning/wrongbook?include_mastered=true", headers=h_a).json()["items"]) == 1


def test_flashcards_lifecycle_and_ai_generate(learning_env, monkeypatch):
    c = learning_env.client
    h_a = _register_headers(c, "fc_a@knote.local")
    h_b = _register_headers(c, "fc_b@knote.local")

    from app.services.learning import flashcard_service

    monkeypatch.setattr(
        flashcard_service,
        "_gateway",
        lambda *_args, **_kwargs: (
            _FakeGateway(
                {
                    "cards": [
                        {"front": "什么是 B+ 树？", "back": "多路平衡查找树，数据仅存叶子节点", "tags": ["索引"]},
                    ]
                }
            ),
            "mock-model",
        ),
    )

    gen = c.post(
        "/api/learning/flashcards/generate",
        json={"task_id": "t-db", "course": "kcsm", "note_context": "B+树索引结构", "count": 3},
        headers=h_a,
    )
    assert gen.status_code == 200, gen.text
    assert gen.json()["created_count"] == 1

    manual = c.post(
        "/api/learning/flashcards",
        json={"front": "WAL 全称是什么？", "back": "Write-Ahead Logging", "course": "kcsm"},
        headers=h_a,
    )
    assert manual.status_code == 200, manual.text
    card_id = manual.json()["id"]

    # 学员 B 不能复习或删除学员 A 的卡片
    assert c.post(f"/api/learning/flashcards/{card_id}/review", json={"rating": 3}, headers=h_b).status_code == 404
    assert c.delete(f"/api/learning/flashcards/{card_id}", headers=h_b).status_code == 404

    # 学员 A 复习按 Good(3) 后 reps=1 且不再是 due
    rev = c.post(f"/api/learning/flashcards/{card_id}/review", json={"rating": 3}, headers=h_a)
    assert rev.status_code == 200, rev.text
    assert rev.json()["reps"] == 1
    assert rev.json()["is_due"] is False

    due_list = c.get("/api/learning/flashcards?due_only=true", headers=h_a).json()
    assert due_list["total_count"] == 2
    assert due_list["due_count"] == 1

    assert c.delete(f"/api/learning/flashcards/{card_id}", headers=h_a).status_code == 200


def test_cross_modal_search_recalls_all_modalities(learning_env):
    c = learning_env.client
    h_a = _register_headers(c, "search_a@knote.local")

    # 1) Wiki 词条
    paths = learning_env.wiki_ext._wiki_paths("kcsm")
    wiki_page = paths.wiki_dir / "concepts" / "MVCC.md"
    wiki_page.parent.mkdir(parents=True, exist_ok=True)
    wiki_page.write_text(
        "---\ntype: concept\ntitle: MVCC 多版本并发控制\n---\n\nMVCC 通过快照读避免读写冲突。\n",
        encoding="utf-8",
    )

    # 2) 章节笔记 + 视频逐字稿
    note_payload = {
        "audio_meta": {"title": "事务隔离与 MVCC"},
        "markdown": "## 隔离级别\n\nMVCC 在可重复读下通过 ReadView 实现一致性。",
        "transcript": {
            "segments": [
                {"start": 125.0, "end": 132.0, "text": "这里我们重点讲解 MVCC 快照读的底层链表。"}
            ]
        },
    }
    (learning_env.note_dir / "task-mvcc-1.json").write_text(
        json.dumps(note_payload, ensure_ascii=False),
        encoding="utf-8",
    )

    # 3) 记忆卡片
    c.post(
        "/api/learning/flashcards",
        json={"front": "MVCC 的核心思想", "back": "保存数据多个版本实现无锁快照读", "course": "kcsm"},
        headers=h_a,
    )

    res = c.get("/api/learning/search?q=MVCC&course=kcsm", headers=h_a)
    assert res.status_code == 200, res.text
    items = res.json()["items"]
    types = {it["type"] for it in items}
    assert {"wiki", "note", "transcript", "flashcard"}.issubset(types)
    tr_item = next(it for it in items if it["type"] == "transcript")
    assert tr_item["meta"]["task_id"] == "task-mvcc-1"
    assert tr_item["meta"]["timestamp_sec"] == 125.0
