"""Boundary fixtures for normalized File QC events and signal decisions."""


def interval(start, end):
    return {"startMs": start, "endMs": end}


def track(stream, dolby_e=False):
    return {"stream": stream, "isDolbyE": dolby_e}


def event(kind, stream, name, **fields):
    return {kind: {"stream": stream, "signal": {name: fields}}}


def audio(stream, name, **fields):
    return event("audio", stream, name, **fields)


def video(stream, name, **fields):
    return event("video", stream, name, **fields)


def idet(tff=0, bff=0, progressive=0, undetermined=0, repeats=0):
    return dict(
        tff=tff, bff=bff, progressive=progressive, undetermined=undetermined,
        repeatNeither=0, repeatTop=repeats, repeatBottom=0,
    )


def astats(**metrics):
    return {
        **dict.fromkeys(("peakCentiDb", "rmsCentiDb", "dcOffsetMicro", "flatFactorMilli",
                         "peakCount", "nanCount", "infCount")),
        **metrics,
    }


def loudness(integrated, true_peak=None, loudness_range=None):
    return dict(
        integratedCentiLufs=integrated,
        rangeCentiLu=loudness_range,
        truePeakCentiDbTp=true_peak,
    )


def audio_summary(audio_track, **observations):
    return {
        "track": audio_track,
        "silence": [],
        "channels": [],
        "overall": None,
        "loudness": None,
        "phaseSamples": [],
        "invertedPhase": [],
        **observations,
    }


def aggregation(name, duration, audio_tracks, video_streams, events,
                audio_summaries=None, video_summaries=None, errors=None):
    return (
        name,
        "aggregateSignals",
        dict(durationMs=duration, audioTracks=audio_tracks, videoTracks=video_streams, events=events),
        {
            "audio": [] if audio_summaries is None else audio_summaries,
            "video": [] if video_summaries is None else video_summaries,
            "decodeErrors": dict(count=0, evidence=[]) if errors is None else errors,
        },
    )


def aggregation_cases():
    yield aggregation("empty signal inventory", 0, [], [], [])

    a0, a1, dolby = track(0), track(1), track(2, dolby_e=True)
    yield aggregation(
        "same index audio and video with independent EOF closure", 7000, [a0, a1], [0],
        [
            audio(1, "silenceStart", atMs=3000),
            video(0, "freezeStart", atMs=3500),
            audio(0, "silenceStart", atMs=5000),
            audio(1, "silenceEnd", atMs=4100),
            audio(99, "silenceStart", atMs=0),
            video(99, "freezeStart", atMs=0),
        ],
        [audio_summary(a0, silence=[interval(5000, 7000)]),
         audio_summary(a1, silence=[interval(3000, 4100)])],
        [dict(stream=0, idet=[], black=[], freeze=[interval(3500, 7000)])],
    )
    yield aggregation(
        "interval bounds discard reversed, empty and out-of-coverage records", 7000, [a0], [0],
        [
            audio(0, "silenceEnd", atMs=900),
            audio(0, "silenceStart", atMs=5000),
            audio(0, "silenceEnd", atMs=4999),
            audio(0, "silenceStart", atMs=5500),
            audio(0, "silenceEnd", atMs=8500),
            audio(0, "phaseInterval", interval=interval(6000, 10000)),
            audio(0, "phaseInterval", interval=interval(9000, 10000)),
            video(0, "blackInterval", interval=interval(2100, 10000)),
            video(0, "blackInterval", interval=interval(2100, 1500)),
            video(0, "blackInterval", interval=interval(2000, 2000)),
            video(0, "freezeStart", atMs=7000),
        ],
        [audio_summary(a0, silence=[interval(5000, 7000)], invertedPhase=[interval(6000, 7000)])],
        [dict(stream=0, idet=[], black=[interval(2100, 7000)], freeze=[])],
    )
    yield aggregation(
        "zero-length media yields empty finalized intervals", 0, [a0], [0],
        [audio(0, "silenceStart", atMs=0), video(0, "freezeStart", atMs=0)],
        [audio_summary(a0)], [dict(stream=0, idet=[], black=[], freeze=[])],
    )
    yield aggregation(
        "equal end prevents an empty interval from reaching EOF", 7000, [a0], [0],
        [audio(0, "silenceStart", atMs=5000), audio(0, "silenceEnd", atMs=5000),
         video(0, "freezeStart", atMs=6000), video(0, "freezeEnd", atMs=6000)],
        [audio_summary(a0)], [dict(stream=0, idet=[], black=[], freeze=[])],
    )
    yield aggregation(
        "equal end releases the open slot for a later valid interval", 7000, [a0], [0],
        [audio(0, "silenceStart", atMs=1000), audio(0, "silenceEnd", atMs=1000),
         video(0, "freezeStart", atMs=1200), video(0, "freezeEnd", atMs=1200),
         audio(0, "silenceStart", atMs=5000), audio(0, "silenceEnd", atMs=6000),
         video(0, "freezeStart", atMs=5500), video(0, "freezeEnd", atMs=6500)],
        [audio_summary(a0, silence=[interval(5000, 6000)])],
        [dict(stream=0, idet=[], black=[], freeze=[interval(5500, 6500)])],
    )
    yield aggregation(
        "starts at or after media end cannot hide later in-range observations", 7000, [a0], [0],
        [audio(0, "silenceStart", atMs=7000), video(0, "freezeStart", atMs=9000),
         audio(0, "silenceStart", atMs=1000), audio(0, "silenceEnd", atMs=2000),
         video(0, "freezeStart", atMs=3000), video(0, "freezeEnd", atMs=4500)],
        [audio_summary(a0, silence=[interval(1000, 2000)])],
        [dict(stream=0, idet=[], black=[], freeze=[interval(3000, 4500)])],
    )

    tff, bff, updated, progressive = idet(tff=9), idet(bff=8), idet(tff=10), idet(progressive=5)
    yield aggregation(
        "latest nonzero idet summary per pointer and stream", 7000, [], [0, 1],
        [
            video(0, "idetSummary", pointer="p0", counts=idet()),
            video(1, "idetSummary", pointer="p0", counts=progressive),
            video(0, "idetSummary", pointer="p1", counts=bff),
            video(0, "idetSummary", pointer="p0", counts=tff),
            video(0, "idetSummary", pointer="p0", counts=idet()),
            video(0, "idetSummary", pointer="p0", counts=updated),
            video(0, "idetSummary", pointer="p0", counts=idet()),
            video(0, "idetSummary", pointer="p2", counts=idet()),
        ],
        video_summaries=[
            dict(stream=0, black=[], freeze=[], idet=[
                dict(pointer="p0", counts=updated),
                dict(pointer="p1", counts=bff),
                dict(pointer="p2", counts=idet()),
            ]),
            dict(stream=1, black=[], freeze=[], idet=[dict(pointer="p0", counts=progressive)]),
        ],
    )
    repeated_only = idet(repeats=6)
    yield aggregation(
        "repeat evidence is retained when there are no determinate scan frames", 7000, [], [0],
        [video(0, "idetSummary", pointer="p0", counts=repeated_only),
         video(0, "idetSummary", pointer="p0", counts=idet())],
        video_summaries=[dict(stream=0, black=[], freeze=[],
                              idet=[dict(pointer="p0", counts=repeated_only)])],
    )

    primary = loudness(-2400, -100, 500)
    secondary = loudness(-3300)
    channel_a0 = astats(peakCentiDb=-400, rmsCentiDb=-1200, nanCount=0, infCount=0)
    channel_a1 = astats(rmsCentiDb=-7500, dcOffsetMicro=11, nanCount=2)
    overall_a1 = astats(flatFactorMilli=1000, peakCount=71)
    phase_a0 = dict(atMs=5300, correlationMilli=-700)
    yield aggregation(
        "interleaved audio metrics retain track and channel labels", 7000, [a0, a1, dolby], [],
        [
            audio(1, "ebur128Summary", metrics=secondary),
            audio(0, "astatsChannel", channel=1, stats=astats(rmsCentiDb=-1500)),
            audio(1, "astatsChannel", channel=1, stats=channel_a1),
            audio(2, "ebur128Summary", metrics=secondary),
            audio(0, "phaseSample", sample=phase_a0),
            audio(0, "astatsChannel", channel=1, stats=channel_a0),
            audio(2, "silenceStart", atMs=1000),
            audio(1, "astatsOverall", stats=overall_a1),
            audio(0, "ebur128Summary", metrics=primary),
            audio(2, "astatsChannel", channel=1, stats=channel_a1),
        ],
        [
            audio_summary(a0, loudness=primary, phaseSamples=[phase_a0],
                          channels=[dict(channel=1, stats=channel_a0)]),
            audio_summary(a1, loudness=secondary, overall=overall_a1,
                          channels=[dict(channel=1, stats=channel_a1)]),
            audio_summary(dolby),
        ],
    )

    decode_evidence = [
        dict(atMs=index, level="ERROR", message="synthetic decode error") for index in range(200)
    ]
    overflow = dict(atMs=None, level="FATAL", message="synthetic decoder failure without progress")
    yield aggregation(
        "decode count survives evidence cap", 1000, [], [],
        [{"decodeError": {"error": error}} for error in [*decode_evidence, *([overflow] * 5)]],
        errors=dict(count=205, evidence=decode_evidence),
    )
    yield aggregation(
        "decode failure with unavailable time retains null timestamp", 0, [], [],
        [{"decodeError": {"error": overflow}}], errors=dict(count=1, evidence=[overflow]),
    )


def field_order_cases():
    tff_90 = idet(tff=9, progressive=1)
    bff_90 = idet(bff=9, progressive=1)
    yield from (
        (name, "fieldOrder", dict(containerDecl=container, streamDecl=stream,
                                  idetCounts=counts, minConfidencePct=confidence),
         None if mismatch is None else dict(containerDecl=container, streamDecl=stream, measured=mismatch[0]))
        for name, container, stream, counts, confidence, mismatch in [
            ("zero idet and missing declarations are unresolved", None, None, idet(), 90, None),
            ("container and stream conflict without idet", "TFF", "BFF", idet(), 90, (None,)),
            ("confidence equality detects container conflict", "BFF", None, tff_90, 90, ("TFF",)),
            ("confidence one point above evidence leaves the pair unresolved", "BFF", None, tff_90, 91, None),
            ("idet conflicts with stream alone", None, "TFF", bff_90, 90, ("BFF",)),
            ("idet conflicts with two matching declarations", "BFF", "BFF", tff_90, 90, ("TFF",)),
            ("all three field orders agree", "TFF", "TFF", tff_90, 90, None),
            ("tied idet observations do not break a declaration", "BFF", None, idet(tff=5, bff=5), 50, None),
            ("only undetermined or repeated frames produce no scan order", "BFF", None,
             idet(undetermined=20, repeats=10), 50, None),
            ("progressive measurement conflicts with interlaced declaration", None, "TFF",
             idet(progressive=12), 100, ("PROGRESSIVE",)),
        ]
    )


def loudness_cases():
    for name, audio_track, metrics, peak_limit, expected in [
        ("Dolby E with out-of-range PCM metrics", track(0, dolby_e=True), loudness(-3300), -100, "EXCLUDED_DOLBY_E"),
        ("Dolby E without PCM metrics", track(0, dolby_e=True), None, -100, "EXCLUDED_DOLBY_E"),
        ("unmeasured loudness summary", track(0), None, -100, "UNMEASURED"),
        ("unmeasured integrated loudness", track(0), loudness(None, -100), -100, "UNMEASURED"),
        ("required true peak is unmeasured", track(0), loudness(-2400), -100, "UNMEASURED"),
        ("no true peak bound", track(0), loudness(-2400), None, "IN_RANGE"),
        ("lower integrated and true peak limits are inclusive", track(0), loudness(-2500, -100), -100, "IN_RANGE"),
        ("upper integrated limit is inclusive", track(0), loudness(-2300, -101), -100, "IN_RANGE"),
        ("one centi-LUFS below range", track(0), loudness(-2501, -101), -100, "OUT_OF_RANGE"),
        ("zero integrated value is measured", track(0), loudness(0, -101), -100, "OUT_OF_RANGE"),
        ("one centi-dBTP above range", track(0), loudness(-2400, -99), -100, "OUT_OF_RANGE"),
    ]:
        yield name, "loudness", dict(
            track=audio_track,
            metrics=metrics,
            bounds=dict(minIntegratedCentiLufs=-2500, maxIntegratedCentiLufs=-2300,
                        maxTruePeakCentiDbTp=peak_limit),
        ), expected


def signal_cases():
    yield from aggregation_cases()
    yield from field_order_cases()
    yield from loudness_cases()
