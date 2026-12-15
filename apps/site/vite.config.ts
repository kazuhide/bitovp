import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/postcss";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { SITE_BASE } from "./src/site-config";

const local = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
	base: SITE_BASE,
	plugins: [react()],
	envPrefix: "BITOVP_SITE_PUBLIC_",
	resolve: {
		alias: [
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
				// Name the shared public link control separately from credential files.
				chunkFileNames: (chunk) =>
					chunk.name === "new-credential-link"
						? "assets/storage-setup-link-[hash].js"
						: "assets/[name]-[hash].js",
			},
		},
	},
});
