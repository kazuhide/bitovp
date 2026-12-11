def integer(value):
    return {"int": {"value": value}}


def fraction(num, den):
    return {"num": num, "den": den}


def rational(num, den):
    return {"rat": {"value": fraction(num, den)}}


def string(value):
    return {"str": {"value": value}}


def check(actual, *, required=True, regex_evidence=None, **operators):
    return {
        "actual": actual,
        "constraint": {
            "requireMeasured": required,
            "expect": {
                **dict.fromkeys(("eq", "notEq", "oneOf", "gte", "lte", "regex")),
                **operators,
            },
        },
        "regexEvidence": regex_evidence,
    }


def artifact_cases():
    mismatch = {"fail": {"reason": "mismatch"}}
    invalid = {"fail": {"reason": "invalidConstraint"}}
    inverted = {"fail": {"reason": "invertedRange"}}
    invalid_measurement = {"fail": {"reason": "invalidMeasurement"}}
    missing_required = check(None, eq="null")
    missing_optional = check(None, required=False, eq="null")
    measured_null = check("null", eq="null")
    safe_max = 9_007_199_254_740_991
    lower = fraction(safe_max - 2, safe_max - 1)
    upper = fraction(safe_max - 1, safe_max)
    pattern = "^HD-[0-9]+$"
    regex_value = string("HD-1")
    evidence = {"pattern": pattern, "input": "HD-1", "matched": True}

    cases = [
        ("required missing is unmeasured", missing_required, "unmeasuredFail"),
        ("optional missing skips only a valid constraint", missing_optional, "skippedOptional"),
        ("measured null equals null", measured_null, "pass"),
        ("missing also fails notEq", check(None, notEq="null"), "unmeasuredFail"),
        ("measured null violates notEq null", check("null", notEq="null"), mismatch),
        ("measured string differs from null", check(string("null"), notEq="null"), "pass"),
        ("measured false differs from numeric zero", check({"bool": {"value": False}}, eq=integer(0)),
         mismatch),
        ("numeric zero is measured", check(integer(0), eq=integer(0)), "pass"),
        ("equivalent integer and negative rational match", check(integer(-24), eq=rational(-48, 2)),
         "pass"),
        ("equivalent rationals fail notEq", check(rational(1, 2), notEq=rational(2, 4)), mismatch),
        ("oneOf can match a rational equivalent", check(integer(1), oneOf=[string("1"), rational(2, 2)]),
         "pass"),
        ("oneOf checks every choice without type coercion", check(string("1"), oneOf=[integer(1), "null"]),
         mismatch),
        ("multiple operators are conjunctive", check(integer(1), eq=integer(1), notEq=rational(2, 2)),
         mismatch),
        ("all combined operators can pass",
         check(integer(1), eq=rational(2, 2), oneOf=[integer(1)], gte=fraction(1, 2)), "pass"),
        ("single lower bound includes equality", check(rational(-241, 10), gte=fraction(-2410, 100)),
         "pass"),
        ("single lower bound fails below threshold", check(rational(-2411, 100), gte=fraction(-241, 10)),
         mismatch),
        ("single upper bound includes equality", check(integer(0), lte=fraction(0, 25)), "pass"),
        ("both endpoints inclusive at upper bound",
         check(rational(-239, 10), gte=fraction(-240, 10), lte=fraction(-2390, 100)), "pass"),
        ("non-numeric actual violates range", check(string("24"), gte=fraction(24, 1)), mismatch),
        ("safe integer fractions compare beyond binary precision",
         check(rational(upper["num"], upper["den"]), lte=lower), mismatch),
        ("non-inverted near-equal bounds include the lower endpoint",
         check(rational(lower["num"], lower["den"]), gte=lower, lte=upper), "pass"),
        ("inverted near-equal bounds fail for missing optional fact",
         check(None, required=False, gte=upper, lte=lower), inverted),
        ("constraint with no operator is invalid", check(integer(1)), invalid),
        ("empty oneOf is invalid", check(None, required=False, oneOf=[]), invalid),
        ("empty regex is invalid", check(regex_value, regex=""), invalid),
        ("zero denominator in an alternative invalidates oneOf",
         check(integer(1), oneOf=[integer(1), rational(2, 0)]), invalid),
        ("zero denominator in measured rational fails", check(rational(1, 0), eq=integer(1)),
         invalid_measurement),
        ("regex evidence covers the exact pattern and subject",
         check(regex_value, regex=pattern, regex_evidence=evidence), "pass"),
        ("regex coverage alone cannot bypass another condition",
         check(regex_value, regex=pattern, regex_evidence=evidence, eq=string("HD-2")), mismatch),
        ("negative regex result is a measured failure",
         check(regex_value, regex=pattern, regex_evidence={**evidence, "matched": False}), mismatch),
        ("regex evidence for a different pattern is unmeasured",
         check(regex_value, regex=pattern, regex_evidence={**evidence, "pattern": ".*"}), "unmeasuredFail"),
        ("regex evidence for a different subject is unmeasured",
         check(regex_value, regex=pattern, regex_evidence={**evidence, "input": "HD-2"}), "unmeasuredFail"),
        ("measured text without regex evidence still fails",
         check(regex_value, required=False, regex=pattern), "unmeasuredFail"),
        ("regex fails on a non-text measurement",
         check(integer(1), regex=pattern, regex_evidence=evidence), mismatch),
    ]
    for name, request, expected in cases:
        yield name, "artifactConstraint", request, expected

    for version in (1, 2):
        for compliant in (True, False):
            yield (
                f"delivery v{version} with no artifacts preserves plan compliance {compliant}",
                "deliverySpec",
                {"formatVersion": version, "planCompliant": compliant, "artifactChecks": []},
                compliant,
            )

    delivery_cases = [
        ("v2 passes with measured match and optional absence", True, [measured_null, missing_optional], True),
        ("v2 artifact pass cannot rescue a noncompliant plan", False, [measured_null], False),
        ("v2 required absence blocks plan compliance", True, [measured_null, missing_required], False),
        ("v2 malformed optional check blocks plan compliance", True, [check(None, required=False)], False),
    ]
    for name, compliant, checks, expected in delivery_cases:
        yield (
            name,
            "deliverySpec",
            {"formatVersion": 2, "planCompliant": compliant, "artifactChecks": checks},
            expected,
        )
