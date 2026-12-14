# VOD work order intake

Open **VOD jobs → Import work orders** as an organization operator. Select a saved VOD template or include its UUID in each order. Upload a UTF-8 XML or JSON document with up to 40 orders and 256 KiB of data. Preview displays the effective region, priority, output prefix, operation count and blockers. **Queue encoding** submits an individual previewed order through the standard VOD job API.

## Queue and resume a batch

**Queue all eligible orders** submits reviewed rows in document order, one at a time. Each accepted row can incur encoding charges. Rows with validation errors and confirmed jobs are skipped. Submission stops on the first error or uncertain response. Accepted jobs keep their links. A replayed job in `ERROR`, `QC_FAILED`, `CANCELED` or `DRAFT` stops dispatch. Its link opens the existing job for review and it stays outside the queued count. Leaving the page stops further launches, and the current request may still complete. Preview again after navigating back.

Preview and submit check every Azure account saved with the template, including a single input or output. If several credentials share a container name, the job also records the verified account for each destination. If an account changes, review the template and save the intended sources and destinations. Preview the original document again. Check existing job links before authorizing any new launches.

After validation the server locks the batch and reconciles its other rows. It saves the row digest, job and creation receipt in one database transaction. A validation failure leaves no new launch record. Queue delivery happens after that transaction. A second tab holding an old preview cannot advance past a missing receipt, failed job or uncertain delivery. If recovery cannot complete, links from the same verified batch remain available for inspection. Refresh the preview after restoring connectivity and browser storage.

A managed launch records queue delivery after the VOD API returns HTTP 201. While a job is still `QUEUED`, continuing requires both the server record and the acknowledgement received by the open page. A replayed `QUEUED` receipt can exist before the queue accepts the job. In this case, the job link stays available, the queued count excludes it, and the batch pauses. Check the existing job and preview again. A worker update to `RUNNING`, `AWAITING_QC` or `FINISHED` confirms acceptance. If delivery failed, use the existing job’s retry action. A retry or QC override invalidates the original delivery acknowledgement, even if the job ID stays the same. Wait for the worker to start the new attempt and preview again. If a job was canceled or deleted, review the remaining orders before submitting a separate document. Exclude all previously accepted orders to avoid duplicate charges.

To resume, preview the same document with the original organization, operator, format, mapping, default template and AISA selection. The server recovers the batch across tabs and browsers. Each row is checked against the original launch digest and the normal VOD receipt before templates are refreshed. If the response was lost and the server has no job on record, only the original row can be retried with its original launch digest and request key. The retry excludes new rows. A conflicting or temporarily unavailable receipt pauses the entire batch. A previously observed job link remains available for inspection even if the status lookup fails. Preview again to confirm its status before continuing. A template change rejected before the first launch can be reviewed again.

Preview registers a batch identity. The database stores a hash of the inputs, a random batch seed, submitted row keys and digests, and the job IDs confirmed after enqueue. Original files and pricing estimates stay out of this record. The tab keeps a local copy of the row digests and observed job IDs to protect in-flight requests across upgrades. Changing pricing alone preserves the batch. Editing any document text, including whitespace, can create a new batch and allow new charges. Keep the original file for recovery. For a deliberate repeat, use a new document containing only the intended orders with new IDs.

If the browser cannot read or save receipts, keep the page open. It can retain attempted rows and known job links for the same operator and document, including a job recovered from another tab. These links are for inspection only. Restore browser storage and preview again before sending more orders. After both the page and its tab data are lost, only the server record remains. Reconcile any unanswered request against the job list before resubmitting.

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

Select the test label when preparing a new trial batch to identify it on the operations dashboard. Changing the label starts a different batch and can incur another charge. Reuse the original selection to resume. Existing template labels are retained.

For outputs that accept an ACL, intake fills an omitted grant with PRIVATE on the launched copy. It checks the compiled destinations, including mirrors, reports and AISA, before issuing a launch digest. The template is unchanged. Transports such as Azure and SFTP manage access externally. Set BITOVP_WORK_ORDER_REQUIRE_PRIVATE_ACL=1 on the web process to also block those transports. These checks apply to individual and bulk intake.

Operators can open a completed work order job to inspect the current object ACLs for up to 24 fixed filenames on supported S3-compatible connections. The application requires read access to the object ACL. Missing permissions, changed credentials, dynamically generated segments and unsupported storage cannot establish a private result. Bucket policy and public reachability are outside this check. The read does not change grants.

Encoding estimates use a declared source duration and modeled job factors, including the input format and bitrate bands, explicit supported output dimensions and codec presets, and pass count. For example, a template with video width unset leaves the total unknown when the width cannot be derived. A supplied contract unit rate converts the estimate to USD. AISA scenarios use either the contractual seven-minute addend per input minute or the published AISA usage rate with the entered remaining allowance. The scenarios represent the whole imported batch repeated at the entered monthly frequency. Compatible progressive S3 destinations can be proposed for existing delivery mirror support. Savings cover repeated encoding units for an identical processing layout.

[Bitmovin encoding calculation methodology](https://legal.bitmovin.com/legal/emcm) · [Bitmovin public prices](https://bitmovin.com/pricing/)
