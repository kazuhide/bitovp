import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";

function replace(source: string, marker: string | RegExp, replacement: string) {
	const next = source.replace(marker, replacement);
	if (source === next)
		throw new Error(`Pages storage integration needs updating at ${marker}`);
	return next;
}

// Keep real app controls and their mutation/recovery behavior. On Pages only,
// replace file access with sample text, and restrict hand-offs to supported media.
export function storagePlugin(): Plugin {
	return {
		name: "pages-sample-storage",
		enforce: "pre",
		resolveId(id) {
			if (id === "pages-storage-handoff")
				return fileURLToPath(new URL("./storage-handoff.tsx", import.meta.url));
		},
		transform(code, id) {
			if (id.endsWith("/app/storage/object-table.tsx")) {
				return (
					'import {videoSample} from "pages-storage-handoff";\n' +
					replace(
						code,
						'onRunFileQc && !obj.key.endsWith("/")',
						"onRunFileQc && videoSample(obj.key)",
					)
				);
			}
			if (id.endsWith("/app/storage/storage-client.tsx")) {
				let body = replace(
					code,
					"input: { uri: uriFor(key) }",
					"input: { uri: uriFor(key), credentialId, bucket, objectKey:key }",
				);
				body = replace(
					body,
					"<SelectionPanel",
					"<DemoVodLink input={selection.input}/><SelectionPanel",
				);
				body = replace(
					body,
					/supportsFastStructural=\{\s*credential\?\.provider === "AWS_S3" \|\|\s*credential\?\.provider === "GENERIC_S3"\s*\}/,
					"supportsFastStructural={false}",
				);
				return `import {DemoVodLink} from "pages-storage-handoff";\n${body}`;
			}
			if (id.endsWith("/app/vod/intake/estimate-view.tsx")) {
				// This native external link has no equivalent in an offline demo.
				return replace(
					code,
					/<a\s+className="underline underline-offset-2"\s+href=\{contract \? BITMOVIN_METHODOLOGY : BITMOVIN_PAYG\}[\s\S]*?<\/a>/,
					"",
				);
			}
			if (!id.endsWith("/app/vod/intake/intake-client.tsx")) return;
			let body = replace(
				code,
				/async function upload\(file: File[\s\S]*?(?=async function preview\()/,
				"",
			);
			body = replace(
				body,
				/const \[format, setFormat\][\s\S]*?const \[text, setText\] = useState\(""\);/,
				`
				const [mode,setFormat]=useState("JSON");
				const format=mode==="CSV"?"JSON":mode;
				const [entered,setText]=useState("");
				const text=mode==="CSV"?(csvDocument(entered)??""):entered;`,
			);
			body = replace(
				body,
				/\{\/\* biome-ignore [^\n]*native file input[\s\S]*?(?=<p\s+aria-live="polite")/,
				`
				<div>
				<DemoOrders invalid={!!entered.trim()&&!text} onLoad={(kind,sample,template)=>{
						clearPreview();setFormat(kind);setText(sample);setSelectedTemplate(template);setProfiles({XML:"",JSON:""});
				}}/>`,
			);
			body = replace(body, "text.trim() && format", "text.trim() && mode");
			body = replace(body, "value={text}", "value={entered}");
			body = replace(body, "value={format}", "value={mode}");
			body = replace(
				body,
				'setFormat(event.target.value === "XML" ? "XML" : "JSON")',
				"setFormat(event.target.value)",
			);
			body = replace(
				body,
				'<option value="JSON">JSON</option>',
				'<option value="JSON">JSON</option><option value="CSV">CSV</option>',
			);
			return `import {DemoOrders,csvDocument} from "pages-storage-handoff";\n${body}`;
		},
	};
}
