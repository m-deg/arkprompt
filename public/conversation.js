import { button, closed, comparison, element, icon, initials, setText, statusLabels, time } from "./ui.js";

function noteView(note) {
    if (note.kind === "check") {
        const clear = note.verdict === "clear";
        const label = { clear: "Clear", concern: "Concern", unavailable: "Unavailable" }[note.verdict];
        const box = element("div", clear ? "check advice" : "check warning");
        const heading = element("div", "line");
        heading.append(icon(clear ? "shield" : "alert"), element("b", "", "Security check · " + label));
        if (clear) heading.append(element("span", "advisory", "Advice only"));
        box.append(heading);
        if (note.text) box.append(element("p", "body-text", note.text));
        return box;
    }

    const approved = note.kind === "approved";
    const box = element("div", approved ? "decision approved" : "decision requested");
    const heading = element("div", "line");
    heading.append(icon(approved ? "circleCheck" : "note"), element("bdi", "author", note.author.name),
        element("span", "", approved ? "approved revision " + note.revision : "requested changes"),
        time(note.createdAt));
    box.append(heading);
    if (note.text) box.append(element("p", "body-text", note.text));
    return box;
}

function revisionView(revision, previous) {
    const box = element("section", "revision");
    const byline = element("div", "line byline");
    const avatar = element("span", "avatar", initials(revision.author.name));
    avatar.setAttribute("aria-hidden", "true");
    byline.append(avatar, element("bdi", "author", revision.author.name),
        element("span", "number", "Revision " + revision.number), time(revision.createdAt));
    box.append(byline, element("div", "body-text prompt-text", revision.body));
    if (previous) box.append(comparison(previous, revision));
    return box;
}

function outputView(prompt) {
    const box = element("section", "output" + (prompt.status === "failed" ? " failure" : ""));
    const heading = element("h4", "line");
    heading.append(icon("terminal"), element("span", "", prompt.status === "failed" ? "Run failed" : "Agent output"));
    const content = element("pre", "", prompt.output || "No output.");
    content.tabIndex = 0;
    content.setAttribute("aria-label", "Agent output");
    box.append(heading, content);
    return box;
}

// Revisions and notes are append-only. Keep earlier nodes (including expanded
// comparisons, selected text and independently scrolled output) across polls.
class PromptCard {
    constructor(index) {
        this.node = element("article", "prompt");
        this.status = element("span");
        const header = element("header", "row spread");
        header.append(element("h2", "eyebrow", "Prompt " + index), this.status);
        this.node.append(header);
        this.revisions = [];
        this.noteCount = 0;
    }

    /** Returns the entries this added. */
    update(prompt) {
        const added = [];
        this.status.className = "status " + prompt.status;
        setText(this.status, statusLabels[prompt.status]);
        for (let i = this.revisions.length; i < prompt.revisions.length; i++) {
            const node = revisionView(prompt.revisions[i], prompt.revisions[i - 1]);
            this.revisions.push(node);
            this.node.append(node);
            added.push(node);
        }
        for (const note of prompt.notes.slice(this.noteCount)) {
            const node = noteView(note);
            this.revisions[note.revision - 1].append(node);
            added.push(node);
            this.noteCount++;
        }
        if (prompt.approvedRevision !== null) {
            this.revisions[prompt.approvedRevision - 1].classList.add("chosen");
        }
        if (closed(prompt) && !this.output) {
            this.output = outputView(prompt);
            this.node.append(this.output);
            added.push(this.output);
        }
        return added;
    }
}

const editorLabels = {
    prompt: ["New prompt", "Submit prompt"],
    revise: ["Revise prompt", "Submit revision"],
    edit: ["Edit prompt", "Approve edit & run"],
    note: ["Note for the author", "Request changes"],
};

function editor(mode, revision, submit, cancel) {
    const [label, action] = editorLabels[mode];
    const isNote = mode === "note";
    const form = element("form", "editor");
    const field = element("label");
    const heading = element("span", "row spread");
    const counter = element("span", "counter");
    heading.append(element("b", "", label), counter);
    const text = element("textarea");
    text.setAttribute("aria-label", label);
    text.maxLength = isNote ? 2000 : 20000;
    text.required = true;
    text.rows = isNote ? 3 : mode === "prompt" ? 4 : 7;
    text.placeholder = isNote ? "What should change?" : "Describe the work for the agent…";
    text.textContent = mode === "revise" || mode === "edit" ? revision.body : "";
    const count = () => {
        counter.textContent = text.value.length.toLocaleString("en") + " / " + text.maxLength.toLocaleString("en");
        text.setCustomValidity("");
    };
    count();
    text.addEventListener("input", count);
    field.append(heading, text);
    form.append(field);
    const footer = element("div", "buttons");
    const send = element("button", "primary", action);
    send.type = "submit";
    send.prepend(icon(mode === "edit" ? "play" : isNote ? "note" : "send"));
    if (cancel) footer.append(button("Cancel", null, "", cancel));
    footer.append(send);
    if (mode === "edit") {
        form.append(element("p", "hint", "Your edit will run without another security check."));
    } else if (mode !== "note") {
        form.append(element("p", "hint", "The agent checks your prompt before review."));
    }
    form.append(footer);
    form.addEventListener("submit", event => {
        event.preventDefault();
        if (!text.value.trim()) {
            text.setCustomValidity(isNote ? "Write a note first." : "Write a prompt first.");
            text.reportValidity();
            return;
        }
        submit(text.value);
    });
    return form;
}

function waiting(message) {
    const node = element("p", "waiting", message);
    node.prepend(icon("shield"));
    return node;
}

export class Conversation {
    constructor(id, member, post) {
        this.id = id;
        this.member = member;
        this.post = post;
        this.root = element("div", "conversation");
        this.history = element("div", "history");
        this.root.append(this.history);
        this.cards = new Map();
        this.scroll = null;
        this.busy = false;
    }

    /** Returns the entries this added. */
    update(session, prompts, submitted = false) {
        const added = [];
        this.session = session;
        this.prompts = prompts;
        this.latest = prompts.at(-1);
        for (const [index, prompt] of prompts.entries()) {
            if (!this.cards.has(prompt.id)) {
                const card = new PromptCard(index + 1);
                this.cards.set(prompt.id, card);
                this.history.append(card.node);
                added.push(card.node);
            }
            added.push(...this.cards.get(prompt.id).update(prompt));
        }

        const p = this.latest;
        const key = session.done ? "done" : closed(p) ? "new" : [p.id, p.revisions.at(-1).number, p.status].join("/");
        if (key === this.key && !submitted) return added;

        // Someone else can finish a review or submit while this tab is typing.
        // Retire that exact form in place, never rebind it to a new revision.
        if (this.actions) {
            const field = this.actions.querySelector("textarea");
            const editing = field && field.value !== field.defaultValue;
            if (!submitted && (editing || this.actions.contains(document.activeElement))) {
                this.retire();
            } else {
                this.actions.remove();
            }
        }
        this.key = key;
        this.actions = element("section", "actions");
        this.root.append(this.actions);
        this.renderActions(this.actions, p);
        return added;
    }

    retire() {
        const retired = this.actions;
        retired.classList.add("retired");
        for (const control of retired.querySelectorAll("button")) {
            control.setAttribute("aria-disabled", "true");
        }
        const text = retired.querySelector("textarea");
        const message = element("div", "notice");
        message.append(icon("alert"), element("span", "", text
            ? "The session changed. This draft is still here for you to copy."
            : "The session changed. See the latest actions below."));
        message.append(button(text ? "Discard draft" : "Dismiss", null, "plain", () => retired.remove()));
        retired.prepend(message);
    }

    renderActions(panel, prompt) {
        const session = this.session;
        const member = this.member;
        // The closure captures the displayed prompt and number. Reads never
        // change the target of an existing button, including an open edit.
        const revision = prompt?.revisions.at(-1);
        const active = () => panel === this.actions && !this.busy;
        const send = (path, data) => {
            if (active()) this.post(this, path, data);
        };
        const act = (action, data) => send("/prompts/" + prompt.id + "/" + action, data);
        if (session.done) {
            panel.append(element("p", "waiting", "Session done. Reopen it to continue."));
        } else if (closed(prompt)) {
            if (!prompt) {
                const empty = element("div", "first");
                empty.append(icon("terminal"), element("h2", "", "Write the first prompt"),
                    element("p", "", "Approved prompts run on the owner’s computer using the owner’s tokens."));
                panel.append(empty);
            }
            panel.append(editor("prompt", null, body => send("/sessions/" + this.id + "/prompts", { body })));
        } else if (prompt.status === "changes_requested") {
            if (prompt.author.id === member.id) {
                panel.append(editor("revise", revision, body => act("revise", { body })));
            } else {
                panel.append(waiting("Waiting for the author to revise this prompt."));
            }
        } else if (prompt.status === "in_review") {
            const own = prompt.author.id === member.id;
            if (member.role === "owner" || (member.role === "reviewer" && !own)) {
                this.review(panel, revision, active, act);
            } else {
                panel.append(waiting(own && member.role === "reviewer"
                    ? "Another reviewer must approve your prompt." : "Waiting for a reviewer."));
            }
        } else {
            panel.append(waiting({
                checking: "The checking agent is reviewing the prompt…",
                queued: "Approved. Waiting to run on the owner’s computer.",
                running: "Running on the owner’s computer…",
            }[prompt.status]));
        }
    }

    review(panel, revision, active, act) {
        const number = revision.number;
        const target = { revision: number };
        const heading = element("h3", "", "Review revision " + number);
        const help = element("p", "hint", "Approval runs this prompt on the owner’s computer using the owner’s tokens.");
        const buttons = element("div", "buttons");
        const edit = button("Edit & approve", "edit", "", () => openEditor("edit", edit));
        const request = button("Request changes", "note", "", () => openEditor("note", request));
        const approve = button("Approve & run", "play", "primary", () => act("approve", target));
        buttons.append(request, edit, approve);
        panel.append(heading, help, buttons);

        function openEditor(mode, trigger) {
            if (!active()) return;
            const form = editor(mode, revision, text => {
                if (mode === "edit") act("approve", { ...target, body: text });
                else act("request-changes", { ...target, note: text });
            }, () => {
                if (!active()) return;
                form.remove();
                buttons.hidden = false;
                trigger.focus();
            });
            buttons.hidden = true;
            panel.append(form);
            form.querySelector("textarea").focus();
        }
    }
}
