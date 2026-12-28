import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { isIPv6 } from "node:net";
import { UserError } from "./errors.ts";
import type { Store } from "./store.ts";
import type { Invitation, InvitedMember, Member, MemberDetails } from "./types.ts";

const LIMITS = { name: 60, email: 254, passwordMin: 10, passwordMax: 200 };
const HIDDEN = /[\p{Cc}\p{Cf}]/u;
const EMAIL = /^[^\s@]+@[^\s@]+$/;
const COST = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const SALT_BYTES = 16;
const KEY_BYTES = 32;
/** Failed sign-ins allowed in each window. Many addresses together can still only try one email a limited number of times. */
const FAILURES = { address: 10, email: 50 };
const WINDOW_MS = 15 * 60_000;
const DEAD_LINK = "This link was already used, replaced or has expired. Ask the workspace owner for a new one.";

/** Decides who may sign in: one-time links, passwords and the owner's list of coworkers. */
export class Accounts {
    private readonly store: Store;
    /** Compared when an email is unknown, so the answer takes as long as for a known one. */
    private readonly noPassword = Buffer.alloc(SALT_BYTES + KEY_BYTES).toString("base64");
    private failures = new Map<string, number>();
    private windowEnds = 0;

    public constructor(store: Store) {
        this.store = store;
    }

    /** Returns the member and a new sign-in token. */
    public async signIn(email: unknown, password: unknown, address: string): Promise<{ member: Member; token: string }> {
        const known = this.normalEmail(email);
        const tried = typeof password === "string" && password.length <= LIMITS.passwordMax ? password : "";
        // Count the attempt before the slow comparison, so parallel attempts cannot pass the limit.
        const visitor = network(address);
        const failures = this.count(visitor, known);
        const account = this.store.passwordFor(known);
        const matches = await isPassword(tried, account?.passwordHash ?? this.noPassword);
        const token = account && matches ? this.store.signIn(account.member.id, account.passwordHash) : null;
        if (!account || !token) throw new UserError(401, "That email or password is not right.");
        // Take back only this attempt. Clearing the count would let a coworker keep guessing other people's passwords.
        for (const key of [`address ${visitor}`, `email ${known}`]) failures.set(key, (failures.get(key) ?? 1) - 1);
        return { member: account.member, token };
    }

    public invitation(link: unknown): Invitation {
        const invitation = typeof link === "string" ? this.store.memberByLink(link) : null;
        if (!invitation) throw new UserError(410, DEAD_LINK);
        return { name: invitation.name, email: invitation.email };
    }

    /** Uses up a link: saves the email and password, ends the person's other sign-ins and starts a new one. */
    public async join(link: unknown, email: unknown, password: unknown): Promise<{ member: Member; token: string }> {
        const invited = typeof link === "string" ? this.store.memberByLink(link) : null;
        if (!invited) throw new UserError(410, DEAD_LINK);
        const address = this.normalEmail(email);
        if (!EMAIL.test(address) || address.length > LIMITS.email || HIDDEN.test(address))
            throw new UserError(400, "Enter a valid email address.");
        if (typeof password !== "string" || password.length < LIMITS.passwordMin)
            throw new UserError(400, `Use a password of at least ${LIMITS.passwordMin} characters.`);
        if (password.length > LIMITS.passwordMax)
            throw new UserError(400, `Keep the password under ${LIMITS.passwordMax} characters.`);
        // Also checked below. Here it keeps repeated attempts from reaching the slow part.
        this.requireFreeEmail(address, invited.id);
        const passwordHash = await hashPassword(password);
        return this.store.transaction(() => {
            const member = this.store.memberByLink(String(link));
            if (!member) throw new UserError(410, DEAD_LINK);
            this.requireFreeEmail(address, member.id);
            this.store.setPassword(member.id, address, passwordHash);
            const token = this.store.signIn(member.id, passwordHash);
            if (!token) throw new Error(`Member ${member.id} could not sign in.`);
            return { member: { id: member.id, name: member.name, role: member.role }, token };
        });
    }

    public list(member: Member): MemberDetails[] {
        this.requireOwner(member);
        return this.store.members();
    }

    public invite(member: Member, name: unknown, role: unknown): InvitedMember {
        this.requireOwner(member);
        if (role !== "contributor" && role !== "reviewer") throw new UserError(400, "Choose a role.");
        const text = typeof name === "string" ? name.trim() : "";
        if (!text || HIDDEN.test(text)) throw new UserError(400, "Enter the person's name.");
        if (text.length > LIMITS.name) throw new UserError(400, `Keep the name under ${LIMITS.name} characters.`);
        return this.store.transaction(() => {
            // Old prompts keep their author's name, so a removed person's name is not given to someone else.
            if (this.store.nameTaken(text))
                throw new UserError(409, "That name is in use or belonged to someone you removed. Choose another.");
            const token = this.store.addMember(text, role);
            return { member: this.details(text), token };
        });
    }

    public newLink(member: Member, id: number): InvitedMember {
        this.requireOwner(member);
        const target = this.store.members().find(item => item.id === id);
        // A stolen sign-in must not be enough to take the workspace over for good.
        if (target?.role === "owner")
            throw new UserError(400, 'The owner\'s own link comes from the server: run "arkprompt link" there.');
        const token = target ? this.store.newLink(target.name) : null;
        if (!target || !token) throw new UserError(404, "That person no longer has access.");
        return { member: this.details(target.name), token };
    }

    public remove(member: Member, id: number): void {
        this.requireOwner(member);
        const target = this.store.members().find(item => item.id === id);
        if (target?.role === "owner") throw new UserError(400, "The owner cannot be removed.");
        if (!target || !this.store.removeMember(target.name)) throw new UserError(404, "That person no longer has access.");
    }

    private details(name: string): MemberDetails {
        const found = this.store.members().find(item => item.name === name);
        if (!found) throw new Error("The coworker was not saved.");
        return found;
    }

    private requireOwner(member: Member): void {
        if (member.role !== "owner") throw new UserError(403, "Only the owner can manage coworkers.");
    }

    private requireFreeEmail(email: string, memberId: number): void {
        if (this.store.emailTaken(email, memberId))
            throw new UserError(409, "Someone in this workspace already uses that email.");
    }

    private normalEmail(value: unknown): string {
        return typeof value === "string" ? value.trim().toLowerCase() : "";
    }

    /** Counts an attempt as failed until it succeeds. Returns the current window's counts. */
    private count(address: string, email: string): Map<string, number> {
        if (Date.now() >= this.windowEnds) {
            this.failures = new Map();
            this.windowEnds = Date.now() + WINDOW_MS;
        }
        const limits = [[`address ${address}`, FAILURES.address]] as [string, number][];
        // An impossible email needs no entry of its own.
        if (email.length <= LIMITS.email) limits.push([`email ${email}`, FAILURES.email]);
        if (limits.some(([key, limit]) => (this.failures.get(key) ?? 0) >= limit))
            throw new UserError(429, "Too many attempts. Wait 15 minutes and try again.");
        for (const [key] of limits) this.failures.set(key, (this.failures.get(key) ?? 0) + 1);
        return this.failures;
    }
}

/** A home or office has a whole IPv6 network to itself, so all of it counts as one address. */
function network(address: string): string {
    if (!isIPv6(address) || address.includes(".")) return address;
    const [head, tail] = address.split("::").map(part => part.split(":").filter(Boolean));
    const zeros = Array<string>(tail ? 8 - head.length - tail.length : 0).fill("0");
    return [...head, ...zeros, ...(tail ?? [])].slice(0, 4).join(":");
}

/** The salt followed by the key, in one text. */
async function hashPassword(password: string, salt = randomBytes(SALT_BYTES)): Promise<string> {
    const key = await new Promise<Buffer>((resolve, reject) => {
        scrypt(password.normalize("NFKC"), salt, KEY_BYTES, COST, (error, result) => error ? reject(error) : resolve(result));
    });
    return Buffer.concat([salt, key]).toString("base64");
}

async function isPassword(password: string, saved: string): Promise<boolean> {
    const bytes = Buffer.from(saved, "base64");
    const tried = await hashPassword(password, bytes.subarray(0, SALT_BYTES));
    return timingSafeEqual(Buffer.from(tried, "base64"), bytes);
}
