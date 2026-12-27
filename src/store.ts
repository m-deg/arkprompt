import { createHash, randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type {
    CheckResult, Member, Note, Prompt, PromptStatus, Revision, Role, Session, SessionSummary,
} from "./types.ts";

type Row = Record<string, any>;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS members (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE,
    role TEXT NOT NULL CHECK (role IN ('owner', 'reviewer', 'contributor')),
    token_hash TEXT NOT NULL UNIQUE, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS sessions (
    id INTEGER PRIMARY KEY, title TEXT NOT NULL, agent_session_id TEXT NOT NULL UNIQUE,
    member_id INTEGER NOT NULL REFERENCES members (id), done INTEGER NOT NULL DEFAULT 0,
    agent_started INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS prompts (
    id INTEGER PRIMARY KEY, session_id INTEGER NOT NULL REFERENCES sessions (id),
    member_id INTEGER NOT NULL REFERENCES members (id),
    status TEXT NOT NULL CHECK (status IN
        ('checking', 'in_review', 'changes_requested', 'queued', 'running', 'finished', 'failed')),
    approved_revision INTEGER, output TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS revisions (
    prompt_id INTEGER NOT NULL REFERENCES prompts (id), number INTEGER NOT NULL, body TEXT NOT NULL,
    member_id INTEGER NOT NULL REFERENCES members (id), created_at TEXT NOT NULL,
    PRIMARY KEY (prompt_id, number));
CREATE TABLE IF NOT EXISTS notes (
    id INTEGER PRIMARY KEY, prompt_id INTEGER NOT NULL REFERENCES prompts (id), revision INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('check', 'changes_requested', 'approved')),
    member_id INTEGER REFERENCES members (id), verdict TEXT, text TEXT NOT NULL, created_at TEXT NOT NULL);
`;

const hash = (token: string): string => createHash("sha256").update(token).digest("hex");
const now = (): string => new Date().toISOString();

/** Owns the database file. Revisions and notes are only ever added, so the history cannot be rewritten. */
export class Store {
    private readonly db: DatabaseSync;

    public constructor(path: string) {
        this.db = new DatabaseSync(path);
        this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
        this.db.exec(SCHEMA);
    }

    public close(): void {
        this.db.close();
    }

    public transaction<T>(work: () => T): T {
        this.db.exec("BEGIN IMMEDIATE");
        try {
            const result = work();
            this.db.exec("COMMIT");
            return result;
        } catch (error) {
            this.db.exec("ROLLBACK");
            throw error;
        }
    }

    /** Returns the member's sign-in token. Only its hash is kept, so it cannot be shown again. */
    public addMember(name: string, role: Role): string {
        const token = randomBytes(24).toString("base64url");
        this.insert("INSERT INTO members (name, role, token_hash) VALUES (?, ?, ?)", name, role, hash(token));
        return token;
    }

    /** Replaces a lost or exposed token. The old one stops working at once. */
    public replaceToken(name: string): string | null {
        const token = randomBytes(24).toString("base64url");
        const changed = this.change("UPDATE members SET token_hash = ? WHERE name = ? AND active = 1", hash(token), name);
        return changed ? token : null;
    }

    public removeMember(name: string): boolean {
        return this.change("UPDATE members SET active = 0 WHERE name = ? AND role <> 'owner'", name) === 1;
    }

    public memberByToken(token: string): Member | null {
        const row = this.get("SELECT id, name, role FROM members WHERE token_hash = ? AND active = 1", hash(token));
        return row ? { id: row.id, name: row.name, role: row.role } : null;
    }

    public hasOwner(): boolean {
        return this.get("SELECT id FROM members WHERE role = 'owner'") !== undefined;
    }

    public addSession(title: string, memberId: number): number {
        return this.insert(
            "INSERT INTO sessions (title, agent_session_id, member_id, created_at) VALUES (?, ?, ?, ?)",
            title, randomUUID(), memberId, now()
        );
    }

    public session(id: number): Session | null {
        const row = this.get("SELECT * FROM sessions WHERE id = ?", id);
        return row ? this.toSession(row) : null;
    }

    public sessions(memberId: number | null): SessionSummary[] {
        return this.all(
            `SELECT s.*,
                (SELECT status FROM prompts WHERE session_id = s.id ORDER BY id DESC LIMIT 1) AS latest_status,
                (SELECT count(*) FROM prompts WHERE session_id = s.id AND status = 'in_review') AS needs_review
             FROM sessions s WHERE ? IS NULL OR s.member_id = ? ORDER BY s.done, s.id DESC`,
            memberId, memberId
        ).map(row => ({
            ...this.toSession(row), latestStatus: row.latest_status, needsReview: row.needs_review,
        }));
    }

    public setSessionDone(id: number, done: boolean): void {
        this.change("UPDATE sessions SET done = ? WHERE id = ?", done ? 1 : 0, id);
    }

    public agentStarted(sessionId: number): boolean {
        return this.get("SELECT agent_started FROM sessions WHERE id = ?", sessionId)?.agent_started === 1;
    }

    public markAgentStarted(sessionId: number): void {
        this.change("UPDATE sessions SET agent_started = 1 WHERE id = ?", sessionId);
    }

    public renewAgentSession(sessionId: number): void {
        this.change("UPDATE sessions SET agent_session_id = ? WHERE id = ?", randomUUID(), sessionId);
    }

    public addPrompt(sessionId: number, memberId: number, body: string): number {
        const id = this.insert(
            "INSERT INTO prompts (session_id, member_id, status) VALUES (?, ?, 'checking')", sessionId, memberId
        );
        this.addRevision(id, 1, body, memberId);
        return id;
    }

    public addRevision(promptId: number, number: number, body: string, memberId: number): void {
        this.insert(
            "INSERT INTO revisions (prompt_id, number, body, member_id, created_at) VALUES (?, ?, ?, ?, ?)",
            promptId, number, body, memberId, now()
        );
    }

    public addNote(promptId: number, revision: number, kind: Note["kind"], memberId: number, text: string): void {
        this.insert(
            "INSERT INTO notes (prompt_id, revision, kind, member_id, text, created_at) VALUES (?, ?, ?, ?, ?, ?)",
            promptId, revision, kind, memberId, text, now()
        );
    }

    public addCheck(promptId: number, revision: number, result: CheckResult): void {
        this.insert(
            "INSERT INTO notes (prompt_id, revision, kind, verdict, text, created_at) VALUES (?, ?, 'check', ?, ?, ?)",
            promptId, revision, result.verdict, result.text, now()
        );
    }

    public prompt(id: number): Prompt | null {
        const row = this.get("SELECT * FROM prompts WHERE id = ?", id);
        return row ? this.toPrompt(row) : null;
    }

    public prompts(sessionId: number): Prompt[] {
        return this.all("SELECT * FROM prompts WHERE session_id = ? ORDER BY id", sessionId)
            .map(row => this.toPrompt(row));
    }

    /** Moves a prompt only if it is still in the expected state. Returns false when someone else was first. */
    public move(id: number, from: PromptStatus, to: PromptStatus): boolean {
        return this.change("UPDATE prompts SET status = ? WHERE id = ? AND status = ?", to, id, from) === 1;
    }

    public setApprovedRevision(id: number, revision: number): void {
        this.change("UPDATE prompts SET approved_revision = ? WHERE id = ?", revision, id);
    }

    public setOutput(id: number, output: string): void {
        this.change("UPDATE prompts SET output = ? WHERE id = ?", output, id);
    }

    public idsWithStatus(status: PromptStatus): number[] {
        return this.all("SELECT id FROM prompts WHERE status = ? ORDER BY id", status).map(row => row.id);
    }

    private toSession(row: Row): Session {
        return {
            id: row.id, title: row.title, agentSessionId: row.agent_session_id,
            createdBy: this.member(row.member_id), done: row.done === 1, createdAt: row.created_at,
        };
    }

    private toPrompt(row: Row): Prompt {
        const revisions: Revision[] = this.all(
            "SELECT * FROM revisions WHERE prompt_id = ? ORDER BY number", row.id
        ).map(item => ({
            number: item.number, body: item.body, author: this.member(item.member_id), createdAt: item.created_at,
        }));
        const notes: Note[] = this.all("SELECT * FROM notes WHERE prompt_id = ? ORDER BY id", row.id).map(item => ({
            kind: item.kind, revision: item.revision, verdict: item.verdict, text: item.text,
            author: item.member_id === null ? null : this.member(item.member_id), createdAt: item.created_at,
        }));
        return {
            id: row.id, sessionId: row.session_id, author: this.member(row.member_id), status: row.status,
            revisions, notes, approvedRevision: row.approved_revision, output: row.output,
        };
    }

    private member(id: number): Member {
        const row = this.get("SELECT id, name, role FROM members WHERE id = ?", id);
        if (!row) throw new Error(`Member ${id} is missing.`);
        return { id: row.id, name: row.name, role: row.role };
    }

    private get(sql: string, ...values: SQLInputValue[]): Row | undefined {
        return this.db.prepare(sql).get(...values);
    }

    private all(sql: string, ...values: SQLInputValue[]): Row[] {
        return this.db.prepare(sql).all(...values);
    }

    private insert(sql: string, ...values: SQLInputValue[]): number {
        return Number(this.db.prepare(sql).run(...values).lastInsertRowid);
    }

    private change(sql: string, ...values: SQLInputValue[]): number {
        return Number(this.db.prepare(sql).run(...values).changes);
    }
}
