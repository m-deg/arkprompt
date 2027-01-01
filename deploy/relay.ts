import { spawn } from "node:child_process";
import { Resolver } from "node:dns";
import { mkdtempSync, rmdirSync } from "node:fs";
import { createServer, type ClientRequest, type IncomingMessage } from "node:http";
import { request, type RequestOptions } from "node:https";
import { pipeline } from "node:stream";

// The service cannot use the host's private DNS server. Use the same public resolvers as the sandbox.
const dns = new Resolver();
dns.setServers(["1.1.1.1", "1.0.0.1"]);

type Send = (options: RequestOptions, callback: (response: IncomingMessage) => void) => ClientRequest;

/** Only these two model operations may use the credential. Never forward a client URL or follow a redirect. */
export function modelRelay(provider: string, key: string, send: Send = request) {
    if (!key || !["deepseek", "anthropic"].includes(provider)) throw new Error("Missing provider or key.");
    const deepseek = provider === "deepseek";
    const server = createServer({ maxHeaderSize: 16384, requestTimeout: 60_000 }, (client, reply) => {
        const match = /^\/v1\/messages(\/count_tokens)?(\?beta=true)?$/.exec(client.url ?? "");
        if (client.method !== "POST" || !match || client.headers["content-type"] !== "application/json") {
            reply.writeHead(403).end();
            return;
        }
        // The pinned CLI sends JSON with a known length. Refuse unbounded streams before opening a paid request.
        const length = Number(client.headers["content-length"]);
        if (!Number.isSafeInteger(length) || length < 1 || length > 32 * 1024 * 1024) {
            reply.writeHead(413, { connection: "close" }).end();
            return;
        }
        const fail = (): void => {
            if (reply.writableEnded || reply.destroyed) return;
            if (reply.headersSent) reply.destroy();
            else reply.writeHead(502, { connection: "close" }).end();
        };
        const beta = client.headers["anthropic-beta"];
        const upstream = send({
            hostname: deepseek ? "api.deepseek.com" : "api.anthropic.com",
            path: (deepseek ? "/anthropic" : "") + match[0],
            method: "POST", family: 4,
            lookup: (host, _options, callback) => dns.resolve4(host, (error, ips) => callback(error, ips?.[0], 4)),
            headers: {
                "content-type": "application/json",
                "content-length": length,
                "anthropic-version": "2023-06-01",
                ...(typeof beta === "string" ? { "anthropic-beta": beta } : {}),
                "x-api-key": key,
            },
        }, response => {
            const status = response.statusCode ?? 502;
            if (status < 200 || status >= 300) {
                // Provider diagnostics and redirects can contain credentials.
                response.destroy();
                reply.writeHead(status >= 400 ? status : 502).end();
                return;
            }
            reply.writeHead(status, { "content-type": response.headers["content-type"] ?? "application/json" });
            pipeline(response, reply, () => upstream.destroy());
        });
        upstream.setTimeout(300_000, () => upstream.destroy());
        upstream.on("error", fail);
        reply.on("close", () => upstream.destroy());
        // pipeline would destroy the incoming socket on a failed upload, losing the 502 response.
        client.on("error", () => upstream.destroy());
        client.pipe(upstream);
    });
    server.maxConnections = 16;
    return server;
}

if (import.meta.main) {
    const server = modelRelay(process.env.ARKPROMPT_PROVIDER ?? "", process.env.ARKPROMPT_KEY ?? "");
    const folder = mkdtempSync("/tmp/ark-model-");
    const socket = folder + "/api";
    // No inherited credentials, even for subprocesses of the CLI. The placeholder satisfies its sign-in check.
    const env: NodeJS.ProcessEnv = {
        ANTHROPIC_BASE_URL: "http://127.0.0.1:1", ANTHROPIC_UNIX_SOCKET: "/model.sock",
        ANTHROPIC_API_KEY: "local-relay", CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: "1",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    };
    for (const name of ["ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL",
        "ANTHROPIC_DEFAULT_HAIKU_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL", "CLAUDE_CODE_EFFORT_LEVEL",
        "CLAUDE_CODE_AUTO_COMPACT_WINDOW"]) {
        if (process.env[name]) env[name] = process.env[name];
    }
    server.listen(socket, () => {
        const child = spawn("/usr/bin/bwrap", ["--ro-bind", socket, "/model.sock", ...process.argv.slice(2)],
            { env, stdio: "inherit" });
        child.on("error", () => console.error("Could not start the agent sandbox."));
        // Node emits close even after a spawn error. Release the socket before removing its private directory.
        child.once("close", code => {
            server.close(() => {
                rmdirSync(folder);
                process.exit(code ?? 1);
            });
            server.closeAllConnections();
        });
    });
}
