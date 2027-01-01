import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Store } from "../src/store.ts";

test("migration leaves earlier conversations unassigned and preserves new provider bindings across restarts", t => {
    const folder = mkdtempSync(join(tmpdir(), "arkprompt-upgrade-"));
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    const file = join(folder, "sessions.db");
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE sessions (
        id INTEGER PRIMARY KEY, title TEXT NOT NULL, agent_session_id TEXT NOT NULL UNIQUE,
        member_id INTEGER NOT NULL, done INTEGER NOT NULL DEFAULT 0,
        agent_started INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
        INSERT INTO sessions VALUES (1, 'Archive', 'prior', 1, 1, 1, '2025-01-01');`);
    old.close();
    const store = new Store(file);
    store.addMember("Owner", "owner");
    const id = store.addSession("Current", 1, "deepseek");
    store.renewAgentSession(id);
    store.close();
    const again = new Store(file);
    t.after(() => again.close());
    assert.equal(again.session(1)?.title, "Archive");
    assert.equal(again.sessionProvider(1), null);
    assert.equal(again.sessionProvider(id), "deepseek");
});

test("a database from the first version keeps its people and history, and still opens in that version", t => {
    const folder = mkdtempSync(join(tmpdir(), "arkprompt-store-"));
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    const file = join(folder, "arkprompt.db");
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE members (
        id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE,
        role TEXT NOT NULL CHECK (role IN ('owner', 'reviewer', 'contributor')),
        token_hash TEXT NOT NULL UNIQUE, active INTEGER NOT NULL DEFAULT 1);
        INSERT INTO members (name, role, token_hash) VALUES ('Olive', 'owner', 'old-hash');`);
    old.close();

    for (const attempt of ["upgrade", "reopen"]) {
        const store = new Store(file);
        assert.deepEqual(store.members(), [{ id: 1, name: "Olive", role: "owner", email: null, link: false }], attempt);
        store.close();
    }
    const store = new Store(file);
    const link = store.newLink("Olive") ?? "";
    assert.equal(store.memberByLink(link)?.name, "Olive");
    store.setPassword(1, "olive@example.com", "password-hash");
    store.addMember("Casey", "contributor");
    store.setPassword(2, "casey@example.com", "password-hash");
    store.addPrompt(store.addSession("Docs", 1), 1, "Write docs");
    store.close();

    const again = new DatabaseSync(file);
    t.after(() => again.close());
    // These are the first version's own statements for signing in, adding and removing someone.
    const signIn = again.prepare("SELECT id, name, role FROM members WHERE token_hash = ? AND active = 1");
    const hash = (token: string): string => createHash("sha256").update(token).digest("hex");
    assert.equal(signIn.get("old-hash")?.name, "Olive");
    assert.equal(signIn.get(hash(link)), undefined);
    again.prepare("INSERT INTO members (name, role, token_hash) VALUES (?, ?, ?)").run("Drew", "contributor", "new-hash");
    assert.equal(signIn.get("new-hash")?.name, "Drew");
    assert.equal(again.prepare("SELECT body FROM revisions").get()?.body, "Write docs");
    again.prepare("UPDATE members SET active = 0 WHERE name = ? AND role <> 'owner'").run("Casey");

    // Back in this version, the removed person's email is free again.
    const latest = new Store(file);
    t.after(() => latest.close());
    assert.equal(latest.passwordFor("casey@example.com"), null);
    assert.equal(latest.emailTaken("casey@example.com", 3), false);
    latest.setPassword(3, "casey@example.com", "password-hash");
    assert.equal(latest.passwordFor("casey@example.com")?.member.name, "Drew");
});
