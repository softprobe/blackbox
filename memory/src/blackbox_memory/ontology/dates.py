"""Source-relative calendar dates shared by RDF publication and cited readings."""

import re
from datetime import datetime, timedelta

WEEKDAYS = "monday tuesday wednesday thursday friday saturday sunday".split()
NUMBERS = "zero one two three four five six seven eight nine ten eleven twelve".split()
WEEKDAY = "|".join(WEEKDAYS)
RELATIVE = re.compile(
    rf"\b(today|yesterday|tomorrow|last (?:{WEEKDAY})|"
    + r"(?:\d{1,4}|"
    + "|".join(NUMBERS)
    + r") (?:days?|weeks?) ago)\b",
    re.I,
)
UNCERTAIN = re.compile(
    r"(?:\b(?:about|roughly|around|approximately|nearly|almost|over|than|or|to|least|most|circa)\s+|(?:\d[.,]|[~–—-])\s*)$",
    re.I,
)
FOLLOWING_WEEKDAY = re.compile(rf"[, ]+(?:on )?(?:a )?({WEEKDAY})\b", re.I)


def resolve_date(phrase, reference):
    """A coarse or missing date must not acquire invented precision."""
    text = phrase.strip().casefold()
    if not text:
        return None
    if RELATIVE.fullmatch(text):
        offsets = {"today": 0, "yesterday": 1, "tomorrow": -1}
        if text in offsets:
            days = offsets[text]
        elif text.startswith("last "):
            days = (reference.weekday() - WEEKDAYS.index(text[5:])) % 7 or 7
        else:
            count, unit, _ = text.split()
            days = (int(count) if count.isdigit() else NUMBERS.index(count)) * (
                7 if unit.startswith("week") else 1
            )
        return reference - timedelta(days=days)
    text = re.sub(r"(?<=\d)(st|nd|rd|th)\b", "", text).replace(",", "")
    for fmt in ("%Y-%m-%d", "%B %d %Y", "%b %d %Y", "%B %d", "%b %d"):
        try:
            explicit = "%Y" in fmt
            result = datetime.strptime(
                text if explicit else f"{text} {reference.year}",
                fmt if explicit else fmt + " %Y",
            ).date()
            if not explicit and result > reference:
                result = result.replace(year=result.year - 1)
            return result
        except ValueError:
            continue
    return None


def anchored(phrase, reference, before, after):
    if UNCERTAIN.search(before) or re.search(r"\w$", before) or re.match(r"\w", after):
        return None
    result = resolve_date(phrase, reference)
    weekday = FOLLOWING_WEEKDAY.match(after)
    if result and weekday and WEEKDAYS[result.weekday()] != weekday[1].casefold():
        return None
    return result


def cited_date(text, quote, phrase, reference):
    """Check the original boundaries even when a citation omitted a qualifier."""
    if not phrase or text.count(quote) != 1 or quote.count(phrase) != 1:
        return None
    start = text.index(quote) + quote.index(phrase)
    return anchored(phrase, reference, text[:start], text[start + len(phrase) :])


def calendar_notes(quote, reported, prefix):
    for match in RELATIVE.finditer(quote):
        resolved = anchored(
            match[0], reported, prefix + quote[: match.start()], quote[match.end() :]
        )
        if resolved:
            yield f"{match[0].lower()} = {resolved}"


def duration(start, end):
    days = abs((end - start).days)
    weeks, extra = divmod(days, 7)
    label = f"{days} day{'s' if days != 1 else ''}"
    if weeks:
        detail = f"{weeks} week{'s' if weeks != 1 else ''}"
        if extra:
            detail += f" and {extra} day{'s' if extra != 1 else ''}"
        label += f" ({detail})"
    return label
