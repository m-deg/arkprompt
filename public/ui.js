export const $ = selector => document.querySelector(selector);

export function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

export function setText(node, text) {
    if (node.textContent !== text) node.textContent = text;
}

const paths = {
    plus: "M12 5v14M5 12h14",
    x: "m6 6 12 12M6 18 18 6",
    mail: "M3 5h18v14H3zM3 6l9 7 9-7",
    key: "M21 8a5 5 0 1 1-10 0 5 5 0 1 1 10 0ZM12.5 11.5 3 21m1-1 3 2m0-5 3 3",
    eye: "M2 12q10-16 20 0-10 16-20 0Zm13 0a3 3 0 1 1-6 0 3 3 0 1 1 6 0Z",
    eyeOff: "m3 3 18 18M9 4.5Q16 2 22 12l-3 4M5 7l-3 5q6 10 15 7",
    arrow: "M3 12h18m-7-7 7 7-7 7",
    back: "M21 12H3m7-7-7 7 7 7",
    down: "M12 4v16m-7-7 7 7 7-7",
    exit: "M10 4H4v16h6m-1-8h12m-5-5 5 5-5 5",
    search: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0Zm-2 5 6 6",
    check: "m4 12 5 5L20 6",
    circleCheck: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM7.5 12l3 3 6-6",
    undo: "M3 10a9 9 0 1 1 2 8M3 4v6h6",
    alert: "M11 4a1.2 1.2 0 0 1 2 0l9 15a1.3 1.3 0 0 1-1 2H3a1.3 1.3 0 0 1-1-2Zm1 5v5m0 3v.2",
    note: "M21 5v11a2 2 0 0 1-2 2H9l-6 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2ZM7 8h10M7 13h6",
    edit: "m15 5 4 4M4 16 17 3q1-1 2 0l2 2q1 1 0 2L8 20l-5 1Z",
    terminal: "m4 6 6 6-6 6m9 0h7",
    shield: "M12 2q4 3 9 4c0 8-2 12-9 16C5 18 3 14 3 6q5-1 9-4Z",
    play: "m6 4 14 8-14 8Z",
    send: "m3 3 19 9-19 9 3-9ZM6 12h16",
};

export function icon(name) {
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    svg.classList.add("icon");
    const path = document.createElementNS(ns, "path");
    path.setAttribute("d", paths[name]);
    svg.append(path);
    return svg;
}

export function button(label, symbol, className, onClick) {
    const node = element("button", className, label);
    node.type = "button";
    if (symbol) node.prepend(icon(symbol));
    node.addEventListener("click", onClick);
    return node;
}

export const statusLabels = {
    checking: "Checking",
    in_review: "In review",
    changes_requested: "Changes requested",
    queued: "Queued",
    running: "Running",
    finished: "Finished",
    failed: "Failed",
};

export const closed = prompt => !prompt || ["finished", "failed"].includes(prompt.status);

export function initials(name) {
    const words = name.trim().split(/\s+/u);
    return [words[0], words.length > 1 ? words.at(-1) : ""]
        .map(word => Array.from(word)[0]).join("").toUpperCase();
}

const timestamp = new Intl.DateTimeFormat("en", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

export function time(value) {
    const node = element("time", "", timestamp.format(new Date(value)));
    node.dateTime = value;
    node.title = new Date(value).toLocaleString();
    return node;
}

// Keep the two exact bodies intact. Only compute the comparison if someone opens it.
export function comparison(previous, current) {
    const details = element("details", "comparison");
    details.append(element("summary", "", "Compare with revision " + previous.number));
    details.addEventListener("toggle", () => {
        const changes = element("div", "body-text diff");
        for (const [kind, text] of diff(previous.body, current.body)) {
            changes.append(element(kind, "", text));
        }
        if (previous.body === current.body) changes.textContent = "No text changes.";
        details.append(changes);
    }, { once: true });
    return details;
}

// Word diff, with a bounded longest common subsequence table. For very large
// rewrites, mark the changed block between the common prefix and suffix.
export function diff(before, after) {
    const tokenize = text => text.match(/[\p{L}\p{M}\p{N}_]+|[^\S\n]+|./gsu) ?? [];
    const a = tokenize(before);
    const b = tokenize(after);
    let start = 0, endA = a.length, endB = b.length;
    while (start < endA && a[start] === b[start]) start++;
    while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
        endA--;
        endB--;
    }

    const parts = [];
    function push(kind, text) {
        if (!text) return;
        if (parts.at(-1)?.[0] === kind) parts.at(-1)[1] += text;
        else parts.push([kind, text]);
    }
    push("span", a.slice(0, start).join(""));
    const width = endB - start + 1;
    const area = (endA - start + 1) * width;
    if (area > 1_000_000) {
        push("del", a.slice(start, endA).join(""));
        push("ins", b.slice(start, endB).join(""));
    } else {
        const length = new Uint16Array(area);
        const pos = (i, j) => (i - start) * width + j - start;
        for (let i = endA - 1; i >= start; i--) {
            for (let j = endB - 1; j >= start; j--) {
                const k = pos(i, j);
                length[k] = a[i] === b[j] ? 1 + length[k + width + 1] : Math.max(length[k + width], length[k + 1]);
            }
        }
        let i = start, j = start;
        while (i < endA || j < endB) {
            if (i === endA) push("ins", b[j++]);
            else if (j === endB || (a[i] !== b[j] && length[pos(i + 1, j)] >= length[pos(i, j + 1)])) {
                push("del", a[i++]);
            } else if (a[i] !== b[j]) push("ins", b[j++]);
            else {
                push("span", a[i++]);
                j++;
            }
        }
    }
    push("span", a.slice(endA).join(""));
    return parts;
}
