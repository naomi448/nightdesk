"""Entrypoint: `uvicorn main:app` or `python main.py` (Render start command)."""

import os

from app import app, create_app  # noqa: F401  (re-exported for uvicorn)

if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host="0.0.0.0", port=int(os.getenv("PORT", "8080")))
