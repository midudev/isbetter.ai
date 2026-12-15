import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "isbetter-ai",
		compatibilityDate: "2026-07-14",
		env: {
			BATTLES_DB: bindings.d1({
				name: "ai-battle-results",
				id: "10f8e078-f740-4607-8043-aac144524e0f",
			}),
			RATE_LIMIT_KV: bindings.kv({
				id: "bdac36dfabb04d75b36ac4af9f0299de",
			}),
			RECORDINGS: bindings.r2({
				name: "isbetter-recordings",
			}),
			AI: bindings.ai({}),
			DUEL_SECRET: bindings.secret(),
			ADMIN_TOKEN: bindings.secret(),
			ADMIN_EMAILS: bindings.secret(),
			GOOGLE_CLIENT_ID: bindings.secret(),
			GOOGLE_CLIENT_SECRET: bindings.secret(),
		},
	},
});
