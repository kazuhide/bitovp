import type { ComponentProps } from "react";
import { FileQcRemediationPanel as AppPanel } from "@/app/qc/files/[id]/file-qc-remediation-panel";

// Pages can show remediation history but cannot write a corrected media file.
export function FileQcRemediationPanel(props: ComponentProps<typeof AppPanel>) {
	return <AppPanel {...props} allowStart={false} />;
}
