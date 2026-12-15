// Run locally with Node 24+. OpenCode's inference routes do not accept browser
// preflights. Keep the API key here and pair the playground with a temporary code.
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { pipeline } from "node:stream/promises";

const plans = {
  go: { port: 13471, base: "https://opencode.ai/inference/go" },
  zen: { port: 13472, base: "https://opencode.ai/inference" },
};

function requestFor(model, system, user) {
  const id = model.id;
  const messages = [{ role: "user", content: user }];
  if (model.api["chat-completions"]) {
    if (system) messages.unshift({ role: "system", content: system });
    return ["openai/v1/chat/completions", { model: id, messages, stream: true, stream_options: { include_usage: true } }];
  }
  if (model.api.responses) {
    return ["openai/v1/responses", { model: id, instructions: system, input: user, stream: true, store: false }];
  }
  if (model.api.messages) {
    return ["anthropic/v1/messages", { model: id, system, messages, stream: true, max_tokens: model.limit.output }];
  }
  return [
    `google/v1beta/models/${encodeURIComponent(id)}:streamGenerateContent?alt=sse`,
    { systemInstruction: { parts: [{ text: system }] }, contents: [{ role: "user", parts: [{ text: user }] }] },
  ];
}

export function connector({ plan, key, token, origin, send = fetch }) {
  const { base } = plans[plan];
  let catalog;
  async function models() {
    const response = await send(`${base}/v1/models`, { redirect: "error" });
    if (!response.ok) throw new Error("Cannot load catalog");
    const { data } = await response.json();
    return data.filter(({ type, api, cost, id }) =>
      type === "chat" && (api?.["chat-completions"] || api?.responses || api?.messages || api?.["generate-content"]) &&
      !id.endsWith("-free") && cost?.text?.output?.price !== 0,
    );
  }
  return createServer(async (req, res) => {
    const fail = (status, error) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify({ error }));
    if (req.headers.origin !== origin) return fail(403, "Unexpected origin");
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Cache-Control", "no-store");
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Methods": "GET, POST",
        "Access-Control-Allow-Headers": "Authorization, Content-Type",
        "Access-Control-Max-Age": "600",
      }).end();
      return;
    }
    if (req.headers.authorization !== `Bearer ${token}`) return fail(401, "Check the OpenCode pairing code.");
    const controller = new AbortController();
    res.on("close", () => controller.abort());
    try {
      if (req.method === "GET" && req.url === "/models") {
        catalog = models();
        const data = (await catalog).map(({ id, name, limit, cost }) => ({
          id, name, context_length: limit?.context,
          // Subscription usage is not a per-token charge.
          pricing: plan === "zen" ? {
            prompt: cost?.text?.input?.price / 1e6,
            completion: cost?.text?.output?.price / 1e6,
          } : undefined,
        }));
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ data }));
        return;
      }
      if (req.method !== "POST" || req.url !== "/chat/completions") return fail(404, "Unknown route");
      let body = "";
      req.setEncoding("utf8");
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 1_000_000) return fail(413, "Prompt too long");
      }
      const { model, system, user } = JSON.parse(body);
      if (typeof system !== "string" || typeof user !== "string") return fail(400, "Invalid prompt");
      const match = (await (catalog ??= models())).find((item) => item.id === model);
      if (!match) return fail(400, "Model unavailable on this plan");
      const [path, payload] = requestFor(match, system, user);
      const response = await send(`${base}/${path}`, {
        method: "POST", redirect: "error", signal: controller.signal,
        headers: {
          Authorization: `Bearer ${key}`, "Content-Type": "application/json",
          ...(path.startsWith("anthropic/") && { "anthropic-version": "2023-06-01" }),
        },
        body: JSON.stringify(payload),
      });
      if (!response.ok || !response.body) {
        const error = await response.json().catch(() => ({}));
        return fail(response.status || 502, error.error?.message || error.message || "OpenCode request failed");
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      await pipeline(response.body, res);
    } catch {
      if (!res.headersSent && !res.destroyed) fail(502, "Could not reach OpenCode");
      else res.destroy();
    }
  });
}

if (import.meta.main) {
  const plan = process.argv[2];
  const key = process.env.OPENCODE_API_KEY;
  if (!Object.hasOwn(plans, plan) || !key) {
    console.error("Set OPENCODE_API_KEY, then run node opencode.mjs go (subscription) or node opencode.mjs zen (pay as you go).");
    process.exit(1);
  }
  const origin = new URL(process.argv[3] || "https://isbetter.ai").origin;
  const token = "ib-" + randomUUID();
  connector({ plan, key, token, origin }).listen(plans[plan].port, "127.0.0.1", () => {
    console.log(`OpenCode ${plan} for ${origin}/playground — pairing code: ${token}\nPress Ctrl+C to disconnect.`);
  });
}
