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
    monkeypatch.setenv("ADMIN_EMAIL", "admin@knote.local")
    monkeypatch.setenv("ADMIN_PASSWORD", "adminpass123")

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


def test_phase4b_analytics_and_admin_rbac(learning_env):
    c = learning_env.client
    # 1) 未登录 401
    assert c.get("/api/learning/analytics/me").status_code == 401
    assert c.get("/api/learning/analytics/admin").status_code == 401
    assert c.get("/api/learning/graph").status_code == 401
    assert c.get("/api/learning/annotations").status_code == 401
    assert c.post("/api/learning/roleplay/start", json={}).status_code == 401

    # 2) 普通学员访问管理员大盘 -> 403
    h_stu = _register_headers(c, "ana_stu@knote.local", "学员甲")
    assert c.get("/api/learning/analytics/admin", headers=h_stu).status_code == 403

    # 创建卡片与批注后校验个人学情
    c.post(
        "/api/learning/flashcards",
        json={"front": "什么是 Raft？", "back": "分布式一致性算法", "course": "kcsm"},
        headers=h_stu,
    )
    c.post(
        "/api/learning/annotations",
        json={"kind": "bookmark", "target_type": "video", "task_id": "t1", "timestamp_sec": 42.0, "note": "重点"},
        headers=h_stu,
    )
    me = c.get("/api/learning/analytics/me", headers=h_stu)
    assert me.status_code == 200, me.text
    me_data = me.json()
    assert me_data["summary"]["flashcard_total"] == 1
    assert me_data["summary"]["annotation_count"] == 1
    assert len(me_data["heatmap"]) == 30

    # 3) 管理员登录访问班组大盘 -> 200
    login_res = c.post(
        "/api/auth/login",
        json={"email": "admin@knote.local", "password": "adminpass123"},
    )
    assert login_res.status_code == 200, login_res.text
    h_admin = {"Authorization": f"Bearer {login_res.json()['token']}"}
    adm = c.get("/api/learning/analytics/admin", headers=h_admin)
    assert adm.status_code == 200, adm.text
    adm_data = adm.json()
    assert adm_data["overview"]["total_flashcards"] >= 1
    assert adm_data["overview"]["total_learners"] >= 2


def test_phase4b_roleplay_flow_and_isolation(learning_env, monkeypatch):
    c = learning_env.client
    h_a = _register_headers(c, "rp_a@knote.local")
    h_b = _register_headers(c, "rp_b@knote.local")

    class _FakeRoleplayGw:
        def chat(self, messages, **_kwargs):
            if len(messages) <= 2:
                return "你好，我是技术面试官。请解释 TCP 为什么需要三次握手？"
            return "回答不错，那如果第三次握手丢失了怎么办？"

        def json(self, *_args, **_kwargs):
            return {
                "overall_score": 88,
                "dimensions": [
                    {"name": "概念准确度", "score": 90, "comment": "原理准确"},
                    {"name": "逻辑与表达", "score": 86, "comment": "条理清晰"},
                ],
                "strengths": ["准确说明双向确认"],
                "improvements": ["可补充半连接队列细节"],
                "summary": "整体表现优秀。",
            }

    from app.services.learning import roleplay_service

    monkeypatch.setattr(
        roleplay_service,
        "_gateway",
        lambda *_args, **_kwargs: (_FakeRoleplayGw(), "mock-rp"),
    )

    sc_res = c.get("/api/learning/roleplay/scenarios", headers=h_a)
    assert sc_res.status_code == 200
    assert len(sc_res.json()["items"]) == 4

    st = c.post(
        "/api/learning/roleplay/start",
        json={"scenario_key": "interviewer", "course": "kcsm", "note_context": "TCP 三次握手"},
        headers=h_a,
    )
    assert st.status_code == 200, st.text
    sid = st.json()["id"]
    assert st.json()["status"] == "active"

    # 学员 B 越权访问返回 404
    assert c.get(f"/api/learning/roleplay/sessions/{sid}", headers=h_b).status_code == 404
    assert c.post(f"/api/learning/roleplay/{sid}/reply", json={"message": "hi"}, headers=h_b).status_code == 404

    rep = c.post(
        f"/api/learning/roleplay/{sid}/reply",
        json={"message": "三次握手确认双方收发能力都正常。"},
        headers=h_a,
    )
    assert rep.status_code == 200, rep.text
    assert len(rep.json()["messages"]) == 3

    ev = c.post(f"/api/learning/roleplay/{sid}/evaluate", json={}, headers=h_a)
    assert ev.status_code == 200, ev.text
    assert ev.json()["status"] == "evaluated"
    assert ev.json()["score"] == 88
    assert ev.json()["evaluation"]["overall_score"] == 88


def test_phase4b_graph_mastery_and_annotations(learning_env):
    c = learning_env.client
    h_a = _register_headers(c, "graph_a@knote.local")
    h_b = _register_headers(c, "graph_b@knote.local")

    # 1) 构造互相双链的 Wiki 词条 A -> B
    paths = learning_env.wiki_ext._wiki_paths("kcsm")
    (paths.wiki_dir / "concepts").mkdir(parents=True, exist_ok=True)
    (paths.wiki_dir / "concepts" / "InnoDB.md").write_text(
        "---\ntype: concept\ntitle: InnoDB\n---\n\nInnoDB 使用 [[BPlusTree]] 作为默认索引。\n",
        encoding="utf-8",
    )
    (paths.wiki_dir / "concepts" / "BPlusTree.md").write_text(
        "---\ntype: concept\ntitle: BPlusTree\n---\n\nBPlusTree 适合范围查询。\n",
        encoding="utf-8",
    )

    # 给 BPlusTree 建卡片并连续复习两次使其稳定度 >= 3.0 且 state == 2
    card_res = c.post(
        "/api/learning/flashcards",
        json={"front": "BPlusTree 优势", "back": "范围查询友好", "course": "kcsm"},
        headers=h_a,
    )
    cid = card_res.json()["id"]
    c.post(f"/api/learning/flashcards/{cid}/review", json={"rating": 4}, headers=h_a)

    # 给 InnoDB 插入一条未掌握错题
    from app.db.engine import get_db
    from app.db.models.learning import WrongQuestion

    db = next(get_db())
    try:
        # 查询当前学员 A 的 id
        me_rows = c.get("/api/learning/flashcards", headers=h_a).json()["items"]
        assert len(me_rows) == 1
        from app.db.models.learning import Flashcard

        fc_row = db.query(Flashcard).filter(Flashcard.id == cid).first()
        uid_a = fc_row.user_id
        db.add(
            WrongQuestion(
                user_id=uid_a,
                course="kcsm",
                question_hash="hash-innodb-1",
                stem="InnoDB 锁机制是什么？",
                correct_answer="A",
                user_answer="B",
                concept="InnoDB",
                mastered=False,
                wrong_count=1,
            )
        )
        db.commit()
    finally:
        db.close()

    g_res = c.get("/api/learning/graph?course=kcsm", headers=h_a)
    assert g_res.status_code == 200, g_res.text
    g_data = g_res.json()
    assert g_data["stats"]["total_nodes"] == 2
    assert g_data["stats"]["total_edges"] == 1
    nodes_by_slug = {n["slug"]: n for n in g_data["nodes"]}
    assert nodes_by_slug["InnoDB"]["mastery"] == "weak"
    assert nodes_by_slug["BPlusTree"]["mastery"] == "mastered"

    # 2) 书签与划词批注生命周期 + 隔离
    ann = c.post(
        "/api/learning/annotations",
        json={
            "kind": "highlight",
            "target_type": "note",
            "task_id": "t-1",
            "course": "kcsm",
            "quote": "B+ 树所有数据都存储在叶子节点",
            "note": "核心考点",
        },
        headers=h_a,
    )
    assert ann.status_code == 200, ann.text
    aid = ann.json()["id"]

    assert len(c.get("/api/learning/annotations?kind=highlight", headers=h_a).json()["items"]) == 1
    assert c.get("/api/learning/annotations", headers=h_b).json()["items"] == []
    assert c.delete(f"/api/learning/annotations/{aid}", headers=h_b).status_code == 404

    conv = c.post(f"/api/learning/annotations/{aid}/to-flashcard", headers=h_a)
    assert conv.status_code == 200, conv.text
    assert c.delete(f"/api/learning/annotations/{aid}", headers=h_a).status_code == 200


def test_phase5_inline_citations(learning_env):
    from app.services.wiki import query as wiki_query

    paths = learning_env.wiki_ext._wiki_paths("kcsm")
    (paths.wiki_dir / "concepts").mkdir(parents=True, exist_ok=True)
    (paths.wiki_dir / "concepts" / "Raft.md").write_text(
        "---\ntype: concept\ntitle: Raft 共识算法\n---\n\nRaft 通过 Leader 选举与日志复制保证一致性。\n",
        encoding="utf-8",
    )
    (paths.wiki_dir / "index.md").write_text(
        "- [[concepts/Raft|Raft 共识算法]] - 分布式一致性协议\n",
        encoding="utf-8",
    )
    (learning_env.note_dir / "task-raft-1.json").write_text(
        json.dumps(
            {
                "audio_meta": {"title": "Raft 精讲"},
                "transcript": {
                    "segments": [
                        {"start": 88.0, "end": 95.0, "text": "Raft 算法通过任期 Term 来检测过期 Leader。"}
                    ]
                },
            },
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )

    class _FakeCiteGw:
        def chat(self, *_args, **_kwargs):
            return "Raft 通过 Leader 选举保证一致性 [1]，并利用任期 Term 检测过期节点 [2]。"

        def json(self, *_args, **_kwargs):
            return {"keywords": ["Raft"], "seeds": ["concepts/Raft"]}

    res = wiki_query.query_wiki(
        paths.store,
        "Raft 如何保证一致性与任期检测？",
        _FakeCiteGw(),
        inline_citations=True,
        task_id="task-raft-1",
        course="kcsm",
    )
    types = {item["type"] for item in res.citations}
    assert "wiki" in types
    assert "video" in types
    vid = next(item for item in res.citations if item["type"] == "video")
    assert vid["timestamp_sec"] == 88.0


def test_phase5_multisource_import_ssrf_rbac_and_extract(learning_env, monkeypatch):
    c = learning_env.client
    h_stu = _register_headers(c, "imp_stu@knote.local")
    login_res = c.post(
        "/api/auth/login",
        json={"email": "admin@knote.local", "password": "adminpass123"},
    )
    h_admin = {"Authorization": f"Bearer {login_res.json()['token']}"}

    # 非管理员禁止导入
    assert (
        c.post(
            "/api/learning/import/url",
            json={"url": "https://example.com/a", "course": "kcsm", "auto_ingest": False},
            headers=h_stu,
        ).status_code
        == 403
    )

    # SSRF 内网地址拦截
    for bad_url in ("http://127.0.0.1:8080/secret", "http://192.168.1.1/admin"):
        r_bad = c.post(
            "/api/learning/import/url",
            json={"url": bad_url, "course": "kcsm", "auto_ingest": False},
            headers=h_admin,
        )
        assert r_bad.status_code == 400

    # Mock 公网微信文章抓取与 DNS 解析
    import socket
    from app.services.learning import import_service

    monkeypatch.setattr(
        socket,
        "getaddrinfo",
        lambda *_args, **_kwargs: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 0))],
    )

    class _FakeResp:
        url = "https://mp.weixin.qq.com/s/test123"
        content = b"ok"
        text = (
            "<html><body>"
            "<h1 id='activity-name'>分布式事务实践</h1>"
            "<div id='js_content'><p>两阶段提交与 TCC 核心对比。</p></div>"
            "</body></html>"
        )

        def raise_for_status(self):
            return None

    monkeypatch.setattr(import_service.httpx, "get", lambda *_args, **_kwargs: _FakeResp())

    ok_res = c.post(
        "/api/learning/import/url",
        json={"url": "https://mp.weixin.qq.com/s/test123", "course": "kcsm", "auto_ingest": False},
        headers=h_admin,
    )
    assert ok_res.status_code == 200, ok_res.text
    assert ok_res.json()["title"] == "分布式事务实践"
    saved_file = learning_env.wiki_ext._wiki_paths("kcsm").raw_dir / ok_res.json()["filename"]
    assert saved_file.exists()
    assert "两阶段提交与 TCC 核心对比" in saved_file.read_text(encoding="utf-8")

    # 非法音频格式拦截
    bad_audio = c.post(
        "/api/learning/import/audio",
        files={"file": ("evil.exe", b"mz", "application/octet-stream")},
        data={"course": "kcsm"},
        headers=h_admin,
    )
    assert bad_audio.status_code == 400


def test_phase5_podcast_lifecycle_and_audio_stream(learning_env, tmp_path, monkeypatch):
    c = learning_env.client
    h_a = _register_headers(c, "pod_a@knote.local")
    h_b = _register_headers(c, "pod_b@knote.local")

    pod_dir = tmp_path / "podcasts"
    monkeypatch.setenv("KNOTE_PODCAST_DIR", str(pod_dir))

    from app.services.learning import podcast_service

    class _FakePodGw:
        def json(self, *_args, **_kwargs):
            return {
                "title": "事务隔离播客",
                "dialogue": [
                    {"speaker": "A", "name": "小宇", "text": "什么是可重复读？"},
                    {"speaker": "B", "name": "林老师", "text": "在同一事务内多次读取结果保持一致。"},
                ],
            }

    monkeypatch.setattr(
        podcast_service,
        "_gateway",
        lambda *_args, **_kwargs: (_FakePodGw(), "mock-pod"),
    )

    # 1) 降级 script_only
    monkeypatch.setattr(podcast_service, "_synthesize_dialogue_mp3", lambda *_args, **_kwargs: (False, 0.0))
    res1 = c.post(
        "/api/learning/podcast/generate",
        json={"course": "kcsm", "scope": "chapter", "style": "casual", "note_context": "可重复读与 MVCC"},
        headers=h_a,
    )
    assert res1.status_code == 200, res1.text
    pid1 = res1.json()["id"]
    detail1 = c.get(f"/api/learning/podcast/{pid1}", headers=h_a).json()
    assert detail1["status"] == "script_only"
    assert len(detail1["script"]) == 2

    # 2) 正常 ready + HTTP 206 音频流 + 用户隔离
    def _fake_synth(_script, out_mp3):
        out_mp3.parent.mkdir(parents=True, exist_ok=True)
        out_mp3.write_bytes(b"ID3" + b"\x00" * 100)
        return True, 12.5

    monkeypatch.setattr(podcast_service, "_synthesize_dialogue_mp3", _fake_synth)
    res2 = c.post(
        "/api/learning/podcast/generate",
        json={"course": "kcsm", "scope": "chapter", "style": "deep", "note_context": "MVCC 原理"},
        headers=h_a,
    )
    pid2 = res2.json()["id"]
    detail2 = c.get(f"/api/learning/podcast/{pid2}", headers=h_a).json()
    assert detail2["status"] == "ready"
    assert detail2["has_audio"] is True

    audio_full = c.get(f"/api/learning/podcast/{pid2}/audio", headers=h_a)
    assert audio_full.status_code == 200
    assert audio_full.headers.get("accept-ranges") == "bytes"

    audio_range = c.get(
        f"/api/learning/podcast/{pid2}/audio",
        headers={**h_a, "Range": "bytes=0-9"},
    )
    assert audio_range.status_code == 206
    assert len(audio_range.content) == 10

    # 学员 B 不可访问/删除学员 A 的播客
    assert c.get(f"/api/learning/podcast/{pid2}", headers=h_b).status_code == 404
    assert c.delete(f"/api/learning/podcast/{pid2}", headers=h_b).status_code == 404
    assert c.delete(f"/api/learning/podcast/{pid2}", headers=h_a).status_code == 200


def test_presence_heartbeat_and_admin_online_list(learning_env):
    from app.services.learning import presence_service

    presence_service.reset_presence()
    c = learning_env.client
    assert c.post("/api/learning/presence/heartbeat", json={}).status_code == 401
    assert c.get("/api/learning/presence/online").status_code == 401

    h_stu = _register_headers(c, "onl_stu@knote.local", "在线学员")
    assert c.get("/api/learning/presence/online", headers=h_stu).status_code == 403

    hb = c.post(
        "/api/learning/presence/heartbeat",
        json={"course": "KCSM", "chapter": "第1章", "activity": "studying"},
        headers=h_stu,
    )
    assert hb.status_code == 200, hb.text

    login_res = c.post(
        "/api/auth/login",
        json={"email": "admin@knote.local", "password": "adminpass123"},
    )
    h_admin = {"Authorization": f"Bearer {login_res.json()['token']}"}

    res = c.get("/api/learning/presence/online", headers=h_admin)
    assert res.status_code == 200, res.text
    data = res.json()
    assert data["online_count"] == 1
    stu_row = next(it for it in data["items"] if it["email"] == "onl_stu@knote.local")
    assert stu_row["online"] is True
    assert stu_row["course"] == "KCSM"
    assert stu_row["chapter"] == "第1章"

    # 退出登录后立即离线
    assert c.post("/api/learning/presence/offline", headers=h_stu).status_code == 200
    data2 = c.get("/api/learning/presence/online", headers=h_admin).json()
    assert data2["online_count"] == 0
