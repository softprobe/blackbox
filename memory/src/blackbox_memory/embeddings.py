"""Optional retrieval embeddings from Vertex AI using Application Default Credentials."""

import math

import google.auth
from google import genai
from google.genai import errors, types


class VertexEmbeddings:
    """Embed unmodified text with paired document and query tasks."""

    def __init__(
        self,
        *,
        model: str = "gemini-embedding-001",
        dimensions: int = 768,
        project: str | None = None,
        location: str = "us-central1",
    ):
        if not model or type(dimensions) is not int or dimensions <= 0:
            raise ValueError(
                "Expected an embedding model and positive integer dimensions"
            )
        credentials, default_project = google.auth.default(
            scopes=["https://www.googleapis.com/auth/cloud-platform"]
        )
        project = project or default_project or credentials.quota_project_id
        if not project:
            raise ValueError("Set the Vertex project or GOOGLE_CLOUD_PROJECT")
        self.client = genai.Client(
            vertexai=True,
            credentials=credentials,
            project=project,
            location=location,
            http_options=types.HttpOptions(api_version="v1", timeout=30_000),
        )
        self.model = model
        self.dimensions = dimensions
        self.space = f"vertex:{model}:{dimensions}:retrieval-text-v1:l2"

    def embed(self, text: str, *, query: bool = False) -> list[float]:
        return self._embed(text, query=query, depth=0)

    def _embed(self, text, *, query, depth):
        try:
            values = self._request(text, query)
        except errors.ClientError as exc:
            # Vertex accepts one text per call. Never enable implicit truncation.
            reason = str(exc).lower()
            if (
                query
                or depth >= 6
                or len(text) < 2
                or exc.code != 400
                or "token" not in reason
                or not any(
                    word in reason for word in ("limit", "maximum", "exceed", "long")
                )
            ):
                raise
            mid = len(text) // 2
            split = text.find(" ", mid, min(mid + 200, len(text) - 1))
            if split < 0:
                split = mid
            left = self._embed(text[:split], query=False, depth=depth + 1)
            right = self._embed(text[split:], query=False, depth=depth + 1)
            values = [
                a * split + b * (len(text) - split)
                for a, b in zip(left, right, strict=True)
            ]
        # Reduced-dimensional Gemini vectors and combined chunks need normalization.
        norm = math.hypot(*values)
        if not math.isfinite(norm) or not norm:
            raise ValueError("Invalid Vertex embedding norm")
        return [value / norm for value in values]

    def _request(self, text, query):
        response = self.client.models.embed_content(
            model=self.model,
            contents=text,
            config=types.EmbedContentConfig(
                task_type="RETRIEVAL_QUERY" if query else "RETRIEVAL_DOCUMENT",
                output_dimensionality=self.dimensions,
                auto_truncate=False,
            ),
        )
        if not response.embeddings or len(response.embeddings) != 1:
            raise ValueError("Expected one Vertex embedding")
        values = response.embeddings[0].values
        if not values or len(values) != self.dimensions:
            raise ValueError("Unexpected Vertex embedding dimensions")
        return values
