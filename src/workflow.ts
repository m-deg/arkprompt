import { UserError } from "./errors.ts";
import type { Store } from "./store.ts";
import type { CheckResult, Member, Prompt, RunRequest, RunResult, Session, SessionSummary } from "./types.ts";

export const LIMITS = { title: 120, body: 20_000, note: 2_000 } as const;

/** Control, zero-width, text-direction and tag characters. A reviewer cannot see them but an agent reads them. */
const HIDDEN = /[\p{Bidi_Control}\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B\u2060-\u206F\uFEFF\u{E0000}-\u{E007F}]/u;

export interface Agents {
    readonly provider?: string | null;
    check(body: string): Promise<CheckResult>;
    run(request: RunRequest): Promise<RunResult>;
}

/**
 * The review loop. Two rules hold everywhere:
 * only the exact revision a person approved can run, and the checking agent can advise but never approve.
 */
export class Workflow {
    private readonly store: Store;
    private readonly agents: Agents;
    private readonly maxParallelRuns: number;
    private readonly busySessions = new Set<number>();
    private readonly startedChecks = new Set<number>();
    private activeChecks = 0;
    private readonly pending = new Set<Promise<void>>();

    public constructor(store: Store, agents: Agents, maxParallelRuns: number) {
        this.store = store;
        this.agents = agents;
        this.maxParallelRuns = maxParallelRuns;
    }

    /** Continues after a restart. An interrupted run may have done work, so it is reported, never repeated. */
    public recover(): void {
        for (const id of this.store.idsWithStatus("running")) {
            this.store.transaction(() => {
                this.store.setOutput(id, "ArkPrompt stopped while this was running. Check that the agent has stopped, and check its work.");
                this.store.move(id, "running", "failed");
            });
        }
        this.startChecks();
        this.startRuns();
    }

    /** Resolves when no check or run is in progress. */
    public async idle(): Promise<void> {
        while (this.pending.size) await Promise.all(this.pending);
    }

    public listSessions(member: Member): SessionSummary[] {
        return this.store.sessions().filter(session => this.canOpen(member, session));
    }

    public createSession(member: Member, title: unknown): Session {
        const name = this.text(title, "title", LIMITS.title).trim();
        return this.visibleSession(member, this.store.addSession(name, member.id, this.agents.provider));
    }

    public visibleSession(member: Member, id: number): Session {
        const session = this.store.session(id);
        if (!session || !this.canOpen(member, session)) throw new UserError(404, "Session not found.");
        return session;
    }

    public listPrompts(member: Member, sessionId: number): Prompt[] {
        return this.store.prompts(this.visibleSession(member, sessionId).id);
    }

    public setDone(member: Member, sessionId: number, done: unknown): Session {
        if (typeof done !== "boolean") throw new UserError(400, "done must be true or false.");
        const session = this.visibleSession(member, sessionId);
        this.store.transaction(() => {
            if (done && this.openPrompt(session.id)) {
                throw new UserError(409, "Finish the open prompt before closing this session.");
            }
            this.store.setSessionDone(session.id, done);
        });
        return this.visibleSession(member, sessionId);
    }

    public submit(member: Member, sessionId: number, body: unknown): Prompt {
        const text = this.text(body, "prompt", LIMITS.body);
        const session = this.visibleSession(member, sessionId);
        this.requireProvider(session.id);
        const id = this.store.transaction(() => {
            if (this.visibleSession(member, session.id).done) {
                throw new UserError(409, "This session is done. Reopen it to continue.");
            }
            if (this.openPrompt(session.id)) {
                throw new UserError(409, "This session already has a prompt in progress.");
            }
            return this.store.addPrompt(session.id, member.id, text);
        });
        this.startChecks();
        return this.visiblePrompt(member, id);
    }

    /** The author answers a request for changes. */
    public revise(member: Member, promptId: number, body: unknown): Prompt {
        const text = this.text(body, "prompt", LIMITS.body);
        this.store.transaction(() => {
            const prompt = this.visiblePrompt(member, promptId);
            if (prompt.author.id !== member.id) throw new UserError(403, "Only the author can revise this prompt.");
            this.requireProvider(prompt.sessionId);
            this.require(this.store.move(prompt.id, "changes_requested", "checking"));
            this.store.addRevision(prompt.id, prompt.revisions.length + 1, text, member.id);
        });
        this.startChecks();
        return this.visiblePrompt(member, promptId);
    }

    public requestChanges(member: Member, promptId: number, revision: unknown, note: unknown): Prompt {
        const text = this.text(note, "note", LIMITS.note);
        this.store.transaction(() => {
            const prompt = this.reviewable(member, promptId, revision);
            this.require(this.store.move(prompt.id, "in_review", "changes_requested"));
            this.store.addNote(prompt.id, prompt.revisions.length, "changes_requested", member.id, text);
        });
        return this.visiblePrompt(member, promptId);
    }

    /** Approves the revision the reviewer read. A supplied body is saved as their edit and approved with it. */
    public approve(member: Member, promptId: number, revision: unknown, body?: unknown): Prompt {
        const edited = body === undefined ? undefined : this.text(body, "prompt", LIMITS.body);
        this.store.transaction(() => {
            const prompt = this.reviewable(member, promptId, revision);
            this.requireProvider(prompt.sessionId);
            let approved = prompt.revisions.length;
            if (edited !== undefined && edited !== prompt.revisions[approved - 1].body) {
                approved += 1;
                this.store.addRevision(prompt.id, approved, edited, member.id);
            }
            this.require(this.store.move(prompt.id, "in_review", "queued"));
            this.store.setApprovedRevision(prompt.id, approved);
            this.store.addNote(prompt.id, approved, "approved", member.id, "");
        });
        this.startRuns();
        return this.visiblePrompt(member, promptId);
    }

    private reviewable(member: Member, promptId: number, revision: unknown): Prompt {
        if (!this.canReview(member)) throw new UserError(403, "Only a reviewer can do this.");
        const prompt = this.visiblePrompt(member, promptId);
        const contributed = prompt.author.id === member.id;
        if (contributed && member.role !== "owner") throw new UserError(403, "Someone else must review your prompt.");
        this.require(prompt.status === "in_review" && prompt.revisions.length === revision);
        return prompt;
    }

    private visiblePrompt(member: Member, id: number): Prompt {
        const prompt = this.store.prompt(id);
        if (!prompt) throw new UserError(404, "Prompt not found.");
        this.visibleSession(member, prompt.sessionId);
        return prompt;
    }

    private openPrompt(sessionId: number): boolean {
        return this.store.prompts(sessionId).some(prompt => !["finished", "failed"].includes(prompt.status));
    }

    /** Contributors work together with the owner in sessions either of them starts, but do not see each other's. */
    private canOpen(member: Member, { createdBy }: Session): boolean {
        return this.canReview(member) || createdBy.id === member.id || createdBy.role === "owner";
    }

    private canReview(member: Member): boolean {
        return member.role === "owner" || member.role === "reviewer";
    }

    private require(current: boolean): void {
        if (!current) throw new UserError(409, "This prompt changed since you opened it. Read the latest version first.");
    }

    private text(value: unknown, label: string, limit: number): string {
        if (typeof value !== "string" || !value.trim()) throw new UserError(400, `Write a ${label} first.`);
        if (value.length > limit) throw new UserError(400, `Keep the ${label} under ${limit} characters.`);
        if (HIDDEN.test(value)) throw new UserError(400, `Remove the hidden characters from the ${label}.`);
        return value;
    }

    /** Checks start before anyone approves them, so they are limited like runs. */
    private startChecks(): void {
        for (const id of this.store.idsWithStatus("checking")) {
            if (this.activeChecks >= this.maxParallelRuns) return;
            if (this.startedChecks.has(id)) continue;
            this.startedChecks.add(id);
            this.activeChecks += 1;
            // A check whose result could not be saved stays started, so it is not repeated until a restart.
            this.track(this.check(id).then(() => { this.startedChecks.delete(id); }).finally(() => {
                this.activeChecks -= 1;
                this.startChecks();
            }));
        }
    }

    private requireProvider(sessionId: number): void {
        if (this.store.sessionProvider(sessionId) !== (this.agents.provider ?? null)) {
            throw new UserError(409, "This session has a different or unknown provider. Start a new session.");
        }
    }

    private async check(promptId: number): Promise<void> {
        const prompt = this.store.prompt(promptId);
        const revision = prompt?.revisions.at(-1);
        if (!prompt || !revision) return;
        // A restart can change providers while this prompt is waiting. Never send it for advice in that case.
        try {
            this.requireProvider(prompt.sessionId);
        } catch (error) {
            if (!(error instanceof UserError)) throw error;
            this.store.transaction(() => {
                this.store.setOutput(promptId, error.message);
                this.store.move(promptId, "checking", "failed");
            });
            return;
        }
        let result: CheckResult;
        try {
            result = await this.agents.check(revision.body);
        } catch {
            result = { verdict: "unavailable", text: "The security check did not finish. Review this prompt with care." };
        }
        this.store.transaction(() => {
            this.store.addCheck(promptId, revision.number, result);
            this.store.move(promptId, "checking", "in_review");
        });
    }

    private startRuns(): void {
        for (const id of this.store.idsWithStatus("queued")) {
            if (this.busySessions.size >= this.maxParallelRuns) return;
            const prompt = this.store.prompt(id);
            if (!prompt || this.busySessions.has(prompt.sessionId) || !this.store.move(id, "queued", "running")) continue;
            this.busySessions.add(prompt.sessionId);
            this.track(this.run(prompt));
        }
    }

    private async run(prompt: Prompt): Promise<void> {
        let result: RunResult;
        try {
            const approved = prompt.revisions.find(revision => revision.number === prompt.approvedRevision);
            const session = this.store.session(prompt.sessionId);
            if (!approved || !session) throw new Error("The approved revision is missing.");
            this.requireProvider(session.id);
            const resume = this.store.agentStarted(session.id);
            result = await this.agents.run({ agentSessionId: session.agentSessionId, body: approved.body, resume });
            if (result.ok) this.store.markAgentStarted(session.id);
            // The agent may have half-created its conversation, so the next prompt starts a new one.
            else if (!resume) this.store.renewAgentSession(session.id);
        } catch (error) {
            result = { ok: false, output: error instanceof Error ? error.message : "The agent could not start." };
        }
        this.store.transaction(() => {
            this.store.setOutput(prompt.id, result.output);
            this.store.move(prompt.id, "running", result.ok ? "finished" : "failed");
        });
        this.busySessions.delete(prompt.sessionId);
        this.startRuns();
    }

    private track(work: Promise<void>): void {
        const tracked = work
            .catch(error => console.error("ArkPrompt background work failed:", error))
            .finally(() => this.pending.delete(tracked));
        this.pending.add(tracked);
    }
}
