import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

export interface Config {
    port: number;
    /** A socket file to listen on instead of the port, for a proxy on this computer. */
    socket: string | null;
    /** The address people open, for the links the commands print. Null means this computer and port. */
    url: string | null;
    database: string;
    /** The folder agents work in. */
    workdir: string;
    /** HOME for agents, so they do not pick up your own sign-ins, keys or settings. */
    agentHome: string;
    /** Commands receive the prompt on standard input. {session} becomes the conversation ID. */
    startCommand: string[];
    resumeCommand: string[];
    checkCommand: string[];
    /** The only variables agents get besides PATH, HOME and LANG. All of them must be set. */
    passEnv: string[];
    timeoutMinutes: number;
    maxParallelRuns: number;
}

export const CONFIG_FILE = "arkprompt.config.json";

export const DEFAULT_CONFIG: Config = {
    port: 4600,
    socket: null,
    url: null,
    database: "arkprompt.db",
    workdir: "workspace",
    agentHome: "agent-home",
    startCommand: ["claude", "-p", "--session-id", "{session}"],
    resumeCommand: ["claude", "-p", "--resume", "{session}"],
    checkCommand: ["claude", "-p", "--tools", ""],
    passEnv: ["ANTHROPIC_API_KEY"],
    timeoutMinutes: 60,
    maxParallelRuns: 1,
};

const isText = (value: unknown): value is string => typeof value === "string" && value !== "";
const isCount = (value: unknown): value is number => Number.isInteger(value) && Number(value) > 0;
const isTextList = (value: unknown): value is string[] =>
    Array.isArray(value) && value.every(item => typeof item === "string");

export function loadConfig(path: string): Config {
    if (!existsSync(path)) throw new Error(`${path} is missing. Run "arkprompt init" first.`);
    const saved: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) throw new Error(`${path} must hold settings.`);
    const unknown = Object.keys(saved).filter(key => !(key in DEFAULT_CONFIG));
    if (unknown.length) throw new Error(`Unknown setting in ${path}: ${unknown.join(", ")}`);
    const config: Config = { ...DEFAULT_CONFIG, ...saved };
    const commands = [config.startCommand, config.resumeCommand, config.checkCommand];
    const valid =
        isCount(config.port) && config.port < 65536 && isCount(config.timeoutMinutes) && isCount(config.maxParallelRuns)
        && (config.socket === null || isText(config.socket))
        && (config.url === null || (isText(config.url) && /^https?:\/\/\S+\/$/.test(config.url)))
        && [config.database, config.workdir, config.agentHome].every(isText)
        && commands.every(command => isTextList(command) && isText(command[0])) && isTextList(config.passEnv);
    if (!valid) throw new Error(`${path} has a missing or invalid setting. Compare it with the README.`);
    const folder = dirname(resolve(path));
    return {
        ...config,
        socket: config.socket === null ? null : resolve(folder, config.socket),
        database: resolve(folder, config.database),
        workdir: resolve(folder, config.workdir),
        agentHome: resolve(folder, config.agentHome),
    };
}
