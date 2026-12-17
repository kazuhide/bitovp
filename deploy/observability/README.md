# Optional Grafana dashboards

Use Grafana to compare an airing's encoder input, packaging, and viewer experience on one UTC timeline. bitovp works independently of Grafana. Completing this setup adds an **Open in Grafana** link on a live channel with a current or last run.

## Choose a layout

| Layout | Heartbeat data | Deployment |
| --- | --- | --- |
| Same Docker host | Existing bitovp PostgreSQL | Use `compose.yaml` and `compose.cohost.yaml`. |
| Separate monitoring host | Same views over private TLS connectivity | Use `compose.yaml` on the monitoring host. |
| Existing self-managed Grafana | Same views or the archive | Import the dashboard and provision its two data sources on the customer's Grafana. |
| Independent history | Dedicated monitoring database | Add the [optional archive](archive/README.md) to retain transferred samples during a bitovp outage. |

Grafana's own configuration and users are stored separately. The bundled single-instance evaluation uses a persistent volume for SQLite. For production, configure Grafana's supported external PostgreSQL or MySQL database using a site-specific Compose override. A dedicated logical database on an existing PostgreSQL server is sufficient. Give the Grafana configuration writer separate credentials from the heartbeat reader.

## Install the bundled Grafana

1. Follow the [PostgreSQL provisioning guide](sql/README.md) to create a dedicated reader for **one bitovp organization**. Only its permitted monitoring views should be accessible. Keep PostgreSQL on a private network. For same-host deployments, identify the network of the intended bitovp PostgreSQL container with `docker inspect`. The standard customer helper uses the project name `bitovp-customer-<customer>`.
2. From `deploy/observability/`, copy `.env.example` to a private location outside the checkout. Set the reader connection, browser-facing `GRAFANA_PUBLIC_URL`, and an external file containing a unique initial Grafana administrator password. Restrict permissions on that file and make it readable to Grafana's container UID 472. Grafana checks this file at each startup and exits before database initialization if the file is unreadable or its password is blank or `admin`. The initial password applies when creating the administrator in a new Grafana database. Bind mounts used by Compose secrets preserve file permissions on Linux. For a private same-host installation using stock bitovp PostgreSQL, explicitly set `GRAFANA_HEARTBEAT_DB_SSLMODE=disable` and `BITOVP_DOCKER_NETWORK` to the bitovp network. For remote PostgreSQL use `verify-full` with a verifiable server hostname; if a private CA is needed, mount its certificate read-only and set `GRAFANA_HEARTBEAT_DB_CA_FILE` to the path **inside** Grafana.
3. Run the monitoring stack as a separate Compose project. Use a distinct project name and loopback port per customer. Run from this directory:

```sh
docker compose --env-file /private/monitor.env -p bitovp-monitor \
  -f compose.yaml -f compose.cohost.yaml up -d --build
```

For a remote deployment, omit `-f compose.cohost.yaml`. Both services use their own environment. Do not pass the bitovp application or migration environment files to this stack.

4. Log in at the configured URL and open **bitovp → bitovp live operations**. To enable the per-run link from bitovp, set `GRAFANA_PUBLIC_URL` and `GRAFANA_BITOVP_ORG_ID` **in the bitovp web environment** and recreate its web service. Set the organization UUID to the same bitovp organization bound to the monitoring database reader. Only members viewing that organization receive the link. An unset organization or an invalid URL hides it. Setting a URL does not start containers or trigger a connectivity check. The link preserves the hostname, port and any subpath. For example, a setup under `https://monitor.example.org/ops/grafana/` requires the reverse proxy to forward that path to Grafana's loopback port with the prefix preserved. Provision TLS, DNS and Grafana access for the selected hostname independently of the bitovp webhook.

## Enable VOD operations

Install the [VOD views and reader grants](sql/README.md#enable-vod-views) after the bitovp database has applied the File QC migration. Keep the datasource on the direct bitovp database. Then add `-f compose.vod.yaml` to the bundled Compose command and open **bitovp → bitovp VOD operations**. The Live dashboard remains available through its existing link.

In a self-managed Grafana, import or provision `vod-dashboards/bitovp-vod-ops.json` with the granted direct reader. For an archive-backed Live datasource, point the VOD dashboard's PostgreSQL bindings to a separate direct datasource for the same organization.

### Open matching jobs from Grafana

Refresh `sql/install-vod.sql` before provisioning this dashboard on an older installation. It adds an organization-scoped boolean to the existing job and File QC views. It does not expose label lists or object paths. The **VOD label** selector uses the exact, case-sensitive label `test`. Linked checks follow the job's label. Standalone checks and checks whose job has been removed are unlabelled. Billing always includes the account's test usage.

Set `GRAFANA_BITOVP_ORG_ID` in the web environment to the direct reader's organization. Select a job total, status, priority or QC count to open the same UTC range, cohort and test filter in bitovp. Job outcomes can change between dashboard refreshes. The link carries filters only. It cannot change your organization or grant access.

Links default to the same web origin under `/vod/jobs`. When Grafana and the web app have separate origins, render a copy for the site and set `GRAFANA_VOD_DASHBOARD_DIR` in the Compose environment to its absolute directory. For self-managed installations, provision that rendered copy.

```sh
mkdir -p /absolute/private/vod-dashboards
python3 render-vod.py https://app.example.org > /absolute/private/vod-dashboards/bitovp-vod-ops.json
```

### Interpret the panels

- **VOD activity** uses retained submissions and recorded success timestamps in the selected UTC range. The submission cohort shows current statuses. The success-rate denominator consists of finished, error and QC-failed jobs.
- **Turnaround** uses the submitted scheduler priority and elapsed time from job creation to recorded success. Compare P50, P95 and the measured sample count with the selected target. Historical finish timestamps include the application's older approximations.
- **QC coverage** shows the VMAF gate and the two File QC directions. Only recorded verdicts contribute to the pass rate. A File QC pass with warnings counts as a pass and appears in its own column.
- **Billing** shows the selected account's recorded Bitmovin encoding-only billable minutes for overlapping UTC calendar days. Current-day records can settle later. The fetched timestamp shows when bitovp saved the snapshot. A missing or invalid observation stays unknown. The usage writer stores an all-zero vector when billing fields are absent. For an all-zero snapshot, matching signed class entries must sum to zero within each represented resolution to establish a recorded zero. Contract rates and a comparable input-duration basis are absent from these daily statistics.

To disable bundled VOD provisioning, omit `compose.vod.yaml` when recreating Grafana. The shared provider retains existing dashboard records by design. A Grafana administrator can manage the retained record. Remove the VOD grants separately when retiring VOD data access.

## Add playback data

For heartbeat only, leave the Bitmovin credentials unset. SQL panels remain available and playback queries report unavailable. To add playback, use the same Compose command with the extra file `-f compose.analytics.yaml` before `up`. Supply an external read API key file, the Bitmovin organization ID and a dedicated audience Analytics license. Mount the key so the gateway user (UID 65534) can read it. Label the license as production or preview. A dedicated license must contain only the audience represented by that label. Every viewer with data-source access can query its permitted data. The gateway supplies credentials on the server and restricts the organization, license, query types and correlation field.

Instrument the audience player with the Bitmovin Collector. Pass the run's encoding ID as `videoId` or, for an existing video ID convention, write the encoding ID into a dedicated custom-data slot and configure `BITMOVIN_ANALYTICS_CORRELATION_FIELD` accordingly. Ordinary bitovp HLS/DASH previews send the encoding ID when available and require the Bitmovin Player and Analytics configuration. MoQ previews use custom data 5 for the encoding ID and require their own preview license/configuration. Avoid treating an operator preview as audience traffic. See [plugin installation and query behavior](plugin/README.md).

The dashboard refreshes every 30 seconds. Heartbeat graphs combine Push and Poll for the selected broadcast. When both report a metric at the same provider time, the graphs prefer Push. They use Poll when the Push metric is missing. Minimum, mean, and maximum values stay together from one receipt. Packet increases use two readings from the same source and skip Poll intervals that overlap a usable Push interval for that counter. Push requires signed webhook ingress. [Ingress setup](../../docs/OPERATIONS.md#public-ingress)

The **Broadcast summary** shows status, start, recorded end and last retained receipt in UTC. A late Push notification or Poll write can arrive after the run ends. The receipt timestamp alone does not establish playback duration. The end appears once the run is stopped or has failed. Start uses the first retained input connection. When that time is unavailable, the **Run created** label identifies the stored creation time. Draft broadcasts show a dash for the start time. The summary follows the selected broadcast and remains visible when you zoom the charts.

Drag across a chart to zoom in and use the dashboard time picker or zoom-out button to widen the range. Heartbeat graphs break lines at missing values and between observations more than 90 seconds apart. **Recent heartbeat receipts** lists the latest 100 deliveries or writes by receipt time in the selected range, including repeat deliveries. Select a narrower historical range to inspect earlier receipts. Ordinary Poll retention is seven days per channel during active pruning. [Grafana time range controls](https://grafana.com/docs/grafana/latest/visualizations/dashboards/use-dashboards/#set-dashboard-time-range)

Playback uses completed one-minute buckets. Set `BITMOVIN_ANALYTICS_QUERY_INTERVAL_SECONDS` in the monitoring environment to control how often the gateway repeats a playback query (default 60, range 10–3600 seconds). For example, `120` lets the heartbeat panels refresh every 30 seconds while playback queries for the same live view reuse results for two minutes. Recreate the analytics service after changing the setting. The gateway queries on demand when Grafana requests data. Empty and incomplete buckets remain gaps. Compare the times in **Recent heartbeat receipts** and **Playback breakdowns → Latest playback minute** before interpreting an apparent drop. Playback queries support a window of up to three hours. Broadcast history and heartbeat log links open the full recorded run. Zoom in for playback analytics on longer runs. The quick link in the channel header keeps the last 30 minutes for an ended broadcast.

### Enable playback in Live run details

Live run details can use the same private Analytics gateway as Grafana. Heartbeat charts work independently. Point the web service at **one gateway dedicated to the selected bitovp organization and its production audience**. The gateway must serve the alias `bitovp` with `BITMOVIN_ANALYTICS_AUDIENCE_LABEL=Production`. A preview or unrecognized label leaves playback unlinked. The label is an operator declaration. Use a separate license for operator previews and never mix gateways for different audiences behind one address.

Keep the read credential, license key and Bitmovin organization ID on the gateway. In the **web** environment set `GRAFANA_BITOVP_ORG_ID` to the corresponding bitovp organization UUID. Set `BITOVP_ANALYTICS_GATEWAY_URL` to the gateway origin reachable from web, without a path, credentials, query or fragment. Match `BITMOVIN_ANALYTICS_QUERY_INTERVAL_SECONDS` to the gateway setting. For example, a native web service can use `http://127.0.0.1:18080` if the monitoring Compose override binds the analytics service to `127.0.0.1:18080:8080` on that host. For remote access use a private HTTPS endpoint.

For separate Compose projects on one host, create a dedicated network with `docker network create --internal bitovp-run-metrics`. Include this override in the monitoring project, and a second copy with the service name changed from `analytics` to `web` in the bitovp project. Give each customer a separate network. Keep the default networks so both services retain their existing connections.

```yaml
services:
  analytics:
    networks: [default, run_metrics]
networks:
  run_metrics:
    external: true
    name: bitovp-run-metrics
```

Set `BITOVP_ANALYTICS_GATEWAY_URL=http://analytics:8080` in the web environment for this network. Recreate both services with their respective overrides. The gateway has no end-user authentication. Keep it inaccessible from public networks.

Expand the detailed graphs on a broadcast with audience traffic. The web service checks the audience before querying completed minutes for that run’s encoding ID. Compare rebuffering and peak viewers with the same broadcast and UTC range in Grafana. To disable this integration, clear the web gateway URL and recreate web.

## Existing Grafana and rollback

Install the [pinned Bitmovin plugin](plugin/README.md) in a compatible self-managed Grafana (bundled version 13.3.0). Run the gateway privately from `analytics/Dockerfile` when adding playback. Import `dashboards/bitovp-live.json`, or use the dashboard provider YAML. Provision `bitovp-heartbeat` and `bitovp-analytics` from `provisioning/datasources/bitovp.yaml` using the organization's database credentials and internal gateway address. Adjust both provisioning files' organization ID when using an existing Grafana organization. Keep dashboard UID `bitovp-live` and the datasource UIDs to preserve links. A separate Grafana organization and restricted data sources are needed for each distinct customer access boundary.

To hide the link, clear `GRAFANA_PUBLIC_URL` in the bitovp web environment and recreate the web service. The monitoring project can be stopped separately using the same project name and Compose files with `down`. Its persistent volume is kept. Reuse the same project and volume when restarting.

[Bitmovin Grafana plugin](https://developer.bitmovin.com/playback/docs/integrating-bitmovin-analytics-with-grafana) · [Grafana database options](https://grafana.com/docs/grafana/latest/setup-grafana/installation/#supported-databases)
