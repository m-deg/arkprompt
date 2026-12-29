import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { CommandAgents, parseCheck } from "../src/agents.ts";
import { DEFAULT_CONFIG, type Config } from "../src/config.ts";

const folder = mkdtempSync(join(tmpdir(), "arkprompt-"));
after(() => rmSync(folder, { recursive: true }));
const node = (script: string): string[] => [process.execPath, "-e", script, "{session}"];
const agents = (changes: Partial<Config>): CommandAgents =>
    new CommandAgents({ ...DEFAULT_CONFIG, workdir: folder, agentHome: folder, passEnv: [], ...changes });
const request = { agentSessionId: "abc", body: "$(touch hacked); hello", resume: false };

/** Waits for something that takes longer on a busy computer. */
async function until(ready: () => boolean): Promise<void> {
    for (let tries = 0; !ready(); tries++) {
        assert.ok(tries < 1000, "It took too long.");
        await sleep(20);
    }
}

function isRunning(pid: number): boolean {
    try {
        return process.kill(pid, 0);
    } catch {
        return false;
    }
}

test("the prompt is passed as text, never through a shell", async () => {
    const command = node("process.stdin.on('data', d => console.log(process.argv[1], String(d)))");
    assert.deepEqual(await agents({ startCommand: command }).run(request), { ok: true, output: `abc ${request.body}` });
});

test("agents only get the variables they need", async () => {
    process.env.ARKPROMPT_TEST_SECRET = "private";
    const { output } = await agents({ startCommand: node("console.log(JSON.stringify(process.env))") }).run(request);
    assert.ok(!output.includes("private"));
    assert.equal(JSON.parse(output).HOME, folder);
});

test("a missing key stops the run instead of using another sign-in", async () => {
    await assert.rejects(agents({ passEnv: ["ARKPROMPT_TEST_MISSING"] }).run(request), /Set ARKPROMPT_TEST_MISSING/);
});

test("failures and missing programs are reported", async () => {
    const failed = await agents({ startCommand: node("console.error('bad'); process.exit(3)") }).run(request);
    assert.deepEqual(failed, { ok: false, output: "bad" });
    assert.equal((await agents({ startCommand: ["arkprompt-no-such-program"] }).run(request)).ok, false);
});

test("a run past its time limit is stopped", async () => {
    const slow = agents({ startCommand: node("setTimeout(() => {}, 60000)"), timeoutMinutes: 0.005 });
    const result = await slow.run(request);
    assert.equal(result.ok, false);
    assert.match(result.output, /time limit/);
});

test("closing ArkPrompt stops running agents and what they started", async () => {
    const child = "const c = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], "
        + "{ stdio: 'inherit' }); require('fs').writeFileSync('started', String(c.pid)); setTimeout(() => {}, 60000)";
    const started = join(folder, "started");
    const running = agents({ startCommand: node(child) });
    const result = running.run(request);
    await until(() => existsSync(started) && readFileSync(started, "utf8") !== "");
    const pid = Number(readFileSync(started, "utf8"));
    assert.ok(isRunning(pid));
    running.stopAll();
    assert.equal((await result).ok, false);
    await until(() => !isRunning(pid));
});

test("only a well-formed answer counts as a check", () => {
    const fenced = '```json\n{"verdict":"concern","text":"Reads keys"}\n```\n';
    assert.deepEqual(parseCheck(fenced), { verdict: "concern", text: "Reads keys" });
    for (const bad of ["clear", "{}", '{"verdict":"approved","text":"x"}', 'ok {"verdict":"clear","text":"x"}']) {
        assert.throws(() => parseCheck(bad));
    }
});
