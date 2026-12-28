#!/usr/bin/env node
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { CommandAgents } from "./agents.ts";
import { CONFIG_FILE, DEFAULT_CONFIG, loadConfig } from "./config.ts";
import { createApp } from "./server.ts";
import { Store } from "./store.ts";
import { Workflow } from "./workflow.ts";

const HELP = `ArkPrompt: prompt together, review before it runs.

  arkprompt init <your name>              set up this folder and print your sign-in link
  arkprompt invite <name> [reviewer]      add a coworker and print their link
  arkprompt link <name>                   print a new link, for example for a forgotten password
  arkprompt remove <name>                 end a coworker's access
  arkprompt serve                         start the app on this computer`;

function openStore(): Store {
    const { database } = loadConfig(CONFIG_FILE);
    // SQLite gives its side files the same access as the database, so make that private before opening it.
    closeSync(openSync(database, "a", 0o600));
    chmodSync(database, 0o600);
    return new Store(database);
}

/** The link opens the page where the person chooses their email and password. */
function printLink(name: string, token: string): void {
    const { url, port } = loadConfig(CONFIG_FILE);
    console.log(`Link for ${name}. It works once, within 7 days:\n${url ?? `http://127.0.0.1:${port}/`}#join/${token}`);
}

function init(name: string): void {
    if (!existsSync(CONFIG_FILE)) writeFileSync(CONFIG_FILE, JSON.stringify(DEFAULT_CONFIG, null, 4) + "\n");
    const config = loadConfig(CONFIG_FILE);
    for (const folder of [config.workdir, config.agentHome]) mkdirSync(folder, { recursive: true, mode: 0o700 });
    const store = openStore();
    if (store.hasOwner()) throw new Error("This folder is already set up.");
    printLink(name, store.addMember(name, "owner"));
}

function serve(): void {
    const config = loadConfig(CONFIG_FILE);
    const store = openStore();
    if (!store.hasOwner()) throw new Error('Run "arkprompt init <your name>" first.');
    const agents = new CommandAgents(config);
    const workflow = new Workflow(store, agents, config.maxParallelRuns);
    process.on("exit", () => agents.stopAll());
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => process.exit(0));
    // Take the port first: a second copy must not touch prompts the first one is running.
    const server = createServer(createApp(store, workflow));
    server.on("error", error => { throw error; });
    server.on("listening", () => {
        workflow.recover();
        console.log(`ArkPrompt is open at ${config.url ?? `http://127.0.0.1:${config.port}/`}`);
    });
    if (config.socket) server.listen({ path: config.socket, readableAll: true, writableAll: true });
    else server.listen(config.port, "127.0.0.1");
}

const [command, name, role] = process.argv.slice(2);
try {
    if (command === "init" && name) init(name);
    else if (command === "invite" && name && (role === undefined || role === "reviewer")) {
        printLink(name, openStore().addMember(name, role ?? "contributor"));
    } else if (command === "link" && name) {
        const token = openStore().newLink(name);
        if (!token) throw new Error(`No coworker named ${name}.`);
        printLink(name, token);
    } else if (command === "remove" && name) {
        if (!openStore().removeMember(name)) throw new Error(`No coworker named ${name}.`);
        console.log(`${name} no longer has access.`);
    } else if (command === "serve") serve();
    else if (command === undefined || command === "help" || command === "--help") console.log(HELP);
    else throw new Error(`That command is unknown or incomplete.\n\n${HELP}`);
} catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
}
