import "server-only";
import { cipherFromEnv, type SecretCipher } from "@bitovp/core";
import {
	createBitmovinAccountStore,
	createCredentialStore,
	getIdentityPrisma,
	getTenantPrisma,
} from "@bitovp/db";
import { headers } from "next/headers";
import {
	requireOrganizationAdmin,
	resolveAuthenticatedContext,
} from "@/lib/auth/tenancy";

/**
 * Defers cipher construction until a secret is actually touched — list/read
 * routes must work (and render empty states) even when MASTER_KEY is
 * missing or malformed; the 503 belongs to encrypt/decrypt operations only
 * (mirrors core's masterKeyFromEnv design note).
 */
export function createLazyCipher(
	factory: () => SecretCipher = cipherFromEnv,
): SecretCipher {
	let real: SecretCipher | null = null;
	const resolved = () => {
		real ??= factory();
		return real;
	};
	return {
		// async so a throwing factory becomes a rejection (Promise contract).
		encrypt: async (plaintext, aad) => resolved().encrypt(plaintext, aad),
		decrypt: async (serialized, aad) => resolved().decrypt(serialized, aad),
	};
}

/**
 * Server-side only (route handlers / server components). Secrets never
 * cross this boundary toward the client: stores return ciphertext-free
 * summaries; reveal* results feed SDK clients exclusively.
 */
export async function getServerContext(requestHeaders?: Headers) {
	const tenant = await resolveAuthenticatedContext(
		requestHeaders ?? (await headers()),
	);
	return contextForOrganization(
		tenant.organizationId,
		tenant.isImpersonating,
		tenant,
	);
}

export async function getOrganizationAdminReadContext(headers: Headers) {
	const { organizationId } = await requireOrganizationAdmin(headers);
	return {
		organizationId,
		prisma: getTenantPrisma(organizationId, { readOnly: true }),
	};
}

/** Only call after an independently authenticated webhook token resolved its org. */
export function contextForOrganization(
	organizationId: string,
	readOnly = false,
	tenant?: Awaited<ReturnType<typeof resolveAuthenticatedContext>>,
) {
	const prisma = getTenantPrisma(organizationId, { readOnly });
	const cipher = createLazyCipher();
	return {
		prisma,
		tenant,
		// Exposed for the one non-store secret the app keeps (the webhook
		// master secret, WP-G G-1) — still lazy, so a missing MASTER_KEY
		// surfaces only where a secret is actually touched.
		cipher,
		credentials: createCredentialStore(prisma, cipher),
		bitmovinAccounts: createBitmovinAccountStore(prisma, cipher),
	};
}

/** Authenticate a rule-specific machine token before returning its tenant client. */
export async function getWatchDeliveryContext(
	organizationId: string,
	ruleId: string,
	tokenHash: string,
) {
	// Only known installations get a cached tenant client. The request's
	// organization and rule IDs select the row; only its token grants access.
	const organization = await getIdentityPrisma().organization.findFirst({
		where: { id: organizationId, active: true },
		select: { id: true },
	});
	if (!organization) return null;
	const prisma = getTenantPrisma(organization.id);
	const rule = await prisma.watchRule.findFirst({
		where: {
			id: ruleId,
			triggerMode: { not: "POLL" },
			s3EventTokenHash: tokenHash,
		},
		select: {
			eventEnabled: true,
			triggerMode: true,
			awsManagedEventRouting: true,
		},
	});
	return rule
		? {
				prisma,
				organizationId: organization.id,
				enabled: rule.eventEnabled,
				awsManagedEventRouting: rule.awsManagedEventRouting,
				triggerMode: rule.triggerMode,
			}
		: null;
}

export type ServerContext = Awaited<ReturnType<typeof getServerContext>>;
