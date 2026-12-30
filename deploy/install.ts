#!/usr/bin/env node
/**
 * Installs or updates arkprompt.ai and the hosted app on a Debian server that has Nginx, Node.js, Git and bubblewrap.
 * Run it from a clone as a user with sudo rights: `git pull && node deploy/install.ts`.
 * It installs the clone's last commit. The running service never uses the clone itself.
 */
import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";

export const ROOT = "/datadrive/arkprompt";
export const MOUNT = "datadrive-arkprompt-data.mount";
const CLAUDE_PACKAGE = "@anthropic-ai/claude-code@2.1.341";
const COMMAND = "/usr/local/bin/arkprompt";
const SOCKET = "/run/arkprompt/app.sock";
const KEY_FILE = "/etc/arkprompt.env";
const DATA_SIZE = "10G";
/** Marks that the owner got a link. Servers from before passwords have "owner-created" instead, so they get one too. */
const INVITED = "owner-invited";
const SOURCE = join(import.meta.dirname, "..");
/** The files this version installs outside its own folder. */
export const FILES = {
    "deploy/arkprompt.service": "/etc/systemd/system/arkprompt.service",
    "deploy/nginx/website.conf": "/etc/nginx/conf.d/arkprompt.project",
    "deploy/nginx/app.locations": "/etc/nginx/bigbetgroup.d/arkprompt.locations",
    "arkprompt.config.json": `${ROOT}/config/arkprompt.config.json`,
};
const PAGES = ["https://arkprompt.ai/", "https://arkprompt.ai/about", "https://bigbetgroup.com/arkprompt/"];

// A copy or a note of the earlier state stays next to each file until the new version works.
const INSTALL = 'set -eu; mkdir -p "$(dirname "$2")"; rm -f "$2.previous" "$2.absent"; '
    + 'if [ -e "$2" ]; then cp -p "$2" "$2.previous"; else touch "$2.absent"; fi; install -m 0644 "$1" "$2"';
const RESTORE = 'if [ -e "$1.previous" ]; then mv -f "$1.previous" "$1"; '
    + 'elif [ -e "$1.absent" ]; then rm -f "$1" "$1.absent"; fi';

/** Runs one program and returns what it printed. */
export type Run = (command: string[], input?: string) => string;

export const run: Run = (command, input) => {
    const result = spawnSync(command[0], command.slice(1), {
        input, encoding: "utf8", maxBuffer: 1 << 26,
        stdio: [input === undefined ? "ignore" : "pipe", "pipe", "inherit"],
    });
    // The input can hold a secret, so name only the program.
    if (result.status !== 0) throw new Error(`Failed: ${command.slice(0, 5).join(" ")}`);
    return result.stdout;
};

export class Installer {
    private readonly root: string;
    private readonly run: Run;

    public constructor(root: string, runner: Run) {
        this.root = root;
        this.run = runner;
    }

    public install(): void {
        const { root } = this;
        for (const file of [`${root}/tls/cert.pem`, `${root}/tls/key.pem`]) {
            if (!existsSync(file)) throw new Error(`Save the arkprompt.ai certificate as ${file} first.`);
        }
        if (spawnSync("id", ["-u", "arkprompt"]).status !== 0) {
            this.sudo("useradd", "--system", "--user-group", "--no-create-home", "--home-dir", `${root}/data`,
                "--shell", "/usr/sbin/nologin", "arkprompt");
        }
        this.sudo("install", "-d", "-m", "0755", root, `${root}/config`);
        this.prepareRelease();
        this.createData();
        if (!existsSync(KEY_FILE)) this.write(KEY_FILE, "", "0600");
        // Members are managed on the server, as the app's own user.
        this.write(COMMAND, `#!/bin/sh\ncd ${root}/config && exec sudo -u arkprompt ${root}/release/bin/node `
            + `--disable-warning=ExperimentalWarning ${root}/release/app/src/cli.ts "$@"\n`, "0755");
        this.switchRelease(FILES);
        for (const page of PAGES) console.log(`Running: ${page}`);
        if (statSync(KEY_FILE).size === 0)
            console.log("Agents cannot run yet. Save their API key with deploy/set-key.sh.");
    }

    /** Builds the new version next to the running one, so a failed download changes nothing. */
    public prepareRelease(): void {
        // The service runs as another user and must be able to read these files, whoever installs them.
        process.umask(0o022);
        const next = `${this.root}/release.new`;
        this.sudo("rm", "-rf", next);
        this.sudo("install", "-d", "-m", "0755", "-o", String(process.getuid?.()), next, `${next}/bin`, `${next}/app`);
        this.run(["git", "-C", SOURCE, "archive", "--output", `${next}/app.tar`, "HEAD"]);
        this.run(["tar", "-xf", `${next}/app.tar`, "-C", `${next}/app`]);
        this.run(["npm", "ci", "--prefix", `${next}/app`, "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"]);
        this.run(["npm", "install", "--prefix", `${next}/cli`, "--no-audit", "--no-fund", CLAUDE_PACKAGE]);
        // The installed programs can be links into a home folder, which the service cannot see.
        this.run(["cp", "--dereference", `${next}/cli/node_modules/.bin/claude`, `${next}/bin/claude`]);
        this.run(["cp", "--dereference", process.execPath, `${next}/bin/node`]);
        this.run(["rm", "-rf", `${next}/cli`, `${next}/app.tar`]);
        this.run(["install", "-m", "0755", `${SOURCE}/deploy/agent.sh`, `${next}/agent.sh`]);
        this.write(`${next}/app/arkprompt.config.json`, JSON.stringify(appConfig(this.root), null, 4) + "\n", "0644");
        // The service cannot reach a name server on the private network.
        this.write(`${next}/resolv.conf`, "nameserver 1.1.1.1\nnameserver 1.0.0.1\n", "0644");
        this.sudo("chown", "-R", "root:root", next);
        this.run([`${next}/bin/claude`, "--version"]);
    }

    /** The app's database stays on the main disk, so agents that fill theirs cannot stop reviews. */
    private createData(): void {
        const data = `${this.root}/data`;
        const image = `${this.root}/data.img`;
        this.sudo("install", "-d", "-m", "0755", data);
        if (!existsSync(image)) {
            this.sudo("sh", "-c", 'umask 077 && rm -f "$1.new" && fallocate -l "$2" "$1.new" && '
                + 'mkfs.ext4 -q -m 0 -E nodiscard "$1.new" && mv "$1.new" "$1"', "sh", image, DATA_SIZE);
        }
        // systemd requires the name of a mount unit to be its path.
        this.sudo("install", "-m", "0644", `${SOURCE}/deploy/arkprompt-data.mount`, `/etc/systemd/system/${MOUNT}`);
        this.sudo("systemctl", "daemon-reload");
        this.sudo("systemctl", "enable", "--now", MOUNT);
        this.run(["mountpoint", "--quiet", data]);
        this.sudo("install", "-d", "-m", "0700", "-o", "arkprompt", "-g", "arkprompt", data, `${this.root}/state`);
    }

    /**
     * Puts the new version and its files in place and checks the pages. If anything fails, everything from the previous
     * version comes back.
     */
    public switchRelease(files: Record<string, string>): void {
        const release = `${this.root}/release`;
        const [next, previous] = [`${release}.new`, `${release}.previous`];
        const updating = existsSync(release);
        if (updating) {
            this.sudo("rm", "-rf", previous);
            this.sudo("mv", release, previous);
        }
        let invited = false;
        try {
            this.sudo("mv", next, release);
            for (const [name, file] of Object.entries(files)) {
                this.sudo("sh", "-c", INSTALL, "sh", `${release}/app/${name}`, file);
            }
            invited = this.createOwner();
            this.start();
        } catch (error) {
            // The owner's link only lasts a few days, so the next attempt must make a new one.
            if (invited) this.sudo("rm", "-f", `${this.root}/config/${INVITED}`);
            for (const file of Object.values(files)) this.sudo("sh", "-c", RESTORE, "sh", file);
            if (updating) {
                if (existsSync(release)) this.sudo("mv", release, next);
                this.sudo("mv", previous, release);
                this.start();
                console.error(`The previous version is running again. The failed one is in ${next}.`);
            }
            throw error;
        }
        for (const file of Object.values(files)) this.sudo("rm", "-f", `${file}.previous`, `${file}.absent`);
    }

    /** Returns whether it made a sign-in link for the owner, which happens once. */
    public createOwner(): boolean {
        const invited = `${this.root}/config/${INVITED}`;
        if (existsSync(invited)) return false;
        let answer: string;
        try {
            answer = this.run([COMMAND, "init", "Owner"]);
        } catch {
            // The owner exists already: from an interrupted installation, or from before passwords.
            answer = this.run([COMMAND, "link", "Owner"]);
        }
        // Keep the link out of the terminal and logs.
        const link = answer.trim().split("\n").at(-1) ?? "";
        if (!/^https:\S+#join\/[\w-]{32}$/.test(link)) throw new Error("ArkPrompt did not return a link for the owner.");
        this.write(`${this.root}/owner-link`, link + "\n", "0600");
        this.write(invited, "", "0644");
        console.log(`The owner's sign-in link is in ${this.root}/owner-link. Read it with sudo, then delete the file.`);
        return true;
    }

    private start(): void {
        this.sudo("systemctl", "daemon-reload");
        this.sudo("systemctl", "enable", "arkprompt");
        this.sudo("systemctl", "restart", "arkprompt");
        this.run(["curl", "--fail", "--silent", "--output", "/dev/null", "--retry", "10", "--retry-delay", "1",
            "--retry-all-errors", "--unix-socket", SOCKET, "http://localhost/"]);
        this.sudo("nginx", "-t", "-q");
        this.sudo("systemctl", "reload", "nginx");
        for (const page of PAGES) {
            const html = this.run(["curl", "--fail", "--silent", "--insecure", "--retry", "5", "--retry-all-errors",
                "--resolve", `${new URL(page).hostname}:443:127.0.0.1`, page]);
            if (!/<title>[^<]*ArkPrompt/.test(html)) throw new Error(`Another page answers at ${page}.`);
        }
    }

    private sudo(...command: string[]): string {
        return this.run(["sudo", "-n", ...command]);
    }

    /** Writes a root-owned file that is never readable by others in between. */
    private write(path: string, content: string, mode: string): void {
        this.run(["sudo", "-n", "sh", "-c",
            'umask 077 && cat > "$1.new" && chmod "$2" "$1.new" && mv -f "$1.new" "$1"', "sh", path, mode], content);
    }
}

export function appConfig(root: string): Record<string, unknown> {
    const agent = `${root}/release/agent.sh`;
    const work = [agent, "{session}", "--permission-mode", "acceptEdits"];
    return {
        socket: SOCKET,
        url: "https://bigbetgroup.com/arkprompt/",
        database: `${root}/state/arkprompt.db`,
        workdir: `${root}/data/workspace`,
        agentHome: `${root}/data/homes`,
        startCommand: [...work, "--session-id", "{session}"],
        resumeCommand: [...work, "--resume", "{session}"],
        checkCommand: [agent, "check", "--tools", ""],
        // What deploy/set-key.sh saves. agent.sh turns them into what Claude Code needs for that provider.
        passEnv: ["ARKPROMPT_KEY", "ARKPROMPT_PROVIDER"],
        maxParallelRuns: 2,
    };
}

if (import.meta.main) {
    try {
        new Installer(ROOT, run).install();
    } catch (error) {
        console.error(error instanceof Error ? error.message : error);
        process.exitCode = 1;
    }
}
