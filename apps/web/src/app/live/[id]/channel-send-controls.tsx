"use client";

import type { LiveChannelPlan } from "@bitovp/core";
import { useRef } from "react";
import {
	type CurrentTarget,
	projectSignal,
	sendOptions,
} from "./current-send-target";
import { ExternalTestSendPanel } from "./external-test-send-panel";
import { LiveStreamKeys } from "./live-stream-keys";
import { useSendOperator } from "./send-access";
import type { AssignedPoints } from "./stream-key-metadata";

/** Keep full plans, session identity and key lookups on this side of the
 * assistance boundary. Operations are not available to historical readers. */
export function ChannelSendControls({
	plan,
	airing,
	assignedPoints,
	cpuOnly,
	selected,
	connected,
	current,
}: {
	plan: LiveChannelPlan;
	airing: CurrentTarget;
	assignedPoints?: AssignedPoints;
	cpuOnly: boolean;
	selected?: readonly number[];
	connected: boolean;
	current: () => boolean;
}) {
	// An auth recheck or tab change removes all key fields. A server
	// cooldown is still in force when they are mounted again.
	const retryDeadline = useRef(0);
	const operator = useSendOperator();
	if (!operator) return null;
	const input = plan.liveInput;
	const points =
		input.kind === "REDUNDANT_RTMP" ? input.staticIngestPoints : undefined;
	const options = sendOptions(input, airing, selected);
	const signal = projectSignal(plan.renditions);
	const scope = JSON.stringify([
		operator.scope,
		airing.state === "ready" ? airing.scope : airing.state,
		points?.map((p) => p.streamKeyConfiguration),
		// Keep an absent assignment distinct from explicit null.
		{ assignedPoints },
		options,
	]);
	const access = { scope, current: () => operator.current() && current() };
	const assist = {
		current: access.current,
		options,
		signal,
		cpuOnly,
		connected,
		fixed: Boolean(points?.length),
	};
	if (points?.length && airing.state === "ready")
		return (
			<LiveStreamKeys
				key={scope}
				retryDeadline={retryDeadline}
				points={points}
				airing={airing}
				assignedPoints={assignedPoints}
				access={access}
				assist={assist}
			/>
		);
	return <ExternalTestSendPanel key={scope} {...assist} />;
}
