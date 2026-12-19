# Historical memory benchmark results

These runs used fresh stores on 17 December 2026. The first three runs used Gemini 2.5 Flash-Lite on the same eight travel checks and 12 LongMemEval Oracle questions. Each run measured the controls independently.

| Run | Travel | Oracle |
| --- | --- | --- |
| Mem0, Graphiti and Hindsight | [Travel scores](controls/travel.csv) | [Oracle scores](controls/oracle.csv) |
| [Message RDF](https://github.com/softprobe/blackbox/tree/fe47cb97e895266b3900f8fc65e7ff48a3aef6bd/memory) and the three controls | [Travel scores](rdf/travel.csv) | [Oracle scores](rdf/oracle.csv) |
| [Events, message RDF and the three controls](events/README.md) | [Travel scores](events/travel.csv) | [Oracle scores](events/oracle.csv) |

The message RDF build passed all eight travel checks and six Oracle questions. Hindsight scored 7/12 on Oracle in the first two runs and 5/12 in the event comparison. The event profile used those questions during development.

The [Gemini 3.8 Flash comparison](flash/README.md) used a different Oracle sample. Its first 50 questions are part of the 100-question run.

Each CSV row records one question. Count the write time once per system and history. The errors column records failed attempts before the first scored answer. The initial controls include retries after a dependency import failed and two Mem0 processes shared a migration directory.
