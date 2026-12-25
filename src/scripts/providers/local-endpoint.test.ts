import { afterEach, describe, expect, it, vi } from "bun:test";
import {
  fetchLocalModels,
  localBaseUrl,
  isLocalNetworkHost,
  isLoopbackHost,
  localEndpointBlockReason,
  localFetchInit,
} from "./local-endpoint";

describe("local endpoint", () => {
  it("recognises loopback hosts", () => {
    for (const host of ["localhost", "app.localhost", "127.0.0.1", "127.1.2.3", "[::1]", "::1"]) {
      expect(isLoopbackHost(host)).toBe(true);
      expect(isLocalNetworkHost(host)).toBe(false);
    }
    expect(isLoopbackHost("192.168.1.20")).toBe(false);
    expect(isLoopbackHost("openrouter.ai")).toBe(false);
  });

  it("recognises LAN and VPN hosts", () => {
    for (const host of [
      "192.168.17.24",
      "10.0.0.5",
      "172.16.4.1",
      "172.31.255.254",
      "169.254.10.1",
      "100.101.102.103", // Tailscale CGNAT
      "[fd7a:115c::1]",
      "gpu.local",
      "nas",
    ]) {
      expect(isLocalNetworkHost(host)).toBe(true);
    }
    for (const host of ["172.32.0.1", "8.8.8.8", "256.1.1.1", "api.openai.com", ""]) {
      expect(isLocalNetworkHost(host)).toBe(false);
    }
  });

  it("annotates only LAN requests so the local network permission can apply", () => {
    expect<object>(localFetchInit("http://192.168.17.24:8080/v1")).toEqual({
      targetAddressSpace: "local",
    });
    expect<object>(localFetchInit("http://gpu.local:8080/v1")).toEqual({ targetAddressSpace: "local" });
    expect(localFetchInit("http://localhost:11434/v1")).toEqual({});
    expect(localFetchInit("https://models.example.com/v1")).toEqual({});
    expect(localFetchInit("not a url")).toEqual({});
  });

  it("explains why the browser blocks a plain-http LAN endpoint", () => {
    const reason = localEndpointBlockReason("http://192.168.17.24:8080/v1", "https:");
    expect(reason).toContain("local network access");
    expect(reason).toContain("ssh -L 8080:localhost:8080 192.168.17.24");
  });

  it("tells apart a host the browser cannot classify as local", () => {
    expect(localEndpointBlockReason("http://models.example.com:8080/v1", "https:")).toContain(
      "mixed content",
    );
  });

  it("stays quiet when the browser has no objection", () => {
    expect(localEndpointBlockReason("http://localhost:11434/v1", "https:")).toBeNull();
    expect(localEndpointBlockReason("http://127.0.0.1:8080/v1", "https:")).toBeNull();
    expect(localEndpointBlockReason("https://192.168.17.24:8080/v1", "https:")).toBeNull();
    // A dev server on http can reach the LAN just fine.
    expect(localEndpointBlockReason("http://192.168.17.24:8080/v1", "http:")).toBeNull();
  });

  it("flags a base URL that is not a URL at all", () => {
    expect(localEndpointBlockReason("192.168.17.24:8080", "https:")).toContain("not a valid URL");
    expect(localEndpointBlockReason("gpu.local:8080", "https:")).toContain("missing the http://");
  });
});

describe("local discovery", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("normalizes bare addresses and preserves custom paths", () => {
    expect(localBaseUrl("192.168.17.24:8080/")).toBe("http://192.168.17.24:8080");
    expect(localBaseUrl("[fd00::1]:8080/v1/models")).toBe("http://[fd00::1]:8080/v1");
    expect(localBaseUrl("https://server.example.net/llm/chat/completions")).toBe("https://server.example.net/llm");
    expect(() => localBaseUrl("file:///tmp/test")).toThrow();
    expect(() => localBaseUrl("https://user:pass@server.local")).toThrow();
  });

  it("discovers llama.cpp at /v1 and passes the LAN hint without custom headers", async () => {
    const get = vi.fn().mockResolvedValue(Response.json({ data: [] }));
    vi.stubGlobal("fetch", get);
    const { base } = await fetchLocalModels("192.168.17.24:8080");
    expect(get).toHaveBeenCalledExactlyOnceWith("http://192.168.17.24:8080/v1/models", { targetAddressSpace: "local", signal: undefined });
    expect(base + "/chat/completions").toBe("http://192.168.17.24:8080/v1/chat/completions");
  });

  it("falls back to root on 404 and respects explicit VPN base paths", async () => {
    const get = vi.fn().mockResolvedValueOnce(new Response("", { status: 404 })).mockResolvedValue(Response.json({ data: [] }));
    vi.stubGlobal("fetch", get);
    expect((await fetchLocalModels("http://100.100.1.1")).base).toBe("http://100.100.1.1");
    await fetchLocalModels("http://gpu.local/llm/v1");
    expect(get.mock.calls.map(([url]) => url)).toEqual([
      "http://100.100.1.1/v1/models", "http://100.100.1.1/models", "http://gpu.local/llm/v1/models",
    ]);
  });
});
