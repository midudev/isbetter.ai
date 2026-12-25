import { once } from "node:events";
import { describe, expect, it, vi } from "bun:test";
import { connector } from "../public/opencode.mjs";

const origin = "https://isbetter.ai";
const headers = { origin, authorization: "Bearer paired" };
const models = ["chat-completions", "messages", "responses", "generate-content"].map((api) => ({
  type: "chat", id: api, api: { [api]: {} }, limit: { output: 100, context: 200 },
  cost: { text: { input: { price: 2 }, output: { price: 7 } } },
}));

describe("local OpenCode connector", () => {
  it.each(["go", "zen"])("pairs only the configured site and streams %s from fixed upstream routes", async (plan) => {
    const send = vi.fn(async (url) => url.endsWith("/models")
      ? Response.json({ data: [...models, { ...models[0], id: "example-free" }, { type: "embedding" }] })
      : new Response("data: tested\n\n"));
    const server = connector({ plan, key: "secret", token: "paired", origin, send });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const base = `http://127.0.0.1:${server.address().port}`;
      const upstream = plan === "go" ? "https://opencode.ai/inference/go" : "https://opencode.ai/inference";
      expect((await fetch(base + "/models", { headers: { origin } })).status).toBe(401);
      expect((await fetch(base + "/models", { headers: { ...headers, origin: "https://example.org" } })).status).toBe(403);
      expect(send).not.toHaveBeenCalled();
      const options = await fetch(base + "/chat/completions", { method: "OPTIONS", headers: { origin } });
      expect(options.headers.get("access-control-allow-origin")).toBe(origin);
      const catalog = await (await fetch(base + "/models", { headers })).json();
      expect(catalog.data.map(({ id }) => id)).toEqual(models.map(({ id }) => id));
      expect(catalog.data[0].pricing?.prompt).toBe(plan === "go" ? undefined : 2e-6);
      expect(send.mock.calls[0][0]).toBe(upstream + "/v1/models");
      const post = (model) => fetch(base + "/chat/completions", {
        method: "POST", headers, body: JSON.stringify({ model, system: "Rules", user: "Hello" }),
      });
      expect((await post("unknown")).status).toBe(400);
      for (const [model, path] of [
        ["chat-completions", "openai/v1/chat/completions"],
        ["messages", "anthropic/v1/messages"],
        ["responses", "openai/v1/responses"],
        ["generate-content", "google/v1beta/models/generate-content:streamGenerateContent?alt=sse"],
      ]) {
        const response = await post(model);
        expect(await response.text()).toBe("data: tested\n\n");
        const [url, init] = send.mock.lastCall;
        expect(url).toBe(upstream + "/" + path);
        expect(init.headers.Authorization).toBe("Bearer secret");
        expect(init.body).toContain("Hello");
        expect(init.body).toContain("Rules");
        expect(init.body).not.toContain("paired");
      }
    } finally {
      server.close();
      server.closeAllConnections();
    }
  });
});
