# VOD work order intake

Open **VOD jobs → Import work orders** as an organization operator. Select a saved VOD template or include its UUID in each order. Upload a UTF-8 XML or JSON document with up to 40 orders and 256 KiB of data. Preview displays the effective region, priority, output prefix, operation count and blockers. **Queue encoding** submits an individual previewed order through the standard VOD job API.

The browser keeps a receipt for each queued row in the current tab. Reopening the
same document and job settings checks these receipts before showing the refreshed
preview. Rows with a confirmed receipt link to their existing jobs. A row whose
receipt cannot be verified stays blocked while the other rows remain available.
A template change that rejects the first queue attempt before creation lets you
preview and queue that row again.

## Standard document

The built-in mapping accepts a JSON order, an array of orders, a JSON object with an orders array, an XML workOrder, or an XML workOrders element containing order elements. For example, with a default VOD template selected:

    <workOrders>
      <order>
        <id>episode-04</id>
        <name>Example episode 4</name>
        <source>masters/episode-04.mov</source>
        <priority>90</priority>
        <durationSeconds>1800</durationSeconds>
        <inputCodec>ProRes</inputCodec>
        <inputBitrateMbps>160</inputBitrateMbps>
        <aisa>true</aisa>
      </order>
    </workOrders>

The ID must be unique in the batch and start with an ASCII letter or digit. It may also include dots, hyphens, and underscores. The source replaces the template master path while preserving its input resource. The template controls destinations and account settings. A supplied templateId takes precedence over the selected default. Optional outputPrefix, followed by the work order launch namespace, prefixes every output. Explicit priority is an integer from 0 to 100. AISA can be enabled for a selected order when its template defines the AISA output.

## Mapping another document format

Supply a version 1 mapping profile. The orders selector identifies the repeating XML elements or JSON array. An empty orders selector starts at the root. Field selectors are relative to each order. Use dot-delimited paths or slash-delimited paths with tilde escaping (tilde-one for slash and tilde-zero for tilde). XML attributes start with @. Use #text for the text of an element with attributes. A single mapped field must resolve to one value.

    {
      "version": 1,
      "orders": "Batch.Task",
      "fields": {
        "id": "@reference",
        "name": "Title",
        "templateId": "PresetUUID",
        "source": "Master",
        "durationSeconds": "Media.Duration",
        "inputCodec": "Media.Codec",
        "inputBitrateMbps": "Media.Mbps",
        "priority": "Queue",
        "aisa": "Editorial"
      },
      "priorityValues": { "expedited": 90 },
      "aisaValues": { "featured": true, "routine": false }
    }

For a template with separate video, audio, and sidecars, map each template source site explicitly under fields.sources. Keys are stream keys such as video-0 or audio-0. Some Dolby or HDR10+ sources also use a key ending in :metadata. A repeating set may not supply multiple paths to a single source site.

## Validation and estimates

Set BITOVP_WORK_ORDER_ALLOWED_REGIONS on the web process to a comma-separated list of provider region codes, such as AWS_AP_NORTHEAST_1. The intake checks the effective encoding and fallback regions, including Cloud Connect's internal region. With an allowlist, AUTO and unresolved regions are blocked. PUBLIC_READ destinations are blocked on intake. Preview and submit each re-evaluate the template and organization policy.

Encoding estimates use a declared source duration and modeled job factors, including the input format and bitrate bands, explicit supported output dimensions and codec presets, and pass count. For example, a template with video width unset leaves the total unknown when the width cannot be derived. A supplied contract unit rate converts the estimate to USD. AISA scenarios use either the contractual seven-minute addend per input minute or the published AISA usage rate with the entered remaining allowance. The scenarios represent the whole imported batch repeated at the entered monthly frequency. Compatible progressive S3 destinations can be proposed for existing delivery mirror support. Savings cover repeated encoding units for an identical processing layout.

[Bitmovin encoding calculation methodology](https://legal.bitmovin.com/legal/emcm) · [Bitmovin public prices](https://bitmovin.com/pricing/)
