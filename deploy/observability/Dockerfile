# Build the published Bitmovin plugin once for bundled and existing Grafana installations.
FROM python:3.13-alpine@sha256:758d04216452bb905dc25d2c34792b88c111eb4306b754a4cabb655293fca8a5 AS upstream
ADD --checksum=sha256:767e5d709348a91bd92ce1f3c37ee4b59dc3da78eaa59318fc4db44d5b008e7c https://codeload.github.com/bitmovin/analytics-grafana-datasource/tar.gz/cea9b550cca070c0887d55a0cf857f2737423838 /tmp/plugin.tar.gz
RUN mkdir /plugin && tar -xzf /tmp/plugin.tar.gz --strip-components=2 -C /plugin \
    analytics-grafana-datasource-cea9b550cca070c0887d55a0cf857f2737423838/dist/
COPY plugin/add-range-context.py /tmp/add-range-context.py
COPY plugin/range-context.js /tmp/range-context.js
RUN python /tmp/add-range-context.py /plugin/module.js && rm /plugin/module.js.map

FROM scratch AS plugin
COPY --from=upstream /plugin /bitmovin-analytics-datasource/

FROM grafana/grafana:13.3.0@sha256:488984b716c0862639f91a698adbe2862677a5a07bad42da5f03f3030883b205
ENV GF_PATHS_PLUGINS=/opt/bitovp/grafana/plugins \
    GF_PLUGINS_ALLOW_LOADING_UNSIGNED_PLUGINS=bitmovin-analytics-datasource
COPY --from=plugin / /opt/bitovp/grafana/plugins/
COPY --chmod=0555 grafana-entrypoint.sh /usr/local/bin/bitovp-grafana-entrypoint
ENTRYPOINT ["/usr/local/bin/bitovp-grafana-entrypoint"]
