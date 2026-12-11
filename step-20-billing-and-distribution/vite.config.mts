import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig({
	resolve: {
		alias: {
			"zod/v4": "zod",
		},
	},
	plugins: [cloudflare()],
});
