import { z } from "zod";
import { StorageClient } from "@/app/storage/storage-client";
import { IntakeClient } from "@/app/vod/intake/intake-client";
import { VodWizard } from "@/app/vod/new/wizard";
import { useT } from "@/lib/i18n/context";
import { demoIntakeCopy } from "./intake-copy";
import { selectedSource } from "./storage-handoff";
import { DEMO_TEXT } from "./text";
import { installDemoTransport } from "./transport";

export default function StorageScreens({ url }: { url: URL }) {
	const { locale } = useT();
	const params = url.searchParams;
	if (url.pathname === "/vod/intake")
		return <IntakeClient copy={demoIntakeCopy(locale)} />;
	if (url.pathname === "/vod/new") {
		const copiedJob = selectedSource(
			params.get("demoSource"),
			installDemoTransport(),
		);
		if (copiedJob)
			return (
				<VodWizard
					key={copiedJob.id}
					copiedJob={copiedJob}
					submitLabel={DEMO_TEXT[locale].createJob}
				/>
			);
	}
	const id = z
		.uuid()
		.safeParse(params.get("qcInput") ?? params.get("qcFolder")).data;
	return (
		<StorageClient
			continuation={id ? { id, output: params.has("qcInput") } : undefined}
		/>
	);
}
