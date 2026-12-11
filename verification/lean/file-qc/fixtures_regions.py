"""Contract fixtures for half-open ignore regions and continuous trigger lengths."""

from itertools import product


BLACK = "VIDEO_BLACK_FRAME"
SILENCE = "AUDIO_SILENCE"


def _interval(start_ms, end_ms):
    return {"startMs": start_ms, "endMs": end_ms}


def _region(start_ms, end_ms, *, reason="slate", rule_ids=None):
    return {**_interval(start_ms, end_ms), "reason": reason, "ruleIds": rule_ids}


def _case(
    name,
    target,
    remaining,
    *,
    threshold=1,
    duration=1_000,
    head=0,
    tail=0,
    explicit=(),
    rule_id=BLACK,
):
    lengths = [end_ms - start_ms for start_ms, end_ms in remaining]
    longest = max(lengths, default=0)
    return (
        name,
        "ignoreRegions",
        {
            "target": _interval(*target),
            "minTriggerMs": threshold,
            "durationMs": duration,
            "spec": {"headMs": head, "tailMs": tail, "explicit": list(explicit)},
            "ruleId": rule_id,
        },
        {
            "remainingIntervals": [_interval(*piece) for piece in remaining],
            "totalRemainingMs": sum(lengths),
            "effectiveDurationMs": longest,
            "ignoredByRegion": target[0] < target[1] and not remaining,
            "triggers": longest > 0 and threshold <= longest,
        },
    )


def _remaining_by_point(target, cuts):
    points = set(range(*target))
    for cut in cuts:
        points.difference_update(range(*cut))

    runs = []
    for point in sorted(points):
        if runs and runs[-1][1] == point:
            runs[-1] = (runs[-1][0], point + 1)
        else:
            runs.append((point, point + 1))
    return runs


def region_cases():
    yield _case("no exclusions", (100, 600), [(100, 600)], threshold=500)
    yield _case("zero threshold accepts a positive run", (50, 51), [(50, 51)], threshold=0)
    yield _case("zero length does not trigger or count as ignored", (50, 50), [], threshold=0)
    yield _case("reversed finding does not trigger or count as ignored", (51, 50), [], threshold=0)
    yield _case("head completely covers the finding", (0, 100), [], head=100, threshold=0)
    yield _case("head is half-open", (100, 125), [(100, 125)], head=100)
    yield _case("finding crosses head at the exact threshold", (80, 150), [(100, 150)], head=100, threshold=50)
    yield _case("finding crosses head below the threshold", (80, 150), [(100, 150)], head=100, threshold=51)
    yield _case("finding crosses tail", (800, 950), [(800, 900)], tail=100)
    yield _case("tail starts on the boundary", (900, 1_000), [], tail=100)
    yield _case("head and tail overlap", (100, 900), [], head=600, tail=500)
    yield _case("head and tail retain the body", (100, 900), [(250, 600)], head=250, tail=400)
    yield _case("oversize head clips at media end", (900, 1_100), [(1_000, 1_100)], head=2_000)
    yield _case("oversize tail covers the media", (0, 1_000), [], tail=2_000)
    yield _case("zero media duration contributes empty cuts", (0, 1), [(0, 1)], duration=0, head=100, tail=100)
    yield _case(
        "threshold uses longest run across separate gaps",
        (200, 700),
        [(200, 300), (400, 500), (600, 700)],
        threshold=101,
        explicit=[_region(300, 400), _region(500, 600)],
    )
    yield _case(
        "unsorted duplicate and overlapping cuts",
        (0, 1_000),
        [(0, 100), (420, 700), (800, 1_000)],
        explicit=[_region(700, 800), _region(300, 420), _region(100, 350), _region(300, 420)],
    )
    yield _case(
        "adjacent explicit cuts and tail cover a finding",
        (650, 1_000),
        [],
        tail=100,
        explicit=[_region(800, 900), _region(600, 800)],
    )
    yield _case("explicit cut clips at media end", (900, 1_100), [(1_000, 1_100)], explicit=[_region(800, 2_000)])
    yield _case("explicit cut after media is empty", (1_050, 1_100), [(1_050, 1_100)], explicit=[_region(1_005, 1_200)])
    yield _case("matching explicit scope", (100, 200), [], explicit=[_region(50, 250, rule_ids=[SILENCE, BLACK])])
    yield _case(
        "different rule scope preserves the finding",
        (100, 200),
        [(100, 200)],
        explicit=[_region(50, 250, rule_ids=[BLACK])],
        rule_id=SILENCE,
    )
    yield _case("empty rule scope matches no rule", (100, 200), [(100, 200)], explicit=[_region(50, 250, rule_ids=[])])
    yield _case("null rule scope matches any rule", (100, 200), [], explicit=[_region(50, 250)], rule_id=SILENCE)
    yield _case(
        "reason must contain non-whitespace",
        (100, 200),
        [(100, 200)],
        explicit=[_region(0, 300, reason=" \t　")],
    )
    yield _case(
        "empty and reversed cuts preserve a continuous run",
        (10, 300),
        [(10, 300)],
        explicit=[_region(50, 50), _region(260, 40)],
    )

    largest = 9_007_199_254_740_991
    yield _case(
        "one-millisecond precision at the safe integer boundary",
        (largest - 4, largest),
        [(largest - 4, largest - 3), (largest - 1, largest)],
        duration=largest,
        threshold=2,
        explicit=[_region(largest - 3, largest - 1)],
    )

    target = (0, 3)
    cuts = list(product(range(4), repeat=2))
    for first, second in product(cuts, repeat=2):
        yield _case(
            f"point-set cuts {first}, {second}",
            target,
            _remaining_by_point(target, [first, second]),
            threshold=2,
            duration=3,
            explicit=[_region(*first), _region(*second)],
        )
