"""
Knote 鉴权与学员评论模块：
1. 管理者 (admin) 与学员 (student) 分权鉴权（邮箱 + 密码，PBKDF2-SHA256 + HMAC-SHA256 Token）
2. 管理员批量辅助注册学员（支持邮箱列表一键批量生成初始密码）
3. 学员评论（带视频时间戳与分类标签）+ 管理员一键 AI 总结课程与系统问题报告
"""
import base64
import contextlib
import hashlib
import hmac
import json
import os
import secrets
import sqlite3
import base64
from datetime import datetime, timedelta
from pathlib import Path
from typing import Optional, List

from fastapi import APIRouter, HTTPException, Header, Query, Depends
from pydantic import BaseModel, Field

from app.routers.wiki_ext import resolve_llm
from app.utils.logger import get_logger

logger = get_logger(__name__)

router = APIRouter(prefix="/api", tags=["Auth-And-Comments"])

TOKEN_EXPIRE_HOURS = int(os.getenv("TOKEN_EXPIRE_HOURS", "168"))  # 默认 7 天


from app.brand import default_database_url


def _db_path() -> Path:
    db_url = os.getenv("DATABASE_URL") or default_database_url()
    raw = db_url.replace("sqlite:///", "")
    p = Path(raw)
    p.parent.mkdir(parents=True, exist_ok=True)
    return p


def _load_or_create_auth_secret() -> str:
    """优先取环境变量 AUTH_SECRET；否则生成随机密钥并持久化到数据库旁（0600）。

    不再内置硬编码默认密钥——任何拿到源码的人都能用它伪造管理员 token。
    密钥落盘保证重启后已签发的 token 仍有效；换密钥 = 全员重新登录。
    """
    env_secret = os.getenv("AUTH_SECRET", "").strip()
    if env_secret:
        return env_secret
    key_path = _db_path().parent / "auth_secret.key"
    try:
        fd = os.open(str(key_path), os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    except FileExistsError:
        existing = key_path.read_text(encoding="utf-8").strip()
        if existing:
            return existing
        # 上次写入中途崩溃留下空文件：重新生成
        fd = os.open(str(key_path), os.O_WRONLY | os.O_TRUNC, 0o600)
    secret = secrets.token_hex(32)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(secret)
    return secret


AUTH_SECRET = _load_or_create_auth_secret()


def _conn() -> sqlite3.Connection:
    conn = sqlite3.connect(str(_db_path()), timeout=30.0)
    conn.row_factory = sqlite3.Row
    try:
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA busy_timeout=30000")
    except Exception:
        pass
    return conn


@contextlib.contextmanager
def _db_session():
    conn = _conn()
    try:
        with conn:
            yield conn
    finally:
        conn.close()


def _hash_password(password: str, salt: Optional[str] = None) -> str:
    salt = salt or secrets.token_hex(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt.encode("utf-8"), 100_000)
    return f"{salt}${dk.hex()}"


def _verify_password(password: str, stored: str) -> bool:
    try:
        salt, expected = stored.split("$", 1)
        actual = _hash_password(password, salt).split("$", 1)[1]
        return hmac.compare_digest(actual, expected)
    except Exception:
        return False


def _sign_token(payload: dict) -> str:
    body = base64.urlsafe_b64encode(json.dumps(payload, separators=(",", ":")).encode("utf-8")).decode("ascii")
    sig = hmac.new(AUTH_SECRET.encode("utf-8"), body.encode("ascii"), hashlib.sha256).hexdigest()
    return f"{body}.{sig}"


def _verify_token(token: str) -> Optional[dict]:
    try:
        body, sig = token.split(".", 1)
        expected = hmac.new(AUTH_SECRET.encode("utf-8"), body.encode("ascii"), hashlib.sha256).hexdigest()
        if not hmac.compare_digest(sig, expected):
            return None
        data = json.loads(base64.urlsafe_b64decode(body.encode("ascii")).decode("utf-8"))
        if data.get("exp") and datetime.fromisoformat(data["exp"]) < datetime.utcnow():
            return None
        return data
    except Exception:
        return None


def init_auth_and_comments_db() -> None:
    with _db_session() as conn:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS auth_users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                email TEXT UNIQUE NOT NULL,
                name TEXT NOT NULL,
                role TEXT NOT NULL DEFAULT 'student',
                password_hash TEXT NOT NULL,
                enabled INTEGER NOT NULL DEFAULT 1,
                created_at TEXT NOT NULL
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS course_comments (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                course TEXT NOT NULL DEFAULT 'KCSM',
                task_id TEXT NOT NULL DEFAULT '',
                chapter_title TEXT NOT NULL DEFAULT '',
                user_email TEXT NOT NULL,
                user_name TEXT NOT NULL,
                user_role TEXT NOT NULL DEFAULT 'student',
                category TEXT NOT NULL DEFAULT '课程内容',
                timestamp_sec REAL,
                content TEXT NOT NULL,
                created_at TEXT NOT NULL
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS study_progress (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL,
                task_id TEXT NOT NULL,
                completed INTEGER NOT NULL DEFAULT 0,
                progress_ratio REAL NOT NULL DEFAULT 0,
                updated_at TEXT NOT NULL,
                UNIQUE(user_id, task_id)
            )
            """
        )
        # 若尚无管理员，自动初始化默认管理员账号
        row = conn.execute("SELECT id FROM auth_users WHERE role = 'admin' LIMIT 1").fetchone()
        if not row:
            admin_email = os.getenv("ADMIN_EMAIL", "admin@knote.local").strip().lower()
            admin_pwd = os.getenv("ADMIN_PASSWORD", "").strip()
            generated_pwd = not admin_pwd
            if generated_pwd:
                # 不再内置默认密码 admin123：未配置 ADMIN_PASSWORD 时随机生成，仅日志提示一次
                admin_pwd = secrets.token_urlsafe(12)
            conn.execute(
                """
                INSERT OR IGNORE INTO auth_users (email, name, role, password_hash, enabled, created_at)
                VALUES (?, ?, 'admin', ?, 1, ?)
                """,
                (admin_email, "系统管理员", _hash_password(admin_pwd), datetime.now().strftime("%Y-%m-%d %H:%M:%S")),
            )
            if generated_pwd:
                logger.warning(
                    "已初始化管理员账号 %s，随机初始密码：%s （仅本次日志显示，请尽快登录后修改；"
                    "也可在首次启动前用环境变量 ADMIN_PASSWORD 指定）",
                    admin_email, admin_pwd,
                )
        conn.commit()


init_auth_and_comments_db()


def get_current_user(authorization: Optional[str] = Header(default=None)) -> dict:
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="请先登录账号")
    token = authorization[7:].strip()
    payload = _verify_token(token)
    if not payload:
        raise HTTPException(status_code=401, detail="登录已过期或无效，请重新登录")
    with _db_session() as conn:
        row = conn.execute(
            "SELECT id, email, name, role, enabled, avatar FROM auth_users WHERE id = ?",
            (payload.get("uid"),),
        ).fetchone()
    if not row or not row["enabled"]:
        raise HTTPException(status_code=403, detail="账号不存在或已被禁用")
    return dict(row)


def require_admin(user: dict = Depends(get_current_user)) -> dict:
    if user.get("role") != "admin":
        raise HTTPException(status_code=403, detail="仅管理员可执行此操作")
    return user


# ==================== 鉴权接口 ====================


class LoginReq(BaseModel):
    email: str
    password: str


class RegisterReq(BaseModel):
    email: str
    name: Optional[str] = None
    password: str = Field(..., min_length=6)


class ChangePasswordReq(BaseModel):
    old_password: str
    new_password: str = Field(..., min_length=6)


class BatchRegisterItem(BaseModel):
    email: str
    name: Optional[str] = None
    password: Optional[str] = None
    role: str = "student"


class BatchRegisterReq(BaseModel):
    users: List[BatchRegisterItem]
    default_password: str = "123456"


class UpdateUserReq(BaseModel):
    name: Optional[str] = None
    role: Optional[str] = None
    enabled: Optional[bool] = None
    new_password: Optional[str] = None


@router.post("/auth/login")
def login(req: LoginReq):
    init_auth_and_comments_db()
    email = req.email.strip().lower()
    with _db_session() as conn:
        row = conn.execute(
            "SELECT id, email, name, role, password_hash, enabled, avatar FROM auth_users WHERE email = ?",
            (email,),
        ).fetchone()
    if not row or not _verify_password(req.password, row["password_hash"]):
        raise HTTPException(status_code=401, detail="邮箱或密码错误")
    if not row["enabled"]:
        raise HTTPException(status_code=403, detail="该账号已被管理员禁用")

    exp = (datetime.utcnow() + timedelta(hours=TOKEN_EXPIRE_HOURS)).isoformat()
    token = _sign_token({"uid": row["id"], "email": row["email"], "role": row["role"], "exp": exp})
    return {
        "token": token,
        "user": {
            "id": row["id"],
            "email": row["email"],
            "name": row["name"],
            "role": row["role"],
            "avatar": row["avatar"] or "",
        },
    }


@router.post("/auth/register")
def register(req: RegisterReq):
    """学员邮箱自助注册（固定为 student 角色；管理员需在后台分配）"""
    init_auth_and_comments_db()
    email = req.email.strip().lower()
    if not email or "@" not in email or "." not in email.split("@")[-1]:
        raise HTTPException(status_code=400, detail="请输入有效的邮箱地址")
    name = (req.name or "").strip() or email.split("@")[0]
    now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    with _db_session() as conn:
        exists = conn.execute("SELECT id FROM auth_users WHERE email = ?", (email,)).fetchone()
        if exists:
            raise HTTPException(status_code=400, detail="该邮箱已被注册，请直接登录")
        cur = conn.execute(
            """
            INSERT INTO auth_users (email, name, role, password_hash, enabled, created_at)
            VALUES (?, ?, 'student', ?, 1, ?)
            """,
            (email, name, _hash_password(req.password), now),
        )
        conn.commit()
        uid = cur.lastrowid

    exp = (datetime.utcnow() + timedelta(hours=TOKEN_EXPIRE_HOURS)).isoformat()
    token = _sign_token({"uid": uid, "email": email, "role": "student", "exp": exp})
    return {
        "token": token,
        "user": {
            "id": uid,
            "email": email,
            "name": name,
            "role": "student",
            "avatar": "",
        },
    }


@router.get("/auth/me")
def get_me(user: dict = Depends(get_current_user)):
    return {"user": user}


@router.post("/auth/change-password")
def change_password(req: ChangePasswordReq, user: dict = Depends(get_current_user)):
    with _db_session() as conn:
        row = conn.execute("SELECT password_hash FROM auth_users WHERE id = ?", (user["id"],)).fetchone()
        if not row or not _verify_password(req.old_password, row["password_hash"]):
            raise HTTPException(status_code=400, detail="原密码不正确")
        conn.execute(
            "UPDATE auth_users SET password_hash = ? WHERE id = ?",
            (_hash_password(req.new_password), user["id"]),
        )
        conn.commit()
    return {"ok": True}


@router.get("/auth/users")
def list_users(_admin: dict = Depends(require_admin)):
    init_auth_and_comments_db()
    with _db_session() as conn:
        rows = conn.execute(
            "SELECT id, email, name, role, enabled, created_at FROM auth_users ORDER BY id ASC"
        ).fetchall()
    return {"users": [dict(r) for r in rows]}


@router.post("/auth/users/batch-register")
def batch_register_users(req: BatchRegisterReq, _admin: dict = Depends(require_admin)):
    """管理员批量辅助注册学员（按邮箱注册，自动分配初始密码）"""
    init_auth_and_comments_db()
    created = []
    skipped = []
    now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    with _db_session() as conn:
        for item in req.users:
            email = item.email.strip().lower()
            if not email or "@" not in email:
                skipped.append({"email": item.email, "reason": "邮箱格式无效"})
                continue
            exists = conn.execute("SELECT id FROM auth_users WHERE email = ?", (email,)).fetchone()
            if exists:
                skipped.append({"email": email, "reason": "邮箱已存在"})
                continue
            name = (item.name or "").strip() or email.split("@")[0]
            pwd = (item.password or "").strip() or req.default_password or "123456"
            role = "admin" if item.role == "admin" else "student"
            conn.execute(
                """
                INSERT INTO auth_users (email, name, role, password_hash, enabled, created_at)
                VALUES (?, ?, ?, ?, 1, ?)
                """,
                (email, name, role, _hash_password(pwd), now),
            )
            created.append({"email": email, "name": name, "role": role, "initial_password": pwd})
        conn.commit()
    return {"created": created, "skipped": skipped}


@router.patch("/auth/users/{user_id}")
def update_user(user_id: int, req: UpdateUserReq, admin: dict = Depends(require_admin)):
    if user_id == admin["id"] and req.enabled is False:
        raise HTTPException(status_code=400, detail="不能禁用当前登录的管理员账号")
    with _db_session() as conn:
        row = conn.execute("SELECT id FROM auth_users WHERE id = ?", (user_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="用户不存在")
        if req.name is not None:
            conn.execute("UPDATE auth_users SET name = ? WHERE id = ?", (req.name.strip(), user_id))
        if req.role in {"admin", "student"}:
            conn.execute("UPDATE auth_users SET role = ? WHERE id = ?", (req.role, user_id))
        if req.enabled is not None:
            conn.execute("UPDATE auth_users SET enabled = ? WHERE id = ?", (1 if req.enabled else 0, user_id))
        if req.new_password and len(req.new_password) >= 6:
            conn.execute(
                "UPDATE auth_users SET password_hash = ? WHERE id = ?",
                (_hash_password(req.new_password), user_id),
            )
        conn.commit()
    return {"ok": True}


@router.delete("/auth/users/{user_id}")
def delete_user(user_id: int, admin: dict = Depends(require_admin)):
    if user_id == admin["id"]:
        raise HTTPException(status_code=400, detail="不能删除当前登录的管理员账号")
    with _db_session() as conn:
        conn.execute("DELETE FROM auth_users WHERE id = ?", (user_id,))
        conn.commit()
    return {"ok": True}


# ==================== 学员评论与 AI 诊断接口 ====================


class CreateCommentReq(BaseModel):
    course: str = "KCSM"
    task_id: str = ""
    chapter_title: str = ""
    category: str = "课程内容"  # 课程内容 / 系统体验 / 疑问建议
    timestamp_sec: Optional[float] = None
    content: str = Field(..., min_length=2, max_length=2000)


class AnalyzeCommentsReq(BaseModel):
    course: Optional[str] = None
    task_id: Optional[str] = None
    provider_id: Optional[str] = None
    model_name: Optional[str] = None


@router.get("/comments")
def list_comments(
    course: Optional[str] = Query(default=None),
    task_id: Optional[str] = Query(default=None),
    user: dict = Depends(get_current_user),
):
    init_auth_and_comments_db()
    sql = "SELECT * FROM course_comments WHERE 1=1"
    params: list = []
    if course:
        sql += " AND course = ?"
        params.append(course)
    if task_id:
        sql += " AND task_id = ?"
        params.append(task_id)
    sql += " ORDER BY id DESC LIMIT 200"
    with _db_session() as conn:
        rows = conn.execute(sql, params).fetchall()
    is_admin = user.get("role") == "admin"
    my_email = user.get("email")
    comments = []
    for r in rows:
        item = dict(r)
        if not is_admin and item.get("user_email") != my_email:
            item["user_email"] = ""
        comments.append(item)
    return {"comments": comments}


@router.post("/comments")
def create_comment(req: CreateCommentReq, user: dict = Depends(get_current_user)):
    init_auth_and_comments_db()
    now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    with _db_session() as conn:
        cur = conn.execute(
            """
            INSERT INTO course_comments
            (course, task_id, chapter_title, user_email, user_name, user_role, category, timestamp_sec, content, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                req.course or "KCSM",
                req.task_id or "",
                req.chapter_title or "",
                user["email"],
                user["name"],
                user["role"],
                req.category or "课程内容",
                req.timestamp_sec,
                req.content.strip(),
                now,
            ),
        )
        conn.commit()
        cid = cur.lastrowid
        row = conn.execute("SELECT * FROM course_comments WHERE id = ?", (cid,)).fetchone()
    return {"comment": dict(row)}


@router.delete("/comments/{comment_id}")
def delete_comment(comment_id: int, user: dict = Depends(get_current_user)):
    with _db_session() as conn:
        row = conn.execute("SELECT user_email FROM course_comments WHERE id = ?", (comment_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="评论不存在")
        if user["role"] != "admin" and row["user_email"] != user["email"]:
            raise HTTPException(status_code=403, detail="只能删除自己的评论")
        conn.execute("DELETE FROM course_comments WHERE id = ?", (comment_id,))
        conn.commit()
    return {"ok": True}


@router.post("/comments/ai-analyze")
def analyze_comments_with_ai(req: AnalyzeCommentsReq, _admin: dict = Depends(require_admin)):
    """管理员专属：将学员评论交给大模型，总结系统体验与课程内容的痛点与改进建议"""
    init_auth_and_comments_db()
    sql = "SELECT * FROM course_comments WHERE 1=1"
    params: list = []
    if req.course:
        sql += " AND course = ?"
        params.append(req.course)
    if req.task_id:
        sql += " AND task_id = ?"
        params.append(req.task_id)
    sql += " ORDER BY id DESC LIMIT 150"
    with _db_session() as conn:
        rows = [dict(r) for r in conn.execute(sql, params).fetchall()]

    if not rows:
        raise HTTPException(status_code=400, detail="当前范围内还没有学员评论可供分析")

    lines = []
    for r in rows:
        ts_str = ""
        if r.get("timestamp_sec") is not None:
            sec = int(r["timestamp_sec"])
            ts_str = f" @{sec // 60:02d}:{sec % 60:02d}"
        lines.append(
            f"- [{r['created_at']}] [{r['category']}] 课程:{r['course']} 章节:{r['chapter_title']}{ts_str} "
            f"学员:{r['user_name']}({r['user_email']}): {r['content']}"
        )

    client, model = resolve_llm(req.provider_id, req.model_name, role="compile")
    prompt = (
        "你是课程产品经理与教研专家。以下是学员在学习平台中留下的真实评论与反馈：\n\n"
        + "\n".join(lines)
        + "\n\n请输出一份结构清晰、可落地的 Markdown 诊断报告，包含：\n"
        "1. **课程内容与课件问题**（讲不清的知识点、缺失步骤、高频卡点章节/时间点）\n"
        "2. **学习系统功能与体验问题**（UI/交互/播放/Wiki/问答等痛点）\n"
        "3. **学员核心诉求与高频疑问汇总**\n"
        "4. **按优先级排序的改进清单（P0 / P1 / P2）**"
    )
    resp = client.chat.completions.create(
        model=model,
        temperature=0.2,
        messages=[{"role": "user", "content": prompt}],
    )
    return {
        "report": resp.choices[0].message.content,
        "comment_count": len(rows),
        "model": model,
    }


# ==================== 学习进度 ====================


class ReportProgressReq(BaseModel):
    task_id: str
    completed: bool = False
    progress_ratio: float = 0.0


@router.post("/study-progress/report")
def report_study_progress(req: ReportProgressReq, user: dict = Depends(get_current_user)):
    """上报某个章节的学习进度（播放到 90% 时前端调用 completed=True）。"""
    init_auth_and_comments_db()
    now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    ratio = max(0.0, min(1.0, req.progress_ratio))
    completed = 1 if (req.completed or ratio >= 0.9) else 0
    with _db_session() as conn:
        conn.execute(
            """
            INSERT INTO study_progress (user_id, task_id, completed, progress_ratio, updated_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(user_id, task_id) DO UPDATE SET
                completed = MAX(completed, excluded.completed),
                progress_ratio = MAX(progress_ratio, excluded.progress_ratio),
                updated_at = excluded.updated_at
            """,
            (user["id"], req.task_id, completed, ratio, now),
        )
        conn.commit()
    return {"ok": True, "completed": bool(completed)}


@router.get("/study-progress")
def get_study_progress(
    course: Optional[str] = Query(default=None),
    user: dict = Depends(get_current_user),
):
    """查询当前学员的学习进度：返回每个 task_id 的完成状态 + 各课程汇总。"""
    init_auth_and_comments_db()
    with _db_session() as conn:
        rows = conn.execute(
            "SELECT task_id, completed, progress_ratio, updated_at FROM study_progress WHERE user_id = ?",
            (user["id"],),
        ).fetchall()
    progress_map = {r["task_id"]: dict(r) for r in rows}
    return {"progress": progress_map}


@router.get("/study-progress/all")
def get_all_study_progress(_admin: dict = Depends(require_admin)):
    """管理员：查看全部学员的学习进度汇总。"""
    init_auth_and_comments_db()
    with _db_session() as conn:
        rows = conn.execute(
            """
            SELECT sp.user_id, au.name, au.email, sp.task_id, sp.completed, sp.progress_ratio, sp.updated_at
            FROM study_progress sp
            LEFT JOIN auth_users au ON au.id = sp.user_id
            ORDER BY sp.updated_at DESC
            """
        ).fetchall()
    return {"records": [dict(r) for r in rows]}



# ---------- 自助个人资料与头像（登录即可，不需要管理员） ----------
import hashlib
import re as _re

from fastapi import UploadFile, File
from pydantic import BaseModel, Field


def ensure_avatar_column() -> None:
    """幂等 ALTER：旧库升级补 avatar 列。"""
    conn = sqlite3.connect(str(_db_path()))
    try:
        cols = [r[1] for r in conn.execute("PRAGMA table_info(auth_users)")]
        if "avatar" not in cols:
            conn.execute("ALTER TABLE auth_users ADD COLUMN avatar TEXT DEFAULT ''")
            conn.commit()
    finally:
        conn.close()


ensure_avatar_column()


class ProfilePatch(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=30)
    avatar: str | None = None


_AVATAR_URL_RE = _re.compile(r"^/uploads/avatars/[A-Za-z0-9_\-]+\.(webp|png|jpg|jpeg)$")


def _valid_avatar(v: str) -> bool:
    return v.startswith("preset:") or bool(_AVATAR_URL_RE.match(v))


@router.get("/auth/profile")
def get_profile(user=Depends(get_current_user)):
    conn = sqlite3.connect(str(_db_path()))
    try:
        row = conn.execute("SELECT id, email, name, role, avatar FROM auth_users WHERE id=?", (user["id"],)).fetchone()
    finally:
        conn.close()
    if row is None:
        raise HTTPException(status_code=404, detail="用户不存在")
    return {"code": 0, "msg": "success", "data": {"id": row[0], "email": row[1], "name": row[2], "role": row[3], "avatar": row[4] or ""}}


@router.patch("/auth/profile")
def patch_profile(body: ProfilePatch, user=Depends(get_current_user)):
    if body.avatar is not None and body.avatar != "" and not _valid_avatar(body.avatar):
        raise HTTPException(status_code=422, detail="avatar 仅支持 preset:<id> 或 /uploads/avatars/ 白名单路径")
    conn = sqlite3.connect(str(_db_path()))
    try:
        if body.name is not None:
            conn.execute("UPDATE auth_users SET name=? WHERE id=?", (body.name.strip(), user["id"]))
        if body.avatar is not None:
            conn.execute("UPDATE auth_users SET avatar=? WHERE id=?", (body.avatar, user["id"]))
        conn.commit()
        row = conn.execute("SELECT id, email, name, role, avatar FROM auth_users WHERE id=?", (user["id"],)).fetchone()
    finally:
        conn.close()
    return {"code": 0, "msg": "success", "data": {"id": row[0], "email": row[1], "name": row[2], "role": row[3], "avatar": row[4] or ""}}


def _detect_image_ext(data: bytes) -> Optional[str]:
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png"
    if data.startswith(b"\xff\xd8\xff"):
        return "jpg"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "webp"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return "gif"
    return None


@router.post("/auth/avatar")
async def upload_avatar(file: UploadFile = File(...), user=Depends(get_current_user)):
    if file.content_type not in ("image/png", "image/jpeg", "image/webp", "image/gif"):
        raise HTTPException(status_code=422, detail="仅支持 png/jpeg/webp/gif")
    max_bytes = 2 * 1024 * 1024
    buf = bytearray()
    while True:
        chunk = await file.read(64 * 1024)
        if not chunk:
            break
        buf.extend(chunk)
        if len(buf) > max_bytes:
            raise HTTPException(status_code=413, detail="头像不能超过 2MB")
    data = bytes(buf)
    ext = _detect_image_ext(data)
    if not ext:
        raise HTTPException(status_code=422, detail="文件内容不是有效的图片格式")
    digest = hashlib.sha256(data).hexdigest()[:12]
    from app.services.storage_config_manager import StorageConfigManager
    uploads_dir = Path(os.getenv("UPLOADS_DIR") or StorageConfigManager().get_raw_config().get("uploads_dir") or "uploads")
    av_dir = uploads_dir / "avatars"
    av_dir.mkdir(parents=True, exist_ok=True)
    fname = f"{user['id']}_{digest}.{ext}"
    (av_dir / fname).write_bytes(data)
    url = f"/uploads/avatars/{fname}"
    conn = sqlite3.connect(str(_db_path()))
    try:
        conn.execute("UPDATE auth_users SET avatar=? WHERE id=?", (url, user["id"]))
        conn.commit()
    finally:
        conn.close()
    return {"code": 0, "msg": "success", "data": {"avatar": url}}
