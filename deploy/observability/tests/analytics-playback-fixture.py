"""Run the real analytics gateway with synthetic playback data for one fixture run."""
from pathlib import Path
import sys
from tempfile import TemporaryDirectory

from gateway import Analytics, Handler, ThreadingHTTPServer, timestamp

SAMPLES = (
    timestamp("2025-01-01T00:06:00Z"),
    timestamp("2025-01-01T00:12:00Z"),
)
VALUES = {
    "MAX_CONCURRENTVIEWERS": (5, 7),
    "IMPRESSION_ID": (10, 13),
    "VIDEO_STARTUPTIME": (210, 260),
    "REBUFFER_PERCENTAGE": (0.013, 0.026),
    "ERROR_PERCENTAGE": (0.007, 0.011),
}
GROUP_LABELS = {
    "CDN_PROVIDER": "Fixture CDN",
    "COUNTRY": "Japan",
    "BROWSER": "Chrome",
    "DEVICE_CLASS": "Desktop",
}


def main(encoding_id):
    def synthetic_fetch(_path, query, _organization, _key):
        if not any(
            item["name"] == "VIDEO_ID" and item["value"] == encoding_id
            for item in query["filters"]
        ):
            return {"rows": []}
        start, end = timestamp(query["start"]), timestamp(query["end"])
        groups = [GROUP_LABELS[group] for group in query["groupBy"]]
        values = VALUES[query.get("dimension", "MAX_CONCURRENTVIEWERS")]
        return {
            "rows": [[minute, *groups, value]
                     for minute, value in zip(SAMPLES, values) if start <= minute < end]
        }

    with TemporaryDirectory() as directory:
        key = Path(directory, "synthetic-key")
        key.write_text("fixture-key", encoding="ascii")
        env = {
            "BITMOVIN_ANALYTICS_API_KEY_FILE": str(key),
            "BITMOVIN_ANALYTICS_AUDIENCE_LABEL": "Fixture audience",
            "BITMOVIN_ANALYTICS_LICENSE_KEY": "fixture-license",
            "BITMOVIN_ANALYTICS_ORG_ID": "fixture-organization",
        }
        with ThreadingHTTPServer(("0.0.0.0", 8080), Handler) as server:
            server.analytics = Analytics(env, fetch=synthetic_fetch)
            server.serve_forever()


if __name__ == "__main__":
    main(sys.argv[1])
