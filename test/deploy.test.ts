import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import {
    chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { appConfig, FILES, Installer, MOUNT, ROOT, run, type Run } from "../deploy/install.ts";
import { CommandAgents } from "../src/agents.ts";
import { DEFAULT_CONFIG, loadConfig } from "../src/config.ts";

const LINK = "https://bigbetgroup.com/arkprompt/#join/";
const deploy = join(import.meta.dirname, "../deploy");

function setup(t: TestContext) {
    const root = mkdtempSync(join(tmpdir(), "arkprompt-deploy-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, "config"));
    const output: string[] = [];
    for (const name of ["log", "error"] as const) t.mock.method(console, name, (text: string) => { output.push(text); });
    const fake = { page: "<title>ArkPrompt</title>", fails: (_command: string[]): boolean => false, link: (name: string): string => LINK + name.padEnd(32, "x") };
    const runner: Run = (full, input) => {
        const command = full[0] === "sudo" ? full.slice(2) : full;
        if (fake.fails(command)) throw new Error("failed on purpose");
        if (command[0] === "curl") return fake.page;
        if (command[0].endsWith("/arkprompt")) return `shown once:\n${fake.link(command[1])}\n`;
        // Only file changes inside the temporary folder are real.
        return ["sh", "mv", "rm"].includes(command[0]) ? run(command, input) : "";
    };
    const release = (name: string, version: string): void => {
        mkdirSync(join(root, name));
        writeFileSync(join(root, name, "version"), version);
        mkdirSync(join(root, name, "app"));
        for (const file of ["website", "locations"]) writeFileSync(join(root, name, "app", file), version);
    };
    const version = (name = "release"): string => readFileSync(join(root, name, "version"), "utf8");
    return { root, output, fake, installer: new Installer(root, runner), release, version };
}

test("the owner's link is saved once and never shown", t => {
    const { root, output, installer } = setup(t);
    const file = join(root, "owner-link");
    installer.createOwner();
    assert.equal(readFileSync(file, "utf8"), LINK + "init".padEnd(32, "x") + "\n");
    assert.equal(statSync(file).mode & 0o777, 0o600);
    rmSync(file);
    installer.createOwner();
    assert.ok(!existsSync(file));
    assert.ok(!output.join().includes("initx"));
});

test("an interrupted owner setup gets a new link, and other text is never saved as one", t => {
    const { root, fake, installer } = setup(t);
    fake.fails = command => command[1] === "init";
    fake.link = () => "  arkprompt serve    start the app";
    assert.throws(() => installer.createOwner(), /did not return a link/);
    assert.ok(!existsSync(join(root, "owner-link")));
    fake.link = name => LINK + name.padEnd(32, "x");
    installer.createOwner();
    assert.equal(readFileSync(join(root, "owner-link"), "utf8"), LINK + "link".padEnd(32, "x") + "\n");
});

test("a server from before passwords gets a link for its owner", t => {
    const { root, fake, installer } = setup(t);
    writeFileSync(join(root, "config/owner-created"), "");
    fake.fails = command => command[1] === "init";
    installer.createOwner();
    assert.equal(readFileSync(join(root, "owner-link"), "utf8"), LINK + "link".padEnd(32, "x") + "\n");
});

test("an update keeps the previous version", t => {
    const { installer, release, version } = setup(t);
    release("release", "old");
    release("release.new", "new");
    installer.switchRelease({});
    assert.deepEqual([version(), version("release.previous")], ["new", "old"]);
});

test("a version that is missing or does not start is replaced by the previous one", t => {
    const { fake, installer, release, version } = setup(t);
    release("release", "old");
    assert.throws(() => installer.switchRelease({}));
    assert.equal(version(), "old");
    release("release.new", "new");
    fake.fails = command => command[0] === "curl" && version() === "new";
    assert.throws(() => installer.switchRelease({}), /on purpose/);
    assert.deepEqual([version(), version("release.new")], ["old", "new"]);
});

test("after a failed update the owner gets a new link, unless an earlier version gave them one", t => {
    const { root, fake, installer, release, version } = setup(t);
    const marker = join(root, "config/owner-invited");
    release("release", "old");
    const fail = (): void => {
        rmSync(join(root, "release.new"), { recursive: true, force: true });
        release("release.new", "new");
        fake.fails = command => command[0] === "nginx" && version() === "new";
        assert.throws(() => installer.switchRelease({}), /on purpose/);
    };
    fail();
    assert.ok(existsSync(join(root, "owner-link")) && !existsSync(marker));
    writeFileSync(marker, "");
    fail();
    assert.ok(existsSync(marker));
});

test("the service can read the new version even if the installing user keeps files private", t => {
    const { fake, installer } = setup(t);
    const usual = process.umask(0o077);
    t.after(() => { process.umask(usual); });
    let used = -1;
    fake.fails = command => {
        if (command[0] === "npm") used = process.umask();
        return command[0] === "npm";
    };
    assert.throws(() => installer.prepareRelease(), /on purpose/);
    assert.equal(used, 0o022);
});

test("a failed download leaves the running version alone", t => {
    const { fake, installer, release, version } = setup(t);
    release("release", "old");
    fake.fails = command => command[0] === "npm";
    assert.throws(() => installer.prepareRelease(), /on purpose/);
    assert.equal(version(), "old");
});

test("a failure at any later step brings back the previous files with the previous version", t => {
    const { root, fake, installer, release, version } = setup(t);
    const [website, app] = [join(root, "installed-website"), join(root, "new-folder/app")];
    const files = { website, locations: app };
    writeFileSync(website, "old");
    release("release", "old");
    const failures: Partial<typeof fake>[] = [
        { fails: command => command[0] === "nginx" && version() === "new" },
        { fails: command => command.includes("reload") && version() === "new" },
        { fails: command => command.at(-1) === "https://arkprompt.ai/about" && version() === "new" },
        { fails: command => command.at(-1) === app && command[2].startsWith("set") },
    ];
    for (const failure of failures) {
        rmSync(join(root, "release.new"), { recursive: true, force: true });
        release("release.new", "new");
        fake.fails = failure.fails!;
        assert.throws(() => installer.switchRelease(files), /on purpose/);
        assert.deepEqual([version(), readFileSync(website, "utf8"), existsSync(app)], ["old", "old", false]);
    }
    fake.fails = () => false;
    installer.switchRelease(files);
    assert.deepEqual([version(), readFileSync(website, "utf8"), readFileSync(app, "utf8")], ["new", "new", "new"]);
    assert.ok(!existsSync(website + ".previous") && !existsSync(app + ".absent"));
});

test("a page from another app does not count as working", t => {
    const { fake, installer, release } = setup(t);
    release("release.new", "new");
    fake.page = "<title>Big Bet Group</title>";
    assert.throws(() => installer.switchRelease({}), /Another page answers/);
});

test("every file outside the release comes with the version", () => {
    for (const name of Object.keys(FILES).filter(name => name.startsWith("deploy/")))
        assert.ok(existsSync(join(deploy, "..", name)), name);
});

test("a server without the certificate is left alone", t => {
    const { root, installer } = setup(t);
    assert.throws(() => installer.install(), /Save the arkprompt\.ai certificate/);
    assert.deepEqual(readdirSync(root), ["config"]);
});

test("the service, mount, website and app settings agree with the installer", t => {
    const { root } = setup(t);
    const mount = readFileSync(join(deploy, "arkprompt-data.mount"), "utf8");
    assert.ok(mount.includes(`What=${ROOT}/data.img\nWhere=${ROOT}/data\n`));
    assert.equal(MOUNT, `${ROOT}/data`.slice(1).replaceAll("/", "-") + ".mount");
    const service = readFileSync(join(deploy, "arkprompt.service"), "utf8");
    assert.ok(service.includes(`ExecStart=${ROOT}/release/bin/node ${ROOT}/release/app/src/cli.ts serve\n`));
    assert.match(service, /TemporaryFileSystem=\/datadrive:ro\n[^]*IPAddressDeny=127\.0\.0\.0\/8 /);
    assert.ok(readFileSync(join(deploy, "nginx/website.conf"), "utf8").includes(`root ${ROOT}/release/app/website;`));
    const file = join(root, "arkprompt.config.json");
    writeFileSync(file, JSON.stringify(appConfig(ROOT)));
    assert.equal(loadConfig(file).database, `${ROOT}/state/arkprompt.db`);
    assert.equal(loadConfig(file).url, LINK.slice(0, LINK.indexOf("#")));
});

test("a key is saved with its provider, and both reach the agent command through the installed settings", async t => {
    const { root } = setup(t);
    const [saved, commands] = [join(root, "saved"), join(root, "commands")];
    // Stands in for sudo: notes every command, and keeps what would become the key file.
    const sudo = `#!/bin/sh\necho "$*" >> ${commands}\nif [ "$1" = sh ]; then cat > ${saved}; fi\n`;
    writeFileSync(join(root, "sudo"), sudo);
    chmodSync(join(root, "sudo"), 0o755);
    const save = (key: string, ...provider: string[]) => spawnSync(join(deploy, "set-key.sh"), provider,
        { input: key, encoding: "utf8", env: { PATH: `${root}:${process.env.PATH}` } });

    const keys = [["anthropic", "sk-first\n", "sk-first"], ["deepseek", "  sk-second", "sk-second"]];
    for (const [provider, typed, key] of keys) {
        const result = provider === "anthropic" ? save(typed) : save(typed, provider);
        assert.equal(result.status, 0);
        assert.ok(!(result.stdout + result.stderr).includes(key));
        assert.equal(readFileSync(saved, "utf8"), `ARKPROMPT_PROVIDER=${provider}\nARKPROMPT_KEY=${key}\n`);
    }
    // An empty provider is a mistake in whatever called this, never a wish for Anthropic.
    const refused = [["", "deepseek", 1], ["sk-third", "another", 2], ["sk-third", "", 2]] as const;
    for (const [key, provider, status] of refused) {
        assert.equal(save(key, provider).status, status);
        assert.match(readFileSync(saved, "utf8"), /=sk-second\n$/);
    }
    // The key is handed over as input, so it never shows in a list of running commands.
    const ran = readFileSync(commands, "utf8").trim().split("\n");
    assert.ok(!ran.join().includes("sk-"));
    assert.deepEqual(ran.filter(line => !line.startsWith("sh -c ")), Array(2).fill("systemctl restart arkprompt"));

    // The service gets the saved lines as its environment, and the installed settings pass on exactly those.
    const service = Object.fromEntries(readFileSync(saved, "utf8").trim().split("\n").map(line => line.split("=")));
    Object.assign(process.env, service);
    t.after(() => { for (const name of Object.keys(service)) delete process.env[name]; });
    const settings = join(root, "arkprompt.config.json");
    writeFileSync(settings, JSON.stringify(appConfig(ROOT)));
    // What an agent prints never shows a key, so this one reports each value in another form.
    const show = [process.execPath, "-e", `console.log(JSON.stringify(
        Object.entries(process.env).map(([name, value]) => [name, Buffer.from(value).toString("hex")])))`];
    const agents = new CommandAgents({ ...loadConfig(settings), workdir: root, agentHome: root, startCommand: show });
    const { output } = await agents.run({ agentSessionId: "one", body: "", resume: false });
    const received = (JSON.parse(output) as [string, string][])
        .filter(([name]) => /^(ARKPROMPT|ANTHROPIC|CLAUDE)/.test(name))
        .map(([name, value]) => [name, Buffer.from(value, "hex").toString()]);
    assert.deepEqual(Object.fromEntries(received), service);

    // If the version before this one is put back, it finds no key under Anthropic's name to send anywhere.
    const anthropic = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    t.after(() => { if (anthropic) process.env.ANTHROPIC_API_KEY = anthropic; });
    const earlier = new CommandAgents({ ...loadConfig(settings), passEnv: DEFAULT_CONFIG.passEnv, startCommand: show });
    await assert.rejects(earlier.run({ agentSessionId: "one", body: "", resume: false }), /Set ANTHROPIC_API_KEY/);
});

const bubblewrap = existsSync("/usr/bin/bwrap") && spawnSync("bwrap", ["--ro-bind", "/", "/", "true"]).status === 0;

/** The folders of an installed version, with a script in place of Claude Code. Returns how to start an agent. */
function sandbox(root: string, claude: string): (provider: string, ...args: string[]) => SpawnSyncReturns<string> {
    for (const name of ["release/bin", "release/app/deploy", "data/homes/other", "data/workspace", "state"]) {
        mkdirSync(join(root, name), { recursive: true });
    }
    writeFileSync(join(root, "state/arkprompt.db"), "members");
    writeFileSync(join(root, "release/resolv.conf"), "");
    writeFileSync(join(root, "data/workspace/task"), "");
    copyFileSync(process.execPath, join(root, "release/bin/node"));
    for (const name of ["agent.sh", "app/deploy/deepseek.env", "app/deploy/relay.ts"]) {
        copyFileSync(join(deploy, name.split("/").at(-1)!), join(root, "release", name));
    }
    writeFileSync(join(root, "release/bin/claude"), `#!/bin/sh\n${claude}\n`);
    chmodSync(join(root, "release/bin/claude"), 0o755);
    return (provider, ...args) => spawnSync(join(root, "release/agent.sh"), args, {
        encoding: "utf8", env: { PATH: process.env.PATH, ARKPROMPT_PROVIDER: provider, ARKPROMPT_KEY: "sk-test" },
    });
}

test("an agent sees only its own conversation and the workspace", { skip: !bubblewrap }, t => {
    const { root } = setup(t);
    const agent = sandbox(root, `ls "$HOME"; echo "in $PWD:"; ls /workspace 2>&1; echo mark > "$HOME/mark"
ls ${root} /home /datadrive /etc/passwd /run 2>/dev/null; echo "args $*"`);
    const start = (...args: string[]) => agent("anthropic", ...args).stdout;
    assert.equal(start("one", "--resume", "one"),
        "in /workspace:\ntask\n/home:\nagent\nargs -p --bare --setting-sources  --strict-mcp-config --resume one\n");
    assert.match(start("one"), /^mark\nin/);
    assert.match(start("two"), /^in/);
    for (let time = 0; time < 2; time++) assert.match(start("check"), /^in \/home\/agent:\nls: cannot access/);
});

test("the sandbox never receives the provider credential, even in a check", { skip: !bubblewrap }, t => {
    const { root } = setup(t);
    const agent = sandbox(root, 'test -S /model.sock && echo socket; env; cat /proc/self/environ');
    for (const id of ["check", "one"]) {
        const result = agent("deepseek", id);
        assert.equal(result.status, 0, result.stderr);
        assert.doesNotMatch(result.stdout, /sk-test|ARKPROMPT_KEY/);
        assert.match(result.stdout, /^socket\n/);
    }
});

test("an agent gets only the local socket and its provider's models", { skip: !bubblewrap }, t => {
    const { root } = setup(t);
    const agent = sandbox(root, 'env | grep -E "^(ANTHROPIC|ARKPROMPT|CLAUDE)" | sort');
    // Claude Code is told that the address and the key come from here, so a setting left in a home cannot change them.
    const always = ["ANTHROPIC_API_KEY=local-relay", "ANTHROPIC_BASE_URL=http://127.0.0.1:1",
        "ANTHROPIC_UNIX_SOCKET=/model.sock", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1",
        "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST=1"];
    assert.equal(agent("anthropic", "check").stdout, always.join("\n") + "\n");
    const settings: string[] = readFileSync(join(deploy, "deepseek.env"), "utf8").match(/^\w+=.*$/gm) ?? [];
    assert.ok(settings.includes("ANTHROPIC_BASE_URL=https://api.deepseek.com/anthropic"));
    // Where one of these is missing, Claude Code asks for a Claude model, and DeepSeek picks one of its own for that.
    const uses = ["ANTHROPIC", "ANTHROPIC_DEFAULT_OPUS", "ANTHROPIC_DEFAULT_SONNET", "ANTHROPIC_DEFAULT_HAIKU"];
    for (const use of [...uses, "CLAUDE_CODE_SUBAGENT"]) {
        assert.ok(settings.some(line => line.startsWith(`${use}_MODEL=deepseek-`)), use);
    }
    const models = settings.filter(line => !line.startsWith("ANTHROPIC_BASE_URL="));
    assert.equal(agent("deepseek", "one").stdout, [...always, ...models].sort().join("\n") + "\n");
    // A conversation stays with the provider it started with. A check has no conversation to keep.
    const moved = agent("anthropic", "one");
    assert.deepEqual([moved.status, moved.stdout], [1, ""]);
    assert.match(moved.stderr, /started with deepseek\. Start a new session to use anthropic/);
    assert.equal(agent("anthropic", "two").stdout, always.join("\n") + "\n");
    assert.notEqual(agent("anthropic", "other").status, 0);
    // Without DeepSeek's address the key would go to Anthropic, so the agent must not start.
    const file = join(root, "release/app/deploy/deepseek.env");
    const unreadable = (): void => { writeFileSync(file, "ANTHROPIC_BASE_URL=x\n"); chmodSync(file, 0); };
    // Whoever runs as root can read every file, so that case only counts for an ordinary user.
    const damages = [() => writeFileSync(file, ""), () => rmSync(file), ...(process.getuid?.() ? [unreadable] : [])];
    for (const damage of damages) {
        damage();
        const incomplete = agent("deepseek", "one");
        assert.notEqual(incomplete.status, 0);
        assert.equal(incomplete.stdout, "");
    }
    const unknown = agent("another", "one");
    assert.deepEqual([unknown.status, unknown.stdout], [1, ""]);
    assert.match(unknown.stderr, /set-key\.sh/);
});
