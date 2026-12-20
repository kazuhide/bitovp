import { webcrypto } from "node:crypto";
import { beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "./api";
import { createSubmissionClient } from "./creation-submission";
import { canonicalCreateRequestJson } from "./creation-submission-contract";
import { creationIntentDigest, sha256 } from "./creation-submission-digest";

const identity = ["org", "user", "live", "wizard:preset:moq"];
const options = {
	currentLiveWizard: true,
	protectWizard: true,
	draftDigest: "a".repeat(64),
	generatedParent: "live/00000000-0000-4000-8000-000000000221",
} as const;
const request = {
	plan: { name: "Unpublished title", streamKey: "Never save this" },
};
const other = { plan: { name: "Another intent" } };
const channel = { id: "00000000-0000-4000-8000-000000000551" };
const send = vi.fn();
const reload = (scope = identity, beforeSend?: () => void) =>
	createSubmissionClient(scope, { storage: sessionStorage, send, beforeSend });
const payload = (index: number) => JSON.parse(send.mock.calls[index]?.[1].body);
const key = (index: number) =>
	send.mock.calls[index]?.[1].headers["Idempotency-Key"];
const inspect = (requestKey: string, intent?: unknown, equivalent?: unknown) =>
	reload().recoverReservedLive(
		intent,
		undefined,
		equivalent,
		undefined,
		requestKey,
	);
const missing = new ApiError(404, "not found", {
	code: "CREATE_REQUEST_NOT_FOUND",
});

beforeEach(() => {
	vi.stubGlobal("crypto", webcrypto);
	sessionStorage.clear();
	send.mockReset().mockRejectedValue(new Error("lost"));
});

it.each([
	"ordinary",
	"reserved",
	"legacy",
	"prior current",
] as const)("inspects only the original %s receipt after reload, edits and a miss", async (kind) => {
	const current = kind === "ordinary" || kind === "reserved";
	await expect(
		reload().submit(
			request,
			undefined,
			current
				? { ...options, reservedLive: kind === "reserved" }
				: { currentLiveWizard: true },
		),
	).rejects.toThrow("lost");
	const stored = sessionStorage.key(0);
	if (!stored) throw new Error("missing receipt");
	if (kind === "legacy") {
		const previous = JSON.parse(sessionStorage.getItem(stored) ?? "");
		delete previous.pending[0].currentLiveReceipt;
		sessionStorage.setItem(stored, JSON.stringify(previous));
	}
	expect(JSON.stringify(sessionStorage)).not.toContain(request.plan.streamKey);
	expect(JSON.stringify(sessionStorage)).not.toContain(request.plan.name);
	expect(reload().liveWizardRequests()).toEqual([
		{
			requestKey: key(0),
			kind: kind === "prior current" ? "ordinary" : kind,
			lookupMiss: false,
		},
	]);
	expect(
		reload(["org", "user", "live", "wizard:new"]).liveWizardRequests(),
	).toEqual([]);
	expect(
		reload(["org", "other", "live", "wizard:preset:moq"]).liveWizardRequests(),
	).toEqual([]);
	await expect(reload().submit(other, undefined, options)).rejects.toThrow(
		"pendingReservation",
	);
	expect(send).toHaveBeenCalledTimes(1);
	send.mockRejectedValueOnce(missing);
	await expect(inspect(key(0))).rejects.toThrow("pendingReservation");
	await expect(reload().submit(other, undefined, options)).rejects.toThrow(
		"pendingReservation",
	);
	send.mockResolvedValueOnce(channel);
	await expect(inspect(key(0))).resolves.toEqual(
		current
			? {
					...channel,
					draftDigest: options.draftDigest,
					generatedParent: options.generatedParent,
				}
			: channel,
	);
	expect(send).toHaveBeenCalledTimes(3);
	for (const index of [1, 2]) {
		expect(key(index)).toBe(key(0));
		expect(payload(index)).toEqual({
			mode: "inspectLiveCreation",
			requestDigest: await sha256(canonicalCreateRequestJson(request)),
		});
	}
	expect(reload().liveWizardRequests()).toEqual([]);
});

const numeric = {
	plan: { ...request.plan, customData: { "2": "second", "10": "tenth" } },
};

it.each([
	"exact",
	"equivalent",
])("uses the wire digest of the %s restored intent for an older ordinary receipt", async (kind) => {
	const wire = await sha256(canonicalCreateRequestJson(numeric));
	const intent = await creationIntentDigest(numeric);
	expect(wire).not.toBe(intent);
	await expect(
		reload().submit(numeric, undefined, { currentLiveWizard: true }),
	).rejects.toThrow("lost");
	const conflict = new ApiError(409, "conflict", {
		code: "CREATE_REQUEST_CONFLICT",
	});
	send.mockRejectedValueOnce(conflict);
	await expect(inspect(key(0), other)).rejects.toBe(conflict);
	expect(payload(1)).toEqual({
		mode: "inspectLiveCreation",
		requestDigest: intent,
	});
	await expect(reload().submit(numeric, undefined, options)).rejects.toThrow(
		"pendingReservation",
	);
	send.mockResolvedValueOnce(channel);
	const result =
		kind === "exact"
			? await inspect(key(0), numeric)
			: await inspect(key(0), other, numeric);
	expect(result.id).toBe(channel.id);
	expect(payload(2)).toEqual({
		mode: "inspectLiveCreation",
		requestDigest: wire,
	});
	expect(key(1)).toBe(key(0));
	expect(key(2)).toBe(key(0));
	expect(reload().liveWizardRequests()).toEqual([]);
});

it("upgrades an old ordinary receipt on an identical retry after a miss, even if the reply is lost", async () => {
	await expect(
		reload().submit(numeric, undefined, { currentLiveWizard: true }),
	).rejects.toThrow("lost");
	send.mockRejectedValueOnce(missing);
	await expect(inspect(key(0))).rejects.toThrow("pendingReservation");
	await expect(reload().submit(other, undefined, options)).rejects.toThrow(
		"pendingReservation",
	);
	await expect(
		reload().submit(numeric, undefined, {
			...options,
			generatedParent: "live/custom/output",
		}),
	).rejects.toThrow("storage");
	expect(send).toHaveBeenCalledTimes(2);
	await expect(reload().submit(numeric, undefined, options)).rejects.toThrow(
		"lost",
	);
	expect(key(2)).toBe(key(0));
	expect(payload(2)).toEqual(numeric);
	expect(reload().liveWizardRequests()).toEqual([
		{ kind: "ordinary", requestKey: key(0), lookupMiss: false },
	]);
	expect(JSON.stringify(sessionStorage)).not.toContain("second");
	send.mockResolvedValueOnce(channel);
	const recovered = await inspect(key(0));
	expect(recovered.generatedParent).toBe(options.generatedParent);
	// The same wire plan cannot prove which original form draft was sent.
	expect(recovered.draftDigest).toBeUndefined();
	expect(key(3)).toBe(key(0));
	expect(payload(3)).toEqual({
		mode: "inspectLiveCreation",
		requestDigest: await sha256(canonicalCreateRequestJson(numeric)),
	});
});

it.each([
	"duplicate key",
	"different wire digest",
])("never retries ambiguous wizard records (%s)", async (reason) => {
	await expect(
		reload().submit(numeric, undefined, { currentLiveWizard: true }),
	).rejects.toThrow("lost");
	const stored = sessionStorage.key(0);
	if (!stored) throw new Error("missing receipt");
	const saved = JSON.parse(sessionStorage.getItem(stored) ?? "");
	saved.pending[0].lookupMiss = true;
	if (reason === "duplicate key") saved.pending.push({ ...saved.pending[0] });
	else
		saved.pending[0].wizardDigest = await sha256(
			canonicalCreateRequestJson(other),
		);
	sessionStorage.setItem(stored, JSON.stringify(saved));
	if (reason === "duplicate key")
		await expect(inspect(key(0), numeric)).rejects.toThrow(
			"pendingReservation",
		);
	await expect(reload().submit(numeric, undefined, options)).rejects.toThrow(
		"pendingReservation",
	);
	expect(send).toHaveBeenCalledTimes(1);
});

it.each([
	false,
	true,
])("allows only a manual identical retry after a miss (reserved=%s)", async (reservedLive) => {
	const check = { ...options, reservedLive };
	await expect(reload().submit(request, undefined, check)).rejects.toThrow(
		"lost",
	);
	await expect(reload().submit(request, undefined, check)).rejects.toThrow(
		"pendingReservation",
	);
	send.mockRejectedValueOnce(missing);
	await expect(inspect(key(0))).rejects.toThrow("pendingReservation");
	expect(send).toHaveBeenCalledTimes(2);
	send.mockResolvedValueOnce(channel);
	await expect(reload().submit(request, undefined, check)).resolves.toEqual(
		channel,
	);
	expect(payload(2)).toEqual(request);
	expect(key(2)).toBe(key(0));
	expect(reload().liveWizardRequests()).toHaveLength(0);
});

it.each([
	400, 403, 404, 409, 422,
])("clears an explicit initial %i rejection without clearing a prior unknown", async (status) => {
	const rejected = new ApiError(status, "rejected");
	send.mockRejectedValueOnce(rejected);
	await expect(reload().submit(request, undefined, options)).rejects.toBe(
		rejected,
	);
	expect(reload().liveWizardRequests()).toEqual([]);
	await expect(reload().submit(other, undefined, options)).rejects.toThrow(
		"lost",
	);
	send.mockRejectedValueOnce(missing);
	await expect(inspect(key(1))).rejects.toThrow("pendingReservation");
	send.mockRejectedValueOnce(rejected);
	await expect(reload().submit(other, undefined, options)).rejects.toBe(
		rejected,
	);
	expect(reload().liveWizardRequests()).toEqual([
		{ kind: "ordinary", requestKey: key(1), lookupMiss: false },
	]);
});

it.each([
	["raw import", undefined],
	["editable import or AISA", { currentLiveWizard: true }],
	["reserved import", { currentLiveWizard: true, reservedLive: true }],
] as const)("unblocks normal creation after a rejected %s in the same wizard", async (_, compatibility) => {
	const scope = ["org", "user", "live", "wizard:new"];
	const rejection = new ApiError(422, "invalid schedule");
	send.mockRejectedValueOnce(rejection);
	await expect(
		reload(scope).submit(request, undefined, compatibility),
	).rejects.toBe(rejection);
	expect(reload(scope).liveWizardRequests()).toEqual([]);
	send.mockResolvedValueOnce(channel);
	await expect(
		reload(scope).submit(other, undefined, options),
	).resolves.toEqual(channel);
	expect(key(1)).not.toBe(key(0));
});

it("retains an unresolved import when another import is rejected", async () => {
	await expect(reload().submit(request)).rejects.toThrow("lost");
	const prior = reload().liveWizardRequests();
	expect(prior).toHaveLength(1);
	send.mockRejectedValueOnce(new ApiError(422, "invalid schedule"));
	await expect(reload().submit(other)).rejects.toThrow("invalid schedule");
	expect(reload().liveWizardRequests()).toEqual(prior);
	await expect(reload().submit(other, undefined, options)).rejects.toThrow(
		"pendingReservation",
	);
	expect(send).toHaveBeenCalledTimes(2);
});

it("keeps ambiguous responses and access failures until an explicit deletion", async () => {
	send.mockRejectedValueOnce(
		new ApiError(409, "conflict", { code: "CREATE_REQUEST_CONFLICT" }),
	);
	await expect(reload().submit(request, undefined, options)).rejects.toThrow(
		"conflict",
	);
	for (const status of [403, 404, 409, 410, 500]) {
		send.mockRejectedValueOnce(new ApiError(status, "unknown"));
		await expect(inspect(key(0))).rejects.toThrow("unknown");
		expect(reload().liveWizardRequests()).toHaveLength(1);
	}
	send.mockRejectedValueOnce(
		new ApiError(410, "removed", { code: "CREATE_REQUEST_GONE" }),
	);
	await expect(inspect(key(0))).rejects.toMatchObject({
		reason: "removedReceipt",
		removed: { draftDigest: options.draftDigest },
	});
	expect(reload().liveWizardRequests()).toEqual([]);
	await expect(reload().submit(request, undefined, options)).rejects.toThrow(
		"removedReceipt",
	);
	expect(
		send.mock.calls.filter(
			(_, index) => payload(index).mode !== "inspectLiveCreation",
		),
	).toHaveLength(1);
});

it("does not dispatch when saving the wire receipt or checking current input fails", async () => {
	const set = Storage.prototype.setItem;
	const fail = vi
		.spyOn(Storage.prototype, "setItem")
		.mockImplementation(function (this: Storage, name, value) {
			if (JSON.parse(value).pending.length) throw new Error("quota");
			set.call(this, name, value);
		});
	try {
		await expect(reload().submit(request, undefined, options)).rejects.toThrow(
			"storage",
		);
	} finally {
		fail.mockRestore();
	}
	expect(reload().liveWizardRequests()).toEqual([]);
	await expect(
		reload(identity, () => {
			throw new Error("stale input");
		}).submit(request, undefined, options),
	).rejects.toThrow("stale input");
	expect(reload().liveWizardRequests()).toEqual([]);
	expect(send).not.toHaveBeenCalled();
});

it("retains the old scope's receipt if identity changes while inspection is pending", async () => {
	await expect(reload().submit(request, undefined, options)).rejects.toThrow(
		"lost",
	);
	let verified = true;
	send.mockImplementationOnce(async () => {
		verified = false;
		return channel;
	});
	const client = reload(identity, () => {
		if (!verified) throw new Error("identity changed");
	});
	await expect(
		client.recoverReservedLive(
			undefined,
			undefined,
			undefined,
			undefined,
			key(0),
		),
	).rejects.toThrow("identity changed");
	expect(reload().liveWizardRequests()).toHaveLength(1);
});

it("makes at most one creation when two different plans race hashing", async () => {
	const results = await Promise.allSettled([
		reload().submit(request, undefined, options),
		reload().submit(other, undefined, options),
	]);
	expect(
		results.map((x) => x.status === "rejected" && x.reason.message).sort(),
	).toEqual(["lost", "pendingReservation"]);
	expect(send).toHaveBeenCalledTimes(1);
	expect(reload().liveWizardRequests()).toHaveLength(1);
});
