import { $, button, closed, element, icon, initials, setText, statusLabels } from "./ui.js";
import { Conversation } from "./conversation.js";

for (const target of document.querySelectorAll("[data-icon]")) {
    target.replaceWith(icon(target.dataset.icon));
}

async function api(path, data, signal) {
    const person = member;
    const options = { signal, credentials: "same-origin", cache: "no-store" };
    if (data !== undefined) {
        options.method = "POST";
        options.headers = { "Content-Type": "application/json" };
        options.body = JSON.stringify(data);
    }
    let response;
    try {
        response = await fetch("api" + path, options);
    } catch (error) {
        if (error.name === "AbortError") throw error;
        throw new Error("Offline. Check your connection and try again.");
    }
    const result = await response.json().catch(() => null);
    if (!response.ok || !result) {
        const error = new Error(result?.error || "Couldn’t load ArkPrompt. Try again.");
        error.status = response.status;
        if (error.status === 401 && person && person === member && !signal?.aborted) showLogin(error.message);
        throw error;
    }
    return result;
}

const workspace = $("#workspace");
const login = $("#login");
const password = $("#password");
const submitLogin = $("#login button[type=submit]");
const coworkers = $("#coworkers");
const dialog = $("#create");
const scroller = $("#scroller");
const list = $("#list");
const mobile = matchMedia("(max-width: 740px)");
const views = new Map();
const rows = new Map();
const reviewAuthors = new Map();
let member = null;
let authRequests;
let joining;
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

function resetAccount() {
    authRequests?.abort();
    authRequests = new AbortController();
    cancelRead();
    generation++;
    member = current = selected = null;
    sessions = [];
    dialog.close();
    $("#create-form").reset();
    $("#create-error").textContent = "";
    $("#create-form button[type=submit]").disabled = $("#new-title").readOnly = false;
    coworkers.close();
    clearCoworkers();
    $("#open-coworkers").hidden = true;
    $("#sign-out").disabled = false;
    $("#filter").value = "";
    views.clear();
    reviewAuthors.clear();
    for (const row of rows.values()) row.remove();
    rows.clear();
    $("#thread").replaceChildren();
    for (const target of ["#title", "#creator", "#session-number", "#created", "#count", "#announcement",
        "#initials", "#name", "#role", "#login-heading", "#login-error"]) $(target).textContent = "";
    workspace.hidden = true;
    $("#gate").hidden = false;
    $("#startup").hidden = login.hidden = true;
    login.reset();
    submitLogin.disabled = false;
    setPasswordVisibility(false);
    connection();
    notify();
}

function joinToken() {
    return /^#join\/([A-Za-z0-9_-]{32})$/.exec(location.hash)?.[1];
}

function clearHash() {
    history.replaceState(null, "", location.pathname + location.search);
    joining = undefined;
}

function showLogin(message = "", invite = null) {
    resetAccount();
    if (!invite && joining) clearHash();
    document.title = invite ? "Set password · ArkPrompt" : "Sign in · ArkPrompt";
    login.hidden = false;
    $("#login-heading").textContent = invite ? "Welcome, " + invite.name : "Sign in";
    $("#email").value = invite?.email || "";
    $("#password-label").textContent = invite ? "New password" : "Password";
    password.autocomplete = invite ? "new-password" : "current-password";
    password.minLength = invite ? 10 : 0;
    $("#password-hint").textContent = invite ? "At least 10 characters" : "";
    $("#login-action").textContent = invite ? "Set password and sign in" : "Sign in";
    $("#forgot").hidden = !!invite;
    $("#login-error").textContent = message;
    $("#login-heading").focus({ preventScroll: true });
}

function enter(person) {
    resetAccount();
    member = person;
    $("#gate").hidden = true;
    workspace.hidden = false;
    $("#open-coworkers").hidden = $("#shared").hidden = person.role !== "owner";
    $("#initials").textContent = initials(person.name);
    $("#name").textContent = person.name;
    $("#role").textContent = person.role;
    $("#list-info").hidden = false;
    $("#list-info").textContent = "Loading sessions…";
    for (const section of list.querySelectorAll("section")) section.hidden = true;
    navigate();
}

function setPasswordVisibility(visible) {
    password.type = visible ? "text" : "password";
    const toggle = $("#show-password");
    toggle.setAttribute("aria-label", visible ? "Hide password" : "Show password");
    toggle.replaceChildren(icon(visible ? "eyeOff" : "eye"));
}

function startupError(error) {
    if (error.status === 401) return showLogin(joining ? error.message : "");
    const expired = joining && error.status === 410;
    login.reset();
    login.hidden = true;
    $("#startup").hidden = false;
    $("#startup-message").textContent = error.message;
    $("#retry-start").hidden = !!expired;
    $("#back-login").hidden = !expired;
    $(expired ? "#back-login" : "#retry-start").focus();
}

async function startup() {
    resetAccount();
    const { signal } = authRequests;
    joining = joinToken();
    document.title = "ArkPrompt";
    $("#startup").hidden = false;
    $("#startup-message").textContent = joining ? "Checking your link…" : "Opening workspace…";
    $("#retry-start").hidden = $("#back-login").hidden = true;
    try {
        const result = joining ? await api("/link", { token: joining }, signal) : await api("/me", undefined, signal);
        if (signal.aborted || joining !== joinToken()) return;
        if (joining) showLogin("", result);
        else enter(result);
    } catch (error) {
        if (!signal.aborted && joining === joinToken()) startupError(error);
    }
}

$("#retry-start").addEventListener("click", startup);
$("#back-login").addEventListener("click", () => {
    // Opens the workspace instead when this browser is still signed in.
    clearHash();
    startup();
});
$("#show-password").addEventListener("click", () => setPasswordVisibility(password.type === "password"));
login.addEventListener("submit", async event => {
    event.preventDefault();
    if (login.hidden || submitLogin.disabled || joining !== joinToken()) return;
    const { signal } = authRequests;
    submitLogin.disabled = true;
    $("#login-error").textContent = "";
    const data = { email: $("#email").value.trim(), password: password.value };
    if (joining) data.token = joining;
    try {
        const person = await api(joining ? "/join" : "/sign-in", data, signal);
        if (signal.aborted || joining !== joinToken()) return;
        if (joining) clearHash();
        enter(person);
    } catch (error) {
        if (signal.aborted || joining !== joinToken()) return;
        if (joining && (error.status === 410 || error.status === 401)) return startupError(error);
        $("#login-error").textContent = error.message;
    } finally {
        if (!signal.aborted) submitLogin.disabled = false;
    }
});

$("#sign-out").addEventListener("click", async () => {
    const person = member;
    $("#sign-out").disabled = true;
    try {
        await api("/sign-out", {}, authRequests.signal);
        if (person === member && !joinToken()) {
            clearHash();
            showLogin();
        }
    } catch (error) {
        if (person === member) connection("Couldn’t sign out. " + error.message);
    } finally {
        if (person === member) $("#sign-out").disabled = false;
    }
});

const people = $("#people");
const actions = $("#people-actions");
const inviteForm = $("#invite");
const confirmation = $("#confirm-remove");
const shareLink = $("#share-link");
let coworkerRequests;

function clearLink() {
    $("#share").hidden = true;
    shareLink.value = "";
    $("#recipient").textContent = $("#copy-status").textContent = "";
}

function clearCoworkers() {
    coworkerRequests?.abort();
    clearLink();
    confirmation.replaceChildren();
    people.replaceChildren();
    inviteForm.reset();
    actions.hidden = true;
    actions.disabled = false;
    $("#people-status").textContent = $("#people-error").textContent = "";
}

function confirmRemoval(person, row, trigger) {
    clearLink();
    $("#people-error").textContent = $("#people-status").textContent = "";
    actions.disabled = true;
    const question = element("b", "", "Remove " + person.name + " from the workspace?");
    question.id = "remove-question";
    const cancel = button("Cancel", null, "small", () => {
        confirmation.replaceChildren();
        actions.disabled = false;
        trigger.focus();
    });
    cancel.setAttribute("aria-describedby", question.id);
    const remove = button("Remove", null, "small danger", () => {
        confirmation.replaceChildren();
        actions.disabled = false;
        manage("/" + person.id + "/remove", {}, row);
    });
    remove.setAttribute("aria-describedby", question.id);
    confirmation.replaceChildren(question, cancel, remove);
    cancel.focus();
}

function personRow(person) {
    const row = element("li", "line spread");
    const info = element("div");
    const identity = element("div", "line");
    identity.append(element("bdi", "author", person.name), element("span", "hint", person.role));
    info.append(identity, element("div", "hint", person.email || (person.link ? "Invited" : "Link expired")));
    const buttons = element("div", "line");
    // The owner's own link only comes from the server, so a stolen sign-in cannot be used to take over the workspace.
    if (person.role !== "owner") {
        const link = button("New link", null, "small", () => manage("/" + person.id + "/link", {}, row));
        link.setAttribute("aria-label", "New link for " + person.name);
        const remove = button("Remove", null, "small plain danger", () => confirmRemoval(person, row, remove));
        remove.setAttribute("aria-label", "Remove " + person.name);
        buttons.append(link, remove);
    }
    row.append(info, buttons);
    return row;
}

// One action at a time. Closing and reopening starts a fresh dialog, even for the same owner.
async function manage(path = "", data, row) {
    if (actions.disabled || !coworkers.open || member?.role !== "owner") return;
    const { signal } = coworkerRequests;
    actions.disabled = true;
    clearLink();
    $("#retry-people").hidden = true;
    $("#people-error").textContent = "";
    const status = $("#people-status");
    status.textContent = !data ? "Loading coworkers…" : path.endsWith("/remove") ? "Removing coworker…" : "Creating link…";
    try {
        const result = await api("/members" + path, data, signal);
        if (signal.aborted || !coworkers.open) return;
        status.textContent = "";
        if (!data) {
            people.replaceChildren(...result.map(personRow));
            actions.hidden = false;
        } else if (result.member) {
            const item = personRow(result.member);
            if (row) row.replaceWith(item);
            else {
                people.append(item);
                inviteForm.reset();
            }
            $("#recipient").textContent = result.member.name;
            shareLink.value = location.origin + location.pathname + "#join/" + result.token;
            $("#share").hidden = false;
            shareLink.focus();
            shareLink.select();
        } else {
            row.remove();
            status.textContent = "Coworker removed.";
            $("#close-coworkers").focus();
        }
        if (!people.childElementCount) status.textContent = "No coworkers yet.";
    } catch (error) {
        if (signal.aborted || !coworkers.open) return;
        status.textContent = "";
        $("#people-error").textContent = error.message;
        $("#retry-people").hidden = !!data;
        $("#people-error").focus();
    } finally {
        if (!signal.aborted) actions.disabled = false;
    }
}

$("#open-coworkers").addEventListener("click", () => {
    if (member?.role !== "owner" || coworkers.open) return;
    clearCoworkers();
    coworkerRequests = new AbortController();
    coworkers.showModal();
    manage();
});
$("#close-coworkers").addEventListener("click", () => coworkers.close());
coworkers.addEventListener("close", () => {
    if (!coworkers.open) clearCoworkers();
});
$("#retry-people").addEventListener("click", () => manage());
inviteForm.addEventListener("submit", event => {
    event.preventDefault();
    manage("", { name: $("#invite-name").value.trim(), role: $("#invite input:checked").value });
});
$("#copy").addEventListener("click", async () => {
    const link = shareLink.value;
    try {
        await navigator.clipboard.writeText(link);
        if (link === shareLink.value) $("#copy-status").textContent = "Copied.";
    } catch {
        if (link !== shareLink.value || !coworkers.open) return;
        shareLink.focus();
        shareLink.select();
        $("#copy-status").textContent = "Link selected. Use your device’s Copy command.";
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
window.addEventListener("hashchange", () => {
    if (joining || joinToken()) startup();
    else navigate();
});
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

/** The scroll position that shows a part of the conversation from its start. */
function startOf(node) {
    return node.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop - 18;
}

/** The draft someone is typing, if it is on screen. */
function openDraft() {
    const field = document.activeElement.closest("#thread textarea");
    if (!field) return null;
    const { top, bottom } = field.getBoundingClientRect();
    const frame = scroller.getBoundingClientRect();
    return bottom > frame.top && top < frame.bottom ? { field, top } : null;
}

function positionThread(view) {
    if (!scroller.clientHeight) return;
    const card = view.cards.get(view.latest?.id);
    const target = card?.revisions.length > 1 ? card.revisions.at(-1) : card?.node;
    scroller.scrollTop = view.scroll ?? (target ? startOf(target) : 0);
    for (const [node, offset] of view.innerScroll || []) node.scrollTop = offset;
    view.innerScroll = null;
    updateJump();
}

function paint(view, session, prompts, submitted = false) {
    const opening = view !== current;
    const oldScroll = scroller.scrollTop;
    const atEnd = scroller.scrollHeight - scroller.clientHeight - oldScroll < 2;
    const draft = openDraft();
    const priorKey = view.key;
    const added = view.update(session, prompts, submitted);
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
    if (opening) {
        positionThread(view);
    } else if (scroller.clientHeight) {
        // Whoever just sent something is at the end, where the next entry appears. A draft stays where it is while
        // someone types. Someone at the end stays there, or sees what was added from its start. Anyone else keeps
        // their place.
        scroller.scrollTop = oldScroll;
        if (submitted) scroller.scrollTop = scroller.scrollHeight;
        else if (draft) scroller.scrollTop += draft.field.getBoundingClientRect().top - draft.top;
        else if (atEnd) scroller.scrollTop = added.length ? Math.min(...added.map(startOf)) : scroller.scrollHeight;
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
        if (person.id !== member.id || person.role !== member.role) {
            // Another tab changed the account or its permissions.
            enter(person);
            return;
        }
        sessions = result;
        if (!selected && sessions.length) {
            renderList();
            await checkReviewAuthors(signal);
            if (signal.aborted || joinToken()) return;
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
        if (!dialog.open || started !== generation || joinToken()) return;
        dialog.close();
        $("#filter").value = "";
        location.hash = sessionHash(session.id);
    } catch (error) {
        if (person !== member) return;
        $("#create-error").textContent = error.message;
        if (!dialog.open) connection(error.message);
    } finally {
        if (person === member) submit.disabled = title.readOnly = false;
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
