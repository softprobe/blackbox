import asyncio
from contextlib import contextmanager
from itertools import groupby

from ..datasets import content
from ..models import EMBED, MODEL, vertex


@contextmanager
def open_store(turns, root):
    from agents_memory.graphiti_system import GraphitiSystem
    from graphiti_core import Graphiti
    from graphiti_core.cross_encoder.gemini_reranker_client import GeminiRerankerClient
    from graphiti_core.driver.kuzu_driver import KuzuDriver
    from graphiti_core.embedder.gemini import GeminiEmbedder, GeminiEmbedderConfig
    from graphiti_core.llm_client import LLMConfig
    from graphiti_core.llm_client.gemini_client import GeminiClient
    from graphiti_core.nodes import EpisodeType

    async def ingest():
        client = vertex()
        config = LLMConfig(model=MODEL, small_model=MODEL, temperature=0)
        driver = KuzuDriver(db=str(root / "kuzu"))
        graph = Graphiti(
            graph_driver=driver,
            llm_client=GeminiClient(config=config, client=client),
            embedder=GeminiEmbedder(
                config=GeminiEmbedderConfig(embedding_model=EMBED, embedding_dim=768),
                client=client,
            ),
            cross_encoder=GeminiRerankerClient(config=config, client=client),
            store_raw_episode_content=False,
        )
        bridge._kuzu_driver = driver
        bridge._graphiti = graph
        await graph.build_indices_and_constraints()
        await bridge._build_fts_indexes()
        for i, g in groupby(turns, lambda t: t.session):
            session = list(g)
            await graph.add_episode(
                name=f"Session {i}",
                episode_body="\n".join(f"{t.role}: {content(t)}" for t in session),
                source=EpisodeType.message,
                source_description="Conversation between user and assistant",
                reference_time=session[0].date.replace(tzinfo=None),
            )
        await bridge._rebuild_fts_indexes()
        return graph

    bridge = GraphitiSystem(llm_model=MODEL)
    with asyncio.Runner() as runner:
        try:
            graph = runner.run(ingest())

            def recall(query, task):
                return [
                    r.fact
                    for r in runner.run(graph.search(query=query, num_results=20))
                ]

            yield recall
        finally:
            runner.run(bridge.close())
