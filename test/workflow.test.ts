import assert from "node:assert/strict";
import { test } from "node:test";
import { Store } from "../src/store.ts";
import type { CheckResult, Member, Role, RunRequest, RunResult } from "../src/types.ts";
import { Workflow, type Agents } from "../src/workflow.ts";

class FakeAgents implements Agents {
    public provider: string | null = null;
    public readonly runs: RunRequest[] = [];
    public checkResult: CheckResult | Error = { verdict: "clear", text: "Looks fine." };
    public runResult: RunResult = { ok: true, output: "done" };
    public gate: Promise<void> = Promise.resolve();
    public checkGate: Promise<void> = Promise.resolve();
    public checks = 0;

    public async check(): Promise<CheckResult> {
        this.checks += 1;
        await this.checkGate;
        if (this.checkResult instanceof Error) throw this.checkResult;
        return this.checkResult;
    }

    public async run(request: RunRequest): Promise<RunResult> {
        this.runs.push(request);
        await this.gate;
        return this.runResult;
    }
}

function setup(maxParallelRuns = 2) {
    const store = new Store(":memory:");
    const agents = new FakeAgents();
    const flow = new Workflow(store, agents, maxParallelRuns);
    const join = (name: string, role: Role): Member => {
        const member = store.memberByLink(store.addMember(name, role));
        assert.ok(member);
        return member;
    };
    return {
        store, agents, flow, owner: join("Olive", "owner"), reviewer: join("Remy", "reviewer"),
        author: join("Casey", "contributor"), other: join("Drew", "contributor"),
    };
}

const status = (code: number) => (error: unknown) => (error as { status: number }).status === code;

test("a provider switch refuses revisions and approval without changing the saved prompt", async () => {
    const { flow, agents, owner, author, store } = setup();
    agents.provider = "deepseek";
    const id = flow.submit(author, flow.createSession(author, "Review").id, "draft").id;
    await flow.idle();
    agents.provider = "anthropic";
    assert.throws(() => flow.approve(owner, id, 1, "edit"), status(409));
    assert.equal(store.prompt(id)?.status, "in_review");
    agents.provider = "deepseek";
    flow.requestChanges(owner, id, 1, "revise");
    agents.provider = "anthropic";
    assert.throws(() => flow.revise(author, id, "updated"), status(409));
    assert.equal(store.prompt(id)?.revisions.length, 1);
    assert.equal(agents.checks, 1);
    assert.equal(agents.runs.length, 0);
});

test("a provider switch cannot send a waiting check or approved run to another provider", async () => {
    const { flow, agents, store, owner } = setup();
    agents.provider = "deepseek";
    const first = flow.createSession(owner, "Waiting");
    const second = flow.createSession(owner, "Approved");
    const waiting = store.addPrompt(first.id, owner.id, "private draft");
    const approved = store.addPrompt(second.id, owner.id, "private work");
    store.move(approved, "checking", "queued");
    store.setApprovedRevision(approved, 1);
    const replacement = new FakeAgents();
    replacement.provider = "anthropic";
    const restarted = new Workflow(store, replacement, 1);
    restarted.recover();
    await restarted.idle();
    assert.equal(replacement.checks, 0);
    assert.equal(replacement.runs.length, 0);
    for (const id of [waiting, approved]) {
        assert.equal(store.prompt(id)?.status, "failed");
        assert.match(store.prompt(id)?.output ?? "", /provider/i);
    }
    assert.throws(() => restarted.submit(owner, first.id, "follow-up"), status(409));
    restarted.submit(owner, restarted.createSession(owner, "New").id, "safe");
    await restarted.idle();
    assert.equal(replacement.checks, 1);
});

test("a prompt goes back and forth, then only the approved text runs", async () => {
    const { flow, agents, owner, author } = setup();
    const session = flow.createSession(author, "Fix the footer");
    const prompt = flow.submit(author, session.id, "Fix it");
    await flow.idle();
    flow.requestChanges(owner, prompt.id, 1, "Which page?");
    flow.revise(author, prompt.id, "Fix the footer on /about");
    await flow.idle();
    assert.equal(agents.runs.length, 0);
    flow.approve(owner, prompt.id, 2);
    await flow.idle();
    const [saved] = flow.listPrompts(author, session.id);
    assert.deepEqual(agents.runs.map(run => run.body), ["Fix the footer on /about"]);
    assert.equal(saved.status, "finished");
    assert.equal(saved.output, "done");
    assert.deepEqual(saved.notes.map(note => note.kind), ["check", "changes_requested", "check", "approved"]);
});

test("a reviewer's edit is kept as its own revision and is what runs", async () => {
    const { flow, agents, reviewer, author } = setup();
    const session = flow.createSession(author, "Tidy");
    const prompt = flow.submit(author, session.id, "Delete old files");
    await flow.idle();
    const approved = flow.approve(reviewer, prompt.id, 1, "  - List old files\n  - Delete nothing\n");
    await flow.idle();
    assert.equal(approved.approvedRevision, 2);
    assert.deepEqual(approved.revisions.map(item => item.author.name), ["Casey", "Remy"]);
    assert.equal(agents.runs[0].body, "  - List old files\n  - Delete nothing\n");
});

test("an approval of an outdated revision is refused", async () => {
    const { flow, agents, owner, reviewer, author } = setup();
    const session = flow.createSession(author, "Race");
    const prompt = flow.submit(author, session.id, "one");
    await flow.idle();
    flow.requestChanges(reviewer, prompt.id, 1, "More detail");
    flow.revise(author, prompt.id, "two");
    await flow.idle();
    assert.throws(() => flow.approve(owner, prompt.id, 1), status(409));
    flow.approve(owner, prompt.id, 2);
    assert.throws(() => flow.approve(reviewer, prompt.id, 2), status(409));
    await flow.idle();
    assert.equal(agents.runs.length, 1);
});

test("contributors cannot approve, and reviewers cannot approve their own prompt", async () => {
    const { flow, agents, owner, reviewer, author } = setup();
    const mine = flow.submit(author, flow.createSession(author, "Mine").id, "x");
    const theirs = flow.submit(reviewer, flow.createSession(reviewer, "Theirs").id, "y");
    const owners = flow.submit(owner, flow.createSession(owner, "Owners").id, "z");
    await flow.idle();
    assert.throws(() => flow.approve(author, mine.id, 1), status(403));
    assert.throws(() => flow.approve(reviewer, theirs.id, 1), status(403));
    assert.equal(agents.runs.length, 0);
    flow.approve(owner, owners.id, 1);
    await flow.idle();
    assert.equal(agents.runs.length, 1);
});

test("the owner and a contributor work together in a session the owner started", async () => {
    const { flow, agents, owner, author } = setup();
    const session = flow.createSession(owner, "Shared");
    assert.deepEqual(flow.listSessions(author).map(item => item.id), [session.id]);
    const prompt = flow.submit(author, session.id, "draft");
    await flow.idle();
    flow.requestChanges(owner, prompt.id, 1, "Say more.");
    flow.revise(author, prompt.id, "better");
    await flow.idle();
    assert.throws(() => flow.approve(author, prompt.id, 2), status(403));
    flow.approve(owner, prompt.id, 2);
    await flow.idle();
    assert.deepEqual(agents.runs.map(run => run.body), ["better"]);
    assert.equal(flow.listPrompts(author, session.id)[0].output, "done");
    const owners = flow.submit(owner, session.id, "the owner's own");
    await flow.idle();
    assert.throws(() => flow.approve(author, owners.id, 1), status(403));
    assert.throws(() => flow.requestChanges(author, owners.id, 1, "no"), status(403));
    assert.equal(flow.listPrompts(author, session.id)[1].status, "in_review");
});

test("contributors do not see each other's sessions or a reviewer's", async () => {
    const { flow, owner, reviewer, author, other } = setup();
    const reviewers = flow.createSession(reviewer, "Reviewer's");
    assert.throws(() => flow.listPrompts(other, reviewers.id), status(404));
    const session = flow.createSession(author, "Private");
    const prompt = flow.submit(author, session.id, "x");
    await flow.idle();
    assert.equal(flow.listSessions(other).length, 0);
    assert.equal(flow.listSessions(owner)[0].needsReview, 1);
    assert.throws(() => flow.listPrompts(other, session.id), status(404));
    assert.throws(() => flow.submit(other, session.id, "y"), status(404));
    assert.throws(() => flow.revise(other, prompt.id, "y"), status(404));
});

test("the checking agent never approves, and a failed check is shown", async () => {
    const { flow, agents, author } = setup();
    agents.checkResult = new Error("offline");
    const session = flow.createSession(author, "Check");
    flow.submit(author, session.id, "x");
    await flow.idle();
    const [prompt] = flow.listPrompts(author, session.id);
    assert.equal(prompt.status, "in_review");
    assert.equal(prompt.notes[0].verdict, "unavailable");
    assert.equal(agents.runs.length, 0);
});

test("sessions run side by side up to the limit, and the rest wait", async () => {
    const { flow, agents, owner } = setup(2);
    let open = (): void => undefined;
    agents.gate = new Promise(resolve => { open = resolve; });
    const ids = [1, 2, 3].map(number => flow.submit(owner, flow.createSession(owner, `S${number}`).id, "go").id);
    await flow.idle();
    for (const id of ids) flow.approve(owner, id, 1);
    assert.equal(agents.runs.length, 2);
    open();
    await flow.idle();
    assert.equal(agents.runs.length, 3);
});

test("a session continues one conversation, and a failed start gets a new one", async () => {
    const { flow, agents, owner } = setup();
    const session = flow.createSession(owner, "Continue");
    const send = async (): Promise<void> => {
        const prompt = flow.submit(owner, session.id, "go");
        await flow.idle();
        flow.approve(owner, prompt.id, 1);
        await flow.idle();
    };
    agents.runResult = { ok: false, output: "crashed" };
    await send();
    agents.runResult = { ok: true, output: "ok" };
    await send();
    await send();
    assert.deepEqual(agents.runs.map(run => run.resume), [false, false, true]);
    assert.notEqual(agents.runs[0].agentSessionId, agents.runs[1].agentSessionId);
    assert.equal(agents.runs[1].agentSessionId, agents.runs[2].agentSessionId);
});

test("a run interrupted by a restart is reported and not repeated", async () => {
    const { store, flow, agents, owner } = setup();
    const session = flow.createSession(owner, "Restart");
    const prompt = flow.submit(owner, session.id, "go");
    await flow.idle();
    store.move(prompt.id, "in_review", "running");
    const restarted = new Workflow(store, agents, 1);
    restarted.recover();
    await restarted.idle();
    assert.equal(restarted.listPrompts(owner, session.id)[0].status, "failed");
    assert.equal(agents.runs.length, 0);
});

test("a session with an open prompt cannot take another or be closed", async () => {
    const { flow, owner } = setup();
    const session = flow.createSession(owner, "One at a time");
    flow.submit(owner, session.id, "a");
    assert.throws(() => flow.submit(owner, session.id, "b"), status(409));
    assert.throws(() => flow.setDone(owner, session.id, true), status(409));
    await flow.idle();
});

test("text a reviewer cannot see is refused, while other languages and emoji are fine", async () => {
    const { flow, owner, author } = setup();
    const session = flow.createSession(author, "Hidden");
    for (const hidden of ["\u061C", "\u202E", "\u200B", "\u{E0041}", "\u0000"]) {
        assert.throws(() => flow.submit(author, session.id, `Fix it${hidden}`), status(400));
    }
    const prompt = flow.submit(author, session.id, "Düzelt 👩‍💻\n\tşimdi");
    await flow.idle();
    assert.throws(() => flow.approve(owner, prompt.id, 1, "ok\u2066"), status(400));
    assert.equal(flow.listPrompts(owner, session.id)[0].status, "in_review");
});

test("checks are limited too, since anyone can start them", async () => {
    const { flow, agents, author } = setup(2);
    let open = (): void => undefined;
    agents.checkGate = new Promise(resolve => { open = resolve; });
    const sessions = [1, 2, 3, 4].map(number => flow.createSession(author, `Task ${number}`).id);
    for (const id of sessions) flow.submit(author, id, "Do it");
    assert.equal(agents.checks, 2);
    open();
    await flow.idle();
    assert.equal(agents.checks, 4);
    assert.ok(sessions.every(id => flow.listPrompts(author, id)[0].status === "in_review"));
});

test("a check that cannot be saved is not repeated in a loop", async t => {
    const { flow, agents, store, author } = setup(1);
    t.mock.method(console, "error", () => undefined);
    const session = flow.createSession(author, "Task");
    t.mock.method(store, "addCheck", () => { throw new Error("disk full"); });
    flow.submit(author, session.id, "Do it");
    await flow.idle();
    assert.equal(agents.checks, 1);
});
