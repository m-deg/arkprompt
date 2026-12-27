import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const folder = mkdtempSync(join(tmpdir(), "arkprompt-cli-"));
const cli = join(import.meta.dirname, "../src/cli.ts");
after(() => rmSync(folder, { recursive: true, force: true }));

const run = (...args: string[]): string =>
    execFileSync(process.execPath, [cli, ...args], { cwd: folder, encoding: "utf8" }).trim().split("\n").at(-1) ?? "";

test("serves a proxy through a socket file, with HTTPS-only cookies", async () => {
    const lost = run("init", "Olive");
    const token = run("token", "Olive");
    const config = join(folder, "arkprompt.config.json");
    writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config, "utf8")), socket: "app.sock" }));
    const child = spawn(process.execPath, [cli, "serve"], { cwd: folder, stdio: ["ignore", "pipe", "inherit"] });
    try {
        await once(child.stdout, "data");
        const signIn = async (token: string): Promise<IncomingMessage> => {
            const call = request({
                socketPath: join(folder, "app.sock"), path: "/api/sign-in", method: "POST",
                headers: { "Content-Type": "application/json", "X-Forwarded-Proto": "https" },
            });
            call.end(JSON.stringify({ token }));
            const [response] = await once(call, "response") as [IncomingMessage];
            return response.resume();
        };
        assert.equal((await signIn(lost)).statusCode, 401);
        const response = await signIn(token);
        assert.equal(response.statusCode, 200);
        assert.match(response.headers["set-cookie"]?.[0] ?? "", /; Secure/);
    } finally {
        child.kill();
        await once(child, "exit");
    }
});

test("an unknown or incomplete command fails instead of looking like it worked", () => {
    assert.throws(() => execFileSync(process.execPath, [cli, "tokens", "Olive"], { cwd: folder, stdio: "pipe" }), /unknown/);
    assert.throws(() => execFileSync(process.execPath, [cli, "invite"], { cwd: folder, stdio: "pipe" }), /unknown/);
});
