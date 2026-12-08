# Bitmovin playback data source

The Grafana image packages Bitmovin Analytics plugin v1.8.0 from the verified upstream archive at revision `cea9b550cca070c0887d55a0cf857f2737423838`. A small build-time change lets the plugin tell the private gateway when a selected time range is rolling. The supplied data source enables this with `jsonData.bitovpRangeContext: true`. The gateway consumes the hint locally, so Bitmovin receives the usual absolute query bounds. For an existing self-managed Grafana, export the same plugin from the repository root:

```sh
docker build --target plugin --output type=local,dest=./plugin-export \
  -f deploy/observability/Dockerfile deploy/observability
```

Install the exported `bitmovin-analytics-datasource/` directory under the server's plugins directory. Retain its license file. Allow this specific unsigned plugin in the server configuration and restart Grafana. Point the playback data source at the private analytics gateway reachable from that server. Retain `access: proxy`, UID `bitovp-analytics` and the nonsecret placeholder in the supplied provisioning YAML. One Grafana organization and gateway serve one audience license within one Bitmovin organization. All users with access to the data source can query supported metrics for that license.

The gateway reads the API credential from its mounted file as UID 65534. Supply a dedicated Analytics read credential and a secret file readable by the container user. The server fixes the organization and license. Player instrumentation must send the selected run's encoding ID in `VIDEO_ID` or the configured `CUSTOM_DATA_n` field. Use a dedicated production or preview license. The displayed audience label describes that license.

The dashboard sends one encoding per query. A record with no encoding ID produces no playback samples. The gateway accepts one-minute queries for up to three hours and can group by country, browser, device class or CDN. License lists in the editor show the configured local alias. Provider authorization is exercised when querying a metric.

Set `BITMOVIN_ANALYTICS_QUERY_INTERVAL_SECONDS` in the gateway environment to control the minimum interval between repeated playback queries (default 60, range 10–3600 seconds). This also applies to rolling live windows. The dashboard refresh determines when Grafana asks the gateway for data. New observations can appear on the first refresh after the reuse interval expires. The provider query uses completed UTC minutes. It passes observed zeroes through and supplies explicit nulls for missing buckets in a nonempty series. The plugin accepts these nulls without applying its own zero padding. A completely empty provider response stays empty. Provider failures produce a panel query error until the next eligible retry. The gateway never connects to Bitmovin for local unit tests.

The minimum time-series bucket supported by the Query API and plugin is one minute. A shorter repeat interval can pick up late-arriving playback data within an existing bucket. [Bitmovin SDK interval definition](https://github.com/bitmovin/bitmovin-api-sdk-javascript/blob/main/src/models/AnalyticsInterval.ts) · [Plugin intervals](https://github.com/bitmovin/analytics-grafana-datasource/blob/cea9b550cca070c0887d55a0cf857f2737423838/src/utils/intervalUtils.ts)

[Upstream data source](https://github.com/bitmovin/analytics-grafana-datasource/tree/cea9b550cca070c0887d55a0cf857f2737423838) · [Bitmovin Grafana guide](https://developer.bitmovin.com/playback/docs/integrating-bitmovin-analytics-with-grafana)
