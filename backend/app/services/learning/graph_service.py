"""交互式 Wiki 知识图谱与掌握度染色服务（解析 [[wikilink]] + 叠加错题与 FSRS 卡片）。"""
from __future__ import annotations

from typing import Any

from app.db.engine import get_db
from app.db.models.learning import Flashcard, WrongQuestion
from app.services.wiki import graph as wiki_graph
from app.services.wiki import store as wiki_store


def get_knowledge_graph(*, user_id: int, course: str = "kcsm") -> dict[str, Any]:
    from app.routers import wiki_ext

    paths = wiki_ext._wiki_paths(course)
    records = wiki_store.list_all_pages(paths.store)

    # 建索引：rel_path / slug / title(lower) -> rel_path
    target_lookup: dict[str, str] = {}
    for rec in records:
        target_lookup[rec.rel_path.lower()] = rec.rel_path
        target_lookup[rec.slug.lower()] = rec.rel_path
        if rec.title:
            target_lookup[rec.title.strip().lower()] = rec.rel_path
        for al in rec.aliases or []:
            if al.strip():
                target_lookup[al.strip().lower()] = rec.rel_path

    # 读取学员错题与记忆卡片用于节点掌握度染色
    db = next(get_db())
    try:
        wrongs = (
            db.query(WrongQuestion)
            .filter(WrongQuestion.user_id == user_id, WrongQuestion.mastered.is_(False))
            .all()
        )
        cards = db.query(Flashcard).filter(Flashcard.user_id == user_id).all()
    finally:
        db.close()

    nodes: list[dict[str, Any]] = []
    edges: list[dict[str, str]] = []
    edge_seen: set[tuple[str, str]] = set()
    degree_count: dict[str, int] = {rec.rel_path: 0 for rec in records}

    for rec in records:
        # 解析正文双链
        for m in wiki_graph.WIKI_LINK_RE.finditer(rec.body or ""):
            raw_target = m.group(1).strip()
            if not raw_target:
                continue
            resolved = target_lookup.get(raw_target.lower())
            if not resolved and "/" in raw_target:
                resolved = target_lookup.get(raw_target.rsplit("/", 1)[-1].lower())
            if resolved and resolved != rec.rel_path:
                pair = (rec.rel_path, resolved)
                if pair not in edge_seen:
                    edge_seen.add(pair)
                    edges.append({"source": rec.rel_path, "target": resolved})
                    degree_count[rec.rel_path] = degree_count.get(rec.rel_path, 0) + 1
                    degree_count[resolved] = degree_count.get(resolved, 0) + 1

    mastery_stats = {"mastered": 0, "learning": 0, "weak": 0, "unknown": 0}

    for rec in records:
        keywords = [k.strip().lower() for k in [rec.title, rec.slug, *(rec.aliases or [])] if k and k.strip()]
        wrong_hits = 0
        for w in wrongs:
            hay = f"{w.concept} {w.stem}".lower()
            if any(kw in hay for kw in keywords):
                wrong_hits += int(w.wrong_count or 1)

        matched_cards = []
        for c in cards:
            hay = f"{c.front} {c.back} {c.tags_json or ''}".lower()
            if any(kw in hay for kw in keywords):
                matched_cards.append(c)

        if wrong_hits > 0:
            mastery = "weak"
        elif matched_cards and any(
            int(c.state or 0) == 2 and float(c.stability or 0.0) >= 3.0 for c in matched_cards
        ):
            mastery = "mastered"
        elif matched_cards:
            mastery = "learning"
        else:
            mastery = "unknown"

        mastery_stats[mastery] += 1
        nodes.append(
            {
                "id": rec.rel_path,
                "slug": rec.slug,
                "title": rec.title or rec.slug,
                "folder": rec.folder,
                "degree": degree_count.get(rec.rel_path, 0),
                "mastery": mastery,
                "wrong_count": wrong_hits,
                "card_count": len(matched_cards),
            }
        )

    return {
        "course": course,
        "nodes": nodes,
        "edges": edges,
        "stats": {
            "total_nodes": len(nodes),
            "total_edges": len(edges),
            **mastery_stats,
        },
    }
