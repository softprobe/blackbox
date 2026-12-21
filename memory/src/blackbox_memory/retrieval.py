"""Match independent evidence needs against an already scoped Claim projection."""

import json
import re
from collections import Counter
from datetime import UTC, datetime
from itertools import zip_longest
from typing import NamedTuple

from pydantic import Field

from .ontology.dates import UNCERTAIN, query_window
from .ontology.definitions import Closed
from .ontology.occurrences import day


class Need(Closed):
    search: str = Field(min_length=1, max_length=240)
    kind: str = Field(default="", max_length=64)
    who: str = Field(default="", max_length=120)
    when: str = Field(default="", max_length=64)
    multiple: bool = False

    def grounded(self, question, concepts):
        before, _, after = question.partition(self.when) if self.when else ("", "", "")
        literal = (
            self.when
            and question.count(self.when) == 1
            and not UNCERTAIN.search(before)
            and not re.search(r"\w$", before)
            and not re.match(r"\w", after)
        )
        return self.model_copy(
            update={
                "kind": self.kind if self.kind in concepts else "",
                "who": self.who if self.who in question else "",
                "when": self.when if literal else "",
            }
        )


def _terms(text):
    return set(re.findall(r"\w+", text.casefold()))


class Match(NamedTuple):
    row: dict
    exact: bool
    fields: int
    overlap: int
    supported: bool


def _match(row, need, window, words):
    claim = json.loads(row["value"])
    label = _terms(" ".join([claim["name"], *claim.get("fields", {}).values()]))
    date = claim.get("day")
    dated = bool(window and date and window[0] <= date <= window[1])
    person = bool(need.who and need.who.casefold() == claim["who"].casefold())
    kind = claim["kind"] == need.kind
    named = bool(words & label)
    overlap = len(words & _terms(row["content"]))
    supported = (
        (not window or dated)
        and (not need.who or person)
        and (not need.kind or kind)
        and (named or (overlap and overlap * 2 >= len(words)))
    )
    return Match(
        row,
        dated or person or (kind and named),
        sum((dated, person, kind, named)),
        overlap,
        bool(supported),
    )


def _rank(matches, distances):
    """Reciprocal ranks for text and vectors, with exact graph matches first."""
    lexical = sorted((m for m in matches if m.overlap), key=lambda m: -m.overlap)
    scores = Counter()
    for channel in (
        [m.row["id"] for m in lexical],
        sorted(distances, key=distances.get),
    ):
        for rank, rid in enumerate(channel, 1):
            scores[rid] += 1 / (60 + rank)
    return sorted(
        (m for m in matches if m.fields or m.row["id"] in scores),
        key=lambda m: (m.exact, scores[m.row["id"]] + m.fields / 120),
        reverse=True,
    )


def cover(ranked, eligible, plan, as_of, limit, search):
    """Check each requested endpoint against the proposed page before widening."""
    reference = day(as_of) if as_of is not None else datetime.now(UTC).date()
    primary = {r["id"] for r in ranked[:limit]}
    streams = []
    checks = []
    for need in plan.needs:
        dates = query_window(need.when, reference)
        window = tuple(d.isoformat() for d in dates) if dates else None
        words = _terms(need.search)
        matches = [_match(row, need, window, words) for row in eligible]
        support = {m.row["id"] for m in matches if m.supported}
        required = 2 if need.multiple else 1
        checks.append((support, required))
        candidates = _rank([m for m in matches if m.exact], {})[:limit]
        proposed = support & (primary | {m.row["id"] for m in candidates})
        covered = {
            eid for m in matches if m.row["id"] in proposed for eid in m.row["evidence"]
        }
        if len(covered) < required:
            candidates = _rank(matches, search(need.search))[:limit]
        if candidates:
            streams.append([m.row for m in candidates])

    # Round robin keeps one endpoint from crowding out the other. Keep
    # secondary claims on a matched turn available behind distinct sources.
    order = {}
    for batch in zip_longest(*streams, ranked):
        for row in batch:
            if row:
                order.setdefault(row["id"], row)
    distinct, repeated, seen = [], [], set()
    for row in order.values():
        if seen.issuperset(row["evidence"]):
            repeated.append(row)
        else:
            distinct.append(row)
            seen.update(row["evidence"])
    result = distinct + repeated
    incomplete = any(
        len(
            {
                eid
                for row in result[:limit]
                if row["id"] in support
                for eid in row["evidence"]
            }
        )
        < required
        for support, required in checks
    )
    return result, incomplete
