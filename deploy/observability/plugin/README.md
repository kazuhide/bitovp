# Bitmovin playback data source

The Grafana image bundles the published Bitmovin Analytics plugin v1.8.0. The image build verifies the archive at revision `cea9b550cca070c0887d55a0cf857f2737423838`. For an existing self-managed Grafana, export the same plugin from the repository root:

```sh
docker build --target plugin --output type=local,dest=./plugin-export \
  -f deploy/observability/Dockerfile deploy/observability
```

Install the exported `bitmovin-analytics-datasource/` directory under the server's plugins directory. Retain its license file. Allow this specific unsigned plugin in the server configuration and restart Grafana. Point the playback data source at the private analytics gateway reachable from that server. Retain `access: proxy`, UID `bitovp-analytics` and the nonsecret placeholder in the supplied provisioning YAML. One Grafana organization and gateway serve one audience license within one Bitmovin organization. All users with access to the data source can query supported metrics for that license.

The gateway reads the API credential from its mounted file as UID 65534. Supply a dedicated Analytics read credential and a secret file readable by the container user. The server fixes the organization and license. Player instrumentation must send the selected run's encoding ID in `VIDEO_ID` or the configured `CUSTOM_DATA_n` field. Use a dedicated production or preview license. The displayed audience label describes that license.

The dashboard sends one encoding per query. A record with no encoding ID produces no playback samples. The gateway accepts one-minute queries for up to three hours and can group by country, browser, device class or CDN. License lists in the editor show the configured local alias. Provider authorization is exercised when querying a metric.

The adapter requests completed UTC minutes and caches successful queries for up to 55 seconds. It passes observed zeroes through and supplies explicit nulls for missing buckets in a nonempty series. The stock plugin accepts these nulls without applying its own zero padding. A completely empty provider response stays empty. Provider failures produce a panel query error. The gateway never connects to Bitmovin for local unit tests.

[Upstream data source](https://github.com/bitmovin/analytics-grafana-datasource/tree/cea9b550cca070c0887d55a0cf857f2737423838) · [Bitmovin Grafana guide](https://developer.bitmovin.com/playback/docs/integrating-bitmovin-analytics-with-grafana)
