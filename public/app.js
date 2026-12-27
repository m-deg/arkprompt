import { $, closed, element, icon, initials, setText, statusLabels } from "./ui.js";
import { Conversation } from "./conversation.js";

for (const target of document.querySelectorAll("[data-icon]")) {
    target.replaceWith(icon(target.dataset.icon));
}

async function api(path, data, signal) {
    const options = { signal, credentials: "same-origin", cache: "no-store" };
    if (data !== undefined) {
        options.method = "POST";
        options.headers = { "Content-Type": "application/json" };
        options.body = JSON.stringify(data);
    }
    let response;
    try {
        response = await fetch("/api" + path, options);
    } catch (error) {
        if (error.name === "AbortError") throw error;
        throw new Error("Offline. Check your connection and try again.");
    }
    const result = await response.json().catch(() => null);
    if (!response.ok || !result) {
        const error = new Error(result?.error || "Couldn’t load ArkPrompt. Try again.");
        error.status = response.status;
        throw error;
    }
    return result;
}

const workspace = $("#workspace");
const dialog = $("#create");
const scroller = $("#scroller");
const list = $("#list");
const mobile = matchMedia("(max-width: 740px)");
const views = new Map();
const rows = new Map();
const reviewAuthors = new Map();
let member = null;
let sessions = [];
let current = null;
let selected = null;
let generation = 0;
let reader = null;

function cancelRead() {
    reader?.abort();
    reader = null;
}

function notify(message = "") {
    $("#feedback").hidden = !message;
    setText($("#feedback-text"), message);
}

function connection(message = "") {
    $("#connection").hidden = !message;
    setText($("#connection-text"), message);
}

function showLogin(message = "") {
    cancelRead();
    generation++;
    member = current = selected = null;
    sessions = [];
    dialog.close();
    $("#create-form").reset();
    $("#filter").value = "";
    views.clear();
    reviewAuthors.clear();
    for (const row of rows.values()) row.remove();
    rows.clear();
    $("#thread").replaceChildren();
    for (const target of ["#title", "#creator", "#initials", "#name", "#role"]) $(target).textContent = "";
    document.title = "Sign in · ArkPrompt";
    workspace.hidden = true;
    $("#gate").hidden = $("#login").hidden = false;
    $("#startup").hidden = true;
    $("#login-error").textContent = message;
    $("#token").value = "";
    setTokenVisibility(false);
    connection();
    notify();
}

function enter(person) {
    member = person;
    $("#gate").hidden = true;
    workspace.hidden = false;
    $("#token").value = "";
    $("#initials").textContent = initials(person.name);
    $("#name").textContent = person.name;
    $("#role").textContent = person.role;
    $("#list-info").hidden = false;
    $("#list-info").textContent = "Loading sessions…";
    for (const section of list.querySelectorAll("section")) section.hidden = true;
    navigate();
}

function setTokenVisibility(visible) {
    $("#token").type = visible ? "text" : "password";
    const toggle = $("#show-token");
    toggle.setAttribute("aria-label", visible ? "Hide access token" : "Show access token");
    toggle.replaceChildren(icon(visible ? "eyeOff" : "eye"));
}

async function startup() {
    $("#startup-message").textContent = "Opening workspace…";
    $("#retry-start").hidden = true;
    try {
        enter(await api("/me"));
    } catch (error) {
        if (error.status === 401) return showLogin();
        $("#startup-message").textContent = error.message;
        $("#retry-start").hidden = false;
    }
}

$("#retry-start").addEventListener("click", startup);
$("#show-token").addEventListener("click", () => setTokenVisibility($("#token").type === "password"));
$("#login").addEventListener("submit", async event => {
    event.preventDefault();
    const submit = $("#login button[type=submit]");
    if (submit.disabled) return;
    submit.disabled = true;
    $("#login-error").textContent = "";
    try {
        enter(await api("/sign-in", { token: $("#token").value.trim() }));
    } catch (error) {
        $("#login-error").textContent = error.message;
    } finally {
        submit.disabled = false;
    }
});

$("#sign-out").addEventListener("click", async () => {
    const person = member;
    $("#sign-out").disabled = true;
    try {
        await api("/sign-out", {});
        if (person === member) {
            history.replaceState(null, "", location.pathname + location.search);
            showLogin();
        }
    } catch (error) {
        if (person === member) connection("Couldn’t sign out. " + error.message);
    } finally {
        $("#sign-out").disabled = false;
    }
});

function sessionHash(id) {
    return "#session/" + id;
}

function linkedId() {
    const match = /^#session\/([1-9]\d*)$/.exec(location.hash);
    if (!match) return null;
    const id = Number(match[1]);
    return Number.isSafeInteger(id) ? id : null;
}

function placeholder(heading, detail = "", empty = false) {
    $("#session").hidden = true;
    $("#placeholder").hidden = false;
    setText($("#placeholder h1"), heading);
    setText($("#placeholder p"), detail);
    $("#placeholder button").hidden = $("#placeholder img").hidden = !empty;
}

function rememberScroll() {
    if (!current || !scroller.clientHeight) return;
    current.scroll = scroller.scrollTop;
    // Detaching a thread can reset the scroll offsets inside native controls.
    current.innerScroll = Array.from(scroller.querySelectorAll("textarea, pre"))
        .filter(node => node.scrollTop)
        .map(node => [node, node.scrollTop]);
}

function navigate() {
    if (!member) return;
    cancelRead();
    generation++;
    rememberScroll();
    current = null;
    selected = linkedId();
    workspace.classList.toggle("show-list", !selected);
    $("#thread").replaceChildren();
    document.title = "ArkPrompt";
    notify();
    placeholder(selected ? "Loading session…" : "Loading sessions…");
    if (selected && list.contains(document.activeElement)) $("#main").focus({ preventScroll: true });
    if (sessions.length) renderList();
    refresh();
}

function reviewNeeded(session) {
    if (session.done || !session.needsReview || member.role === "contributor") return false;
    return member.role === "owner" || reviewAuthors.get(session.id)?.author !== member.id;
}

function sessionRow(session) {
    let link = rows.get(session.id);
    if (!link) {
        link = element("a", "session-link");
        link.href = sessionHash(session.id);
        const title = element("bdi", "row-title", session.title);
        const info = element("span", "row spread");
        info.append(element("bdi", "row-owner", session.createdBy.name), element("span", "status"));
        link.append(title, info);
        link.title = session.title;
        link.addEventListener("click", event => {
            if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
            if (selected === session.id) {
                event.preventDefault();
                const wasHidden = !scroller.clientHeight;
                workspace.classList.remove("show-list");
                if (wasHidden && current) positionThread(current);
                $("#main").focus({ preventScroll: true });
            }
        });
        rows.set(session.id, link);
    }
    const status = link.querySelector(".status");
    status.className = "status " + (session.latestStatus || "empty");
    setText(status, statusLabels[session.latestStatus] || "No prompts");
    if (session.id === selected) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
    return link;
}

function renderList() {
    const query = $("#filter").value.trim().toLowerCase();
    const groups = { reviews: [], open: [], done: [] };
    const scroll = list.scrollTop;
    const focused = list.contains(document.activeElement);
    let matches = 0;
    for (const session of sessions) {
        const row = sessionRow(session);
        row.hidden = ![session.title, session.createdBy.name].some(value => value.toLowerCase().includes(query));
        if (!row.hidden) matches++;
        const group = session.done ? "done" : reviewNeeded(session) ? "reviews" : "open";
        groups[group].push(row);
    }
    // Moving links between groups can blur a keyboard user's current link.
    // Labels update immediately. Regroup once focus leaves the list.
    if (focused) return;
    for (const [name, links] of Object.entries(groups)) {
        const group = $("#" + name);
        const count = links.filter(link => !link.hidden).length;
        group.parentElement.hidden = count === 0;
        setText(group.previousElementSibling.querySelector("span"), String(count));
        links.forEach((link, index) => {
            const at = group.children[index];
            if (at !== link) group.insertBefore(link, at || null);
        });
    }
    $("#list-info").hidden = matches > 0;
    setText($("#list-info"), query ? "No matching sessions." : "No sessions yet.");
    list.scrollTop = scroll;
}

$("#filter").addEventListener("input", () => {
    renderList();
    list.scrollTop = 0;
});
list.addEventListener("focusout", () => queueMicrotask(() => {
    if (member) renderList();
}));
$("#back").addEventListener("click", () => {
    rememberScroll();
    workspace.classList.add("show-list");
    const active = list.querySelector("[aria-current]:not([hidden])");
    (active || $("#new")).focus();
});
window.addEventListener("hashchange", navigate);
$("#dismiss").addEventListener("click", () => notify());

function updateJump() {
    const jump = $("#jump");
    jump.hidden = document.activeElement !== jump &&
        scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop < 100;
}
scroller.addEventListener("scroll", updateJump, { passive: true });
window.addEventListener("resize", updateJump);
$("#jump").addEventListener("blur", updateJump);
$("#jump").addEventListener("click", () => {
    scroller.scrollTop = scroller.scrollHeight;
    scroller.focus({ preventScroll: true });
});

function positionThread(view) {
    if (!scroller.clientHeight) return;
    const card = view.cards.get(view.latest?.id);
    const target = card?.revisions.length > 1 ? card.revisions.at(-1) : card?.node;
    const top = target ? target.getBoundingClientRect().top - scroller.getBoundingClientRect().top
        + scroller.scrollTop - 18 : 0;
    scroller.scrollTop = view.scroll ?? top;
    for (const [node, offset] of view.innerScroll || []) node.scrollTop = offset;
    view.innerScroll = null;
    updateJump();
}

function paint(view, session, prompts, submitted = false) {
    const opening = view !== current;
    const oldScroll = scroller.scrollTop;
    const priorKey = view.key;
    view.update(session, prompts, submitted);
    current = view;
    const latest = view.latest;
    if (session.latestStatus === "in_review") {
        reviewAuthors.set(session.id, { author: latest.author.id, at: Date.now() });
    }
    document.title = session.title + " · ArkPrompt";
    setText($("#title"), session.title);
    setText($("#session-number"), "Session " + session.id + (session.done ? " · Done" : ""));
    setText($("#creator"), session.createdBy.name);
    setText($("#created"), new Date(session.createdAt).toLocaleDateString("en", {
        month: "short", day: "numeric", year: "numeric",
    }));
    setText($("#count"), prompts.length + (prompts.length === 1 ? " prompt" : " prompts"));
    const toggle = $("#toggle-done");
    const label = session.done ? "Reopen" : "Mark done";
    if (toggle.textContent !== label) toggle.replaceChildren(icon(session.done ? "undo" : "check"), label);
    toggle.setAttribute("aria-disabled", String(!closed(latest) || view.busy));
    toggle.title = closed(latest) ? label : "Finish the open prompt first.";
    if (opening) {
        $("#thread").replaceChildren(view.root);
        $("#placeholder").hidden = true;
        $("#session").hidden = false;
    }
    if (priorKey !== view.key || opening) {
        const status = session.done ? "Session done" : latest ? statusLabels[latest.status] : "New session";
        const check = latest?.notes.find(note =>
            note.kind === "check" && note.revision === latest.revisions.at(-1).number);
        const warning = check && check.verdict !== "clear" ? ". Security check · " + check.verdict : "";
        setText($("#announcement"), status + warning);
    }

    if (submitted) view.scroll = null;
    if (opening || submitted) {
        positionThread(view);
    } else if (scroller.clientHeight) {
        scroller.scrollTop = oldScroll;
        updateJump();
    }
}

// Session summaries don't identify the latest prompt author. A reviewer can't
// review their own work, even when another person created the session.
async function checkReviewAuthors(signal) {
    if (member.role !== "reviewer") return;
    const pending = sessions.filter(session => {
        if (!session.needsReview) {
            reviewAuthors.delete(session.id);
            return false;
        }
        const cached = reviewAuthors.get(session.id);
        return session.id !== selected && (!cached || Date.now() - cached.at > 60000);
    });
    async function next() {
        while (pending.length && !signal.aborted) {
            const session = pending.shift();
            try {
                const prompts = await api("/sessions/" + session.id + "/prompts", undefined, signal);
                if (!signal.aborted && prompts.at(-1)?.status === "in_review") {
                    reviewAuthors.set(session.id, { author: prompts.at(-1).author.id, at: Date.now() });
                }
            } catch {
                // Leave it in the review group until a later poll can verify it.
            }
        }
    }
    await Promise.all([next(), next(), next()]);
}

async function refresh() {
    if (!member || current?.busy) return;
    cancelRead();
    const control = new AbortController();
    reader = control;
    const { signal } = control;
    try {
        const [person, result] = await Promise.all([api("/me", undefined, signal), api("/sessions", undefined, signal)]);
        if (signal.aborted) return;
        if (person.id !== member.id) {
            // Another tab signed in as someone else. Nothing from the previous person may stay on screen.
            showLogin();
            enter(person);
            return;
        }
        sessions = result;
        if (!selected && sessions.length) {
            renderList();
            await checkReviewAuthors(signal);
            if (signal.aborted) return;
            selected = (sessions.find(reviewNeeded) || sessions[0]).id;
            history.replaceState(null, "", sessionHash(selected));
            if (!mobile.matches) workspace.classList.remove("show-list");
        }
        renderList();
        const session = sessions.find(item => item.id === selected);
        if (session) {
            const prompts = await api("/sessions/" + selected + "/prompts", undefined, signal);
            if (signal.aborted) return;
            session.latestStatus = prompts.at(-1)?.status ?? null;
            session.needsReview = Number(session.latestStatus === "in_review");
            const view = views.get(selected) || new Conversation(selected, member, post);
            views.set(selected, view);
            paint(view, session, prompts);
        } else if (selected) {
            placeholder("Session not found", "Choose another session from the list.");
        } else {
            placeholder("No sessions yet", "Start a session for a piece of work.", true);
        }
        connection();
        await checkReviewAuthors(signal);
        if (!signal.aborted) renderList();
    } catch (error) {
        if (signal.aborted) return;
        if (error.status === 401) return showLogin(error.message);
        connection(error.message);
        if (!sessions.length) setText($("#list-info"), "Sessions unavailable.");
        if (!current) placeholder("Couldn’t load sessions", "We’ll try again automatically.");
    } finally {
        if (reader === control) reader = null;
    }
}

async function post(view, path, data) {
    if (view !== current || view.busy) return;
    cancelRead();
    const started = generation;
    const panel = view.actions;
    const field = panel.querySelector("textarea");
    const closing = path.endsWith("/done");
    view.busy = true;
    panel.setAttribute("aria-busy", "true");
    if (field && !closing) field.readOnly = true;
    notify();
    let response;
    try {
        response = await api(path, data);
    } catch (error) {
        if (started !== generation) return;
        if (error.status === 401) return showLogin(error.message);
        notify(error.message);
    } finally {
        view.busy = false;
        panel.removeAttribute("aria-busy");
        if (field) field.readOnly = false;
        if (started !== generation && view === current) refresh();
    }
    if (started !== generation || view !== current) return;
    if (response) {
        if (closing) {
            Object.assign(view.session, response);
            paint(view, view.session, view.prompts);
        } else {
            const prompts = view.prompts.filter(item => item.id !== response.id);
            prompts.push(response);
            Object.assign(view.session, { latestStatus: response.status, needsReview: Number(response.status === "in_review") });
            paint(view, view.session, prompts, true);
        }
        renderList();
    }
    // Includes 409s. Keep the server's message visible while loading the latest.
    refresh();
}

$("#toggle-done").addEventListener("click", () => {
    if (current && closed(current.latest)) {
        post(current, "/sessions/" + current.id + "/done", { done: !current.session.done });
    }
});

function newSession() {
    $("#create-error").textContent = "";
    dialog.showModal();
}
$("#new").addEventListener("click", newSession);
$("#placeholder button").addEventListener("click", newSession);
$("#close-create").addEventListener("click", () => dialog.close());
$("#cancel-create").addEventListener("click", () => dialog.close());
$("#create-form").addEventListener("submit", async event => {
    event.preventDefault();
    const submit = $("#create-form button[type=submit]");
    const title = $("#new-title");
    if (submit.disabled) return;
    const person = member;
    const started = generation;
    submit.disabled = title.readOnly = true;
    $("#create-error").textContent = "";
    try {
        const session = await api("/sessions", { title: title.value });
        if (person !== member) return;
        title.value = "";
        if (!dialog.open || started !== generation) return;
        dialog.close();
        $("#filter").value = "";
        location.hash = sessionHash(session.id);
    } catch (error) {
        if (person !== member) return;
        if (error.status === 401) return showLogin(error.message);
        $("#create-error").textContent = error.message;
        if (!dialog.open) connection(error.message);
    } finally {
        submit.disabled = title.readOnly = false;
    }
});

function poll() {
    if (!document.hidden && !reader) refresh();
}
$("#retry").addEventListener("click", refresh);
document.addEventListener("visibilitychange", poll);
window.addEventListener("online", poll);
window.addEventListener("offline", () => {
    if (member) connection("Offline. Keeping the last update.");
});
setInterval(poll, 3000);
startup();
