import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
    chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { appConfig, FILES, Installer, MOUNT, ROOT, run, type Run } from "../deploy/install.ts";
import { loadConfig } from "../src/config.ts";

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

const bubblewrap = existsSync("/usr/bin/bwrap") && spawnSync("bwrap", ["--ro-bind", "/", "/", "true"]).status === 0;
test("an agent sees only its own conversation and the workspace", { skip: !bubblewrap }, t => {
    const { root } = setup(t);
    for (const name of ["release/bin", "data/homes/other", "data/workspace", "state"]) mkdirSync(join(root, name), { recursive: true });
    writeFileSync(join(root, "state/arkprompt.db"), "members");
    writeFileSync(join(root, "release/resolv.conf"), "");
    writeFileSync(join(root, "data/workspace/task"), "");
    const agent = join(root, "release/agent.sh");
    copyFileSync(join(deploy, "agent.sh"), agent);
    writeFileSync(join(root, "release/bin/claude"), `#!/bin/sh
ls "$HOME"; echo "in $PWD:"; ls /workspace 2>&1; echo mark > "$HOME/mark"
ls ${root} /home /datadrive /etc/passwd /run 2>/dev/null; echo "args $*"
`);
    chmodSync(join(root, "release/bin/claude"), 0o755);
    const start = (...args: string[]): string => execFileSync(agent, args, { encoding: "utf8" });
    assert.equal(start("one", "--resume", "one"),
        "in /workspace:\ntask\n/home:\nagent\nargs -p --bare --setting-sources user --strict-mcp-config --resume one\n");
    assert.match(start("one"), /^mark\nin/);
    assert.match(start("two"), /^in/);
    for (let time = 0; time < 2; time++) assert.match(start("check"), /^in \/home\/agent:\nls: cannot access/);
});
