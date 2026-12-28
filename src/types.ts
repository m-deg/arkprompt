export type Role = "owner" | "reviewer" | "contributor";
export type PromptStatus =
    | "checking" | "in_review" | "changes_requested" | "queued" | "running" | "finished" | "failed";
export type CheckVerdict = "clear" | "concern" | "unavailable";

export interface Member {
    id: number;
    name: string;
    role: Role;
}

/** What the owner sees about a coworker. */
export interface MemberDetails extends Member {
    /** Null until the person used their first link. */
    email: string | null;
    /** Whether an unused link still works. */
    link: boolean;
}

export interface Invitation {
    name: string;
    email: string | null;
}

export interface InvitedMember {
    member: MemberDetails;
    /** The secret part of the one-time link. */
    token: string;
}

export interface Session {
    id: number;
    title: string;
    agentSessionId: string;
    createdBy: Member;
    done: boolean;
    createdAt: string;
}

export interface Revision {
    number: number;
    body: string;
    author: Member;
    createdAt: string;
}

/** Everything people and the checking agent said about a prompt, in order. */
export interface Note {
    kind: "check" | "changes_requested" | "approved";
    revision: number;
    author: Member | null;
    verdict: CheckVerdict | null;
    text: string;
    createdAt: string;
}

export interface Prompt {
    id: number;
    sessionId: number;
    author: Member;
    status: PromptStatus;
    revisions: Revision[];
    notes: Note[];
    approvedRevision: number | null;
    output: string;
}

export interface SessionSummary extends Session {
    latestStatus: PromptStatus | null;
    needsReview: number;
}

export interface CheckResult {
    verdict: CheckVerdict;
    text: string;
}

export interface RunRequest {
    agentSessionId: string;
    body: string;
    /** False only for the first prompt an agent sees in a session. */
    resume: boolean;
}

export interface RunResult {
    ok: boolean;
    output: string;
}
