export type Role = "owner" | "reviewer" | "contributor";
export type PromptStatus =
    | "checking" | "in_review" | "changes_requested" | "queued" | "running" | "finished" | "failed";
export type CheckVerdict = "clear" | "concern" | "unavailable";

export interface Member {
    id: number;
    name: string;
    role: Role;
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
