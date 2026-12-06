"""pytest 全局隔离：防止测试触碰生产数据库与生产前端进程。

背景（服务器实测事故）：
- 多个测试模块在顶层 import app.db.engine，engine.py 的 load_dotenv() 会读到
  服务器根 .env 的 DATABASE_URL=sqlite:///knote.db，从而在生产路径建库/种数据；
- conftest 先于所有测试模块导入，在这里抢先设置 DATABASE_URL 指向一次性临时库。
  库名刻意不叫 knote.db：rename_migration.ensure_renamed 只对目标名为 knote.db
  的场景做硬链接迁移，自定义名可确保测试永远不会硬链接/写入生产库。
"""
import os
import tempfile

_TEST_DB_DIR = tempfile.mkdtemp(prefix="knote_pytest_db_")
os.environ["DATABASE_URL"] = "sqlite:///" + os.path.join(_TEST_DB_DIR, "pytest_isolated.db")