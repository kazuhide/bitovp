import { randomBytes, randomUUID } from "node:crypto";
import { AesGcmCipher } from "@bitovp/core";
import {
	createBitmovinAccountStore,
	createPrismaClient,
	createTenantPrismaClient,
} from "@bitovp/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { requiredResetCategories } from "@/lib/reset-selection";
import {
	authorizeNativeCmafDispatch,
	claimNativeOperation,
	getNativeOperation,
	listNativeOperations,
	NativeOperationConflict,
	nativeOperationDispatchBudget,
	ownsNativeResource,
	recordNativeCmafCandidate,
	settleNativeCmafCreationReadback,
	settleNativeCmafDeletionReadback,
	settleNativeOperation,
} from "./native-account-journal";
import { deleteSelectedData } from "./selected-reset";

const adminUrl = process.env.BITOVP_TENANT_TEST_ADMIN_URL;
const runtimeUrl = process.env.BITOVP_TENANT_TEST_APP_URL;

describe.runIf(!!adminUrl && !!runtimeUrl)(
	"provider settings receipts under RLS",
	() => {
		const admin = createPrismaClient(adminUrl);
		const zonedUrl = runtimeUrl ? new URL(runtimeUrl) : undefined;
		zonedUrl?.searchParams.set("options", "-c TimeZone=America/New_York");
		const runtime = createPrismaClient(zonedUrl?.toString());
		const organizationId = randomUUID();
		const foreignOrganizationId = randomUUID();
		const tenant = createTenantPrismaClient(runtime, organizationId);
		const foreign = createTenantPrismaClient(runtime, foreignOrganizationId);
		const accounts = createBitmovinAccountStore(
			tenant,
			new AesGcmCipher(randomBytes(32)),
		);
		const foreignAccounts = createBitmovinAccountStore(
			foreign,
			new AesGcmCipher(randomBytes(32)),
		);
		let account: Awaited<ReturnType<typeof accounts.create>>;
		let alias: typeof account;
		let foreignAlias: typeof account;

		beforeAll(async () => {
			await admin.organization.createMany({
				data: [organizationId, foreignOrganizationId].map((id) => ({
					id,
					slug: id,
					name: "Provider settings fixture",
				})),
			});
			account = await accounts.create({
				label: "Studio",
				apiKey: "fixture-account",
			});
			alias = await accounts.create({
				label: "Alias",
				apiKey: "fixture-account",
			});
			foreignAlias = await foreignAccounts.create({
				label: "Foreign alias",
				apiKey: "fixture-account",
			});
		});

		afterAll(async () => {
			await tenant.nativeEncodingOperation.deleteMany();
			await foreign.nativeEncodingOperation.deleteMany();
			await tenant.bitmovinAccount.deleteMany();
			await foreign.bitmovinAccount.deleteMany();
			await admin.organization.deleteMany({
				where: { id: { in: [organizationId, foreignOrganizationId] } },
			});
			await Promise.all([admin.$disconnect(), runtime.$disconnect()]);
		});

		function attempt(targetId: string | null = null) {
			return {
				id: randomUUID(),
				bitmovinAccountId: account.id,
				scopeVersion: account.resourceScopeVersion,
				fingerprint: randomBytes(32).toString("hex"),
				action: targetId
					? ("start-watch-folder" as const)
					: ("create-ftp-input" as const),
				targetId,
			};
		}

		it("claims one dispatch per key, retains the response, and fences ownership by tenant", async () => {
			expect(
				await runtime.$queryRaw`SELECT current_setting('TimeZone') AS zone`,
			).toEqual([{ zone: "America/New_York" }]);
			const pending = attempt();
			await tenant.$executeRaw`
				INSERT INTO "NativeEncodingOperation"
				("id", "bitmovinAccountId", "scopeVersion", "action", "fingerprint", "state", "updatedAt")
				VALUES (
					${pending.id}::uuid, ${pending.bitmovinAccountId}::uuid,
					${pending.scopeVersion}::uuid, ${pending.action}, ${pending.fingerprint},
					'PENDING', CURRENT_TIMESTAMP
				)
			`;
			const defaulted = await getNativeOperation(tenant, pending.id);
			if (!defaulted) throw new Error("missing receipt with database defaults");
			expect(
				await nativeOperationDispatchBudget(tenant, defaulted),
			).toBeGreaterThan(0);
			const submission = attempt();
			const claims = await Promise.all([
				claimNativeOperation(tenant, submission),
				claimNativeOperation(tenant, submission),
			]);
			const [first] = claims.filter((claim) => claim.send);
			expect(claims.filter((claim) => claim.send)).toHaveLength(1);
			if (!first) throw new Error("missing dispatch");
			expect(
				await nativeOperationDispatchBudget(tenant, first.row),
			).toBeGreaterThan(0);
			expect(Math.abs(Date.now() - first.row.createdAt.getTime())).toBeLessThan(
				10_000,
			);
			expect(
				await nativeOperationDispatchBudget(foreign, first.row),
			).toBeNull();
			const providerId = randomUUID();
			await settleNativeOperation(tenant, first.row, {
				state: "ACCEPTED",
				providerId,
			});
			expect(await nativeOperationDispatchBudget(tenant, first.row)).toBeNull();
			await expect(
				claimNativeOperation(tenant, {
					...submission,
					fingerprint: randomBytes(32).toString("hex"),
				}),
			).rejects.toBeInstanceOf(NativeOperationConflict);
			const replay = await claimNativeOperation(tenant, submission);
			expect(replay).toMatchObject({
				send: false,
				row: { state: "ACCEPTED", providerId },
			});
			expect(
				await ownsNativeResource(
					tenant,
					submission,
					submission.action,
					providerId,
				),
			).toBe(true);
			expect(
				await ownsNativeResource(
					foreign,
					submission,
					submission.action,
					providerId,
				),
			).toBe(false);
			expect(await getNativeOperation(foreign, submission.id)).toBeNull();
			expect(
				await listNativeOperations(foreign, {
					bitmovinAccountId: account.id,
					scopeVersion: account.resourceScopeVersion,
				}),
			).toEqual([]);
		});

		it("serializes competing commands for a target and never resends an indeterminate operation", async () => {
			const target = randomUUID();
			const pending = attempt(target);
			const first = await claimNativeOperation(tenant, pending);
			const stop = { ...attempt(target), action: "stop-watch-folder" as const };
			await expect(claimNativeOperation(tenant, stop)).rejects.toThrow(
				"already running",
			);
			await tenant.nativeEncodingOperation.updateMany({
				where: { id: pending.id },
				data: { createdAt: new Date(0) },
			});
			expect(await nativeOperationDispatchBudget(tenant, first.row)).toBeNull();
			expect((await claimNativeOperation(tenant, stop)).send).toBe(true);
			const replay = await claimNativeOperation(tenant, pending);
			expect(replay).toMatchObject({ send: false, row: { state: "UNKNOWN" } });
			await expect(
				settleNativeOperation(tenant, first.row, {
					state: "ACCEPTED",
					providerId: target,
				}),
			).rejects.toBeInstanceOf(NativeOperationConflict);
		});

		it("fences CMAF ownership by representation and releases an unknown delete only on same-scope readback", async () => {
			const target = randomUUID();
			const child = randomUUID();
			const created = {
				...attempt(target),
				action: "create-cmaf-content-protection" as const,
			};
			const creation = await claimNativeOperation(tenant, created);
			await authorizeNativeCmafDispatch(tenant, creation.row);
			await settleNativeOperation(tenant, creation.row, {
				state: "ACCEPTED",
				providerId: child,
			});
			expect(
				await ownsNativeResource(
					tenant,
					created,
					created.action,
					child,
					target,
				),
			).toBe(true);
			expect(
				await ownsNativeResource(
					tenant,
					created,
					created.action,
					child,
					randomUUID(),
				),
			).toBe(false);
			const removal = await claimNativeOperation(tenant, {
				...attempt(target),
				action: "delete-cmaf-content-protection",
			});
			expect(
				await settleNativeCmafDeletionReadback(tenant, removal.row, child),
			).toBeUndefined();
			await authorizeNativeCmafDispatch(tenant, removal.row);
			await settleNativeOperation(tenant, removal.row, { state: "UNKNOWN" });
			const retry = { ...created, id: randomUUID() };
			await expect(claimNativeOperation(tenant, retry)).rejects.toThrow(
				"unresolved",
			);
			expect(
				await settleNativeCmafDeletionReadback(foreign, removal.row, child),
			).toBeUndefined();
			const confirmed = await settleNativeCmafDeletionReadback(
				tenant,
				removal.row,
				child,
			);
			expect(confirmed).toMatchObject({ providerId: child, state: "ACCEPTED" });
			const next = await claimNativeOperation(tenant, retry);
			expect(next.send).toBe(true);
			await settleNativeOperation(tenant, next.row, { state: "REJECTED" });
		});

		it("fences unresolved CMAF effects across saved account aliases and organization RLS", async () => {
			const target = randomUUID();
			const child = randomUUID();
			const proposal = {
				...attempt(target),
				action: "create-cmaf-content-protection" as const,
			};
			const sameTenant = {
				...proposal,
				id: randomUUID(),
				bitmovinAccountId: alias.id,
				scopeVersion: alias.resourceScopeVersion,
			};
			const differentTenant = {
				...proposal,
				id: randomUUID(),
				bitmovinAccountId: foreignAlias.id,
				scopeVersion: foreignAlias.resourceScopeVersion,
			};
			const claim = await claimNativeOperation(tenant, proposal);
			await Promise.all([
				expect(claimNativeOperation(tenant, sameTenant)).rejects.toBeInstanceOf(
					NativeOperationConflict,
				),
				expect(
					claimNativeOperation(foreign, differentTenant),
				).rejects.toBeInstanceOf(NativeOperationConflict),
			]);
			const candidate = {
				providerId: child,
				drmId: randomUUID(),
				encodingId: randomUUID(),
				muxingId: randomUUID(),
			};
			expect(
				await recordNativeCmafCandidate(foreign, claim.row, candidate),
			).toBe(false);
			expect(
				await authorizeNativeCmafDispatch(tenant, claim.row),
			).toBeGreaterThan(0);
			expect(
				await recordNativeCmafCandidate(tenant, claim.row, candidate),
			).toBe(true);
			expect(
				await recordNativeCmafCandidate(tenant, claim.row, {
					...candidate,
					providerId: randomUUID(),
				}),
			).toBe(false);
			expect(await getNativeOperation(tenant, proposal.id)).toMatchObject({
				cmafProtectionCandidate: candidate,
				providerId: null,
			});
			expect(
				await settleNativeCmafCreationReadback(tenant, claim.row, candidate),
			).toBeUndefined();
			await settleNativeOperation(tenant, claim.row, { state: "UNKNOWN" });
			await expect(
				claimNativeOperation(foreign, differentTenant),
			).rejects.toBeInstanceOf(NativeOperationConflict);
			expect(await getNativeOperation(foreign, proposal.id)).toBeNull();
			expect(
				await ownsNativeResource(
					tenant,
					proposal,
					proposal.action,
					child,
					target,
				),
			).toBe(false);
			expect(
				await ownsNativeResource(
					foreign,
					differentTenant,
					proposal.action,
					child,
					target,
				),
			).toBe(false);
			expect(
				await settleNativeCmafCreationReadback(tenant, claim.row, {
					...candidate,
					drmId: randomUUID(),
				}),
			).toBeUndefined();
			expect(
				await settleNativeCmafCreationReadback(foreign, claim.row, candidate),
			).toBeUndefined();
			expect(
				await settleNativeCmafCreationReadback(tenant, claim.row, candidate),
			).toMatchObject({ providerId: child, state: "ACCEPTED" });
			expect(
				await ownsNativeResource(
					tenant,
					proposal,
					proposal.action,
					child,
					target,
				),
			).toBe(true);
			expect(
				await ownsNativeResource(
					tenant,
					sameTenant,
					proposal.action,
					child,
					target,
				),
			).toBe(false);
			expect((await claimNativeOperation(foreign, differentTenant)).send).toBe(
				true,
			);
		});

		it("refuses to claim after the credential scope used by the preflight changes", async () => {
			const old = attempt();
			const first = await claimNativeOperation(tenant, old);
			const cmaf = {
				...attempt(randomUUID()),
				action: "create-cmaf-content-protection" as const,
			};
			const owned = await claimNativeOperation(tenant, cmaf);
			const competing = {
				...cmaf,
				id: randomUUID(),
				bitmovinAccountId: alias.id,
				scopeVersion: alias.resourceScopeVersion,
			};
			await tenant.nativeEncodingOperation.updateMany({
				where: { id: cmaf.id },
				data: { createdAt: new Date(0) },
			});
			expect(await claimNativeOperation(tenant, cmaf)).toMatchObject({
				send: false,
				row: { state: "REJECTED" },
			});
			expect(
				await nativeOperationDispatchBudget(tenant, first.row),
			).toBeGreaterThan(0);
			account = await accounts.update(account.id, {
				apiKey: "replacement-default-account",
			});
			expect(account.resourceScopeVersion).not.toBe(old.scopeVersion);
			expect(await nativeOperationDispatchBudget(tenant, first.row)).toBeNull();
			expect(await authorizeNativeCmafDispatch(tenant, owned.row)).toBeNull();
			await expect(
				claimNativeOperation(tenant, { ...old, id: randomUUID() }),
			).rejects.toThrow("account changed");
			expect((await claimNativeOperation(tenant, competing)).send).toBe(true);
		});

		it("reclaims an expired unauthorized CMAF reservation across RLS and fences an authorized successor", async () => {
			const target = randomUUID();
			const proposal = {
				...attempt(target),
				action: "create-cmaf-content-protection" as const,
			};
			const otherOrg = {
				...proposal,
				id: randomUUID(),
				bitmovinAccountId: foreignAlias.id,
				scopeVersion: foreignAlias.resourceScopeVersion,
			};
			const old = await claimNativeOperation(tenant, proposal);
			await expect(
				claimNativeOperation(foreign, otherOrg),
			).rejects.toBeInstanceOf(NativeOperationConflict);
			await tenant.nativeEncodingOperation.updateMany({
				where: { id: proposal.id },
				data: { createdAt: new Date(0) },
			});
			const successor = await claimNativeOperation(foreign, otherOrg);
			expect(successor.send).toBe(true);
			expect(await getNativeOperation(tenant, proposal.id)).toMatchObject({
				state: "REJECTED",
				cmafDispatchAuthorizedAt: null,
			});
			expect(await getNativeOperation(foreign, proposal.id)).toBeNull();
			expect(await authorizeNativeCmafDispatch(tenant, old.row)).toBeNull();
			expect(
				await authorizeNativeCmafDispatch(foreign, successor.row),
			).toBeGreaterThan(0);
			expect(
				await authorizeNativeCmafDispatch(foreign, successor.row),
			).toBeNull();
			await foreign.nativeEncodingOperation.updateMany({
				where: { id: otherOrg.id },
				data: { createdAt: new Date(0) },
			});
			await expect(
				claimNativeOperation(tenant, { ...proposal, id: randomUUID() }),
			).rejects.toBeInstanceOf(NativeOperationConflict);
			expect(await getNativeOperation(foreign, otherOrg.id)).toMatchObject({
				state: "PENDING",
				cmafDispatchAuthorizedAt: expect.any(Date),
			});
		});

		it("blocks account scope changes and removal while CMAF is uncertain but permits explicit-tenant key rotation", async () => {
			for (const upstream of [null, randomUUID()]) {
				const selected = await accounts.create({
					label: "Guarded CMAF",
					apiKey: "fixture",
					...(upstream && { tenantOrgId: upstream }),
				});
				const proposal = {
					...attempt(randomUUID()),
					bitmovinAccountId: selected.id,
					scopeVersion: selected.resourceScopeVersion,
					action: "create-cmaf-content-protection" as const,
				};
				const pending = await claimNativeOperation(tenant, proposal);
				const conflict = { code: "P2003" };
				await expect(
					accounts.update(selected.id, { tenantOrgId: randomUUID() }),
				).rejects.toMatchObject(conflict);
				expect(
					await authorizeNativeCmafDispatch(tenant, pending.row),
				).toBeGreaterThan(0);
				await settleNativeOperation(tenant, pending.row, { state: "UNKNOWN" });
				await expect(
					accounts.update(selected.id, { tenantOrgId: randomUUID() }),
				).rejects.toMatchObject(conflict);
				await expect(accounts.remove(selected.id)).rejects.toMatchObject(
					conflict,
				);
				await expect(
					deleteSelectedData(
						tenant,
						requiredResetCategories(["bitmovinAccounts"]),
						new AesGcmCipher(randomBytes(32)),
					),
				).rejects.toMatchObject({ code: "RESET_CMAF_OPERATION_PENDING" });
				expect(
					await tenant.bitmovinAccount.findUnique({
						where: { id: selected.id },
					}),
				).not.toBeNull();
				const rotate = accounts.update(selected.id, {
					apiKey: "fixture-rotated",
				});
				if (upstream)
					await expect(rotate).resolves.toMatchObject({
						resourceScopeVersion: selected.resourceScopeVersion,
					});
				else await expect(rotate).rejects.toMatchObject(conflict);
				await tenant.nativeEncodingOperation.deleteMany({
					where: { id: proposal.id },
				});
				await accounts.remove(selected.id);
			}
		});

		it("serializes a normal account scope edit with a CMAF claim on the same account row", async () => {
			const selected = await accounts.create({
				label: "CMAF edit race",
				apiKey: "fixture",
			});
			const proposal = {
				...attempt(randomUUID()),
				bitmovinAccountId: selected.id,
				scopeVersion: selected.resourceScopeVersion,
				action: "create-cmaf-content-protection" as const,
			};
			const [claim, edit] = await Promise.allSettled([
				claimNativeOperation(tenant, proposal),
				accounts.update(selected.id, { apiKey: "fixture-rotated" }),
			]);
			expect(
				[claim, edit].filter((outcome) => outcome.status === "fulfilled"),
			).toHaveLength(1);
			if (claim.status === "fulfilled") {
				expect(claim.value.send).toBe(true);
				await settleNativeOperation(tenant, claim.value.row, {
					state: "REJECTED",
				});
			}
			await accounts.remove(selected.id);

			const resetAccount = await accounts.create({
				label: "CMAF reset race",
				apiKey: "fixture",
			});
			const staleReset = Promise.withResolvers<void>();
			const admitted = Promise.withResolvers<void>();
			const deleting = tenant.$transaction(
				async (tx) => {
					await tx.bitmovinAccount.findUniqueOrThrow({
						where: { id: resetAccount.id },
					});
					staleReset.resolve();
					await admitted.promise;
					return tx.bitmovinAccount.deleteMany({
						where: { id: resetAccount.id },
					});
				},
				{ isolationLevel: "Serializable" },
			);
			await staleReset.promise;
			const reservation = await claimNativeOperation(tenant, {
				...attempt(randomUUID()),
				bitmovinAccountId: resetAccount.id,
				scopeVersion: resetAccount.resourceScopeVersion,
				action: "create-cmaf-content-protection",
			});
			admitted.resolve();
			await expect(deleting).rejects.toMatchObject({ code: "P2034" });
			await expect(accounts.remove(resetAccount.id)).rejects.toMatchObject({
				code: "P2003",
			});
			await settleNativeOperation(tenant, reservation.row, {
				state: "REJECTED",
			});
			await accounts.remove(resetAccount.id);
		});
	},
);
