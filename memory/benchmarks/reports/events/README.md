# Event-centric memory comparison

17 December 2026 · [Compare message RDF](../../README.md#compare-message-rdf) · [Oracle results](oracle.csv) · [Travel results](travel.csv) · [Event design](https://github.com/softprobe/blackbox/blob/3490949cc1408936df1643698ea982ca105173f3/docs/agent-storage.md#event-centric-memory)

**Blackbox events answered 11 of 12 LongMemEval Oracle questions correctly.** It retained all six successes of the message RDF build and recovered five of the six questions used to develop the new profile. Both Blackbox builds passed all eight travel checks. Every system completed every history on its first scored attempt.

This is a development sample. The six misses informed the supported query types, and we ran extraction and attribution diagnostics on these histories before freezing the new packages. There is no held-out accuracy estimate here.

## Results

| System | Travel exact | Oracle judge | Oracle token F1 | Write per history | Read per question | Reader characters |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Blackbox events | 8/8 | 11/12 | 0.513 | 14.15 s | 983 ms | 1,495 |
| Blackbox message RDF | 8/8 | 6/12 | 0.363 | 24.46 s | 154 ms | 5,833 |
| Mem0 | 7/8 | 4/12 | 0.361 | 6.81 s | 167 ms | 594 |
| Graphiti | 7/8 | 1/12 | 0.014 | 11.63 s | 161 ms | 255 |
| Hindsight | 7/8 | 5/12 | 0.361 | 19.09 s | 168 ms | 3,846 |

Timing columns are medians for Oracle ingestion and retrieval. Reader characters are means. The event profile used 74% less reader context than message RDF. Median retrieval rose by 829 ms. Timing includes planning and query embedding where used, and excludes the common answering model, judge and process startup. Concurrent workloads, provider latency and caching can affect timings. Query planning adds a model call. These numbers do not measure total inference cost.

## What changed on the six misses

The scored run used a clean Git installation. I copied each temporary event SQLite database after the timed calls. I recomputed all six calculations from their saved profiles and scoped revisions, parsed the corresponding RDF graphs and checked every cited source against the input turn. The evidence keys below are local to each history.

| Case | Evidence used by TheLake | Outcome |
| --- | --- | --- |
| Relocation | Latest relevant user report e14 on May 26 | The reader answered the suburbs. |
| Schedule | e0 reported weekly activity. e12 reported every other week. | The comparison included both states. |
| Sports | e0, e4, e8 and e10 supported swimming. e14 supported tennis. | The two distinct sports were correct. |
| Fundraising | Six reports, including the previously omitted $250 in e10, supported four beneficiary and date groups. | The resolver returned a lower bound of $3,750. The reader abstained. This is a miss against the exact reference. |
| Two markets | e0 on February 26 and e12 on March 21 referring to the preceding day | The elapsed interval was 22 days. The answer was three weeks and one day. |
| Acquisition | e2 on March 15 and the March 25 question clock | The reader returned ten days. The original statement establishes acquisition. It does not establish payment. |

The animal shelter and hospital were each mentioned twice with different wording, including “over” qualifiers. Adding every mention would double count. The available identity evidence cannot establish an exact upper bound. None of the five systems earned credit for this question.

## Oracle by question

| Question | Events | RDF | Mem0 | Graphiti | Hindsight |
| --- | ---: | ---: | ---: | ---: | ---: |
| Relocation (`830ce83f`) | Pass | Miss | Miss | Miss | Miss |
| Recurring activity (`f685340e`) | Pass | Miss | Miss | Miss | Miss |
| Competitive sports (`ef66a6e5`) | Pass | Miss | Pass | Miss | Pass |
| Fundraising (`d851d5ba`) | Miss | Miss | Miss | Miss | Miss |
| Frame rate (`352ab8bd`) | Pass | Pass | Miss | Miss | Pass |
| Chess (`1568498a`) | Pass | Pass | Miss | Miss | Miss |
| Evening activities (`195a1a1b`) | Pass | Pass | Pass | Miss | Pass |
| Phone accessories (`07b6f563`) | Pass | Pass | Pass | Pass | Pass |
| Thrift store (`b320f3f8`) | Pass | Pass | Miss | Miss | Pass |
| Bookshelf (`86b68151`) | Pass | Pass | Pass | Miss | Miss |
| Market dates (`gpt4_61e13b3c`) | Pass | Miss | Miss | Miss | Miss |
| Smoker (`gpt4_8279ba02`) | Pass | Miss | Miss | Miss | Miss |

Travel used the same request profile in both Blackbox versions. Mem0 and Graphiti missed withdrawal. Hindsight missed the unaffected trip default. These runs exercise travel regression coverage and do not measure an event-profile improvement there.

## Protocol and limitations

- [Event Blackbox](https://github.com/softprobe/blackbox/tree/3490949cc1408936df1643698ea982ca105173f3/memory) pins [event TheLake](https://github.com/softprobe/thelake/tree/01be448107aa55e5eb1779219ad6706f5dbd6f56/packages/agent-memory). [Message RDF](https://github.com/softprobe/blackbox/tree/fe47cb97e895266b3900f8fc65e7ff48a3aef6bd/memory) pins [the prior store](https://github.com/softprobe/thelake/tree/86213b4547fbc0bfb691515686f2a43c81a18c16/packages/agent-memory). All systems used fresh stores, the original public sample and the published [adapter settings](../../README.md#compare-message-rdf).
- MemEval normalized two Oracle questions per category and evaluated them with the same Gemini 2.5 Flash-Lite reader and judge. Every reader received the question date and a maximum of 20 records and 6,000 characters. The event planner also uses that date as the query clock. It receives the question without the reference, grade, category or supporting annotations. The six calculated answers each use one derived text record. Other questions use ranked evidence.
- All controls were rerun. Mem0 logged two update errors and Graphiti reported unresolved edges. Both returned answers which were scored. Hindsight uses its existing high-budget text-only recall adapter. Additional structured metadata is excluded. Its previous score was 7/12 and the fresh run returned 5/12, illustrating run variation on this small sample.
- The design changes extraction, speaker selection, query planning and calculation together. The evidence-only Oracle split has no distractor sessions. Neither compressed search accuracy nor enterprise scale was tested. Validate next on unseen histories, with strict arithmetic and source checks alongside the original judge.
