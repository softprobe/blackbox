# Benchmark Blackbox memory

Run `python -m benchmarks` from [`blackbox/memory`](../README.md). The runner reads the local editable Blackbox package. It gives each adapter the same dated turns and a fresh store for each history. The reader, judge, retries and reports are shared. See the [benchmark plan](../../docs/agent-storage.md#benchmark-plan), [historical measurements](reports/README.md) and [500-question comparison](https://github.com/softprobe/dev/issues/692#issuecomment-7862130124).

## Install and test

Use Python 3.12 and uv. The benchmark environment is separate from the gateway. These checks run without credentials or billing.

```sh
uv venv --python 3.12 benchmarks/.venv
source benchmarks/.venv/bin/activate
uv pip install -e '.[vertex]' -r benchmarks/requirements.txt
python -m benchmarks --help
python -m pytest -q benchmarks
ruff check benchmarks
ruff format --check benchmarks
```

## Replay saved execution feedback

The [learning protocol](../../docs/memory-learning.md) uses two private
24-episode streams. Keep the input archive, tool transcripts and databases
outside Git. Run the skill using a signed-in Codex CLI and the MCP extra.
The three historical controls use Blackbox revision
`2b7a5d97e6103c3c42ef56ff531a7a174a1ae8e1` including its original induction
prompts. Score the same archive and projection for all four arms.

From `memory/`, install `.[mcp]` alongside the benchmark requirements, sign
in to the Codex CLI with ChatGPT, and cache the MiniLM cross-encoder named
in `benchmarks/learning.py` for offline use. Supply the path to the reviewed
`SKILL.md` in `softprobe/dev/.agents/skills/blackbox-learning`. Only run the
benchmark with a trusted skill and checkout. These commands use plan quota.

```sh
work="$(mktemp -d)"
study=/path/to/blackbox-feedback-study.zip
skill=/path/to/dev/.agents/skills/blackbox-learning/SKILL.md
python -m benchmarks learning --data "$study" --output "$work/skill" --skill "$skill" > "$work/skill.json"

# Keep the retired internal learner out of the installed service.
mkdir "$work/previous"
git archive 2b7a5d97e6103c3c42ef56ff531a7a174a1ae8e1:memory/src | tar -x -C "$work/previous"
PYTHONPATH="$work/previous" python -m benchmarks learning --data "$study" --output "$work/controls" --controls > "$work/controls.json"
```

Each distinct control prompt and each skill submission starts a clean
GPT-6 Luna session at medium effort. Identical control requests share an
answer within a stream. The CLI
runs without user configuration or shell tools. Only the skill gets the local
MCP server. The decision session has a cumulative 2,400-byte evidence budget.
The writer sees committed IDs after the episode and can inspect the scoped
journal. Store local output securely. It includes private source data.
Use `benchmarks.learning.compare` on the ordered rows for each pair.
The model can vary between runs.

## Run hosted benchmarks

Live runs send synthetic or public conversations to Vertex AI and incur charges. Configure Application Default Credentials and set `GOOGLE_CLOUD_PROJECT` in each terminal. Grant model access in `us-central1` and, for Gemini 3.8 Flash, the global endpoint.

## Run a comparison

The travel suite needs no download. It covers six SEA and PDX histories with eight exact airport-set checks, including trip scope, replacement, alternatives, confirmation and withdrawal.

```sh
python -m benchmarks run travel events --output benchmarks/runs/travel
python -m benchmarks report travel --systems events --output benchmarks/runs/travel
```

For Hindsight, use a disposable local server. In a second terminal run `uv run --no-project --python 3.12 benchmarks/hindsight_server.py`. Wait for startup, then set `HINDSIGHT_URL` to the printed loopback address in the client terminal. The adapter creates and deletes a bank per history. Stop the server with Ctrl-C. Embedded PostgreSQL may retain local files. To smoke test all adapters, run `python -m pytest -q benchmarks --run-live --hindsight-url "$HINDSIGHT_URL"`.

```sh
mkdir -p benchmarks/runs
data=benchmarks/runs/oracle.json
curl --fail --location --output "$data" \
  https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/98d7416c24c778c2fee6e6f3006e7a073259d48f/longmemeval_oracle.json
out=benchmarks/runs/comparison
for suite in travel oracle; do
  for system in events mem0 graphiti; do
    python -m benchmarks run "$suite" "$system" --data "$data" --output "$out"
  done
  python -m benchmarks run "$suite" hindsight --hindsight-url "$HINDSIGHT_URL" --data "$data" --output "$out"
  python -m benchmarks report "$suite" --data "$data" --output "$out"
done
```

The runner checks the Oracle checksum and selects two questions per category by the SHA-256 of `blackbox-1:` plus question ID. Use the same `--per-category` for each Oracle command. [MemEval](https://github.com/ProsusAI/MemEval/tree/807ae6d7d8a5b76f6fe964d5a581d96c036e2ac4) normalizes histories, computes token F1 and supplies category-specific judge prompts. Oracle includes evidence sessions and omits distractor sessions.

| Adapter | What each history uses |
| --- | --- |
| [Blackbox](adapters/blackbox.py) | The gateway’s [installed profile](../src/blackbox_memory/runtime.py) and SQLite. Travel uses the request profile. Oracle uses events, typed calculations, embeddings and the exact question time as a cutoff. |
| [Mem0](adapters/mem0.py) | One dated conversation per session, local Qdrant and temporary history and migration files. |
| [Graphiti](adapters/graphiti.py) | One dated episode per session, MemEval’s Kuzu full-text indexes and graph fact search. |
| [Hindsight](adapters/hindsight.py) | Batches of five dated turns, synchronous retention and high-budget text recall with a 4,096-token internal limit. Hindsight sees every supplied session, including any after the question time. |

Only Blackbox receives structured task IDs. Other adapters receive task labels in text. No answer or evidence label enters ingestion. The reader gets the question date and up to 20 records and 6,000 characters, including derived answers and supporting quotes. Travel and balanced Oracle use Gemini 2.5 Flash-Lite with a 256-token answer limit. Embeddings use `gemini-embedding-001` with 768 dimensions where applicable.

A provider failure leaves an error record and the runner finishes the remaining histories before exiting nonzero. On a missing import or a programming error such as an invalid argument type, the runner stops assigning histories. Work already in progress can finish. Repeat the command to retry missing or failed histories. Completed responses stay fixed. Run one invocation per system at a time. Use a fresh directory for a different sample, code, server configuration or independent repetition. The fingerprint includes the selected data, harness, dependency pins and Blackbox source and schemas. Keep raw JSON, inputs and logs private under `benchmarks/runs/`. Reports write CSVs to the output directory with IDs, exception types, scores and timings. They show failures separately and pair only questions scored by every requested system.

## Compare message RDF

Use a separate environment and directory for the pinned earlier Blackbox message release. The same runner can join its results with the four-system run above. It checks each directory independently and writes a separate CSV. Both Blackbox versions use the request profile on travel.

```sh
uv venv --python 3.12 benchmarks/.venv-ontology
rdf=benchmarks/.venv-ontology/bin/python
uv pip install --python "$rdf" -r benchmarks/requirements-ontology.txt
for suite in travel oracle; do
  "$rdf" -m benchmarks run "$suite" ontology --data "$data" --output benchmarks/runs/rdf
  python -m benchmarks report "$suite" --data "$data" --output "$out" --rdf benchmarks/runs/rdf
done
```

## LongMemEval Oracle with Gemini 3.8 Flash

Restart the Hindsight server with `--flash` and update `HINDSIGHT_URL`. The shared reader and judge use the global endpoint, low thinking and 2,048 tokens each, including reasoning. Incomplete answers and invalid verdicts fail the history.

```sh
out=benchmarks/runs/flash
python -m benchmarks run oracle-flash events --all --workers 8 --data "$data" --output "$out"
python -m benchmarks run oracle-flash hindsight --all --workers 4 --data "$data" --output "$out" --hindsight-url "$HINDSIGHT_URL"
python -m benchmarks report oracle-flash --all --data "$data" --output "$out"
```

Omit `--all` on all three commands for a fresh 100-question run. The first 100 exclude the 12 development questions and their abstention variants, taking one question per remaining family in hash order. The full run appends the other 400 in hash order, including the development set. Reports cover the first 50 and 100, then every additional 100 through 500 for the full run. Each worker runs in a separate process when using multiple workers.

## Audit the four profiles

The fixed event control uses [Blackbox 043447b](https://github.com/softprobe/blackbox/commit/043447b629b4843b4f00a4b15e397bb02d20fcbf) with the archived [dev 08862c5 runner](https://github.com/softprobe/dev/commit/08862c5a99efb217ec32787bfb79bc1e3c66d028). The current `events` and `generic` commands both use schema-only extraction. `guided` adds extraction instructions and examples. Use a saved fixed control for this audit. Supply each directory with its original `oracle-flash/run.sha256`, results and error files for just the indicated systems. Reuse the [published Hindsight run](https://github.com/softprobe/dev/issues/692#issuecomment-7827293697) or supply a separate full Hindsight run.

```sh
for system in generic guided; do
  python -m benchmarks run oracle-flash "$system" --all --workers 8 --data "$data" --output benchmarks/runs/profiles
done
python -m benchmarks profiles --data "$data" --control benchmarks/runs/control \
  --hindsight benchmarks/runs/hs --profiles benchmarks/runs/profiles --output benchmarks/runs/audit
```

The audit also accepts the published profile pair for read-only reporting. It checks all 500 IDs, labels, verdicts, rendered context, evidence visibility, build IDs and reported timestamps where recorded. It writes `paired.csv` and `scores.json` without source or answer text. The fixed control predates build and timestamp tracing. The comparison between generic and guided holds retrieval and the schema constant. Differences from the fixed control also include attribution, synthesis and calendar changes.

## LongMemEval-S with source evidence

Use `longmemeval-s` to read all 500 cleaned S histories with distractors. The runner uses the generic events profile, the gateway's 8,192-token context, and a cutoff at the end of each supplied UTC day to match the published day-level histories. Applications should continue to pass the precise timestamp. Compare the archived Hindsight retrieval with the same question IDs, token cap, AMB prompt and judge. The archive supplies formatted evidence only. Both sides generate fresh answers with Gemini 3.8 Flash and grade with Gemini 2.5 Flash-Lite. This comparison is separate from Oracle.

Use the pinned AMB modules directly. Copy only the required modules into an isolated directory to avoid importing other datasets and providers. The following setup assumes the benchmark environment above. All inputs are public. The two run commands use paid Vertex requests. Plan for roughly 247,000 messages before caching.

```sh
work=$(mktemp -d)
git clone --filter=blob:none --no-checkout https://github.com/hindsightai/agent-memory-benchmark.git "$work/amb"
rev=4f6681686cead89f6daf3a604a58e23e9210d5fe
git -C "$work/amb" archive "$rev:src/memory_bench" \
  models.py judge.py utils.py dataset/base.py dataset/_cache.py dataset/longmemeval.py \
  llm/__init__.py llm/base.py llm/gemini.py llm/groq.py llm/openai.py \
  memory/base.py modes/base.py modes/rag.py > "$work/amb.tar"
mkdir -p "$work/src/memory_bench"
tar -xf "$work/amb.tar" -C "$work/src/memory_bench"
export PYTHONPATH="$work/src"
uv pip install rich==15.0.0
curl -fL https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/98d7416c24c778c2fee6e6f3006e7a073259d48f/longmemeval_s_cleaned.json -o "$work/s.json"
curl -fL https://agentmemorybenchmark.ai/run/outputs/longmemeval/hindsight/rag/s.json.gz -o "$work/hindsight-s.json.gz"
for system in events hindsight; do
  python -m benchmarks run longmemeval-s "$system" --data "$work/s.json" --output "$work/results" --workers 4
done
python -m benchmarks report longmemeval-s --data "$work/s.json" --output "$work/results"
```

Both files are hash-checked. Supply the Hindsight file alongside the dataset with the name above. A changed upstream artifact fails the check. A failed extraction leaves its rejected graph out of the context and is counted in the case trace. A failed provider request or incomplete grade leaves the case incomplete. Reuse the output directory to resume with the same code and inputs. The replay cannot establish live Hindsight ingestion or retrieval latency.
