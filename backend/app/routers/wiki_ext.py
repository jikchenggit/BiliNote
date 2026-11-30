"""
BiliNote 旁路二开模块：1080p 暂停框选 VLM 视觉问答 + Karpathy 自演进 LLM Wiki 引擎
挂载方式：在 backend/app/__init__.py 中注册 app.include_router(wiki_ext.router)
额外依赖：pypdf、python-pptx（已加入 backend/pyproject.toml）
"""
import os
import re
import json
import threading
from datetime import datetime
from pathlib import Path
from dotenv import load_dotenv
from fastapi import APIRouter, HTTPException, UploadFile, File, BackgroundTasks
from pydantic import BaseModel, Field
from openai import OpenAI
from pypdf import PdfReader
from pptx import Presentation

load_dotenv()

router = APIRouter(prefix="/api/ext", tags=["Karpathy-Wiki-And-VLM"])

WIKI_STORE = Path(os.getenv("WIKI_STORE_DIR", "./data/wiki_store"))
RAW_DIR, PAGES_DIR = WIKI_STORE / "raw", WIKI_STORE / "wiki" / "pages"
INDEX_FILE, LOG_FILE = WIKI_STORE / "wiki" / "index.md", WIKI_STORE / "wiki" / "log.md"

for d in (RAW_DIR, PAGES_DIR):
    d.mkdir(parents=True, exist_ok=True)
if not INDEX_FILE.exists():
    INDEX_FILE.write_text("## 课程自演进知识图谱总目录 (index.md)\n\n", encoding="utf-8")
if not LOG_FILE.exists():
    LOG_FILE.write_text("## 知识库演进审计账本 (log.md)\n\n", encoding="utf-8")

VLM_MODEL = os.getenv("VLM_MODEL", "qwen3-vl-plus")
FAST_LLM = os.getenv("FAST_LLM", "qwen-plus")
DEEP_LLM = os.getenv("DEEP_LLM", "qwen-max")
DASHSCOPE_BASE_URL = os.getenv(
    "DASHSCOPE_BASE_URL", "https://dashscope.aliyuncs.com/compatible-mode/v1"
)
wiki_lock = threading.Lock()


def get_client() -> OpenAI:
    """延迟创建 OpenAI 兼容客户端，避免未配置 DASHSCOPE_API_KEY 时阻塞后端启动。"""
    api_key = os.getenv("DASHSCOPE_API_KEY", "").strip()
    if not api_key:
        raise HTTPException(
            status_code=400,
            detail="未配置环境变量 DASHSCOPE_API_KEY，请在 .env 中填入阿里云百炼 API Key 后重启后端",
        )
    return OpenAI(api_key=api_key, base_url=DASHSCOPE_BASE_URL)


def safe_slug(name: str) -> str:
    return re.sub(r"[^\w\u4e00-\u9fa5-]", "_", name.strip())[:60] or "concept"


def parse_courseware(path: Path) -> str:
    """解析不可变原始课件 (.pptx / .pdf / .md / .txt) 纯文本"""
    ext = path.suffix.lower()
    if ext == ".pptx":
        prs = Presentation(str(path))
        out = []
        for i, s in enumerate(prs.slides, 1):
            txt = [sh.text_frame.text.strip() for sh in s.shapes if sh.has_text_frame]
            for sh in (sh for sh in s.shapes if sh.has_table):
                txt.extend(" | ".join(c.text.strip() for c in r.cells) for r in sh.table.rows)
            if any(txt):
                out.append(f"[Slide {i}]\n" + "\n".join(filter(None, txt)))
        return "\n\n".join(out)
    if ext == ".pdf":
        return "\n\n".join(
            f"[Page {i + 1}]\n{p.extract_text() or ''}"
            for i, p in enumerate(PdfReader(str(path)).pages)
        )
    return path.read_text(encoding="utf-8-sig", errors="replace")


def commit_wiki_changes(data: dict, op_tag: str) -> list[str]:
    """原子更新 wiki/pages/*.md、刷新 index.md 目录并追加 log.md 审计记录"""
    if not data.get("should_update", True) or not data.get("pages"):
        return []
    touched = []
    with wiki_lock:
        catalog = {
            m.group(1): m.group(2)
            for line in INDEX_FILE.read_text(encoding="utf-8").splitlines()
            if (m := re.match(r"^-\s*\[\[(.+?)\]\]\s*\|\s*(.+)$", line.strip()))
        }
        for p in data["pages"]:
            slug = safe_slug(p.get("slug") or "concept")
            body = (p.get("content") or "").strip()
            if body:
                (PAGES_DIR / f"{slug}.md").write_text(body + "\n", encoding="utf-8")
                catalog[slug] = (p.get("summary") or "课程核心词条").replace("\n", " ").strip()
                touched.append(slug)

        INDEX_FILE.write_text(
            "## 课程自演进知识图谱总目录 (index.md)\n\n"
            + "\n".join(f"- [[{k}]] | {catalog[k]}" for k in sorted(catalog))
            + "\n",
            encoding="utf-8",
        )
        ts = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        with open(LOG_FILE, "a", encoding="utf-8") as lf:
            lf.write(
                f"- [{ts}] [{op_tag}] {data.get('log_summary', '更新词条')} ({', '.join(touched)})\n"
            )
    return touched


def bg_ingest_doc(filename: str, text: str) -> None:
    """Ingest 算子：将原始课件预编译为结构化双链 Wiki 词条"""
    client = get_client()
    idx = INDEX_FILE.read_text(encoding="utf-8")
    prompt = (
        f"现有 Wiki 目录：\n{idx}\n\n新上传课件《{filename}》：\n{text[:25000]}\n\n"
        "请提炼 3~8 个核心技术概念/命令/机制词条，用 [[词条名]] 建立交叉双链。"
        '输出 JSON：{"should_update": true, "log_summary": "编译摘要", '
        '"pages": [{"slug": "词条标识", "summary": "30字内定义", "content": "## 原理与约束\\n...\\n## 实操与关联\\n参见 [[其他词条]]"}]}'
    )
    r = client.chat.completions.create(
        model=DEEP_LLM,
        temperature=0.2,
        response_format={"type": "json_object"},
        messages=[{"role": "user", "content": prompt}],
    )
    commit_wiki_changes(json.loads(r.choices[0].message.content), f"INGEST:{filename}")


def bg_evolve_from_qa(source: str, question: str, answer: str) -> None:
    """Evolve 自演进算子：异步提炼学员高价值追问与排错案例，反哺写入 Wiki 词条"""
    client = get_client()
    idx = INDEX_FILE.read_text(encoding="utf-8")
    hit_pages = "\n".join(
        f"=== [[{p.stem}]] ===\n{p.read_text(encoding='utf-8')}"
        for p in PAGES_DIR.glob("*.md")
        if p.stem.lower() in (question + answer).lower()
    )[:8000]
    prompt = (
        f"现有目录：\n{idx}\n{hit_pages}\n\n来源：{source}\n提问：{question}\n解答：{answer}\n\n"
        '若该问答揭示了具体参数陷阱或排错方法，请保留原词条正文并增补『## 实战追问演进』章节（或新建词条）；无沉淀价值则返回 {"should_update": false}。'
        '输出 JSON：{"should_update": true, "log_summary": "演进摘要", "pages": [{"slug": "...", "summary": "...", "content": "完整Markdown"}]}'
    )
    r = client.chat.completions.create(
        model=FAST_LLM,
        temperature=0.2,
        response_format={"type": "json_object"},
        messages=[{"role": "user", "content": prompt}],
    )
    commit_wiki_changes(json.loads(r.choices[0].message.content), f"EVOLVE:{source}")


class FrameAskReq(BaseModel):
    lesson_title: str = ""
    timestamp_sec: float = 0.0
    subtitle_context: str = ""
    cropped_image_b64: str
    question: str = Field(..., min_length=2)


class WikiQueryReq(BaseModel):
    question: str = Field(..., min_length=2)


@router.post("/wiki/ingest")
async def upload_courseware(bg: BackgroundTasks, files: list[UploadFile] = File(...)):
    # 提前校验密钥，避免后台静默失败
    get_client()
    names = []
    for f in files:
        name = Path(f.filename or "").name
        if Path(name).suffix.lower() not in {".pptx", ".pdf", ".md", ".txt"}:
            raise HTTPException(400, f"仅支持 .pptx/.pdf/.md/.txt 课件: {name}")
        dest = RAW_DIR / name
        dest.write_bytes(await f.read())
        bg.add_task(bg_ingest_doc, name, parse_courseware(dest))
        names.append(name)
    return {"ingesting": names}


@router.post("/vlm/ask-frame")
def ask_cropped_frame(req: FrameAskReq, bg: BackgroundTasks):
    client = get_client()
    ts = f"{int(req.timestamp_sec // 60):02d}:{int(req.timestamp_sec % 60):02d}"
    wiki_ctx = "\n".join(
        p.read_text(encoding="utf-8")[:1000]
        for p in PAGES_DIR.glob("*.md")
        if p.stem.lower() in (req.question + req.subtitle_context).lower()
    )
    r = client.chat.completions.create(
        model=VLM_MODEL,
        temperature=0.2,
        messages=[
            {
                "role": "system",
                "content": "你是课程视觉助教，结合框选截图、前后字幕与 Wiki 词条精准排错，引用概念用 [[词条名]]。",
            },
            {
                "role": "user",
                "content": [
                    {"type": "image_url", "image_url": {"url": req.cropped_image_b64}},
                    {
                        "type": "text",
                        "text": f"章节：{req.lesson_title}@{ts}\n字幕：{req.subtitle_context}\nWiki：{wiki_ctx}\n问题：{req.question}",
                    },
                ],
            },
        ],
    )
    ans = r.choices[0].message.content
    bg.add_task(bg_evolve_from_qa, f"{req.lesson_title}@{ts}", req.question, ans)
    return {"answer": ans}


@router.get("/wiki/overview")
def get_overview():
    return {
        "index": INDEX_FILE.read_text(encoding="utf-8"),
        "log": LOG_FILE.read_text(encoding="utf-8"),
        "pages": sorted(p.stem for p in PAGES_DIR.glob("*.md")),
        "raw_files": sorted(p.name for p in RAW_DIR.iterdir()),
    }


@router.get("/wiki/page/{slug}")
def get_page(slug: str):
    p = PAGES_DIR / f"{safe_slug(slug)}.md"
    if not p.exists():
        raise HTTPException(404, "词条尚未建页")
    return {"slug": p.stem, "content": p.read_text(encoding="utf-8")}


@router.post("/wiki/query")
def query_wiki(req: WikiQueryReq, bg: BackgroundTasks):
    """Index-First 导航问答：先读 index.md 筛选目标页，综合解答后异步反哺"""
    client = get_client()
    idx = INDEX_FILE.read_text(encoding="utf-8")
    pick = client.chat.completions.create(
        model=FAST_LLM,
        temperature=0,
        response_format={"type": "json_object"},
        messages=[
            {
                "role": "user",
                "content": f'从目录选出回答该问题最相关的最多5个词条名，输出 {{"slugs":[]}}：\n{idx}\n问题：{req.question}',
            }
        ],
    )
    slugs = json.loads(pick.choices[0].message.content).get("slugs") or []
    docs = "\n".join(
        f"=== [[{s}]] ===\n{(PAGES_DIR / f'{safe_slug(s)}.md').read_text(encoding='utf-8')}"
        for s in slugs
        if (PAGES_DIR / f"{safe_slug(s)}.md").exists()
    )
    ans = client.chat.completions.create(
        model=FAST_LLM,
        temperature=0.2,
        messages=[
            {
                "role": "user",
                "content": f"基于以下课程 Wiki 词条解答，引用处标注 [[词条名]]：\n{docs or idx}\n问题：{req.question}",
            }
        ],
    ).choices[0].message.content
    bg.add_task(bg_evolve_from_qa, "Wiki全局提问", req.question, ans)
    return {"answer": ans, "cited": slugs}


@router.post("/wiki/lint")
def lint_wiki():
    """Lint 算子：全局扫描消除词条矛盾并补齐悬空双链页面"""
    client = get_client()
    idx = INDEX_FILE.read_text(encoding="utf-8")
    body = "\n".join(
        f"=== [[{p.stem}]] ===\n{p.read_text(encoding='utf-8')[:1500]}"
        for p in sorted(PAGES_DIR.glob("*.md"))[:20]
    )
    r = client.chat.completions.create(
        model=DEEP_LLM,
        temperature=0.1,
        response_format={"type": "json_object"},
        messages=[
            {
                "role": "user",
                "content": f'巡检以下 Wiki，修复前后矛盾并补全悬空 [[词条]]，输出 JSON {{"should_update":true,"log_summary":"...","pages":[{{"slug":"...","summary":"...","content":"..."}}]}}：\n{idx}\n{body}',
            }
        ],
    )
    return {"updated": commit_wiki_changes(json.loads(r.choices[0].message.content), "LINT")}

