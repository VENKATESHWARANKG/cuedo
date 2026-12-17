"use strict";

const app = document.getElementById("app");
const state = { me: null, tab: "menu", offset: 0 };

// ---------- small helpers ----------

function h(tag, attrs = {}, ...kids) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value == null || value === false) continue;
    if (key === "class") node.className = value;
    else if (key === "value") node.value = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? "" : value);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) node.append(kid);
  return node;
}

/** replaceChildren that skips false / null, so `condition && node` can be passed. */
const fill = (node, ...kids) => node.replaceChildren(...kids.flat().filter((k) => k != null && k !== false));

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && state.me?.role) {
    state.me = { role: null, company: state.me.company };
    render();
  }
  if (res.status === 403 && (await checkLogin())) throw new Error("The login in this browser changed.");
  if (!res.ok) throw new Error(data.error || "Something went wrong.");
  return data;
}

/**
 * All tabs of one browser share one login. If another tab logged in as someone else,
 * this page is showing the wrong person's screen: show the right one and say why.
 */
async function checkLogin() {
  const me = await fetch("/api/me").then((res) => res.json());
  if (me.role === state.me?.role && me.name === state.me?.name) return false;
  state.me = me;
  state.tab = "menu";
  state.offset = 0;
  state.notice = me.role && `This browser is now logged in as ${me.name}, from another tab. To use two logins at once, open the second one in a private window or another browser.`;
  render();
  return true;
}

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && state.me?.role) checkLogin().catch(() => {});
});

const dayName = (date) => new Date(date + "T00:00").toLocaleDateString(undefined, { weekday: "long" });
const dayDate = (date) => new Date(date + "T00:00").toLocaleDateString(undefined, { day: "numeric", month: "short" });

function cutoffText() {
  const [hh, mm] = state.me.cutoff.split(":").map(Number);
  return new Date(2000, 0, 1, hh, mm).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

const typeBadge = (type) => h("span", { class: "type " + type }, type === "nonveg" ? "Non-veg" : "Veg");

/** A button that stays pressed: one of a row of choices where several can be on. */
function chip(label, on, onchange, attrs = {}) {
  const node = h("button", { type: "button", class: "chip", "aria-pressed": String(on), ...attrs, onclick: () => {
    on = !on;
    node.setAttribute("aria-pressed", String(on));
    onchange(on);
  } }, label);
  return node;
}

/** The seven weekdays in a row; `days` is the set of chosen ones (0 = Monday). */
function dayChips(days, onchange) {
  return h("div", { class: "chips", role: "group", "aria-label": "Days served" },
    DAYS.map((name, i) => chip(name.slice(0, 3), days.has(i), (on) => {
      if (on) days.add(i); else days.delete(i);
      onchange?.();
    }, { "aria-label": name }))
  );
}

const when = (at) => new Date(at).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

/** The company logo (public/logo.png). Its text alternative is the company name. */
const logo = (cls) => h("img", { class: "logo " + cls, src: "logo.png", alt: state.me?.company ?? "Company" });

/** A status line that screen readers announce. */
function statusLine() {
  const node = h("p", { class: "status", role: "status" });
  node.show = (text, bad) => {
    node.textContent = text;
    node.classList.toggle("bad", Boolean(bad));
  };
  return node;
}

/** Runs a form's work with its button disabled, and shows any error in the status line. */
async function busy(button, status, work) {
  button.disabled = true;
  status.show("");
  try {
    await work();
  } catch (err) {
    status.show(err.message, true);
  } finally {
    button.disabled = false;
  }
}

// ---------- screens ----------

async function render() {
  document.title = `${state.me?.company ?? "Company"} · Meals`;
  if (!state.me?.role) return void app.replaceChildren(loginScreen());
  const main = h("main", {});
  app.replaceChildren(header(), main);
  try {
    const adminTabs = { reports: reportsTab, packs: packsTab, complaints: complaintsTab, users: usersTab, settings: settingsTab };
    if (state.tab === "items") await itemsTab(main);
    else if (state.me.role === "user") await staffWeek(main);
    else await (adminTabs[state.tab] ?? menuTab)(main);
    if (state.notice) main.prepend(h("p", { class: "notice", role: "status" }, state.notice));
    state.notice = null;
  } catch (err) {
    if (state.me?.role) fill(main, h("p", { class: "status bad" }, err.message));
  }
}

function header() {
  const admin = state.me.role === "admin";
  const tab = (id, label) =>
    h("button", { class: "tab", "aria-current": state.tab === id ? "page" : null, onclick: () => { state.tab = id; render(); } }, label);
  return h("header", { class: "top" },
    h("div", { class: "top-row" },
      h("div", { class: "brand" }, logo("small"), h("span", { class: "muted" }, state.me.name)),
      h("button", { class: "link", onclick: async () => { await api("POST", "/api/logout"); state.me = { role: null, company: state.me.company }; render(); } }, "Log out")
    ),
    h("nav", { class: "tabs", "aria-label": "Sections" },
      admin
        ? [tab("menu", "Meals"), tab("reports", "Reports"), tab("items", "Items"), tab("packs", "Packs"), tab("complaints", "Complaints"), tab("users", "Users"), tab("settings", "Settings")]
        : [tab("menu", "My meals"), tab("items", "Items")]
    )
  );
}

function loginScreen() {
  const id = h("input", { id: "login-id", autocomplete: "username", required: true, autofocus: true });
  const password = h("input", { id: "login-password", type: "password", autocomplete: "current-password" });
  const passwordRow = h("div", { class: "field", hidden: true }, h("label", { for: "login-password" }, "Password"), password);
  const status = statusLine();
  const button = h("button", { class: "primary", type: "submit" }, "Log in");

  // A mobile number needs no password; a user name (the admin) does.
  id.addEventListener("input", () => { passwordRow.hidden = !/[a-z]/i.test(id.value); });

  return h("main", { class: "login" },
    h("form", { class: "card", onsubmit: (e) => {
      e.preventDefault();
      busy(button, status, async () => {
        state.me = await api("POST", "/api/login", { id: id.value, password: password.value });
        state.tab = "menu";
        state.offset = 0;
        render();
      });
    } },
      h("h1", {}, logo("big")),
      h("p", { class: "muted" }, "Staff: log in with your mobile number. Admin: log in with your user name."),
      h("div", { class: "field" }, h("label", { for: "login-id" }, "Mobile number or user name"), id),
      passwordRow,
      button,
      status
    )
  );
}

function weekNav(week) {
  const go = (offset) => { state.offset = offset; render(); };
  const label = state.offset === 0 ? "This week" : state.offset === 1 ? "Next week" : state.offset === -1 ? "Last week" : "Week of";
  return h("div", { class: "week-nav" },
    h("button", { "aria-label": "Previous week", onclick: () => go(state.offset - 1) }, "‹"),
    h("div", { class: "week-label" }, h("strong", {}, label), h("span", { class: "muted" }, ` ${dayDate(week.days[0].date)} – ${dayDate(week.days[6].date)}`)),
    h("button", { "aria-label": "Next week", onclick: () => go(state.offset + 1) }, "›"),
    state.offset !== 0 && h("button", { class: "link", onclick: () => go(0) }, "Today")
  );
}

function dayHead(day, week, extra) {
  return h("div", { class: "day-head" },
    h("h2", {}, dayName(day.date), h("span", { class: "muted" }, ` ${dayDate(day.date)}`)),
    day.date === week.today && h("span", { class: "badge" }, "Today"),
    extra
  );
}

/** A pack on one line: its name, veg or non-veg, and what is in it. */
const packLine = (pack) => [h("span", { class: "pack-name" }, pack.name), typeBadge(pack.type), h("span", { class: "pack-items" }, pack.items.join(", "))];

// ----- staff: choose each day -----

async function staffWeek(main) {
  const week = await api("GET", `/api/week?offset=${state.offset}`);
  const status = statusLine();

  const cards = week.days.map((day) => {
    const card = h("section", { class: "card day" + (day.date === week.today ? " today" : "") });
    const nameOf = (id) => day.items.find((p) => p.id === id).name;
    const paint = () => {
      const hasMeal = day.items.length > 0;
      let foot;
      if (!hasMeal) foot = h("p", { class: "muted" }, "No meal planned.");
      else if (day.locked) {
        foot = h("div", {},
          h("ul", { class: "items" }, day.items.map((pack) => h("li", { class: pack.id === day.choice ? "picked" : null }, packLine(pack)))),
          h("p", { class: "muted" }, typeof day.choice === "string" ? `Closed · You chose ${nameOf(day.choice)}.` : day.choice === false ? "Closed · You did not need a meal." : "Closed · You did not answer.")
        );
      } else {
        const choose = async (meal, button) => {
          button.disabled = true;
          try {
            await api("PUT", "/api/choice", { date: day.date, meal });
            day.choice = meal;
            status.show(`${dayName(day.date)}: ${meal === false ? "no meal needed" : nameOf(meal)}. Saved.`);
          } catch (err) {
            status.show(err.message, true);
          }
          paint();
        };
        const option = (meal, label) =>
          h("button", { class: "choice " + (meal === false ? "no" : "yes"), "aria-pressed": String(day.choice === meal), onclick: (e) => choose(meal, e.currentTarget) }, label);
        foot = h("div", { class: "choices", role: "group", "aria-label": `Your meal for ${dayName(day.date)}` },
          day.items.map((pack) => option(pack.id, packLine(pack))),
          option(false, "Not needed"),
          day.choice === null && h("p", { class: "muted" }, day.items.length > 1 ? "Please choose one." : "Please choose.")
        );
      }
      fill(card, dayHead(day, week), foot);
    };
    paint();
    return card;
  });

  fill(main, 
    weekNav(week),
    h("p", { class: "muted" }, `Choose one pack for each day, or "Not needed". You can change your answer until ${cutoffText()} on the day. To complain about an item, open Items.`),
    status,
    ...cards
  );
}

// ----- admin: who needs which pack on each date -----

async function menuTab(main) {
  const week = await api("GET", `/api/week?offset=${state.offset}`);
  const status = statusLine();
  const exportButton = h("button", { onclick: () => busy(exportButton, status, exportToday) }, "Export today as PDF");

  const cards = week.days.map((day) => {
    const names = (label, list) =>
      h("p", { class: "names" }, h("strong", {}, `${label} (${list.length}): `), list.length ? list.join(", ") : "nobody");
    const needCount = day.items.length ? day.picks.reduce((n, p) => n + p.names.length, 0) : 0;
    return h("section", { class: "card day" + (day.date === week.today ? " today" : "") },
      dayHead(day, week, day.locked && h("span", { class: "badge grey" }, "Closed")),
      day.items.length === 0
        ? h("p", { class: "muted" }, "No pack on this day.")
        : h("ul", { class: "items" }, day.items.map((pack) => h("li", {}, packLine(pack)))),
      day.items.length > 0 && h("details", {},
        h("summary", {},
          h("span", { class: "count yes" }, `${needCount} need a meal`),
          h("span", { class: "count no" }, `${day.skip.length} not needed`),
          h("span", { class: "count" }, `${day.pending.length} no answer`)
        ),
        day.picks.map((p) => names(p.meal, p.names)),
        names("Not needed", day.skip), names("No answer", day.pending),
        needCount + day.skip.length + day.pending.length === 0 && h("p", { class: "muted" }, "No users yet. Add them under Users.")
      )
    );
  });

  fill(main,
    state.me.defaultPassword && h("p", { class: "notice" }, "You are using the default password. Set your own under Settings."),
    h("p", { class: "muted" }, "Each day shows the packs served on that weekday; choose the days for each pack under Packs. Staff choose one pack each day, or \"Not needed\". The counts are for the week shown."),
    weekNav(week),
    h("div", { class: "actions" }, exportButton),
    status,
    ...cards
  );
}

// ----- admin: reports -----

const pad2 = (n) => String(n).padStart(2, "0");
const ymd = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const longDate = (date) => new Date(date + "T00:00").toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long", year: "numeric" });

/** What one person ordered: a pack, false (not needed) or null (no answer). */
const orderCell = (pack) =>
  pack === false ? "Not needed" : pack === null ? h("span", { class: "muted" }, "No answer") : [h("span", { class: "pack-name" }, pack.name), typeBadge(pack.type)];

const table = (heads, rows) =>
  h("div", { class: "scroll" }, h("table", {},
    h("thead", {}, h("tr", {}, heads.map((t) => h("th", { class: /^\d|^Orders|^Meals|^Veg|^Non|^Not|^No |^Quantity/.test(t) ? "num" : null }, t)))),
    h("tbody", {}, rows.map((cells) => h("tr", {}, cells.map((c) => h("td", { class: typeof c === "number" ? "num" : null }, typeof c === "number" ? String(c) : c)))))
  ));

/** First and last date of the chosen period. */
function reportRange(r) {
  const now = new Date();
  if (r.period === "week") {
    const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - ((now.getDay() + 6) % 7));
    return [ymd(monday), ymd(new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + 6))];
  }
  if (r.period === "month") return [ymd(new Date(now.getFullYear(), now.getMonth(), 1)), ymd(new Date(now.getFullYear(), now.getMonth() + 1, 0))];
  if (r.period === "custom") return [r.from, r.to];
  return [ymd(now), ymd(now)];
}

/** Adds up a report: totals, per pack and per user. */
function reportTotals(data) {
  const total = { meals: 0, veg: 0, nonveg: 0, skip: 0, pending: 0 };
  const users = new Map(data.users.map((u) => [u.id, { name: u.name, meals: 0, veg: 0, nonveg: 0, skip: 0, pending: 0, days: [] }]));
  const packs = new Map();
  const add = (id, date, pack) => {
    const key = pack === false ? "skip" : pack === null ? "pending" : "meals";
    const u = users.get(id);
    for (const t of [total, u]) {
      t[key]++;
      if (pack) t[pack.type]++;
    }
    u.days.push({ date, pack });
  };
  for (const day of data.days) {
    for (const pack of day.packs) {
      if (!packs.has(pack.id)) packs.set(pack.id, { ...pack, count: 0 });
      packs.get(pack.id).count += pack.users.length;
      for (const id of pack.users) add(id, day.date, pack);
    }
    for (const id of day.skip) add(id, day.date, false);
    for (const id of day.pending) add(id, day.date, null);
  }
  return { total, users, packs: [...packs.values()] };
}

async function reportsTab(main) {
  const r = (state.report ??= { period: "today", from: ymd(new Date()), to: ymd(new Date()), user: "" });
  const [from, to] = reportRange(r);
  const data = await api("GET", `/api/report?from=${from}&to=${to}`);
  const { total, users, packs } = reportTotals(data);
  const nameOf = (id) => users.get(id).name;
  const oneDay = from === to;
  const status = statusLine();

  const period = (id, label) =>
    h("button", { class: "chip", "aria-pressed": String(r.period === id), onclick: () => { r.period = id; if (id === "custom") [r.from, r.to] = [from, to]; render(); } }, label);
  const fromBox = h("input", { id: "report-from", type: "date", required: true, value: from });
  const toBox = h("input", { id: "report-to", type: "date", required: true, value: to });

  const person = h("select", { id: "report-user", onchange: () => { r.user = person.value; render(); } },
    h("option", { value: "" }, "All users"), data.users.map((u) => h("option", { value: u.id }, u.name)));
  person.value = users.has(r.user) ? r.user : "";
  const chosen = users.get(person.value);

  fill(main,
    h("div", { class: "no-print" },
      h("div", { class: "chips", role: "group", "aria-label": "Period" }, period("today", "Today"), period("week", "This week"), period("month", "This month"), period("custom", "Custom dates")),
      r.period === "custom" && h("form", { class: "row", onsubmit: (e) => { e.preventDefault(); r.from = fromBox.value; r.to = toBox.value; render(); } },
        h("div", { class: "field" }, h("label", { for: "report-from" }, "From"), fromBox),
        h("div", { class: "field" }, h("label", { for: "report-to" }, "To"), toBox),
        h("div", { class: "field end" }, h("button", { class: "primary", type: "submit" }, "Show"))
      )
    ),
    logo("big print-only"),
    h("div", { class: "report-head" },
      h("h1", {}, oneDay ? longDate(from) : `${dayDate(from)} – ${longDate(to).replace(/^[^,]+, /, "")}`),
      h("button", { class: "no-print", onclick: () => { main.querySelectorAll("details").forEach((d) => { d.open = true; }); window.print(); } }, "Export PDF")
    ),
    status,
    data.days.length === 0
      ? h("p", { class: "muted" }, data.users.length ? "No meal was served in this period." : "No users yet. Add them under Users.")
      : [
          h("p", {},
            h("span", { class: "count yes" }, `${total.meals} ${total.meals === 1 ? "meal" : "meals"}`),
            h("span", { class: "count" }, `${total.veg} veg`),
            h("span", { class: "count" }, `${total.nonveg} non-veg`),
            h("span", { class: "count no" }, `${total.skip} not needed`),
            h("span", { class: "count" }, `${total.pending} no answer`)
          ),
          oneDay && h("section", { class: "card" },
            h("h2", {}, "Who ordered what"),
            table(["Name", "Order"], [...users.values()].map((u) => [u.name, orderCell(u.days[0].pack)]))
          ),
          h("section", { class: "card" },
            h("h2", {}, "Pack wise"),
            table(["Pack", "Items", "Orders"], packs.map((p) => [[h("span", { class: "pack-name" }, p.name), typeBadge(p.type)], p.items.join(", "), p.count]))
          ),
          !oneDay && h("section", { class: "card" },
            h("h2", {}, "User wise"),
            h("div", { class: "field no-print" }, h("label", { for: "report-user" }, "Show"), person),
            table(["Name", "Meals", "Veg", "Non-veg", "Not needed", "No answer"],
              [...users.values()].filter((u) => !chosen || u === chosen).map((u) => [u.name, u.meals, u.veg, u.nonveg, u.skip, u.pending])),
            chosen && table(["Date", "Order"], chosen.days.map((d) => [`${dayName(d.date)} ${dayDate(d.date)}`, orderCell(d.pack)]))
          ),
          !oneDay && h("section", { class: "card" },
            h("h2", {}, "Day by day"),
            data.days.map((day) => h("details", {},
              h("summary", {},
                h("strong", {}, `${dayName(day.date)} ${dayDate(day.date)} `),
                h("span", { class: "count yes" }, `${day.packs.reduce((n, p) => n + p.users.length, 0)} meals`),
                h("span", { class: "count no" }, `${day.skip.length} not needed`),
                h("span", { class: "count" }, `${day.pending.length} no answer`)
              ),
              [...day.packs.map((p) => [p.name, p.users]), ["Not needed", day.skip], ["No answer", day.pending]].map(([label, ids]) =>
                h("p", { class: "names" }, h("strong", {}, `${label} (${ids.length}): `), ids.length ? ids.map(nameOf).join(", ") : "nobody"))
            ))
          )
        ]
  );
}

/** Today's orders as a sheet for the kitchen: per pack with its items, and how much of each item to make. */
async function exportToday() {
  const today = ymd(new Date());
  const data = await api("GET", `/api/report?from=${today}&to=${today}`);
  const day = data.days[0];
  if (!day) throw new Error("No meal is planned for today, so there is nothing to export.");
  const nameOf = new Map(data.users.map((u) => [u.id, u.name]));
  const names = (ids) => (ids.length ? ids.map((id) => nameOf.get(id)).join(", ") : "nobody");
  const meals = day.packs.reduce((n, p) => n + p.users.length, 0);
  const quantity = new Map();
  for (const p of day.packs) for (const item of p.items) quantity.set(item, (quantity.get(item) ?? 0) + p.users.length);

  document.querySelector(".sheet")?.remove();
  const sheet = h("div", { class: "sheet" },
    logo("big"),
    h("h1", {}, `${state.me.company}: meals for ${longDate(today)}`),
    h("p", {}, `${meals} ${meals === 1 ? "meal" : "meals"} ordered · ${day.skip.length} not needed · ${day.pending.length} no answer`),
    h("h2", {}, "Orders by pack"),
    table(["Pack", "Type", "Items", "Orders", "Ordered by"], day.packs.map((p) => [p.name, p.type === "nonveg" ? "Non-veg" : "Veg", p.items.join(", "), p.users.length, names(p.users)])),
    h("h2", {}, "Items to prepare"),
    table(["Item", "Quantity"], [...quantity].map(([item, n]) => [item, n])),
    h("p", {}, h("strong", {}, `Not needed (${day.skip.length}): `), names(day.skip)),
    h("p", {}, h("strong", {}, `No answer (${day.pending.length}): `), names(day.pending))
  );
  document.body.append(sheet);
  document.body.classList.add("print-sheet");
  window.addEventListener("afterprint", () => { sheet.remove(); document.body.classList.remove("print-sheet"); }, { once: true });
  window.print();
}

// ----- items: veg and non-veg lists. The admin edits them; staff raise complaints -----

async function itemsTab(main) {
  let cat = await api("GET", "/api/catalog");
  const admin = state.me.role === "admin";
  const status = statusLine();
  const lists = h("div", {});
  let complainingAbout = null; // id of the item whose complaint box is open

  const adminRow = (item) => {
    const type = h("select", { "aria-label": `${item.name} is`, onchange: () => busy(type, status, async () => {
      cat = await api("PUT", "/api/items", { id: item.id, type: type.value });
      paint();
      status.show(`${item.name} is now ${type.value === "nonveg" ? "non-veg" : "veg"}.`);
    }) }, h("option", { value: "veg" }, "Veg"), h("option", { value: "nonveg" }, "Non-veg"));
    type.value = item.type;
    return h("li", {},
      h("span", { class: "grow" }, item.name),
      type,
      h("button", { class: "link danger", "aria-label": `Remove ${item.name}`, onclick: async (e) => {
        const used = cat.packs.filter((p) => p.itemIds.includes(item.id)).map((p) => p.name);
        if (!confirm(`Remove ${item.name}?` + (used.length ? ` It is also taken out of: ${used.join(", ")}.` : ""))) return;
        await busy(e.currentTarget, status, async () => {
          cat = await api("DELETE", `/api/items?id=${encodeURIComponent(item.id)}`);
          paint();
          status.show(`${item.name} removed.`);
        });
      } }, "Remove")
    );
  };

  const staffRow = (item) => {
    if (complainingAbout !== item.id) {
      return h("li", {},
        h("span", { class: "grow" }, item.name),
        h("button", { "aria-label": `Raise a complaint about ${item.name}`, onclick: () => { complainingAbout = item.id; paint(); lists.querySelector("textarea").focus(); } }, "Raise complaint")
      );
    }
    const text = h("textarea", { id: "complaint-text", rows: 3, maxlength: 500, required: true, placeholder: "What was wrong?" });
    const send = h("button", { class: "primary", type: "submit" }, "Send complaint");
    return h("li", { class: "stack" },
      h("form", { onsubmit: (e) => {
        e.preventDefault();
        busy(send, status, async () => {
          cat = await api("POST", "/api/complaints", { itemId: item.id, text: text.value });
          complainingAbout = null;
          paint();
          status.show(`Your complaint about ${item.name} was sent.`);
        });
      } },
        h("label", { for: "complaint-text" }, `Complaint about ${item.name}`),
        text,
        h("div", { class: "actions" }, send, h("button", { type: "button", onclick: () => { complainingAbout = null; paint(); } }, "Cancel"))
      )
    );
  };

  const paint = () => fill(lists,
    ["veg", "nonveg"].map((type) => {
      const items = cat.items.filter((i) => i.type === type);
      return h("section", { class: "card" },
        h("h2", {}, typeBadge(type), ` ${items.length} ${items.length === 1 ? "item" : "items"}`),
        items.length ? h("ul", { class: "rows" }, items.map(admin ? adminRow : staffRow)) : h("p", { class: "muted" }, "None yet.")
      );
    }),
    !admin && h("section", { class: "card" },
      h("h2", {}, `My complaints (${cat.complaints.length})`),
      cat.complaints.length ? h("ul", { class: "rows" }, cat.complaints.map((c) => complaintRow(c))) : h("p", { class: "muted" }, "You have not raised any.")
    )
  );
  paint();

  const name = h("input", { id: "item-name", required: true, maxlength: 80, autocomplete: "off" });
  const newType = h("select", { id: "item-type" }, h("option", { value: "veg" }, "Veg"), h("option", { value: "nonveg" }, "Non-veg"));
  const addButton = h("button", { class: "primary", type: "submit" }, "Add item");

  fill(main,
    admin
      ? h("form", { class: "card", onsubmit: (e) => {
          e.preventDefault();
          busy(addButton, status, async () => {
            cat = await api("POST", "/api/items", { name: name.value, type: newType.value });
            status.show(`${name.value.trim()} added.`);
            name.value = "";
            paint();
            name.focus();
          });
        } },
          h("h2", {}, "Add an item"),
          h("div", { class: "row" },
            h("div", { class: "field" }, h("label", { for: "item-name" }, "Item name"), name),
            h("div", { class: "field" }, h("label", { for: "item-type" }, "Type"), newType)
          ),
          addButton
        )
      : h("p", { class: "muted" }, "Everything on the menu. If something was wrong with an item, raise a complaint on it."),
    status,
    lists
  );
}

/** One complaint in a list. `actions` are the admin's buttons. */
function complaintRow(c, actions) {
  return h("li", { class: "stack" },
    h("div", { class: "complaint-head" },
      h("strong", {}, c.itemName),
      h("span", { class: "badge" + (c.resolved ? " grey" : " open") }, c.resolved ? "Resolved" : "Open"),
      h("span", { class: "muted" }, actions ? `${c.userName} · ${when(c.at)}` : when(c.at))
    ),
    h("p", { class: "complaint-text" }, c.text),
    actions
  );
}

// ----- admin: packs (groups of items) and the days each is served -----

async function packsTab(main) {
  let cat = await api("GET", "/api/catalog");
  const status = statusLine();
  const list = h("div", {});
  let editing = null; // id of the pack being edited, or "new"

  const packForm = (pack) => {
    const name = h("input", { id: "pack-name", required: true, maxlength: 80, autocomplete: "off", value: pack?.name ?? "" });
    const itemIds = new Set(pack?.itemIds ?? []);
    const days = new Set(pack?.days ?? []);
    const kind = h("p", { class: "muted", role: "status" });
    const showKind = () => fill(kind, "This pack is ", typeBadge(cat.items.some((i) => itemIds.has(i.id) && i.type === "nonveg") ? "nonveg" : "veg"));
    showKind();
    const itemChips = (type) => {
      const items = cat.items.filter((i) => i.type === type);
      return items.length > 0 && h("div", { class: "chips", role: "group", "aria-label": type === "nonveg" ? "Non-veg items" : "Veg items" },
        typeBadge(type),
        items.map((i) => chip(i.name, itemIds.has(i.id), (on) => {
          if (on) itemIds.add(i.id); else itemIds.delete(i.id);
          showKind();
        }))
      );
    };
    const saveButton = h("button", { class: "primary", type: "submit" }, pack ? "Save pack" : "Add pack");
    return h("form", { class: "card", onsubmit: (e) => {
      e.preventDefault();
      busy(saveButton, status, async () => {
        const body = { id: pack?.id, name: name.value, itemIds: [...itemIds], days: [...days] };
        cat = await api(pack ? "PUT" : "POST", "/api/packs", body);
        editing = null;
        paint();
        status.show(`${name.value.trim()} saved.`);
      });
    } },
      h("h2", {}, pack ? `Change ${pack.name}` : "New pack"),
      h("div", { class: "field" }, h("label", { for: "pack-name" }, "Pack name"), name),
      h("p", { class: "label" }, "Items in this pack"),
      itemChips("veg"), itemChips("nonveg"),
      kind,
      h("p", { class: "label" }, "Days served"),
      dayChips(days),
      h("div", { class: "actions" }, saveButton, h("button", { type: "button", onclick: () => { editing = null; paint(); } }, "Cancel"))
    );
  };

  const packCard = (pack) => {
    const days = new Set(pack.days);
    return h("section", { class: "card" },
      h("div", { class: "day-head" }, h("h2", {}, pack.name), typeBadge(pack.type)),
      h("p", {}, pack.items.length ? pack.items.join(", ") : h("span", { class: "muted" }, "No items left in this pack.")),
      dayChips(days, async () => {
        try {
          cat = await api("PUT", "/api/packs", { id: pack.id, name: pack.name, itemIds: pack.itemIds, days: [...days] });
          status.show(`${pack.name}: ${days.size ? [...days].sort().map((d) => DAYS[d]).join(", ") : "not served on any day"}. Saved.`);
        } catch (err) {
          status.show(err.message, true);
          paint();
        }
      }),
      h("div", { class: "actions" },
        h("button", { "aria-label": `Change ${pack.name}`, onclick: () => { editing = pack.id; paint(); } }, "Change"),
        h("button", { class: "link danger", "aria-label": `Remove ${pack.name}`, onclick: async (e) => {
          if (!confirm(`Remove the pack ${pack.name}? Staff who chose it will need to choose again.`)) return;
          await busy(e.currentTarget, status, async () => {
            cat = await api("DELETE", `/api/packs?id=${encodeURIComponent(pack.id)}`);
            paint();
            status.show(`${pack.name} removed.`);
          });
        } }, "Remove")
      )
    );
  };

  const paint = () => fill(list,
    editing === "new"
      ? packForm(null)
      : h("div", { class: "actions" }, h("button", { class: "primary", disabled: cat.items.length === 0, onclick: () => { editing = "new"; paint(); list.querySelector("input").focus(); } }, "New pack")),
    status,
    cat.items.length === 0 && h("p", { class: "muted" }, "Add items under Items first; a pack is a group of items."),
    cat.items.length > 0 && cat.packs.length === 0 && editing !== "new" && h("p", { class: "muted" }, "No packs yet."),
    cat.packs.map((p) => (editing === p.id ? packForm(p) : packCard(p)))
  );
  paint();

  fill(main,
    h("p", { class: "muted" }, "A pack is a group of items served together. A pack with even one non-veg item is a non-veg pack. Choose the days each pack is served; day changes save straight away."),
    list
  );
}

// ----- admin: complaints staff raised about items -----

async function complaintsTab(main) {
  let cat = await api("GET", "/api/catalog");
  const status = statusLine();
  const list = h("div", {});

  const paint = () => {
    const open = cat.complaints.filter((c) => !c.resolved).length;
    fill(list, h("section", { class: "card" },
      h("h2", {}, `Complaints (${open} open, ${cat.complaints.length - open} resolved)`),
      cat.complaints.length === 0
        ? h("p", { class: "muted" }, "No complaints. Staff raise them on an item under Items.")
        : h("ul", { class: "rows" }, cat.complaints.map((c) => complaintRow(c,
            h("div", { class: "actions" }, h("button", { "aria-label": `${c.resolved ? "Reopen" : "Mark resolved"}: ${c.itemName}, ${c.userName}`, onclick: (e) => busy(e.currentTarget, status, async () => {
              cat = await api("PUT", "/api/complaints", { id: c.id, resolved: !c.resolved });
              paint();
              status.show(c.resolved ? "Complaint reopened." : "Complaint marked resolved.");
            }) }, c.resolved ? "Reopen" : "Mark resolved"))
          )))
    ));
  };
  paint();
  fill(main, status, list);
}

// ----- admin: user list -----

async function usersTab(main) {
  let { users } = await api("GET", "/api/users");
  const status = statusLine();
  const list = h("div", {});
  const name = h("input", { id: "user-name", required: true, maxlength: 60, autocomplete: "off" });
  const mobile = h("input", { id: "user-mobile", required: true, type: "tel", inputmode: "tel", autocomplete: "off" });
  const addButton = h("button", { class: "primary", type: "submit" }, "Add user");

  const paint = () => {
    fill(list, 
      h("h2", {}, `Users (${users.length})`),
      users.length === 0
        ? h("p", { class: "muted" }, "No users yet. Add each person's name and mobile number; they log in with that number.")
        : h("table", {},
            h("thead", {}, h("tr", {}, h("th", {}, "Name"), h("th", {}, "Mobile number"), h("th", {}, h("span", { class: "sr-only" }, "Remove")))),
            h("tbody", {}, users.map((u) => h("tr", {},
              h("td", {}, u.name),
              h("td", {}, u.mobile),
              h("td", { class: "right" }, h("button", { class: "link danger", "aria-label": `Remove ${u.name}`, onclick: async (e) => {
                if (!confirm(`Remove ${u.name}? They will no longer be able to log in, and their meal choices are deleted.`)) return;
                await busy(e.currentTarget, status, async () => {
                  ({ users } = await api("DELETE", `/api/users?id=${encodeURIComponent(u.id)}`));
                  paint();
                  status.show(`${u.name} removed.`);
                });
              } }, "Remove"))
            )))
          )
    );
  };
  paint();

  fill(main, 
    h("form", { class: "card", onsubmit: (e) => {
      e.preventDefault();
      busy(addButton, status, async () => {
        ({ users } = await api("POST", "/api/users", { name: name.value, mobile: mobile.value }));
        status.show(`${name.value.trim()} added.`);
        name.value = mobile.value = "";
        paint();
        name.focus();
      });
    } },
      h("h2", {}, "Add a user"),
      h("div", { class: "row" },
        h("div", { class: "field" }, h("label", { for: "user-name" }, "Name"), name),
        h("div", { class: "field" }, h("label", { for: "user-mobile" }, "Mobile number"), mobile)
      ),
      addButton,
      status
    ),
    h("section", { class: "card" }, list)
  );
}

// ----- admin: settings -----

async function settingsTab(main) {
  const s = await api("GET", "/api/settings");
  const status = statusLine();
  const company = h("input", { id: "set-company", required: true, maxlength: 60, value: s.company });
  const cutoff = h("input", { id: "set-cutoff", type: "time", required: true, value: s.cutoff });
  const adminUser = h("input", { id: "set-user", required: true, maxlength: 30, autocomplete: "username", value: s.adminUser });
  const password = h("input", { id: "set-password", type: "password", autocomplete: "new-password", minlength: 6 });
  const again = h("input", { id: "set-again", type: "password", autocomplete: "new-password" });
  const button = h("button", { class: "primary", type: "submit" }, "Save settings");

  fill(main, 
    h("form", { class: "card", onsubmit: (e) => {
      e.preventDefault();
      busy(button, status, async () => {
        if (password.value !== again.value) throw new Error("The two passwords do not match.");
        state.me = await api("PUT", "/api/settings", { company: company.value, cutoff: cutoff.value, adminUser: adminUser.value, password: password.value });
        password.value = again.value = "";
        app.querySelector("header").replaceWith(header());
        document.title = `${state.me.company} · Meals`;
        status.show("Settings saved.");
      });
    } },
      h("h2", {}, "Company"),
      h("div", { class: "field" }, h("label", { for: "set-company" }, "Company name"), company),
      h("div", { class: "field" },
        h("label", { for: "set-cutoff" }, "Choices close at"),
        cutoff,
        h("p", { class: "hint" }, "Staff can change their answer for a day until this time on that day.")
      ),
      h("h2", {}, "Admin login"),
      h("div", { class: "field" }, h("label", { for: "set-user" }, "Admin user name"), adminUser),
      h("div", { class: "row" },
        h("div", { class: "field" }, h("label", { for: "set-password" }, "New password"), password, h("p", { class: "hint" }, "Leave empty to keep the current one.")),
        h("div", { class: "field" }, h("label", { for: "set-again" }, "New password again"), again)
      ),
      button,
      status
    )
  );
}

// ---------- start ----------

api("GET", "/api/me").then(
  (me) => { state.me = me; render(); },
  (err) => app.replaceChildren(h("p", { class: "status bad" }, err.message))
);
