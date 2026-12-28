import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { loadConfig } from "../src/config.ts";

const folder = mkdtempSync(join(tmpdir(), "arkprompt-cli-"));
const cli = join(import.meta.dirname, "../src/cli.ts");
after(() => rmSync(folder, { recursive: true, force: true }));

const run = (...args: string[]): string =>
    execFileSync(process.execPath, [cli, ...args], { cwd: folder, encoding: "utf8" }).trim().split("\n").at(-1) ?? "";

test("serves a proxy through a socket file, with HTTPS-only cookies", async () => {
    const lost = run("init", "Olive");
    assert.match(lost, /^http:\/\/127\.0\.0\.1:4600\/#join\/[\w-]{32}$/);
    const config = join(folder, "arkprompt.config.json");
    writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config, "utf8")), socket: "app.sock", url: "https://example.com/ark/" }));
    const link = run("link", "Olive");
    assert.match(link, /^https:\/\/example\.com\/ark\/#join\/[\w-]{32}$/);
    const child = spawn(process.execPath, [cli, "serve"], { cwd: folder, stdio: ["ignore", "pipe", "inherit"] });
    try {
        await once(child.stdout, "data");
        const useLink = async (link: string): Promise<IncomingMessage> => {
            const call = request({
                socketPath: join(folder, "app.sock"), path: "/api/join", method: "POST",
                headers: { "Content-Type": "application/json", "X-Forwarded-Proto": "https" },
            });
            call.end(JSON.stringify({
                token: link.split("/").at(-1), email: "olive@example.com", password: "correct horse battery",
            }));
            const [response] = await once(call, "response") as [IncomingMessage];
            return response.resume();
        };
        assert.equal((await useLink(lost)).statusCode, 410);
        const response = await useLink(link);
        assert.equal(response.statusCode, 200);
        assert.match(response.headers["set-cookie"]?.[0] ?? "", /; Secure/);
    } finally {
        child.kill();
        await once(child, "exit");
    }
});

test("a settings file from before a setting existed still loads", () => {
    const file = join(folder, "old.json");
    writeFileSync(file, JSON.stringify({ port: 4700 }));
    const { port, url } = loadConfig(file);
    assert.deepEqual([port, url], [4700, null]);
});

test("an unknown or incomplete command fails instead of looking like it worked", () => {
    assert.throws(() => execFileSync(process.execPath, [cli, "links", "Olive"], { cwd: folder, stdio: "pipe" }), /unknown/);
    assert.throws(() => execFileSync(process.execPath, [cli, "invite"], { cwd: folder, stdio: "pipe" }), /unknown/);
});
