"""Build a bounded reader input from the same snapshot as the ranked claims."""

from collections import defaultdict

import tiktoken

CONTEXT_TOKENS = 8192


def conversations(groups, hits):
    """Follow support IDs, never a session name alone, to visible source turns."""
    # Several typed claims can point at one message. The writer retains its full
    # text as a Claim too, so we need neither raw journal reads nor a second ACL.
    turns = {}
    for group in groups:
        row = group[-1]
        if not row.session:
            continue
        other = turns.get(row.event_id)
        if other is None or len(row.content) > len(other.content):
            turns[row.event_id] = row

    selected = {}
    for hit in hits:
        for event_id in hit["evidence"]:
            if event_id in turns:
                row = turns[event_id]
                selected.setdefault((row.task, row.session), event_id)

    by_session = defaultdict(list)
    for row in turns.values():
        key = row.task, row.session
        if key in selected:
            by_session[key].append(row)
    result = []
    for key, anchor in selected.items():
        ordered = sorted(by_session[key], key=lambda r: (r.valid_from, r.known_from))
        result.append((anchor, [(r.event_id, r.content) for r in ordered]))
    return result


def ranked_text(data):
    if calculation := data.get("calculation"):
        yield calculation["text"]
    elif data.get("answer"):
        yield data["answer"]
    for row in data["items"]:
        yield row["content"]


def reader_context(data):
    """Keep the ranked prefix and use the remaining space for linked passages."""
    from itertools import islice

    encoding = tiktoken.get_encoding("cl100k_base")
    encode = encoding.encode_ordinary
    prefix = "\n".join(islice(ranked_text(data), 20))[:6000]
    tokens = encode(prefix)[:CONTEXT_TOKENS]
    sources = []
    for number, (anchor, turns) in enumerate(data.pop("source_turns"), 1):
        header = encode(f"\n\n## Conversation {number}\n")
        remaining = CONTEXT_TOKENS - len(tokens) - len(header)
        if remaining <= 0:
            break
        # Spend the last partial window around the matched turn so a long
        # conversation cannot push that turn past the cutoff.
        index = next(i for i, (eid, _) in enumerate(turns) if eid == anchor)
        passage = encode(turns[index][1])
        start = end = index
        while len(passage) < remaining and (start or end + 1 < len(turns)):
            if start and (end + 1 == len(turns) or index - start <= end - index):
                part = encode(turns[start - 1][1] + "\n")
                if len(part) + len(passage) > remaining:
                    if end + 1 == len(turns):
                        break
                else:
                    start -= 1
                    passage = part + passage
                    continue
            end += 1
            passage += encode("\n" + turns[end][1])
        tokens.extend(header + passage[:remaining])
        sources.extend(eid for eid, _ in turns[start : end + 1])
        if len(tokens) == CONTEXT_TOKENS:
            break
    text = encoding.decode(tokens, errors="ignore")
    # BPE boundaries can move when independently encoded turns are joined.
    while len(encoded := encode(text)) > CONTEXT_TOKENS:
        text = encoding.decode(encoded[:CONTEXT_TOKENS], errors="ignore")
    data["context"] = text
    data["context_sources"] = sources
