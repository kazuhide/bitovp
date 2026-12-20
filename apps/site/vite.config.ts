import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/postcss";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { sampleOnly } from "./src/demo/admin-plugin";
import { storagePlugin } from "./src/demo/storage-plugin";
import { SITE_BASE } from "./src/site-config";

const local = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
	base: SITE_BASE,
	plugins: [
		storagePlugin(),
		sampleOnly(),
		{
			name: "pages-tab-storage",
			enforce: "pre",
			transform(code, id) {
				if (id.endsWith("/live/feeder-target.ts"))
					return code.replaceAll(
						"rtmps://live-input.bitmovin.com/live",
						"rtmps://ingest.example.invalid/live",
					);
				if (!id.startsWith(local("../web/src/")) || !/\.[jt]sx?$/.test(id))
					return;
				const scoped = code.replace(
					/\b(?:(?:window|globalThis)\.)?(?:local|session)Storage\b/g,
					"demoTab()",
				);
				if (code !== scoped)
					return `import { demoTab } from "pages-tab";\n${scoped}`;
			},
		},
		react(),
	],
	envPrefix: "BITOVP_SITE_PUBLIC_",
	resolve: {
		alias: [
			{
				find: "@/components/ui/new-credential-link",
				replacement: local("./src/shims/add-connection.tsx"),
			},
			{
				find: /^(?:pages-demo-cloud|\.\/(?:cloud-account-form|profile-form))$/,
				replacement: local("./src/shims/demo-cloud.tsx"),
			},
			{
				find: /^\.\/(?:aisa-live-player(?:-thumbnail)?|catalog-thumbnail-loader)$/,
				replacement: local("./src/shims/playback-surface.tsx"),
			},
			{
				find: "./moq-player-preview",
				replacement: local("./src/demo/demo-moq-preview.tsx"),
			},
			{
				find: /^\.\/(?:credential|bitmovin)-form$/,
				replacement: local("./src/shims/demo-connection.tsx"),
			},
			{
				find: /^(?:\.\/|\.\.\/jobs\/\[id\]\/|@\/app\/vod\/jobs\/\[id\]\/)playback-surface$/,
				replacement: local("./src/shims/playback-surface.tsx"),
			},
			{
				find: "./synchronized-playback",
				replacement: local("./src/shims/synchronized-playback.tsx"),
			},
			{
				find: "./output-selection",
				replacement: local("./src/shims/output-selection.ts"),
			},
			{
				find: /^(?:\.\/|@\/app\/qc\/\[id\]\/)(?:banding-interval-player|review-video-comparison)$/,
				replacement: local("./src/shims/file-qc-media.tsx"),
			},
			{ find: "pages-tab", replacement: local("./src/demo/tab.ts") },
			{
				find: "./preview-monitor",
				replacement: local("./src/shims/preview-monitor.tsx"),
			},
			{
				find: "next/navigation",
				replacement: local("./src/shims/navigation.ts"),
			},
			{ find: "next/link", replacement: local("./src/shims/link.tsx") },
			{ find: "next/image", replacement: local("./src/shims/image.tsx") },
			// Reuse the application screens and replace only their media surfaces
			// in Pages, where the CSP forbids video and private media routes.
			{
				find: "./measured-media-comparison",
				replacement: local("./src/shims/measured-media-comparison.tsx"),
			},
			{
				find: "./review-screen",
				replacement: local("./src/shims/review-screen.tsx"),
			},
			{
				find: "../source-panel",
				replacement: local("./src/shims/source-panel.tsx"),
			},
			{
				find: "./scene-timeline",
				replacement: local("./src/shims/scene-timeline.tsx"),
			},
			{
				find: "./file-qc-remediation-panel",
				replacement: local("./src/shims/file-qc-remediation-panel.tsx"),
			},
			{
				find: /^(?:@\/components\/|\.\/)session-menu$/,
				replacement: local("./src/shims/session-menu.tsx"),
			},
			{ find: "@", replacement: local("../web/src") },
		],
		dedupe: ["react", "react-dom", "@tanstack/react-query"],
	},
	css: { postcss: { plugins: [tailwindcss()] } },
	server: { fs: { allow: [local("../..")] } },
	build: {
		sourcemap: false,
		rolldownOptions: {
			output: {
				chunkFileNames: "assets/chunk-[hash].js",
			},
		},
	},
});
