from fastapi import FastAPI

from .routers import (
    note,
    provider,
    model,
    config,
    chat,
    wiki_ext,
    auth_comments,
    chat_feedback,
    chapter_manage,
    tasks_center,
    backup,
    client_state,
)



def create_app(lifespan) -> FastAPI:
    app = FastAPI(title="BiliNote",lifespan=lifespan)
    app.include_router(note.router, prefix="/api")
    app.include_router(provider.router, prefix="/api")
    app.include_router(model.router,prefix="/api")
    app.include_router(config.router,  prefix="/api")
    app.include_router(chat.router, prefix="/api")
    app.include_router(wiki_ext.router)
    app.include_router(chat_feedback.router)
    app.include_router(auth_comments.router)
    app.include_router(chapter_manage.router)
    app.include_router(tasks_center.router)
    app.include_router(backup.router)
    app.include_router(client_state.router)

    return app
