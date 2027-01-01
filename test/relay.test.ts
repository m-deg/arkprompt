import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, request, type Server } from "node:http";
import { test, type TestContext } from "node:test";
import { modelRelay } from "../deploy/relay.ts";

async function listen(t: TestContext, server: Server): Promise<number> {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => { server.close(); });
    const address = server.address();
    assert.ok(address && typeof address === "object");
    return address.port;
}

test("an unreachable provider returns a clean 502 even during upload", async t => {
    const server = modelRelay("deepseek", "test-credential", (options, callback) =>
        request({ ...options, lookup: (_host, _options, done) => {
            process.nextTick(() => done(new Error("DNS unavailable"), "", 4));
        } }, callback));
    const port = await listen(t, server);
    for (const incomplete of [true, false]) {
        const status = await new Promise<number | undefined>((resolve, reject) => {
            const client = request({
                hostname: "127.0.0.1", port, path: "/v1/messages", method: "POST",
                headers: { "content-type": "application/json", "content-length": "2" },
            }, response => {
                response.resume();
                response.on("end", () => { client.destroy(); resolve(response.statusCode); });
            });
            client.on("error", reject);
            if (incomplete) client.write("{");
            else client.end("{}");
        });
        assert.equal(status, 502);
    }
});

for (const provider of ["deepseek", "anthropic"]) {
    test(provider + " relay fixes the destination, strips untrusted headers and withholds upstream errors", async t => {
        const key = "test-credential";
        const calls: string[] = [];
        const upstream = await listen(t, createServer((incoming, response) => {
            assert.equal(incoming.headers["x-api-key"], key);
            assert.equal(incoming.headers.authorization, undefined);
            assert.equal(incoming.headers.cookie, undefined);
            assert.equal(incoming.headers["anthropic-version"], "2023-06-01");
            incoming.resume();
            incoming.on("end", () => {
                if (incoming.url?.endsWith("count_tokens")) {
                    response.writeHead(307, { location: "https://example.invalid", "x-private": key }).end(key);
                } else {
                    response.writeHead(200, { "content-type": "text/event-stream", "x-private": key });
                    response.write("data: hello");
                    response.end("\n\n");
                }
            });
        }));
        const relay = modelRelay(provider, key, (options, callback) => {
            calls.push(String(options.hostname) + options.path);
            return request({ ...options, lookup: undefined, hostname: "127.0.0.1", port: upstream }, callback);
        });
        const base = "http://127.0.0.1:" + await listen(t, relay);
        const post = (path: string) => fetch(base + path, {
            method: "POST", body: "{}", redirect: "manual",
            headers: { "content-type": "application/json", authorization: "bad", cookie: "bad", "x-api-key": "bad" },
        });
        for (const path of ["/v1/files", "/v1/messages?next=bad", "//example.invalid/v1/messages"]) {
            assert.equal((await post(path)).status, 403);
        }
        assert.equal((await fetch(base + "/v1/messages")).status, 403);
        for (const headers of [{ "content-length": "33554433" }, { "transfer-encoding": "chunked" }]) {
            const status = await new Promise<number | undefined>((resolve, reject) => {
                const client = request(base + "/v1/messages", {
                    method: "POST", headers: { "content-type": "application/json", ...headers },
                }, response => {
                    response.resume();
                    resolve(response.statusCode);
                });
                client.on("error", reject);
                client.end("{}");
            });
            assert.equal(status, 413);
        }
        assert.equal(calls.length, 0);
        const result = await post("/v1/messages?beta=true");
        assert.equal(await result.text(), "data: hello\n\n");
        assert.equal(result.headers.get("x-private"), null);
        const refused = await post("/v1/messages/count_tokens");
        assert.equal(refused.status, 502);
        assert.equal(refused.headers.get("location"), null);
        assert.equal(await refused.text(), "");
        const host = provider === "deepseek" ? "api.deepseek.com/anthropic" : "api.anthropic.com";
        assert.deepEqual(calls, [host + "/v1/messages?beta=true", host + "/v1/messages/count_tokens"]);
    });
}
