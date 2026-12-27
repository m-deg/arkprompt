import express, { type Express, type NextFunction, type Request, type Response } from "express";
import { join } from "node:path";
import { UserError } from "./errors.ts";
import type { Store } from "./store.ts";
import type { Member } from "./types.ts";
import type { Workflow } from "./workflow.ts";

const COOKIE = "arkprompt_token";
const CONTENT_POLICY = "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

type Handler = (member: Member, request: Request) => unknown;

export function createApp(store: Store, workflow: Workflow): Express {
    const app = express();
    app.disable("x-powered-by");
    // Only programs on this computer can connect, so the HTTPS proxy among them can say how the visitor connected.
    app.set("trust proxy", true);
    app.use((_request, response, next) => {
        response.set({
            "Content-Security-Policy": CONTENT_POLICY, "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
        });
        next();
    });
    app.use(express.static(join(import.meta.dirname, "../public")));
    app.use("/api", (request, response, next) => {
        response.set("Cache-Control", "no-store");
        // Other websites cannot send this type without permission, so they cannot act as a signed-in person.
        if (request.method !== "GET" && !request.is("application/json")) throw new UserError(415, "Send JSON.");
        next();
    }, express.json({ limit: "200kb" }));

    const signedIn = (handler: Handler) => (request: Request, response: Response): void => {
        const member = store.memberByToken(readCookie(request));
        if (!member) throw new UserError(401, "Sign in with your access token.");
        response.json(handler(member, request));
    };
    const id = (request: Request): number => {
        const value = Number(request.params.id);
        if (!Number.isSafeInteger(value) || value < 1) throw new UserError(404, "Not found.");
        return value;
    };

    app.post("/api/sign-in", (request, response) => {
        const token: unknown = request.body?.token;
        const member = typeof token === "string" ? store.memberByToken(token) : null;
        if (!member) throw new UserError(401, "That access token is not valid.");
        response.cookie(COOKIE, token, {
            httpOnly: true, sameSite: "strict", secure: request.secure, maxAge: 30 * 86_400_000,
        });
        response.json(member);
    });
    app.post("/api/sign-out", (_request, response) => {
        response.clearCookie(COOKIE);
        response.json({});
    });
    app.get("/api/me", signedIn(member => member));
    app.get("/api/sessions", signedIn(member => workflow.listSessions(member)));
    app.post("/api/sessions", signedIn((member, request) => workflow.createSession(member, request.body?.title)));
    app.post("/api/sessions/:id/done", signedIn((member, request) =>
        workflow.setDone(member, id(request), request.body?.done)));
    app.get("/api/sessions/:id/prompts", signedIn((member, request) => workflow.listPrompts(member, id(request))));
    app.post("/api/sessions/:id/prompts", signedIn((member, request) =>
        workflow.submit(member, id(request), request.body?.body)));
    app.post("/api/prompts/:id/revise", signedIn((member, request) =>
        workflow.revise(member, id(request), request.body?.body)));
    app.post("/api/prompts/:id/request-changes", signedIn((member, request) =>
        workflow.requestChanges(member, id(request), request.body?.revision, request.body?.note)));
    app.post("/api/prompts/:id/approve", signedIn((member, request) =>
        workflow.approve(member, id(request), request.body?.revision, request.body?.body)));
    app.use("/api", () => { throw new UserError(404, "Not found."); });

    app.use((error: unknown, _request: Request, response: Response, next: NextFunction) => {
        if (response.headersSent) { next(error); return; }
        if (error instanceof UserError) { response.status(error.status).json({ error: error.message }); return; }
        const status = error instanceof Error && "status" in error ? Number(error.status) : 500;
        if (status >= 400 && status < 500) {
            response.status(status).json({ error: "That request is not valid." });
            return;
        }
        console.error(error);
        response.status(500).json({ error: "Something went wrong. Please try again." });
    });
    return app;
}

function readCookie(request: Request): string {
    const cookies = (request.headers.cookie ?? "").split(";").map(part => part.trim());
    return cookies.find(part => part.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1) ?? "";
}
