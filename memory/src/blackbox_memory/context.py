"""Build source-linked reader input on the same snapshot as the ranked claims."""

import json
from collections import defaultdict

import tiktoken

from .ontology.dates import calendar_notes
from .ontology.occurrences import day

CONTEXT_TOKENS = 8192


def _passage(row, facts, concepts):
    reported = day(row.valid_from)
    notes = []
    for fact in facts:
        value = json.loads(fact.value)
        if value["kind"] == "statement":
            continue
        concept = concepts.get(value["kind"])
        if concept:
            value.update(
                type=concept["type"], role=concept["role"], label=concept["label"]
            )
        event_date = value.pop("day")
        value.pop("generated")
        value["who"] = value["who"] or "speaker"
        if event_date:
            value.update(event_date=event_date, precision="day")
        notes.append(json.dumps(value, ensure_ascii=False, sort_keys=True))
    # Relative expressions in untyped statements are grounded in the report,
    # never promoted to a structured event or an operand for a calculation.
    dates = dict.fromkeys(calendar_notes(row.content, reported, ""))
    if dates:
        notes.append("Calendar references: " + ", ".join(dates))
    source = json.dumps(row.event_id, ensure_ascii=False)
    return "\n".join([f"Source {source} · reported {reported}", *notes, row.content])


def conversations(groups, hits, concepts):
    """Follow visible support IDs. A shared session name alone grants no access."""

    def session_key(row):
        # A missing session must not connect independent sources.
        return row.task, row.session, None if row.session else row.event_id

    turns = {}
    facts = defaultdict(list)
    for group in groups:
        row = group[-1]
        facts[row.event_id].append(row)
        other = turns.get(row.event_id)
        if other is None or len(row.content) > len(other.content):
            turns[row.event_id] = row

    selected = {}
    for hit in hits:
        for event_id in hit["evidence"]:
            if event_id in turns:
                row = turns[event_id]
                selected.setdefault(session_key(row), []).append(event_id)

    by_session = defaultdict(list)
    for row in turns.values():
        key = session_key(row)
        if key in selected:
            by_session[key].append(row)
    result = []
    for key, anchors in selected.items():
        ordered = sorted(by_session[key], key=lambda r: (r.valid_from, r.known_from))
        result.append(
            (
                anchors,
                [
                    (
                        r.event_id,
                        _passage(r, facts[r.event_id], concepts),
                        json.loads(r.value)["generated"],
                    )
                    for r in ordered
                ],
            )
        )
    return result


def reader_context(data, *, plan=None, token_limit=CONTEXT_TOKENS):
    """Schedule all anchors before optional neighbors, then restore source order."""
    encoding = tiktoken.get_encoding("cl100k_base")
    encode = encoding.encode_ordinary
    incomplete = data.pop("incomplete", False)
    sessions = data.pop("source_turns")
    priority = {}
    for index, item in enumerate(data["items"]):
        for event in item["evidence"]:
            priority.setdefault(event, index)
    prefix = (data.get("calculation") or {}).get("text") or data.get("answer", "")
    tokens = encode(prefix)[:token_limit]
    remaining = token_limit - len(tokens)
    candidates = []
    for number, (anchors, turns) in enumerate(sessions, 1):
        positions = [i for i, (eid, _, _) in enumerate(turns) if eid in anchors]
        for pos, (eid, text, generated) in enumerate(turns):
            distance = min(abs(pos - i) for i in positions)
            if distance:
                # Other user turns can qualify an earlier fact or contain
                # corrections. Include the reply to the leading anchor. Widen
                # to adjacent replies if a reference is still unresolved.
                if plan and plan.needs and generated:
                    reply = pos > 0 and turns[pos - 1][0] == anchors[0]
                    if not reply and not (incomplete and distance == 1):
                        continue
                rank = len(data["items"]) + distance
            else:
                rank = priority[eid]
            candidates.append((rank, number, pos, eid, text))
    selected = defaultdict(list)
    for _, number, pos, eid, text in sorted(candidates):
        header = f"\n\n## Conversation {number}\n" if number not in selected else ""
        available = remaining - len(encode(header))
        if available <= len(encode(text.partition("\n")[0] + "\n")):
            break
        passage = encode(text + "\n")
        if len(passage) > available:
            passage = passage[:available]
        remaining = available - len(passage)
        selected[number].append((pos, eid, passage))

    sources = []
    for number in sorted(selected):
        tokens.extend(encode(f"\n\n## Conversation {number}\n"))
        for _, eid, passage in sorted(selected[number]):
            tokens.extend(passage)
            sources.append(eid)
    text = encoding.decode(tokens, errors="ignore")
    while len(encoded := encode(text)) > token_limit:
        text = encoding.decode(encoded[:token_limit], errors="ignore")
    data["context"] = text
    data["context_sources"] = sources
