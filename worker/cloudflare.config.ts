import { bindings, defineConfig, triggers } from "cf/config";

export default defineConfig({
	worker: {
		name: "rainmap-api",
		compatibilityDate: "2024-11-01",
		entrypoint: "src/index.ts",
		triggers: [
			triggers.scheduled({
				schedule: "*/5 * * * *",
			}),
		],
		env: {
			ENVIRONMENT: bindings.text("production"),
			ALLOWED_ORIGINS: bindings.text("https://ysk373.github.io"),
			FAKE_PROVIDER: bindings.text("false"),
			ZOOM_MIN: bindings.text("4"),
			ZOOM_MAX: bindings.text("10"),
			API_PUBLIC_ORIGIN: bindings.text("https://rainmap-api.ysk373.workers.dev"),
			WEB_PUBLIC_BASE: bindings.text("https://ysk373.github.io/rainmap/"),
			RADAR_KV: bindings.kv({
				id: "39b9b1dfa4b74634a95187f32ff87f5b",
			}),
		},
	},
});
