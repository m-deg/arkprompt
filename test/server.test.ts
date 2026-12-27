import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { createApp } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { Workflow } from "../src/workflow.ts";

const store = new Store(":memory:");
const flow = new Workflow(store, {
    check: async () => ({ verdict: "clear", text: "ok" }),
    run: async ({ body }) => ({ ok: true, output: `ran ${body}` }),
}, 1);
const tokens = { owner: store.addMember("Olive", "owner"), author: store.addMember("Casey", "contributor") };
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
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: tokens.owner }),
    });
    const cookie = response.headers.get("set-cookie") ?? "";
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Strict/);
});

test("behind an HTTPS proxy the sign-in cookie is HTTPS-only", async () => {
    const response = await fetch(`${base}/sign-in`, {
        method: "POST", headers: { "Content-Type": "application/json", "X-Forwarded-Proto": "https" },
        body: JSON.stringify({ token: tokens.owner }),
    });
    assert.match(response.headers.get("set-cookie") ?? "", /; Secure/);
});

test("requests without a valid token, or not sent as JSON, are refused", async () => {
    assert.equal((await call("wrong", "/sessions")).status, 401);
    const form = await fetch(`${base}/sessions`, {
        method: "POST", headers: { Cookie: `arkprompt_token=${tokens.owner}` }, body: new URLSearchParams({ title: "x" }),
    });
    assert.equal(form.status, 415);
});

test("a removed coworker loses access at once", async () => {
    const token = store.addMember("Temp", "contributor");
    assert.equal((await call(token, "/me")).status, 200);
    store.removeMember("Temp");
    assert.equal((await call(token, "/me")).status, 401);
});
