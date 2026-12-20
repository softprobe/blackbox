"""Structured generation for learning against a caller-supplied Ollama client."""

import json
from collections import Counter


class OllamaGenerator:
    def __init__(self, client, model):
        self.client = client
        self.model = model
        self.stats = Counter()

    def __call__(self, instruction, data, schema):
        response = self.client.post(
            "/api/chat",
            json=dict(
                model=self.model,
                stream=False,
                messages=[
                    dict(role="system", content=instruction),
                    dict(
                        role="user",
                        content=json.dumps(
                            data,
                            sort_keys=True,
                            ensure_ascii=False,
                            separators=(",", ":"),
                        ),
                    ),
                ],
                format=schema,
                options=dict(temperature=0, seed=1, num_ctx=4096, num_predict=128),
            ),
        )
        result = response.raise_for_status().json()
        if result["done_reason"] != "stop" or result["prompt_eval_count"] >= 3968:
            raise ValueError("incomplete local hypothesis")
        self.stats.update(
            calls=1,
            input_tokens=result["prompt_eval_count"],
            output_tokens=result["eval_count"],
        )
        return json.loads(result["message"]["content"])
