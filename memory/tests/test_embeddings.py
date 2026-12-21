"""Vertex embedding contract and an opt-in live relevance check."""

import math
import os
from unittest.mock import Mock

import pytest

pytest.importorskip("google.genai")

import google.auth
from google import genai
from google.auth.credentials import AnonymousCredentials
from google.genai import types

from blackbox_memory.embeddings import VertexEmbeddings


@pytest.fixture
def client(monkeypatch):
    create = Mock()
    monkeypatch.setattr(genai, "Client", create)
    monkeypatch.setattr(
        google.auth, "default", lambda **kw: (AnonymousCredentials(), "test-project")
    )
    return create


def test_embedding_metadata_and_retrieval_modes(client):
    embeddings = VertexEmbeddings(model="test-v1", dimensions=2)
    embed = client.return_value.models.embed_content
    embed.return_value = types.EmbedContentResponse(
        embeddings=[types.ContentEmbedding(values=[3, 4])]
    )
    assert client.call_args.kwargs["vertexai"] is True
    assert client.call_args.kwargs["project"] == "test-project"
    assert embeddings.embed("Text") == pytest.approx([0.6, 0.8])
    assert embeddings.embed("Search", query=True) == pytest.approx([0.6, 0.8])
    doc, query = (call.kwargs for call in embed.call_args_list)
    assert doc["model"] == query["model"] == "test-v1"
    assert doc["contents"] == "Text"
    assert query["contents"] == "Search"
    assert doc["config"].task_type == "RETRIEVAL_DOCUMENT"
    assert query["config"].task_type == "RETRIEVAL_QUERY"
    assert query["config"].output_dimensionality == 2
    assert doc["config"].auto_truncate is False
    assert embeddings.space == VertexEmbeddings(model="test-v1", dimensions=2).space
    assert embeddings.space != VertexEmbeddings(model="test-v2", dimensions=2).space
    assert embeddings.space != VertexEmbeddings(model="test-v1", dimensions=3).space


@pytest.mark.parametrize("values", [[], [0.0, 0.0], [1.0], [float("nan"), 1.0]])
def test_cannot_index_bad_vectors(client, values):
    client.return_value.models.embed_content.return_value = types.EmbedContentResponse(
        embeddings=[types.ContentEmbedding(values=values)]
    )
    with pytest.raises(ValueError, match="embedding"):
        VertexEmbeddings(dimensions=2).embed("Text")


@pytest.mark.skipif(
    os.environ.get("BLACKBOX_LIVE_EMBEDDINGS") != "1", reason="requires Vertex AI ADC"
)
def test_live_vertex_retrieval():
    embeddings = VertexEmbeddings()
    match = embeddings.embed("My preferred departure airport is SEA.")
    unrelated = embeddings.embed("The living room lamp turns off at nine.")
    query = embeddings.embed("Where should I fly from?", query=True)
    for vector in (query, match, unrelated):
        assert len(vector) == 768
        assert math.hypot(*vector) == pytest.approx(1.0)
    assert math.sumprod(query, match) > math.sumprod(query, unrelated)


def test_oversized_document_retains_both_halves_without_splitting_queries(client):
    from google.genai.errors import ClientError

    err = ClientError(400, {"error": {"message": "Input exceeds maximum token limit"}})
    provider = VertexEmbeddings(dimensions=2)
    send = client.return_value.models.embed_content
    send.side_effect = [
        err,
        types.EmbedContentResponse(embeddings=[types.ContentEmbedding(values=[1, 0])]),
        types.EmbedContentResponse(embeddings=[types.ContentEmbedding(values=[0, 1])]),
        err,
        ClientError(400, {"error": {"message": "wrong model"}}),
    ]
    assert provider.embed("abc def") == pytest.approx([0.6, 0.8])
    assert [c.kwargs["contents"] for c in send.call_args_list] == [
        "abc def",
        "abc",
        " def",
    ]
    with pytest.raises(ClientError):
        provider.embed("abc def", query=True)
    with pytest.raises(ClientError):
        provider.embed("abc def")
    assert send.call_count == 5
