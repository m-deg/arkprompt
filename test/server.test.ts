import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { Accounts } from "../src/accounts.ts";
import { createApp } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { Workflow } from "../src/workflow.ts";

const store = new Store(":memory:");
const flow = new Workflow(store, {
    check: async () => ({ verdict: "clear", text: "ok" }),
    run: async ({ body }) => ({ ok: true, output: `ran ${body}` }),
}, 1);
const PASSWORD = "correct horse battery";
const accounts = new Accounts(store);
const join = async (link: string, name: string): Promise<string> =>
    (await accounts.join(link, `${name}@example.com`, PASSWORD)).token;
const tokens = {
    owner: await join(store.addMember("Olive", "owner"), "olive"),
    author: await join(store.addMember("Casey", "contributor"), "casey"),
};
const server = createApp(store, flow).listen(0, "127.0.0.1");
let base = "";
before(async () => {
    if (!server.listening) await once(server, "listening");
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
});
after(() => { server.close(); server.closeAllConnections(); });

async function call(token: string, path: string, body?: unknown): Promise<{ status: number; data: any }> {
    const response = await fetch(base + path, {
        method: body === undefined ? "GET" : "POST", body: body === undefined ? undefined : JSON.stringify(body),
        headers: { "Content-Type": "application/json", Cookie: `arkprompt_token=${token}` },
    });
    return { status: response.status, data: await response.json() };
}

test("two people finish a prompt over HTTP", async () => {
    const session = (await call(tokens.author, "/sessions", { title: "Docs" })).data;
    const prompt = (await call(tokens.author, `/sessions/${session.id}/prompts`, { body: "Write docs" })).data;
    await flow.idle();
    assert.equal((await call(tokens.author, `/prompts/${prompt.id}/approve`, { revision: 1 })).status, 403);
    assert.equal((await call(tokens.owner, `/prompts/${prompt.id}/approve`, { revision: 1 })).status, 200);
    await flow.idle();
    const [saved] = (await call(tokens.author, `/sessions/${session.id}/prompts`)).data;
    assert.equal(saved.output, "ran Write docs");
});

test("sign-in sets a cookie that scripts and other sites cannot use", async () => {
    const response = await fetch(`${base}/sign-in`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "olive@example.com", password: PASSWORD }),
    });
    const cookie = response.headers.get("set-cookie") ?? "";
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Strict/);
});

test("behind an HTTPS proxy the sign-in cookie is HTTPS-only", async () => {
    const response = await fetch(`${base}/sign-in`, {
        method: "POST", headers: { "Content-Type": "application/json", "X-Forwarded-Proto": "https" },
        body: JSON.stringify({ email: "olive@example.com", password: PASSWORD }),
    });
    assert.match(response.headers.get("set-cookie") ?? "", /; Secure/);
});

test("requests without a valid sign-in, or not sent as JSON, are refused", async () => {
    assert.equal((await call("wrong", "/sessions")).status, 401);
    const form = await fetch(`${base}/sessions`, {
        method: "POST", headers: { Cookie: `arkprompt_token=${tokens.owner}` }, body: new URLSearchParams({ title: "x" }),
    });
    assert.equal(form.status, 415);
});

test("a removed coworker loses access at once", async () => {
    const token = await join(store.addMember("Temp", "contributor"), "temp");
    assert.equal((await call(token, "/me")).status, 200);
    store.removeMember("Temp");
    assert.equal((await call(token, "/me")).status, 401);
});

/** Sends an address the way the proxy does: whatever the visitor claimed, then what the proxy saw. */
async function post(path: string, body: unknown, address = "192.0.2.1"): Promise<{ status: number; data: any; token: string }> {
    const response = await fetch(base + path, {
        method: "POST", body: JSON.stringify(body),
        headers: { "Content-Type": "application/json", "X-Forwarded-For": `${Math.random()}, ${address}` },
    });
    const token = /arkprompt_token=([^;]*)/.exec(response.headers.get("set-cookie") ?? "")?.[1] ?? "";
    return { status: response.status, data: await response.json(), token };
}

test("the owner invites someone, who chooses an email and password and signs in again later", async () => {
    const invited = await call(tokens.owner, "/members", { name: " Drew ", role: "reviewer" });
    const { token: link, member } = invited.data;
    assert.deepEqual(member, { id: member.id, name: "Drew", role: "reviewer", email: null, link: true });
    assert.deepEqual((await post("/link", { token: link })).data, { name: "Drew", email: null });
    assert.equal((await post("/join", { token: link, email: "drew", password: PASSWORD })).status, 400);
    assert.equal((await post("/join", { token: link, email: "drew@example.com", password: "short" })).status, 400);
    assert.equal((await post("/join", { token: link, email: "Olive@example.com", password: PASSWORD })).status, 409);
    const joined = await post("/join", { token: link, email: " Drew@Example.com ", password: PASSWORD });
    assert.deepEqual(joined.data, { id: member.id, name: "Drew", role: "reviewer" });
    assert.equal((await call(joined.token, "/me")).data.name, "Drew");

    assert.equal((await post("/link", { token: link })).status, 410);
    assert.equal((await post("/join", { token: link, email: "x@example.com", password: PASSWORD })).status, 410);
    const again = await post("/sign-in", { email: "DREW@example.com", password: PASSWORD });
    assert.equal(again.status, 200);
    assert.notEqual(again.token, joined.token);
    const saved = (await call(tokens.owner, "/members")).data.find((item: any) => item.id === member.id);
    assert.deepEqual(saved, { ...member, email: "drew@example.com", link: false });
});

test("wrong passwords, unknown emails and link secrets do not sign anyone in", async () => {
    const link = store.addMember("Waiting", "contributor");
    const wrong = await post("/sign-in", { email: "olive@example.com", password: "wrong password" }, "192.0.2.2");
    const unknown = await post("/sign-in", { email: "nobody@example.com", password: PASSWORD }, "192.0.2.2");
    assert.equal(wrong.status, 401);
    assert.deepEqual(unknown.data, wrong.data);
    for (const body of [{}, { email: ["olive@example.com"], password: { length: 12 } }, { email: "", password: "" }])
        assert.equal((await post("/sign-in", body, "192.0.2.2")).status, 401);
    assert.equal((await call(link, "/me")).status, 401);
    assert.equal((await post("/link", {})).status, 410);
});

test("a new link resets the password and ends earlier sign-ins only once it is used", async () => {
    const old = await join(store.addMember("Reset", "contributor"), "reset");
    const id = (await call(old, "/me")).data.id;
    const first = (await call(tokens.owner, `/members/${id}/link`, {})).data.token;
    const second = (await call(tokens.owner, `/members/${id}/link`, {})).data.token;
    assert.equal((await post("/link", { token: first })).status, 410);
    assert.equal((await call(old, "/me")).status, 200);
    assert.equal((await post("/link", { token: second })).data.email, "reset@example.com");
    const joined = await post("/join", { token: second, email: "reset@example.com", password: "another password" });
    assert.equal(joined.status, 200);
    assert.equal((await call(old, "/me")).status, 401);
    assert.equal((await post("/sign-in", { email: "reset@example.com", password: PASSWORD }, "192.0.2.3")).status, 401);
    assert.equal((await post("/sign-in", { email: "reset@example.com", password: "another password" })).status, 200);
});

test("two people opening one link at once cannot both use it", async () => {
    const token = store.addMember("Race", "contributor");
    const results = await Promise.all(["one", "two"].map(name =>
        post("/join", { token, email: `${name}@example.com`, password: PASSWORD })));
    assert.deepEqual(results.map(result => result.status).sort(), [200, 410]);
});

test("links and sign-ins expire", async t => {
    const link = store.addMember("Late", "contributor");
    const token = await join(store.addMember("Idle", "contributor"), "idle");
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 8 * 86_400_000 });
    assert.equal(store.memberByLink(link), null);
    assert.ok(store.memberByToken(token));
    t.mock.timers.setTime(Date.now() + 23 * 86_400_000);
    assert.equal(store.memberByToken(token), null);
});

test("signing out ends the sign-in on the server too", async () => {
    const { token } = await post("/sign-in", { email: "casey@example.com", password: PASSWORD });
    assert.equal((await call(token, "/sign-out", {})).status, 200);
    assert.equal((await call(token, "/me")).status, 401);
    assert.equal((await call(tokens.author, "/me")).status, 200);
});

test("only the owner manages coworkers, and cannot be removed", async () => {
    const owner = (await call(tokens.owner, "/me")).data.id;
    assert.equal((await call(tokens.author, "/members")).status, 403);
    for (const path of ["/members", `/members/${owner}/link`, `/members/${owner}/remove`])
        assert.equal((await call(tokens.author, path, { name: "Mallory", role: "reviewer" })).status, 403);
    assert.equal((await call(tokens.owner, `/members/${owner}/remove`, {})).status, 400);
    assert.equal((await call(tokens.owner, `/members/${owner}/link`, {})).status, 400);
    assert.equal((await call(tokens.owner, "/members", { name: "Boss", role: "owner" })).status, 400);
    assert.equal((await call(tokens.owner, "/members", { name: " ", role: "reviewer" })).status, 400);
    assert.equal((await call(tokens.owner, "/members", { name: "Casey", role: "reviewer" })).status, 409);
});

test("a removed person can neither sign in nor use a link, and their email can be used again", async () => {
    const token = await join(store.addMember("Gone", "contributor"), "gone");
    const id = (await call(token, "/me")).data.id;
    const link = (await call(tokens.owner, `/members/${id}/link`, {})).data.token;
    assert.equal((await call(tokens.owner, `/members/${id}/remove`, {})).status, 200);
    assert.equal((await call(token, "/me")).status, 401);
    assert.equal((await post("/link", { token: link })).status, 410);
    assert.equal((await post("/sign-in", { email: "gone@example.com", password: PASSWORD }, "192.0.2.4")).status, 401);
    assert.equal((await call(tokens.owner, `/members/${id}/link`, {})).status, 404);
    assert.equal((await call(tokens.owner, "/members", { name: "Gone", role: "reviewer" })).status, 409);
    await join(store.addMember("Gone again", "contributor"), "gone");
});

test("guessing is limited for each address, whatever address the visitor claims", async t => {
    const guess = (address: string, password = "wrong password") =>
        post("/sign-in", { email: "casey@example.com", password }, address);
    const statuses = (await Promise.all(Array.from({ length: 14 }, () => guess("198.51.100.1")))).map(item => item.status);
    assert.equal(statuses.filter(status => status === 401).length, 10);
    assert.equal(statuses.filter(status => status === 429).length, 4);
    assert.equal((await guess("198.51.100.1", PASSWORD)).status, 429);
    assert.equal((await guess("198.51.100.2", PASSWORD)).status, 200);
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 16 * 60_000 });
    assert.equal((await guess("198.51.100.1", PASSWORD)).status, 200);
});

test("one IPv6 network counts as one address, and others are not affected", async () => {
    const own = new Accounts(store);
    const statuses = (addresses: string[]): Promise<number[]> => Promise.all(addresses.map((address, index) =>
        own.signIn(`person${index}@example.com`, "wrong password", address).catch(error => error.status)));
    const same = ["2001:db8::1", "2001:db8::a:b:c:d", "2001:db8:0:0:9::", "2001:db8:0:0:1:2:3:4"];
    assert.deepEqual(await statuses([...same, ...same, ...same]), [...Array(10).fill(401), 429, 429]);
    assert.deepEqual(await statuses(["2001:db8:0:1::1", "2001:db8:1::1", "::1", "::ffff:192.0.2.9"]), Array(4).fill(401));
    const mapped = Array.from({ length: 11 }, (_item, index) => `::ffff:192.0.2.${index}`);
    assert.deepEqual(await statuses(mapped), Array(11).fill(401));
});

test("signing in yourself does not clear your guesses at someone else", async () => {
    const own = new Accounts(store);
    const guess = (): Promise<unknown> => own.signIn("casey@example.com", "wrong password", "one address");
    for (let round = 0; round < 10; round += 1) {
        await assert.rejects(guess(), { status: 401 });
        if (round < 9) await own.signIn("olive@example.com", PASSWORD, "one address");
    }
    await assert.rejects(guess(), { status: 429 });
});

test("a sign-in that finishes in the next window does not take back a guess made there", async t => {
    const own = new Accounts(store);
    const guess = (): Promise<unknown> => own.signIn("casey@example.com", "wrong password", "one address");
    const late = own.signIn("olive@example.com", PASSWORD, "one address");
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 16 * 60_000 });
    await Promise.all([late, assert.rejects(guess(), { status: 401 })]);
    for (let round = 0; round < 9; round += 1) await assert.rejects(guess(), { status: 401 });
    await assert.rejects(guess(), { status: 429 });
});

test("guessing one email from many addresses is limited too", async () => {
    const own = new Accounts(store);
    const guesses = await Promise.allSettled(Array.from({ length: 55 }, (_item, index) =>
        own.signIn("casey@example.com", "wrong password", `203.0.113.${index}`)));
    const statuses = guesses.map(guess => guess.status === "rejected" ? guess.reason.status : 200);
    assert.equal(statuses.filter(status => status === 429).length, 5);
    assert.equal(statuses.filter(status => status === 401).length, 50);
});
