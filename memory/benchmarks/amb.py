"""Use the pinned Agent Memory Benchmark reader and judge for cleaned S."""

import hashlib
from pathlib import Path

from .datasets import date_time
from .models import FLASH, MODEL, vertex


def verify():
    from memory_bench import judge
    from memory_bench.dataset import longmemeval
    from memory_bench.llm import gemini
    from memory_bench.modes import rag

    source = b"".join(
        Path(m.__file__).read_bytes() for m in (longmemeval, judge, rag, gemini)
    )
    if (
        hashlib.sha256(source).hexdigest()
        != "19996ae98efa3f37b94aaedf852c3b9b3bb12e4340384230902058e4d259bf0b"
    ):
        raise ValueError(
            "Install the pinned AMB prompts and schemas from benchmarks/README.md"
        )


class Vertex:
    def __init__(self, client, model):
        self.client = client
        self.model = model

    def generate(self, prompt, schema):
        from google.genai import types
        from memory_bench.llm.gemini import GeminiLLM

        response = self.client.models.generate_content(
            model=self.model,
            contents=prompt,
            config=types.GenerateContentConfig(
                temperature=0,
                seed=676,
                response_mime_type="application/json",
                response_schema=GeminiLLM._build_schema(schema),
                thinking_config=types.ThinkingConfig(thinking_level="LOW")
                if self.model == FLASH
                else None,
            ),
        )
        if (
            not response.candidates
            or response.candidates[0].finish_reason != "STOP"
            or not response.parsed
        ):
            raise ValueError("Incomplete AMB response")
        if self.model == FLASH:
            if not response.parsed["answer"].strip():
                raise ValueError("Empty AMB answer")
        elif type(response.parsed["correct"]) is not bool:
            raise ValueError("Invalid AMB grade")
        return response.parsed


def answer(client, context, question, stamp):
    from memory_bench.dataset.longmemeval import LongMemEvalDataset
    from memory_bench.modes.rag import RAGMode

    timestamp = date_time(stamp).replace(hour=0, minute=0).isoformat()

    def prompt(query, context, meta):
        return LongMemEvalDataset().build_rag_prompt(
            query, context, "open", "s", meta={"query_timestamp": timestamp}
        )

    return (
        RAGMode(Vertex(client, FLASH))
        .answer_from_context(question, context, meta={"_prompt_fn": prompt})
        .answer
    )


def judge(qa, prediction):
    from memory_bench.dataset.longmemeval import LongMemEvalDataset
    from memory_bench.judge import GeminiJudge

    category = qa["category"]
    prompt = LongMemEvalDataset().get_judge_prompt_fn(
        category, {"question_type": category}
    )
    with vertex() as client:
        result = GeminiJudge(Vertex(client, MODEL)).score(
            qa["question"], prediction, [qa["answer"]], prompt
        )
    return int(result.correct)
