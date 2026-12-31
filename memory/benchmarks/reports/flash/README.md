# Blackbox events and Hindsight on LongMemEval Oracle

17 December 2026 · [Run the Flash comparison](../../README.md#longmemeval-oracle-with-gemini-38-flash) · [First 50](oracle-50.csv) · [All 100](oracle-100.csv) · [Original development sample](../events/README.md)

**Blackbox scored 68/100 and Hindsight scored 71/100 using Gemini 3.8 Flash.** The ranking changes with the sample and with the handling of observation time. Neither system has a clear advantage on this evidence.

| Oracle questions | Blackbox | Hindsight | Both right | Blackbox only | Hindsight only | Both missed |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| First 50 | 33/50 (66%) | 29/50 (58%) | 21 | 12 | 8 | 9 |
| All 100 | 68/100 (68%) | 71/100 (71%) | 50 | 18 | 21 | 11 |
| No session after the question | 68/91 (74.7%) | 62/91 (68.1%) | 50 | 18 | 12 | 11 |
| At least one later session | 0/9 | 9/9 | 0 | 0 | 9 | 0 |

The first two rows are the requested scores. The last two split the 100 into diagnostic groups. The paired difference on the 100 comes from 18 versus 21 wins on the 39 disagreements. A two-sided exact McNemar test gives p = 0.749. This describes one run with a fixed reader and judge. It gives no estimate of variation across runs.

**Time policy changes the comparison.** The dataset puts some evidence later on the question's calendar day in nine cases. Blackbox applies the question timestamp as a hard observation cutoff. Five of the nine cases consequently had no eligible records. The Hindsight adapter searches all supplied sessions. Both answer readers see the same question clock. Keep all nine in the primary result. Before changing production behavior, measure both adapters with the same evidence cutoff and distinguish when a fact became known from when an event occurred.

The nine IDs are `b29f3365`, `gpt4_6ed717ea`, `c8090214`, `8c18457d`, `gpt4_d9af6064`, `gpt4_2487a7cb`, `b9cfe692`, `a3045048` and `2a1811e2`.

**Judge variation matters.** Eleven pairs had identical reader answers. On `80ec1f4f_abs` both answered “I don't know.” The judge credited Hindsight alone. The CSVs preserve both first verdicts. Only three questions in the sample tested abstention. Blackbox received credit for one and Hindsight for two.

## Results by category

| Category | First 50 Blackbox | First 50 Hindsight | All 100 Blackbox | All 100 Hindsight |
| --- | ---: | ---: | ---: | ---: |
| Knowledge update | 3/4 | 3/4 | 14/16 | 13/16 |
| Multi-session | 10/17 | 8/17 | 15/25 | 14/25 |
| Single-session assistant | 7/7 | 5/7 | 13/13 | 9/13 |
| Single-session preference | 1/2 | 0/2 | 3/5 | 3/5 |
| Single-session user | 4/9 | 7/9 | 7/13 | 11/13 |
| Temporal reasoning | 8/11 | 6/11 | 16/28 | 21/28 |

| System | Questions | Mean token F1 | Median write per history | Median retrieval | Mean reader characters |
| --- | ---: | ---: | ---: | ---: | ---: |
| Blackbox events | 50 | 0.214 | 72.22 s | 4.402 s | 2,379 |
| Hindsight | 50 | 0.172 | 195.21 s | 0.154 s | 3,394 |
| Blackbox events | 100 | 0.222 | 77.91 s | 4.578 s | 2,294 |
| Hindsight | 100 | 0.188 | 201.89 s | 0.155 s | 3,455 |

Retrieval includes query planning and embedding where used. It excludes the common reader and judge. Blackbox uses a generation call to plan each query. Hindsight returns recalled text with reciprocal rank fusion. Worker counts, model latency, caching and background tasks affect the timings. They describe this concurrent run only.

## What the event model contributed

The Blackbox planner requested evidence search 89 times, elapsed time nine times and the latest state twice. Of the 11 structured requests, only one produced a computed result. The other ten returned evidence for the reader. In total, the reader got 67 correct answers from the search path and one from a calculation. The event representation, speaker selection and evidence retrieval still contributed on the search path. This run cannot isolate their individual effects.

- **Two named events** (`bbf86515`). The statements in turns e0 and e12 were both recorded on June 28. They describe Turbocharged Tuesdays on June 14 and Rack Fest on June 18. TheLake used the occurrence dates and returned four days. The two source turns and the calculation agree.
- **Guitar lessons** (`b29f3365`). The question is timestamped 02:34 on May 27. Its only two evidence sessions are at 10:23 and 11:44 that day. Blackbox enforced the exact question time, received no eligible records and abstained. Hindsight retrieved facts supporting four weeks.
- **Kitchen items** (`gpt4_ab202e7f`). Both systems counted four of five. One source describes receiving an espresso machine, donating the old coffee maker and enjoying the upgrade. The Blackbox reader saw the donation alone. The Hindsight context omitted the coffee maker. Neither context established the full replacement. Preserve connected clauses and test how well the reader can link old and new items before extending the list of arithmetic operations.

## How to interpret the scores

The original 12 questions informed the event profile. We excluded those question IDs and their abstention variants before scoring. The 100 selected questions span 191 sessions and 2,206 turns. Their session IDs are distinct and have no overlap with the development sample. The first 50 cover 96 sessions and 1,120 turns. Both sizes use the same deterministic ordering. The 50-question result is part of the 100-question result.

This is a sample of [LongMemEval Oracle](https://github.com/xiaowu0162/LongMemEval#-dataset-format). The histories omit distractor sessions. Results from the earlier 12-case Flash-Lite run use a different model and sample. A direct accuracy change between those runs would mix these effects.

The [pinned Blackbox build](https://github.com/softprobe/blackbox/tree/3490949cc1408936df1643698ea982ca105173f3/memory) uses [TheLake](https://github.com/softprobe/thelake/tree/01be448107aa55e5eb1779219ad6706f5dbd6f56/packages/agent-memory) with the event profile. Hindsight API 1.3.2 uses a disposable bank per history, synchronous retention in batches of five, high-budget recall and text-only results. Background consolidation can still be running when the question is asked.

Both systems used Gemini 3.8 Flash for generation and the same regional 768-dimensional embeddings. The Blackbox planner also used Gemini 3.8 Flash. All readers received the question date, up to 20 records and 6,000 characters. The common reader and the MemEval judge used low thinking with 2,048 tokens including reasoning. The original ten-token judge limit returned an empty verdict in a live smoke test. The adapter rejects incomplete responses and accepts only a yes or no verdict. No reference answer, grade or evidence annotation enters ingestion or planning.

## Run integrity

Both systems returned a scored answer for every question. We used isolated processes and fresh stores. Blackbox ran up to 14 histories concurrently and finished each on its first attempt. A shared Hindsight server hit seven request timeouts. We interrupted the other 20 in-flight histories before any Hindsight score was available. The error column records these attempts. The resumed run distributed the fixed histories across five isolated local servers with four workers each. It completed 540 synchronous retention batches and 100 recalls and deleted 100 banks. The servers logged eight cache creation failures with uncached fallback and three background consolidation batch failures on their first attempt. No scored answer was retried.

The two CSVs retain the sample order within each system. They contain numeric scores, IDs, categories, timings and exception names. We independently checked selection, source dates, pairing, reader inputs, the one calculated interval and every numeric field against the saved local traces.
