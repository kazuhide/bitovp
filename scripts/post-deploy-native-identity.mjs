export const nativeProbeHeader = "x-bitovp-runtime-probe";
export const nativeProofHeader = "x-bitovp-runtime-instance-proof";
const perStartIdentity = /^[a-f0-9]{32}$/;
export const prismaEngineFile =
	/^(?:libquery_engine-[a-zA-Z0-9._-]+\.(?:so|dylib)|query_engine-windows\.dll)\.node$/;
const startupFlag = "--bitovp-native-payload=";

export function nativeStartupArgument(
	revision,
	payloadDigest,
	instanceId,
	engine,
) {
	return `${startupFlag}${revision}/${payloadDigest}/${instanceId}/${engine}`;
}

export function parseNativeStartupArgument(argument) {
	if (typeof argument !== "string" || !argument.startsWith(startupFlag)) return;
	const [revision, payloadDigest, instanceId, engine, ...extra] = argument
		.slice(startupFlag.length)
		.split("/");
	if (
		extra.length ||
		!/^[a-f0-9]{40}$/.test(revision) ||
		!/^sha256:[a-f0-9]{64}$/.test(payloadDigest) ||
		!perStartIdentity.test(instanceId) ||
		!prismaEngineFile.test(engine)
	)
		return;
	return { revision, payloadDigest, instanceId, engine };
}

/** An opaque process identifier and request nonce are public, non-credential data. */
export function nativeProbeProof(instanceId, challenge) {
	if (
		typeof instanceId === "string" &&
		typeof challenge === "string" &&
		perStartIdentity.test(instanceId) &&
		perStartIdentity.test(challenge)
	)
		return `${instanceId}:${challenge}`;
}
