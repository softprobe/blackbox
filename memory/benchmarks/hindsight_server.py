# /// script
# requires-python = ">=3.12,<3.13"
# dependencies = ["hindsight-api-slim[embedded-db]==1.3.2", "pg0-embedded==0.18.1"]
# ///
"""Local Hindsight API for live comparisons. Run separately from the client environment."""

import argparse
import os
import socket
from uuid import uuid4

import uvicorn


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--flash",
        action="store_true",
        help="Use Gemini 3.8 Flash for the larger Oracle comparison",
    )
    args = parser.parse_args()
    project = os.environ["GOOGLE_CLOUD_PROJECT"]
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        host, port = listener.getsockname()
        settings = {
            "DATABASE_URL": f"pg0://memeval{uuid4().hex[:12]}",
            "HOST": host,
            "PORT": str(port),
            "LLM_PROVIDER": "vertexai",
            "LLM_MODEL": "google/gemini-3.8-flash"
            if args.flash
            else "google/gemini-2.5-flash-lite",
            "LLM_VERTEXAI_PROJECT_ID": project,
            "LLM_VERTEXAI_REGION": "global" if args.flash else "us-central1",
            "EMBEDDINGS_PROVIDER": "google",
            "EMBEDDINGS_VERTEXAI_PROJECT_ID": project,
            "EMBEDDINGS_VERTEXAI_REGION": "us-central1",
            "EMBEDDINGS_GEMINI_MODEL": "gemini-embedding-001",
            "EMBEDDINGS_GEMINI_OUTPUT_DIMENSIONALITY": "768",
            "EMBEDDINGS_GEMINI_BATCH_SIZE": "1",
            "RERANKER_PROVIDER": "rrf",
        }
        os.environ.update(
            {"HINDSIGHT_API_" + key: value for key, value in settings.items()}
        )
        print(f"Hindsight URL http://{host}:{port}", flush=True)
        uvicorn.run("hindsight_api.server:app", fd=listener.fileno())


if __name__ == "__main__":
    main()
