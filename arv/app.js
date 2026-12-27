"use strict";

// Alle tekster fra databasen sættes med textContent (via h), aldrig som HTML.

const cfg = window.ARV_CONFIG || {};
const root = document.getElementById("app");

const state = {
  session: null,
  me: null,
  phase: "voting",
  items: [],
  votes: [],
  results: [],
  people: [],
  thumbs: new Map(),
  full: new Map(),
  progress: [],
  activity: [],
  log: [],
  limit: 60,
  queue: null,
  cursor: null,
  uploadReport: null,
  loadedAt: 0,
  suggestions: [],
  adminTab: "overblik",
  sugFilter: "pending",
  sugQueue: null,
  sugCursor: null,
  search: "",
  category: null,
};

// Skal svare til tjekket på items.category i databasen.
const CATEGORIES = [
  "Møbler", "Lamper", "Billeder og kunst", "Porcelæn og glas", "Køkken", "Bøger",
  "Tekstiler", "Smykker og ure", "Pynt og samleting", "Værktøj og have", "Elektronik", "Andet",
];

let db = null;

// ---------------------------------------------------------------- hjælpere

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "class") el.className = value;
    else if (key === "text") el.textContent = value;
    else if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
    else if (value === true) el.setAttribute(key, "");
    else if (value !== false && value != null) el.setAttribute(key, value);
  }
  el.append(...children.flat().filter((c) => c != null && c !== false));
  return el;
}

function joinDa(names) {
  if (names.length < 2) return names.join("");
  return `${names.slice(0, -1).join(", ")} og ${names[names.length - 1]}`;
}

const nameOf = (id) => state.people.find((p) => p.id === id)?.display_name ?? "Ukendt";
const pad3 = (n) => String(n).padStart(3, "0");
const noLabel = (item) => (item.item_no != null ? `Nr. ${pad3(item.item_no)}` : "");

// Sorterer efter nummer (ting uden nummer sidst), derefter oprettelsestid.
function byNumber(a, b) {
  if ((a.item_no == null) !== (b.item_no == null)) return a.item_no == null ? 1 : -1;
  if (a.item_no !== b.item_no && a.item_no != null) return a.item_no - b.item_no;
  return String(a.created_at).localeCompare(String(b.created_at)) || String(a.id).localeCompare(String(b.id));
}

// "001 Lager kasse 01.jpeg" -> { itemNo: 1, place: "Lager kasse 01" }
function parseName(fileName) {
  const m = /^(\d+)\s+(.+?)\s*\.(jpe?g|png|heic)$/i.exec(fileName);
  const stem = fileName.replace(/\.[^.]+$/, "");
  if (!m) return { itemNo: null, place: "", title: stem };
  const itemNo = parseInt(m[1], 10);
  if (!Number.isSafeInteger(itemNo) || itemNo > 2147483647) return { itemNo: null, place: "", title: stem };
  return { itemNo, place: m[2].trim(), title: `Nr. ${pad3(itemNo)}` };
}

const myVote = (itemId) => state.votes.find((v) => v.item_id === itemId && v.user_id === state.me.id);

async function must(promise) {
  const { data, error } = await promise;
  if (error) throw error;
  return data;
}

function explain(err) {
  const msg = err?.message || String(err);
  if (/invalid login/i.test(msg)) return "Forkert brugernavn eller kodeord.";
  if (/should be different/i.test(msg)) return "Det nye kodeord skal være et andet end det gamle.";
  if (/weak|password should/i.test(msg)) return "Kodeordet er for svagt. Prøv et længere.";
  if (/rate limit|too many/i.test(msg)) return "Der er prøvet for mange gange. Vent lidt, og prøv igen.";
  if (/jwt|session|refresh token/i.test(msg)) return "Du er blevet logget ud. Genindlæs siden, og log ind igen.";
  if (/failed to fetch|load failed|network/i.test(msg)) return "Kunne ikke få forbindelse. Prøv igen om lidt.";
  return msg;
}

function fail(err) {
  console.error(err);
  alert(explain(err));
}

// ---------------------------------------------------------------- data

// Supabase svarer højst 1.000 rækker pr. kald, så store tabeller hentes i sider.
async function fetchAll(table, orders) {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    let q = db.from(table).select("*");
    for (const [col, opts] of orders) q = q.order(col, opts);
    const page = await must(q.range(from, from + 999));
    rows.push(...page);
    if (page.length < 1000) return rows;
  }
}

// Et døgn, så en side, der står åben hele dagen, ikke ender med knækkede billeder.
async function signThumbs(paths) {
  const map = new Map();
  for (let i = 0; i < paths.length; i += 200) {
    const signed = await must(db.storage.from("items").createSignedUrls(paths.slice(i, i + 200), 86400));
    for (const s of signed) if (s.signedUrl) map.set(s.path, s.signedUrl);
  }
  return map;
}

// Det store billede signeres først, når lysboksen åbnes, og huskes i en time.
async function fullUrl(item) {
  const hit = state.full.get(item.image_path);
  if (hit && Date.now() - hit.at < 50 * 60 * 1000) return hit.url;
  const { data, error } = await db.storage.from("items").createSignedUrl(item.image_path, 3600);
  if (error || !data?.signedUrl) throw error || new Error("Intet link");
  state.full.set(item.image_path, { url: data.signedUrl, at: Date.now() });
  return data.signedUrl;
}

async function load() {
  const [people, items, votes, results, portal, progress] = await Promise.all([
    must(db.from("profiles").select("*")),
    fetchAll("items", [["item_no", { ascending: true, nullsFirst: false }], ["created_at", {}], ["id", {}]]),
    fetchAll("votes", [["item_id", {}], ["user_id", {}]]),
    fetchAll("results", [["item_id", {}]]),
    must(db.from("portal_state").select("*").single()),
    must(db.rpc("voting_progress")),
  ]);
  state.people = people;
  state.items = items.sort(byNumber);
  state.votes = votes;
  state.results = results;
  state.phase = portal.phase;
  state.progress = progress;
  state.me = people.find((p) => p.id === state.session.user.id) ?? null;
  // Loggen kan alle se. Mangler tabellen, er den tom.
  state.log = await fetchAll("admin_log", [["id", { ascending: false }]]).catch((err) => { console.warn(err); return []; });
  // Aktivitet er kun for admin. Kan den ikke hentes, vises fremdriften uden.
  state.activity = state.me?.is_admin
    ? await must(db.rpc("admin_activity")).catch((err) => { console.warn(err); return []; })
    : [];
  // AI-forslag kan kun admin se. Mangler tabellen (skemaet ikke opdateret), er listen tom.
  state.suggestions = state.me?.is_admin
    ? await fetchAll("suggestions", [["item_id", {}]]).catch((err) => { console.warn(err); return []; })
    : [];

  state.thumbs = await signThumbs(items.map((i) => i.thumb_path));
  state.full = new Map();
  if (state.category && !items.some((i) => i.category === state.category)) state.category = null;
  state.loadedAt = Date.now();
}

async function refresh() {
  try {
    await load();
    render();
  } catch (err) {
    showError(err);
  }
}

function showError(err) {
  console.error(err);
  root.replaceChildren(
    h("main", {},
      h("p", { class: "loading error", text: explain(err) }),
      h("p", { class: "loading" }, h("button", { text: "Prøv igen", onclick: refresh }))));
}

// ---------------------------------------------------------------- login

// Arvingerne har brugernavne; kontoen i Supabase har en adresse, der ikke modtager post.
// "Anna Marie" -> "anna.marie@arv.kristoffer.dk". Med @ i bruges teksten som e-mail (admin).
const USER_DOMAIN = "arv.kristoffer.dk";
const FORGOT_TO = "app@kristoffer.dk";

function loginEmail(input) {
  const raw = input.trim();
  if (raw.includes("@")) return raw;
  const slug = raw.toLowerCase()
    .replace(/æ/g, "ae").replace(/ø/g, "oe").replace(/å/g, "aa")
    .replace(/[^a-z0-9]+/g, ".").replace(/^\.+|\.+$/g, "");
  return `${slug}@${USER_DOMAIN}`;
}

function renderLogin(message) {
  const email = h("input", { type: "text", name: "username", autocomplete: "username", autocapitalize: "none", spellcheck: "false", required: true });
  const password = h("input", { type: "password", name: "password", autocomplete: "current-password", required: true });
  const error = h("p", { class: "error small", hidden: !message, role: "alert", text: message || "" });
  const submit = h("button", { class: "primary", type: "submit", text: "Log ind" });

  const form = h("form", {
    class: "login",
    onsubmit: async (event) => {
      event.preventDefault();
      submit.disabled = true;
      error.hidden = true;
      const { error: err } = await db.auth.signInWithPassword({
        email: loginEmail(email.value),
        password: password.value,
      });
      if (err) {
        error.textContent = explain(err);
        error.hidden = false;
        submit.disabled = false;
      }
    },
  },
    h("h1", { text: "Arveportal" }),
    h("p", { class: "muted", text: "Log ind med den konto, du har fået." }),
    h("label", {}, "Brugernavn", email),
    h("label", {}, "Kodeord", password),
    error,
    submit,
    h("p", { class: "small muted forgot" },
      "Glemt kodeordet? ",
      h("a", {
        href: `mailto:${FORGOT_TO}?subject=${encodeURIComponent("Glemt kodeord til Arveportalen")}`,
        onclick: (event) => {
          const who = email.value.trim();
          if (who) event.currentTarget.href = `mailto:${FORGOT_TO}?subject=${encodeURIComponent(`Glemt kodeord til Arveportalen (${who})`)}`;
        },
        text: `Skriv til ${FORGOT_TO}`,
      }),
      "."));

  root.replaceChildren(h("div", { class: "login-wrap" }, form));
  email.focus();
}

// ---------------------------------------------------------------- fælles dele

// ---------------------------------------------------------------- adresser og navigation

// Siderne har adresser (#/kasse/...), så browserens tilbage-knap virker.
function route() {
  const parts = location.hash.replace(/^#\/?/, "").split("/").map((p) => {
    try { return decodeURIComponent(p); } catch { return ""; }
  });
  return { page: parts[0] || "hjem", arg: parts[1] || null, sub: parts[2] || null };
}
const pathTo = (...parts) => `#/${parts.map(encodeURIComponent).join("/")}`;

// Frem = øverst på den nye side. Tilbage = samme sted, som man forlod.
const scrolls = new Map();
let currentHash = location.hash;
let forward = false;
function go(...parts) {
  const target = pathTo(...parts);
  if (location.hash === target) { render(); window.scrollTo(0, 0); return; }
  forward = true;
  location.hash = target;
}
if ("scrollRestoration" in history) history.scrollRestoration = "manual";
document.addEventListener("click", (e) => { if (e.target.closest?.('a[href^="#/"]')) forward = true; });
window.addEventListener("hashchange", () => {
  scrolls.set(currentHash, window.scrollY);
  const y = forward ? 0 : scrolls.get(location.hash) ?? 0;
  forward = false;
  currentHash = location.hash;
  if (!state.session || !state.loadedAt) return;
  state.queue = null;
  state.limit = PAGE;
  hideToast();
  for (const d of document.querySelectorAll("dialog")) d.remove();
  render();
  window.scrollTo(0, y);
});

const ICONS = {
  hjem: "M3 7.5 12 3l9 4.5v9L12 21l-9-4.5v-9ZM3 7.5l9 4.5 9-4.5M12 12v9",
  oensker: "M12 20s-7.5-4.6-7.5-10.2A4.3 4.3 0 0 1 12 7.2a4.3 4.3 0 0 1 7.5 2.6C19.5 15.4 12 20 12 20Z",
  soeg: "M11 4a7 7 0 1 1 0 14 7 7 0 0 1 0-14Zm5 12 4.5 4.5",
};
function icon(name) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", ICONS[name]);
  svg.append(path);
  return svg;
}

function header() {
  const page = route().page;
  const tabs = {
    voting: [["hjem", "Kasser"], ["oensker", "Mine ønsker"], ["soeg", "Søg"]],
    closed: [["hjem", "Alle ting"], ["oensker", "Mine ønsker"]],
    drawn: [["hjem", "Alle ting"], ["oensker", "Det har jeg fået"]],
  }[state.phase];
  const here = page === "kasse" || page === "naeste" ? "hjem" : page;
  const nav = h("nav", { class: "tabs", "aria-label": "Sider" }, tabs.map(([p, label]) =>
    h("a", { href: p === "hjem" ? "#/" : pathTo(p), "aria-current": p === here ? "page" : null },
      icon(p), h("span", { text: label }))));
  const menu = h("details", { class: "menu" },
    h("summary", { "aria-label": `Konto: ${state.me.display_name}` },
      h("span", { class: "avatar", text: state.me.display_name.slice(0, 1) }),
      h("span", { class: "who", text: state.me.display_name })),
    h("div", { class: "menu-pop" },
      h("p", { class: "small muted", text: `Logget ind som ${state.me.display_name}` }),
      h("button", { type: "button", text: "Se loggen", onclick: () => { menu.open = false; go("log"); } }),
      h("button", { type: "button", text: "Skift kodeord", onclick: () => { menu.open = false; openPasswordDialog(); } }),
      h("button", { type: "button", text: "Log ud", onclick: () => db.auth.signOut() })));
  return h("header", { class: "top" },
    h("div", { class: "top-inner" },
      h("a", { class: "brand", href: "#/", text: "Arveportal" }),
      nav,
      state.me.is_admin
        ? h("a", { class: "admin-link", href: pathTo("admin"), "aria-current": page === "admin" ? "page" : null, text: "Administration" })
        : null,
      menu));
}

// Kontomenuen lukkes ved klik udenfor.
document.addEventListener("click", (e) => {
  for (const m of document.querySelectorAll("details.menu[open]")) if (!m.contains(e.target)) m.open = false;
});

// Besked nederst med en fortryd-knap. Bliver stående, til man går videre.
let toastEl = null;
function hideToast() { toastEl?.remove(); toastEl = null; }
function toast(text, action, onAction) {
  hideToast();
  toastEl = h("div", { class: "toast", role: "status" },
    h("span", { text }),
    h("button", { type: "button", text: action, onclick: () => { hideToast(); onAction(); } }));
  document.body.append(toastEl);
}

function photo(item) {
  return h("button", {
    class: "photo",
    type: "button",
    "aria-label": `Vis ${itemName(item)} større`,
    onclick: () => openLightbox(item),
  }, h("img", { src: state.thumbs.get(item.thumb_path), alt: itemName(item), loading: "lazy" }));
}

// Nummer og sted i klar tekst, uden at gentage nummeret, hvis titlen allerede er det.
function itemName(item) {
  return [noLabel(item) && !item.title.startsWith("Nr. ") ? noLabel(item) : "", item.title, item.place]
    .filter(Boolean).join(" · ");
}

function openLightbox(item) {
  const img = h("img", { src: state.thumbs.get(item.thumb_path), alt: itemName(item), class: "loading" });
  const note = h("span", { class: "lightbox-title small", text: "Henter billedet …" });
  const dialog = h("dialog", {
    onclose: () => dialog.remove(),
    onclick: (e) => { if (e.target === dialog || e.target.tagName === "IMG") dialog.close(); },
  },
    h("div", { class: "lightbox-inner" },
      img,
      h("span", { class: "lightbox-title", text: itemName(item) }),
      note,
      h("button", { text: "Luk", onclick: () => dialog.close() })));
  document.body.append(dialog);
  dialog.showModal();
  fullUrl(item).then((url) => {
    img.addEventListener("load", () => { img.classList.remove("loading"); note.hidden = true; }, { once: true });
    img.src = url;
  }).catch((err) => {
    console.error(err);
    note.textContent = "Det store billede kunne ikke hentes.";
  });
}

function openPasswordDialog() {
  const pw1 = h("input", { type: "password", autocomplete: "new-password", minlength: "8", required: true });
  const pw2 = h("input", { type: "password", autocomplete: "new-password", minlength: "8", required: true });
  const error = h("p", { class: "error small", hidden: true, role: "alert" });
  const dialog = h("dialog", { class: "pw-dialog", onclose: () => dialog.remove() },
    h("form", {
      onsubmit: async (event) => {
        event.preventDefault();
        error.hidden = true;
        if (pw1.value !== pw2.value) {
          error.textContent = "De to kodeord er ikke ens.";
          error.hidden = false;
          return;
        }
        const { error: err } = await db.auth.updateUser({ password: pw1.value });
        if (err) {
          error.textContent = explain(err);
          error.hidden = false;
          return;
        }
        dialog.close();
        alert("Dit kodeord er skiftet.");
      },
    },
      h("h2", { text: "Skift kodeord" }),
      h("label", {}, "Nyt kodeord (mindst 8 tegn)", pw1),
      h("label", {}, "Gentag kodeord", pw2),
      error,
      h("div", { class: "pw-actions" },
        h("button", { type: "button", text: "Annullér", onclick: () => dialog.close() }),
        h("button", { class: "primary", type: "submit", text: "Gem" }))));
  document.body.append(dialog);
  dialog.showModal();
}

function segments(options, current, onChange) {
  return h("div", { class: "segments", role: "group", "aria-label": "Filtrér" },
    options.map(([value, label]) => {
      // "Mangler (737)" -> tallet i sin egen span, så det kan stå på en linje for sig på smalle skærme.
      const m = /^(.*\S)\s+(\(\d+\))$/.exec(label);
      return h("button", {
        type: "button",
        "aria-pressed": String(value === current),
        onclick: () => onChange(value),
      }, m ? [m[1], " ", h("span", { class: "n", text: m[2] })] : label);
    }));
}


// ---------------------------------------------------------------- afstemning

const PAGE = 60;
const lower = (t) => String(t ?? "").toLocaleLowerCase("da");
const placeOf = (item) => item.place || "Uden sted";
const placeSort = (a, b) => a.localeCompare(b, "da", { numeric: true });
// "Lager kasse 09" -> "Kasse 09", "Lager Malerier og billeder" -> "Malerier og billeder"
const placeLabel = (place) => {
  const t = place.replace(/^lager\s+/i, "").trim() || place;
  return t.charAt(0).toLocaleUpperCase("da") + t.slice(1);
};
const things = (n) => `${n} ting`;

const undecided = (list = state.items) => {
  const mine = new Set(state.votes.filter((v) => v.user_id === state.me.id).map((v) => v.item_id));
  return list.filter((i) => !mine.has(i.id));
};
const wishes = () => {
  const yes = new Set(state.votes.filter((v) => v.user_id === state.me.id && v.interested).map((v) => v.item_id));
  return state.items.filter((i) => yes.has(i.id));
};
function boxes() {
  const map = new Map();
  for (const item of state.items) {
    const key = placeOf(item);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(item);
  }
  return [...map.keys()].sort((a, b) => placeSort(placeLabel(a), placeLabel(b))).map((place) => ({ place, items: map.get(place) }));
}
// Næste kasse med ting uden svar, først efter den nuværende og ellers forfra.
function nextBox(place) {
  const all = boxes();
  const at = all.findIndex((b) => b.place === place);
  return [...all.slice(at + 1), ...all.slice(0, Math.max(at, 0))].find((b) => undecided(b.items).length) ?? null;
}

const bar = (value, max, label) => h("progress", { max: String(max || 1), value: String(value), "aria-label": label });

function homeView() {
  const total = state.items.length;
  if (!total) return [h("p", { class: "empty", text: "Der er ikke lagt nogen ting ind endnu." })];
  const left = undecided().length;
  const done = total - left;
  const wished = wishes().length;
  const all = boxes();
  const open = all.filter((b) => undecided(b.items).length);
  return [
    h("section", { class: "start" },
      h("h1", { text: `Hej ${state.me.display_name}` }),
      h("p", { class: "lead", text: left === 0
        ? `Du har svaret på alle ${total} ting og ønsker dig ${wished}. Du kan ændre dine svar, indtil afstemningen lukker.`
        : done === 0
          ? `Her er ${total} ting. Sig ja til dem, du gerne vil have, og nej tak til resten.`
          : `Du har svaret på ${done} af ${total} ting og ønsker dig ${wished}.` }),
      bar(done, total, "Din fremdrift"),
      h("div", { class: "actions center" },
        left
          ? h("a", { class: "button primary big", href: pathTo("naeste"), text: done ? "Fortsæt, hvor du slap" : "Begynd" })
          : h("a", { class: "button primary big", href: pathTo("oensker"), text: "Se mine ønsker" })),
      h("p", { class: "small muted", text: "Ingen kan se dine svar, før afstemningen lukker." })),
    ...boxList(left ? "Eller vælg en kasse" : null, open),
    ...boxList("Færdige kasser", all.filter((b) => !open.includes(b))),
  ];
}

// Kasser, der mangler svar, står først. De færdige ligger for sig selv nedenunder.
function boxList(title, list) {
  if (!list.length) return [];
  return [
    title ? h("h2", { class: "section-title", text: title }) : null,
    h("ul", { class: "boxes" }, list.map(({ place, items }) => {
      const answered = items.length - undecided(items).length;
      const finished = answered === items.length;
      return h("li", {},
        h("a", { class: "box", href: pathTo("kasse", place) },
          h("span", { class: `mosaic n${Math.min(3, items.length)}` }, items.slice(0, 3).map((i) =>
            h("img", { src: state.thumbs.get(i.thumb_path), alt: "", loading: "lazy" }))),
          h("span", { class: "box-text" },
            h("strong", { text: placeLabel(place) }),
            h("span", { class: "small muted", text: finished || !answered ? things(items.length) : `${answered} af ${items.length} besvaret` }),
            finished ? null : bar(answered, items.length, `Fremdrift i ${placeLabel(place)}`))));
    })),
  ];
}

function boxView(place) {
  const box = boxes().find((b) => b.place === place);
  if (!box) return [h("p", { class: "empty" }, "Kassen findes ikke. ", h("a", { href: "#/", text: "Se alle kasser" }))];
  const status = h("p", { class: "muted" });
  const finish = h("section", { class: "finish" });
  const paint = () => {
    const left = undecided(box.items).length;
    status.textContent = `${box.items.length - left} af ${box.items.length} besvaret`;
    const next = nextBox(place);
    finish.replaceChildren(...[
      h("h2", { text: left ? `${things(left)} uden svar` : `${placeLabel(place)} er færdig` }),
      left ? h("p", { class: "muted", text: "Har du fundet dem, du vil have, kan du sige nej tak til dem, du ikke har svaret på." }) : null,
      h("div", { class: "actions center" },
        left ? h("button", { type: "button", text: `Nej tak til de ${left}`, onclick: () => declineRest(box.items) }) : null,
        next
          ? h("a", { class: left ? "button" : "button primary", href: pathTo("kasse", next.place), text: `Videre til ${placeLabel(next.place)}` })
          : h("a", { class: "button", href: "#/", text: "Alle kasser" })),
    ].filter(Boolean));
  };
  paint();
  return [
    h("a", { class: "back", href: "#/", text: "‹ Alle kasser" }),
    h("div", { class: "page-head" },
      h("div", {}, h("h1", { text: placeLabel(place) }), status),
      h("a", { class: "button", href: pathTo("kasse", place, "en"), text: "Se én ad gangen" })),
    h("div", { class: "tiles" }, box.items.map((item) => voteCard(item, paint))),
    finish,
  ];
}

// Svarer nej til dem uden svar. Et svar givet på en anden enhed overskrives ikke.
async function declineRest(list) {
  const ids = undecided(list).map((i) => i.id);
  if (!ids.length) return;
  const mine = (interested) => ids.map((item_id) => ({ item_id, user_id: state.me.id, interested }));
  state.votes.push(...mine(false));
  render();
  try {
    await must(db.from("votes").upsert(mine(false), { onConflict: "item_id,user_id", ignoreDuplicates: true }));
  } catch (err) {
    console.error(err);
    alert("Dine svar blev ikke gemt. Siden hentes igen.");
    await refresh();
    return;
  }
  toast(`Nej tak til ${things(ids.length)} er gemt.`, "Fortryd", async () => {
    try {
      await must(db.from("votes").delete().eq("user_id", state.me.id).eq("interested", false).in("item_id", ids));
    } catch (err) { fail(err); }
    await refresh();
  });
}

function wishesView() {
  const list = wishes();
  return [
    h("div", { class: "page-head" }, h("div", {},
      h("h1", { text: "Mine ønsker" }),
      h("p", { class: "muted", text: list.length ? `${things(list.length)}, du har sagt ja til. Vil flere have den samme, trækkes der lod.` : "Du har ikke sagt ja til noget endnu." }))),
    list.length
      ? h("div", { class: "tiles" }, list.map((item) => voteCard(item, () => {})))
      : h("div", { class: "actions center" }, h("a", { class: "button primary", href: "#/", text: "Se kasserne" })),
  ];
}

// Søgefeltet genbruges på tværs af render(), så det beholder fokus, mens man skriver.
let searchTimer = null;
const searchBox = h("input", {
  type: "search",
  class: "search",
  placeholder: "Søg, fx lysestage eller 364",
  "aria-label": "Søg i tingene",
  oninput: () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { state.search = searchBox.value; state.limit = PAGE; render(); }, 250);
  },
});

function matches(item) {
  if (state.category && item.category !== state.category) return false;
  const words = lower(state.search).split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = lower([noLabel(item), item.item_no, item.title, item.description, item.place, item.category].join(" "));
  return words.every((w) => hay.includes(w));
}

// Søgefelt, slags og en liste, der vises i bidder.
function searchable(list, card) {
  const counts = new Map();
  for (const item of list) if (item.category) counts.set(item.category, (counts.get(item.category) ?? 0) + 1);
  const found = list.filter(matches);
  const limit = state.limit ?? PAGE;
  return [
    h("div", { class: "finder" },
      searchBox,
      counts.size
        ? h("select", { "aria-label": "Slags", onchange: (e) => { state.category = e.target.value || null; state.limit = PAGE; render(); } },
            h("option", { value: "", text: "Alle slags" }),
            CATEGORIES.filter((c) => counts.has(c)).map((c) => h("option", { value: c, text: `${c} (${counts.get(c)})`, selected: c === state.category })))
        : null),
    h("p", { class: "small muted", role: "status", text: found.length === list.length ? things(list.length) : `${found.length} af ${things(list.length)}` }),
    found.length
      ? h("div", { class: "tiles" }, found.slice(0, limit).map(card))
      : h("p", { class: "empty", text: "Ingen ting passer til søgningen. Prøv et andet ord, eller vælg Alle slags." }),
    found.length > limit
      ? h("div", { class: "actions center" }, h("button", { type: "button", text: `Vis flere (${found.length - limit} til)`, onclick: () => { state.limit = limit + 120; const y = window.scrollY; render(); window.scrollTo(0, y); } }))
      : null,
  ];
}

const searchView = () => [
  h("div", { class: "page-head" }, h("h1", { text: "Søg i alle ting" })),
  ...searchable(state.items, (item) => voteCard(item, () => {})),
];

let singleKeys = null;
document.addEventListener("keydown", (e) => {
  if (!singleKeys || e.target.closest?.("input, select, textarea, dialog")) return;
  singleKeys(e);
});

// Én ting ad gangen. Rækkefølgen fastlåses, når visningen åbnes, så et svar ikke flytter rundt på den.
function singleView(place) {
  const source = place ? boxes().find((b) => b.place === place)?.items ?? [] : boxes().flatMap((b) => b.items);
  if (!state.queue) {
    state.queue = (place ? source : undecided(source)).map((i) => i.id);
    const first = place ? undecided(source)[0]?.id : null;
    if (first) state.cursor = first;
  }
  const queue = state.queue.map((id) => state.items.find((i) => i.id === id)).filter(Boolean);
  const backTo = place ? pathTo("kasse", place) : "#/";
  let pos = Math.max(0, queue.findIndex((i) => i.id === state.cursor));
  const holder = h("div", { class: "single" });

  const show = (index) => {
    pos = index;
    if (pos >= queue.length) {
      state.cursor = null;
      singleKeys = null;
      const next = nextBox(place);
      holder.replaceChildren(h("section", { class: "finish" },
        h("h1", { text: place ? `Du er igennem ${placeLabel(place)}` : "Du er igennem alle ting" }),
        h("div", { class: "actions center" },
          place && next ? h("a", { class: "button primary", href: pathTo("kasse", next.place, "en"), text: `Videre til ${placeLabel(next.place)}` }) : null,
          h("a", { class: "button", href: "#/", text: "Alle kasser" }))));
      return;
    }
    const item = queue[pos];
    state.cursor = item.id;
    const img = h("img", { src: state.thumbs.get(item.thumb_path), alt: itemName(item), class: "loading" });
    fullUrl(item).then((url) => {
      if (state.cursor !== item.id) return;
      img.addEventListener("load", () => img.classList.remove("loading"), { once: true });
      img.src = url;
    }).catch((err) => console.error(err));
    const next = queue[pos + 1];
    if (next) fullUrl(next).then((url) => { new Image().src = url; }).catch(() => {});

    const buttons = voteButtons(item, () => {
      setTimeout(() => { if (state.cursor === item.id && holder.isConnected) show(pos + 1); }, 350);
    }, ["Nej tak", "Ja, gerne"]);
    const frame = h("button", { class: "photo", type: "button", "aria-label": `Vis ${itemName(item)} større`, onclick: () => openLightbox(item) }, img);

    let touchX = null;
    frame.addEventListener("touchstart", (e) => { touchX = e.touches.length === 1 ? e.touches[0].clientX : null; }, { passive: true });
    frame.addEventListener("touchend", (e) => {
      if (touchX == null) return;
      const dx = e.changedTouches[0].clientX - touchX;
      touchX = null;
      if (dx < -60 && pos < queue.length - 1) show(pos + 1);
      else if (dx > 60 && pos > 0) show(pos - 1);
    });

    holder.replaceChildren(
      h("div", { class: "single-nav" },
        h("a", { class: "back", href: backTo, text: place ? `‹ ${placeLabel(place)}` : "‹ Alle kasser" }),
        h("span", { class: "small muted", text: place ? `${pos + 1} af ${queue.length}` : `${queue.length - pos} tilbage` }),
        h("span", { class: "steps" },
          h("button", { type: "button", text: "‹", "aria-label": "Forrige ting", disabled: pos === 0, onclick: () => show(pos - 1) }),
          h("button", { type: "button", text: "›", "aria-label": "Næste ting", disabled: pos >= queue.length - 1, onclick: () => show(pos + 1) }))),
      frame,
      h("div", { class: "single-text" },
        h("h1", { text: item.title }),
        h("p", { class: "small muted", text: [item.title === noLabel(item) ? "" : noLabel(item), placeLabel(placeOf(item))].filter(Boolean).join(" · ") }),
        item.description ? h("p", { text: item.description }) : null),
      h("div", { class: "answer" }, buttons));
    if (holder.isConnected) window.scrollTo(0, 0);
  };
  singleKeys = (e) => {
    if (e.key === "ArrowRight" && pos < queue.length - 1) show(pos + 1);
    else if (e.key === "ArrowLeft" && pos > 0) show(pos - 1);
  };
  if (!queue.length) {
    singleKeys = null;
    return [h("p", { class: "empty" }, "Du har svaret på alle ting. ", h("a", { href: pathTo("oensker"), text: "Se mine ønsker" }))];
  }
  show(pos);
  return [holder];
}

function voteButtons(item, afterVote, [noText, yesText]) {
  const no = h("button", { class: "no", type: "button", text: noText, "aria-label": `Nej tak til ${itemName(item)}` });
  const yes = h("button", { class: "yes", type: "button", text: yesText, "aria-label": `Ja til ${itemName(item)}` });
  const group = h("div", { class: "choices" }, no, yes);
  const paint = () => {
    const vote = myVote(item.id);
    yes.setAttribute("aria-pressed", String(vote?.interested === true));
    no.setAttribute("aria-pressed", String(vote?.interested === false));
    group.dataset.vote = vote ? (vote.interested ? "yes" : "no") : "";
  };
  const cast = async (interested) => {
    const previous = myVote(item.id);
    state.votes = state.votes.filter((v) => v !== previous);
    state.votes.push({ item_id: item.id, user_id: state.me.id, interested });
    paint();
    afterVote();
    yes.disabled = no.disabled = true;
    try {
      await must(db.from("votes").upsert(
        { item_id: item.id, user_id: state.me.id, interested, updated_at: new Date().toISOString() },
        { onConflict: "item_id,user_id" }));
    } catch (err) {
      // Typisk at afstemningen er lukket imens, og så skal siden vise det.
      alert("Dit svar blev ikke gemt. Siden hentes igen.");
      console.error(err);
      await refresh();
      return;
    }
    yes.disabled = no.disabled = false;
  };
  yes.addEventListener("click", () => cast(true));
  no.addEventListener("click", () => cast(false));
  paint();
  return group;
}

function tile(item, ...extra) {
  return h("article", { class: "tile-card" },
    photo(item),
    h("div", { class: "tile-text" },
      h("h3", { text: item.title }),
      item.title === noLabel(item) ? null : h("p", { class: "small muted", text: noLabel(item) })),
    ...extra);
}

const voteCard = (item, afterVote) => tile(item, voteButtons(item, afterVote, ["Nej", "Ja"]));

// ---------------------------------------------------------------- lukket og resultat

function interestedNames(itemId) {
  return state.votes
    .filter((v) => v.item_id === itemId && v.interested)
    .map((v) => nameOf(v.user_id))
    .sort((a, b) => a.localeCompare(b, "da"));
}

// Er en lodtrækning fortrudt, skal alle kunne se det og hvorfor.
function undoneNote() {
  const last = state.log.find((e) => e.action === "undo_draw");
  return last
    ? h("p", {}, `${last.admin_name} fortrød en lodtrækning ${dateTime(last.at)}. Grund: “${last.reason}” `, h("a", { href: pathTo("log"), text: "Se loggen" }))
    : null;
}

function closedView(onlyMine) {
  const card = (item) => {
    const names = interestedNames(item.id);
    return tile(item, h("p", { class: names.length ? "outcome" : "outcome muted", text: names.length ? joinDa(names) : "Ingen vil have den" }));
  };
  return [
    h("div", { class: "page-head" }, h("div", {},
      h("h1", { text: onlyMine ? "Mine ønsker" : "Afstemningen er lukket" }),
      h("p", { class: "muted", text: "Under hver ting står, hvem der gerne vil have den. Der er ikke trukket lod endnu." }),
      undoneNote())),
    ...searchable(onlyMine ? wishes() : state.items, card),
  ];
}

function resultLine(result) {
  const names = result.candidates.map(nameOf).sort((a, b) => a.localeCompare(b, "da"));
  if (result.method === "none") return "Ingen var interesserede";
  if (result.method === "single") return "Eneste interesserede";
  return `Trukket lod mellem ${joinDa(names)}`;
}

function drawnView(onlyMine) {
  const results = new Map(state.results.map((r) => [r.item_id, r]));
  const mine = state.items.filter((i) => results.get(i.id)?.winner_id === state.me.id);
  const card = (item) => {
    const r = results.get(item.id);
    return tile(item, h("div", { class: "outcome" },
      h("strong", { class: r?.winner_id === state.me.id ? "you" : "", text: r?.winner_id ? nameOf(r.winner_id) : "Ingen modtager" }),
      r ? h("span", { class: "small muted", text: resultLine(r) }) : null));
  };
  return [
    h("div", { class: "page-head" }, h("div", {},
      h("h1", { text: onlyMine ? "Det har du fået" : "Der er trukket lod" }),
      h("p", { class: "muted", text: onlyMine
        ? (mine.length ? `${things(mine.length)} er dine.` : "Du har ikke fået nogen af tingene.")
        : `Du har fået ${things(mine.length)}.` }),
      undoneNote())),
    ...(onlyMine && !mine.length ? [] : searchable(onlyMine ? mine : state.items, card)),
  ];
}

// ---------------------------------------------------------------- administration

const FULL = { side: 1600, quality: 0.8 };
const THUMB = { side: 480, quality: 0.7 };

function encode(bitmap, { side, quality }) {
  const scale = Math.min(1, side / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  // Tegningen på et lærred fjerner også EXIF, herunder GPS-position.
  return new Promise((resolve, reject) =>
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("Billedet kunne ikke konverteres"))), "image/jpeg", quality));
}

// Ét billede -> det store og miniaturen. Kaster, hvis browseren ikke kan læse filen (fx en video).
async function shrink(file) {
  const bitmap = await createImageBitmap(file);
  try {
    return { full: await encode(bitmap, FULL), thumb: await encode(bitmap, THUMB) };
  } finally {
    bitmap.close();
  }
}

const BULK_LIMIT = 20;

function uploadSection() {
  const list = h("ul", { class: "pending" });
  const summary = h("p", { class: "bulk-summary", role: "status", hidden: true });
  const status = h("p", { class: "small", role: "status" });
  const report = h("div", { class: "report small" });
  const pending = [];

  const showReport = () => {
    const r = state.uploadReport;
    if (!r) { report.replaceChildren(); return; }
    const parts = [`Lagt ind: ${r.added}.`];
    if (r.skipped) parts.push(`Sprunget over, fordi nummeret findes: ${r.skipped}.`);
    if (r.failures.length) parts.push(`Fejlede: ${r.failures.length}.`);
    report.replaceChildren(...[
      h("p", { text: parts.join(" ") }),
      r.failures.length
        ? h("div", {},
            h("p", { text: "Disse filer kunne ikke lægges ind:" }),
            h("ul", { class: "failures" }, r.failures.map((f) => h("li", { text: f }))))
        : null,
    ].filter(Boolean));
  };
  showReport();

  const upload = h("button", { class: "primary", type: "button", text: "Læg ind", hidden: true });

  const paint = () => {
    upload.hidden = pending.length === 0;
    if (pending.length > BULK_LIMIT) {
      const nos = pending.map((e) => e.parsed.itemNo).filter((n) => n != null);
      const unnumbered = pending.length - nos.length;
      const range = nos.length ? `, nr. ${pad3(Math.min(...nos))}-${pad3(Math.max(...nos))}` : "";
      summary.textContent = `${pending.length} billeder valgt${range}`
        + (unnumbered ? ` (${unnumbered} uden nummer i filnavnet)` : "")
        + ". Titel og sted tages fra filnavnene.";
      summary.hidden = false;
      list.replaceChildren();
    } else {
      summary.hidden = true;
      list.replaceChildren(...pending.map((e) => {
        if (!e.row) e.row = editableRow(e);
        return e.row;
      }));
    }
  };

  const editableRow = (entry) => {
    entry.title = h("input", { value: entry.parsed.title, "aria-label": "Navn på tingen", placeholder: "Navn på tingen" });
    entry.description = h("input", { "aria-label": "Beskrivelse", placeholder: "Beskrivelse (valgfri)" });
    return h("li", {},
      h("img", { src: URL.createObjectURL(entry.file), alt: "" }),
      h("div", { class: "fields" },
        entry.parsed.itemNo != null
          ? h("span", { class: "small muted", text: `${noLabel({ item_no: entry.parsed.itemNo })} · ${entry.parsed.place}` })
          : null,
        entry.title, entry.description),
      h("button", {
        type: "button",
        class: "link",
        text: "Fjern",
        onclick: () => { pending.splice(pending.indexOf(entry), 1); paint(); },
      }));
  };

  const picker = h("input", {
    type: "file",
    accept: "image/*",
    multiple: true,
    onchange: () => {
      const files = [...picker.files].sort((a, b) => a.name.localeCompare(b.name, "da", { numeric: true }));
      for (const file of files) pending.push({ file, parsed: parseName(file.name), title: null, description: null, row: null });
      picker.value = "";
      paint();
    },
  });

  upload.addEventListener("click", async () => {
    const bulk = pending.length > BULK_LIMIT;
    if (!bulk && pending.some((e) => !e.title.value.trim())) {
      status.textContent = "Alle ting skal have et navn.";
      return;
    }
    upload.disabled = picker.disabled = true;
    const entries = [...pending];
    const report0 = { added: 0, skipped: 0, failures: [] };
    state.uploadReport = null;
    showReport();

    let known;
    try {
      known = new Set((await fetchAll("items", [["id", {}]])).map((i) => i.item_no).filter((n) => n != null));
    } catch (err) {
      fail(err);
      upload.disabled = picker.disabled = false;
      return;
    }

    let processed = 0;
    const tick = () => { status.textContent = `${processed} af ${entries.length}`; };
    tick();

    const one = async (entry) => {
      const { itemNo, place } = entry.parsed;
      if (itemNo != null) {
        if (known.has(itemNo)) { report0.skipped++; return; }
        known.add(itemNo); // også mod dubletter i selve valget
      }
      const id = crypto.randomUUID();
      const paths = [`${id}.jpg`, `thumb/${id}.jpg`];
      let stored = false;
      try {
        const { full, thumb } = await shrink(entry.file);
        stored = true;
        await must(db.storage.from("items").upload(paths[0], full, { contentType: "image/jpeg" }));
        await must(db.storage.from("items").upload(paths[1], thumb, { contentType: "image/jpeg" }));
        await must(db.from("items").insert({
          title: bulk ? entry.parsed.title : entry.title.value.trim(),
          description: bulk ? "" : entry.description.value.trim(),
          item_no: itemNo,
          place,
          image_path: paths[0],
          thumb_path: paths[1],
        }));
        report0.added++;
      } catch (err) {
        console.error(entry.file.name, err);
        if (itemNo != null) known.delete(itemNo);
        if (stored) await db.storage.from("items").remove(paths).catch(() => {});
        report0.failures.push(entry.file.name);
      }
    };

    // Tre ad gangen; en fejl stopper ikke de andre.
    const queue = [...entries];
    const worker = async () => {
      while (queue.length) {
        await one(queue.shift());
        processed++;
        tick();
      }
    };
    await Promise.all([worker(), worker(), worker()]);

    state.uploadReport = report0;
    upload.disabled = picker.disabled = false;
    await refresh();
  });

  picker.classList.add("visually-hidden");
  return h("section", { class: "panel" },
    h("h2", { text: "Tilføj billeder" }),
    h("p", { class: "muted center", text: "Vælg et eller flere billeder. Hedder filen fx \"001 Lager kasse 01.jpeg\", får tingen nummer og sted af sig selv. Billeder, der allerede er lagt ind, springes over." }),
    h("label", { class: "dropzone" },
      h("span", { class: "dz-title", text: "Vælg billeder" }),
      h("span", { class: "small muted", text: "Du kan vælge mange på én gang" }),
      picker),
    summary, list, h("div", { class: "actions center" }, upload), status, report);
}

// Hvor langt hver person er, som små fremdriftsbjælker.
// "i dag", "i går", "for 4 dage siden" eller en dato.
function dayText(iso) {
  const midnight = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const then = new Date(iso);
  const days = Math.round((midnight(new Date()) - midnight(then)) / 864e5);
  if (days <= 0) return "i dag";
  if (days === 1) return "i går";
  if (days < 14) return `for ${days} dage siden`;
  return then.toLocaleDateString("da-DK", { day: "numeric", month: "long" });
}

const stats = (list) => h("dl", { class: "stats" }, list.map(([value, label]) =>
  h("div", {}, h("dt", { text: label }), h("dd", { text: String(value) }))));

// Under afstemningen kun fremdrift og aktivitet, aldrig hvad der er svaret.
function progressSection() {
  const activity = new Map(state.activity.map((a) => [a.user_id, a]));
  const known = activity.size > 0;
  const isDone = (p) => p.total > 0 && p.voted >= p.total;
  const people = state.progress.map((p) => ({ ...p, ...activity.get(p.user_id) }));
  // Dem, der mangler mest, står øverst.
  if (state.phase === "voting") people.sort((a, b) => a.voted - b.voted || a.display_name.localeCompare(b.display_name, "da"));
  const all = people.length;
  const note = (p) => {
    if (!known) return null;
    if (!p.last_active) return "Har ikke logget ind endnu";
    const week = state.phase === "voting" && p.answers_week && !isDone(p) ? `, ${p.answers_week} svar den seneste uge` : "";
    return `Sidst aktiv ${dayText(p.last_active)}${week}`;
  };
  return h("section", { class: "panel" },
    h("h2", { text: "Hvor langt er familien?" }),
    stats([
      known ? [`${people.filter((p) => p.last_active).length} af ${all}`, "har logget ind"] : null,
      [`${people.filter((p) => p.voted > 0).length} af ${all}`, "er gået i gang"],
      [`${people.filter(isDone).length} af ${all}`, "er færdige"],
    ].filter(Boolean)),
    h("ul", { class: "people" }, people.map((p) =>
      h("li", {},
        h("span", { class: "person" }, p.display_name, note(p) ? h("span", { class: "seen", text: note(p) }) : null),
        h("progress", { max: String(p.total || 1), value: String(p.voted), "aria-label": `${p.display_name}s fremdrift` }),
        h("span", { class: isDone(p) ? "tally done" : "tally", text: isDone(p) ? "Færdig" : `${p.voted} af ${p.total}` })))),
    state.phase === "voting" ? h("p", { class: "small muted center people-note", text: "Du kan se, hvor langt folk er, men ikke hvad de har svaret." }) : null);
}

// Efter lukning er alle svar synlige for alle, så her må der tælles på dem.
function outcomeSection() {
  if (state.phase === "voting") return null;
  const wanted = new Map(state.items.map((i) => [i.id, 0]));
  for (const v of state.votes) if (v.interested) wanted.set(v.item_id, (wanted.get(v.item_id) ?? 0) + 1);
  const counts = [...wanted.values()];
  const drawn = state.phase === "drawn";
  const rows = state.people.map((p) => ({
    name: p.display_name,
    wishes: state.votes.filter((v) => v.user_id === p.id && v.interested).length,
    got: state.results.filter((r) => r.winner_id === p.id).length,
  })).sort((a, b) => a.name.localeCompare(b.name, "da"));
  return h("section", { class: "panel" },
    h("h2", { text: drawn ? "Sådan blev tingene fordelt" : "Det ønsker familien sig" }),
    stats([
      [counts.filter((n) => n > 1).length, "ting vil flere have"],
      [counts.filter((n) => n === 1).length, "ting vil én have"],
      [counts.filter((n) => n === 0).length, "ting vil ingen have"],
    ]),
    h("ul", { class: "people plain" }, rows.map((r) => h("li", {},
      h("span", { class: "person", text: r.name }),
      h("span", { class: "tally", text: drawn ? `Fik ${r.got} af ${r.wishes} ønsker` : `${r.wishes} ønsker` })))));
}

// Trinene i forløbet, og det næste, administratoren skal gøre.
function phaseSection() {
  const act = (fn) => async () => {
    try {
      await must(db.rpc(fn));
      await refresh();
    } catch (err) {
      fail(err);
    }
  };
  const steps = [["voting", "Familien vælger"], ["closed", "Afstemning lukket"], ["drawn", "Lod trukket"]];
  const at = steps.findIndex(([p]) => p === state.phase);
  const stepper = h("ol", { class: "stepper" }, steps.map(([, label], i) =>
    h("li", { class: i < at ? "done" : i === at ? "current" : "" },
      h("span", { class: "dot", text: i < at ? "✓" : String(i + 1) }),
      h("span", { text: label }))));

  const missing = state.progress.filter((p) => p.voted < p.total);
  let text, buttons;
  if (state.phase === "voting") {
    text = missing.length
      ? `${joinDa(missing.map((p) => p.display_name))} mangler stadig at tage stilling til nogle ting. Når alle er færdige, lukker du afstemningen.`
      : "Alle er færdige. Når du lukker afstemningen, kan alle se, hvem der vil have hvad.";
    buttons = [h("button", {
      class: "primary big",
      text: "Luk afstemningen",
      onclick: () => {
        const warn = missing.length ? `${joinDa(missing.map((p) => p.display_name))} er ikke ${missing.length > 1 ? "færdige" : "færdig"}. Ting uden svar tæller som "ikke interesseret".\n\n` : "";
        if (confirm(`${warn}Luk afstemningen? Alle kan derefter se, hvem der er interesseret i hvad.`)) act("close_voting")();
      },
    })];
  } else if (state.phase === "closed") {
    text = "Nu kan du trække lod om de ting, flere vil have. Det sker for alle ting på én gang, og alle kan se resultatet med det samme. Hent først alles valg som regneark, så I har en kopi.";
    buttons = [
      h("button", {
        class: "primary big",
        text: "Træk lod",
        onclick: () => { if (confirm("Træk lod om alle ting nu? Alle kan se resultatet med det samme.")) act("run_draw")(); },
      }),
      h("button", { text: "Hent alles valg som regneark", onclick: downloadVotes }),
      h("button", {
        text: "Genåbn afstemningen",
        onclick: () => { if (confirm("Genåbn afstemningen? Valgene bliver skjult igen.")) act("reopen_voting")(); },
      }),
    ];
  } else {
    text = "Lodtrækningen er færdig, og alle kan se, hvem der har fået hvad.";
    buttons = [
      h("button", { class: "primary big", text: "Hent resultatet som regneark", onclick: downloadCsv }),
      h("button", { text: "Hent alles valg som regneark", onclick: downloadVotes }),
    ];
  }
  return h("section", { class: "panel" },
    stepper,
    h("p", { class: "lead center", text }),
    h("div", { class: "actions center" }, buttons));
}

// Genvej til AI-forslagene, når der er nogen, der venter.
function suggestionTile() {
  const pending = state.suggestions.filter((x) => x.status === "pending").length;
  if (!pending || state.phase === "drawn") return null;
  return h("section", { class: "panel tile" },
    h("div", {},
      h("h2", { text: `${pending} navneforslag venter` }),
      h("p", { class: "muted", text: "En AI har foreslået navne og beskrivelser ud fra fotoene. Arvingerne ser dem først, når du har godkendt dem." })),
    h("button", { class: "primary", text: "Gennemse forslag", onclick: () => go("admin", "forslag") }));
}

// Listen over ting, med søgning og en Ret-knap pr. ting.
let adminSearchTimer = null;
const adminSearch = h("input", {
  type: "search",
  class: "search",
  placeholder: "Søg efter nummer, navn eller sted",
  "aria-label": "Søg i tingene",
  oninput: () => {
    clearTimeout(adminSearchTimer);
    adminSearchTimer = setTimeout(() => { state.adminLimit = 60; render(); }, 250);
  },
});

function itemsSection() {
  const words = lower(adminSearch.value).split(/\s+/).filter(Boolean);
  const found = state.items.filter((item) => {
    const hay = lower([noLabel(item), item.item_no, item.title, item.description, item.place, item.category].join(" "));
    return words.every((w) => hay.includes(w));
  });
  const limit = state.adminLimit ?? 60;
  const editable = state.phase !== "drawn";
  return h("section", {},
    h("div", { class: "toolbar-row" }, adminSearch),
    h("p", { class: "small muted center", text: words.length ? `${found.length} af ${state.items.length} ting` : `${state.items.length} ting` }),
    h("ul", { class: "rows" }, found.slice(0, limit).map((item) =>
      h("li", {},
        h("img", { src: state.thumbs.get(item.thumb_path), alt: "", loading: "lazy" }),
        h("div", { class: "grow" },
          h("strong", { text: item.title }),
          h("div", { class: "small muted", text: [item.title.startsWith("Nr. ") ? "" : noLabel(item), item.place, item.category].filter(Boolean).join(" · ") })),
        editable ? h("button", { text: "Ret", onclick: () => openEditDialog(item) }) : null))),
    found.length > limit
      ? h("div", { class: "actions center" }, h("button", { text: `Vis flere (${found.length - limit} til)`, onclick: () => { state.adminLimit = limit + 120; render(); } }))
      : null,
    !found.length ? h("p", { class: "empty", text: "Ingen ting passer til søgningen." }) : null);
}

async function deleteItem(item) {
  if (!confirm(`Slet "${itemName(item)}" helt? Svarene på den forsvinder også. Det kan ikke fortrydes, og det kommer til at stå i loggen.`)) return false;
  await must(db.from("items").delete().eq("id", item.id));
  await must(db.storage.from("items").remove([item.image_path, item.thumb_path]));
  await refresh();
  return true;
}

function csvCell(value) {
  let text = String(value ?? "");
  // Forhindrer, at Excel læser en titel som en formel.
  if (/^[=+\-@]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

function downloadCsv() {
  const method = { draw: "Lodtrækning", single: "Eneste interesserede", none: "Ingen interesserede" };
  const rows = [["Nr.", "Ting", "Sted", "Slags", "Beskrivelse", "Modtager", "Måde", "Interesserede"]];
  for (const item of state.items) {
    const result = state.results.find((r) => r.item_id === item.id);
    rows.push([
      item.item_no ?? "",
      item.title,
      item.place,
      item.category ?? "",
      item.description,
      result?.winner_id ? nameOf(result.winner_id) : "",
      result ? method[result.method] : "",
      result ? result.candidates.map(nameOf).join(", ") : "",
    ]);
  }
  saveCsv(rows, "arveportal-resultat.csv");
}

// Kopi af alles valg, hvis noget går galt med lodtrækningen: én række pr. ting, én kolonne pr. person.
async function downloadVotes(event) {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    // Hent forfra. Er afstemningen genåbnet i mellemtiden, giver databasen kun egne svar, og kopien ville være forkert.
    await load();
    render();
    if (state.phase === "voting") {
      alert("Afstemningen er åben igen, så alles valg kan ikke hentes.");
      return;
    }
    // Databasen tæller selv svarene. Passer tallet ikke, mangler der svar, og de ville stå som "Intet svar".
    if (state.votes.length !== state.progress.reduce((sum, p) => sum + p.voted, 0)) {
      alert("Kopien blev ikke gemt, fordi der manglede svar i den. Genindlæs siden, og prøv igen.");
      return;
    }
    const people = [...state.people].sort((a, b) => a.display_name.localeCompare(b.display_name, "da"));
    const answers = new Map(state.votes.map((v) => [`${v.item_id} ${v.user_id}`, v.interested ? "Ja" : "Nej"]));
    const rows = [["Nr.", "Ting", "Sted", ...people.map((p) => p.display_name), "Id"]];
    for (const item of state.items) {
      rows.push([
        item.item_no ?? "",
        item.title,
        item.place,
        ...people.map((p) => answers.get(`${item.id} ${p.id}`) ?? "Intet svar"),
        item.id,
      ]);
    }
    saveCsv(rows, `arveportal-valg-${new Date().toLocaleDateString("sv-SE")}.csv`);
  } catch (err) {
    fail(err);
  } finally {
    button.disabled = false;
  }
}

function saveCsv(rows, filename) {
  // Semikolon og BOM, så dansk Excel åbner filen rigtigt.
  const csv = "﻿" + rows.map((r) => r.map(csvCell).join(";")).join("\r\n");
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  const a = h("a", { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  // Først senere: nogle browsere er ikke færdige med at hente filen endnu.
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

// ---------------------------------------------------------------- navn, beskrivelse, kategori

// Felterne til at rette en ting. values = { title, description, category }.
function textFields(values) {
  // Felterne vokser med teksten, så hele navnet og beskrivelsen altid kan ses.
  const grow = (el) => { el.style.height = "auto"; el.style.height = `${el.scrollHeight + 2}px`; };
  const title = h("textarea", {
    class: "grow-field", rows: "1", required: true, "aria-label": "Navn",
    oninput: () => grow(title),
    // Enter gemmer i stedet for at lave en ny linje.
    onkeydown: (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); title.form?.requestSubmit(); } },
  });
  title.value = values.title ?? "";
  const description = h("textarea", { class: "grow-field", rows: "2", "aria-label": "Beskrivelse", oninput: () => grow(description) });
  description.value = values.description ?? "";
  // Højden kan først måles, når felterne er sat ind på siden.
  requestAnimationFrame(() => { grow(title); grow(description); });
  const category = h("select", { "aria-label": "Slags" },
    h("option", { value: "", text: "Ingen" }),
    CATEGORIES.map((c) => h("option", { value: c, text: c, selected: c === values.category })));
  return {
    nodes: [
      h("label", {}, "Navn", title),
      h("label", {}, "Beskrivelse", description),
      h("label", {}, "Slags", category),
    ],
    title,
    read: () => ({ title: title.value.trim(), description: description.value.trim(), category: category.value }),
  };
}

// Gemmer i databasen og i den lokale kopi. Et forslag til tingen bliver godkendt.
async function saveItemText(item, v) {
  await must(db.rpc("update_item_text", {
    target: item.id, new_title: v.title, new_description: v.description, new_category: v.category,
  }));
  Object.assign(item, v);
  const sug = state.suggestions.find((x) => x.item_id === item.id);
  if (sug) sug.status = "approved";
}

function openEditDialog(item) {
  const fields = textFields(item.title === noLabel(item) ? { ...item, title: "" } : item);
  const error = h("p", { class: "error small", hidden: true, role: "alert" });
  const dialog = h("dialog", { class: "pw-dialog edit-dialog", onclose: () => dialog.remove() },
    h("form", {
      onsubmit: async (event) => {
        event.preventDefault();
        const v = fields.read();
        if (!v.title) { error.textContent = "Tingen skal have et navn."; error.hidden = false; return; }
        try {
          await saveItemText(item, v);
          dialog.close();
          render();
        } catch (err) {
          error.textContent = explain(err);
          error.hidden = false;
        }
      },
    },
      h("h2", { text: "Ret tingen" }),
      h("p", { class: "small muted", text: [noLabel(item), item.place].filter(Boolean).join(" · ") }),
      fields.nodes,
      error,
      h("div", { class: "pw-actions" },
        state.phase === "voting"
          ? h("button", {
              type: "button",
              class: "danger push-left",
              text: "Slet tingen",
              onclick: async () => {
                try { if (await deleteItem(item)) dialog.close(); } catch (err) { fail(err); }
              },
            })
          : null,
        h("button", { type: "button", text: "Annullér", onclick: () => dialog.close() }),
        h("button", { class: "primary", type: "submit", text: "Gem" }))));
  document.body.append(dialog);
  dialog.showModal();
}

// Felter, der vokser med teksten, måles igen, når skærmen drejes eller vinduet ændrer størrelse.
window.addEventListener("resize", () => {
  for (const el of document.querySelectorAll("textarea.grow-field")) {
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight + 2}px`;
  }
});

// ---------------------------------------------------------------- AI-forslag (kun admin)

let sugKeys = null;
document.addEventListener("keydown", (e) => {
  if (!sugKeys || e.target.closest?.("input, select, textarea, dialog")) return;
  sugKeys(e);
});

const SUG_STATUS = [["pending", "Venter"], ["skipped", "Senere"], ["approved", "Godkendt"]];

function suggestionsView(tabs) {
  const status = SUG_STATUS.some(([v]) => v === state.sugFilter) ? state.sugFilter : "pending";
  const itemOf = (id) => state.items.find((i) => i.id === id);
  const counted = (s) => state.suggestions.filter((x) => x.status === s && itemOf(x.item_id)).length;
  // Fanerne og tællerne tegnes igen efter hver godkendelse, uden at kortet tegnes om.
  const bar = h("div", { class: "sug-top" });
  const paintBar = () => {
    const done = counted("approved");
    const total = done + counted("pending") + counted("skipped");
    bar.replaceChildren(tabs(),
      h("div", { class: "progress-line" },
        h("progress", { max: String(total), value: String(done), "aria-label": "Godkendt" }),
        h("span", { class: "count", text: `${done} af ${total} godkendt` })),
      h("div", { class: "toolbar-row center" },
        segments(SUG_STATUS.map(([v, label]) => [v, `${label} (${counted(v)})`]), status,
          (v) => { state.sugFilter = v; state.sugQueue = null; state.sugCursor = null; render(); })));
  };
  paintBar();

  const intro = h("p", { class: "muted center narrow", text: "Forslagene er lavet af en AI ud fra fotoene. Ret det, der er forkert, og tryk Godkend. Arvingerne ser kun det, du har godkendt." });

  if (state.phase === "drawn") {
    return [intro, h("p", { class: "empty", text: "Lodtrækningen er kørt, så tingene kan ikke længere rettes." })];
  }

  if (!state.sugQueue) {
    state.sugQueue = state.suggestions
      .filter((x) => x.status === status && itemOf(x.item_id))
      .sort((a, b) => byNumber(itemOf(a.item_id), itemOf(b.item_id)))
      .map((x) => x.item_id);
  }
  const queue = state.sugQueue.map((id) => ({ item: itemOf(id), sug: state.suggestions.find((x) => x.item_id === id) }))
    .filter((x) => x.item && x.sug);
  if (!queue.length) return [bar, intro, h("p", { class: "empty", text: "Ingen forslag her." })];

  let pos = Math.max(0, queue.findIndex((x) => x.item.id === state.sugCursor));
  const holder = h("div", { class: "single" });

  const show = (index) => {
    pos = index;
    if (pos >= queue.length) {
      state.sugCursor = null;
      sugKeys = null;
      holder.replaceChildren(h("div", { class: "empty" },
        h("p", { text: "Du er igennem listen." }),
        h("button", { text: "Vis listen igen", onclick: () => { state.sugQueue = null; render(); } })));
      return;
    }
    const { item, sug } = queue[pos];
    state.sugCursor = item.id;

    const img = h("img", { src: state.thumbs.get(item.thumb_path), alt: itemName(item), class: "loading" });
    fullUrl(item).then((url) => {
      if (state.sugCursor !== item.id) return;
      img.addEventListener("load", () => img.classList.remove("loading"), { once: true });
      img.src = url;
    }).catch((err) => console.error(err));
    const next = queue[pos + 1];
    if (next) fullUrl(next.item).then((url) => { new Image().src = url; }).catch(() => {});

    const fields = textFields(sug.status === "approved" ? item : sug);
    const error = h("p", { class: "error small", hidden: true, role: "alert" });
    const approve = h("button", { class: "primary", type: "submit", text: sug.status === "approved" ? "Gem igen" : "Godkend" });
    const custom = item.title !== noLabel(item) && sug.status !== "approved";

    const act = async (fn) => {
      error.hidden = true;
      approve.disabled = true;
      try {
        await fn();
        paintBar();
        show(pos + 1);
      } catch (err) {
        console.error(err);
        error.textContent = explain(err);
        error.hidden = false;
        approve.disabled = false;
      }
    };
    const setStatus = (to) => act(async () => {
      await must(db.rpc("set_suggestion_status", { target: item.id, new_status: to }));
      sug.status = to;
    });

    const form = h("form", {
      class: "body",
      onsubmit: (event) => {
        event.preventDefault();
        const v = fields.read();
        if (!v.title) { error.textContent = "Tingen skal have et navn."; error.hidden = false; return; }
        act(() => saveItemText(item, v));
      },
    },
      h("p", { class: "place small", text: [noLabel(item), item.place].filter(Boolean).join(" · ") }),
      sug.several ? h("p", { class: "small flag", text: "Fotoet viser flere ting. Tjek, at navnet dækker dem." }) : null,
      custom ? h("p", { class: "small muted", text: `Har i dag navnet "${item.title}". Godkend overskriver det.` }) : null,
      fields.nodes,
      error,
      h("div", { class: "actions" },
        approve,
        sug.status === "pending"
          ? h("button", { type: "button", text: "Spring over", onclick: () => setStatus("skipped") })
          : sug.status === "skipped"
            ? h("button", { type: "button", text: "Tilbage til venter", onclick: () => setStatus("pending") })
            : null));

    holder.replaceChildren(
      h("div", { class: "single-nav" },
        h("button", { type: "button", text: "← Forrige", disabled: pos === 0, onclick: () => show(pos - 1) }),
        h("span", { class: "small muted", text: `${pos + 1} af ${queue.length}` }),
        h("button", { type: "button", text: "Næste →", disabled: pos >= queue.length - 1, onclick: () => show(pos + 1) })),
      h("article", { class: "card big sug" },
        h("button", { class: "photo", type: "button", "aria-label": `Vis ${itemName(item)} større`, onclick: () => openLightbox(item) }, img),
        form));
    if (holder.isConnected) holder.scrollIntoView({ block: "start" });
  };
  sugKeys = (e) => {
    if (e.key === "ArrowRight" && pos < queue.length - 1) show(pos + 1);
    else if (e.key === "ArrowLeft" && pos > 0) show(pos - 1);
  };
  show(pos);
  return [bar, intro, holder];
}

// ---------------------------------------------------------------- hjælp og log

const dateTime = (iso) => new Date(iso).toLocaleString("da-DK", { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });

// 12 tilfældige tegn uden dem, der ligner hinanden (0/o, 1/l/i).
function newPassword() {
  const chars = "abcdefghjkmnpqrstuvwxyz23456789";
  const out = [];
  while (out.length < 12) {
    const [n] = crypto.getRandomValues(new Uint8Array(1));
    if (n < 248) out.push(chars[n % 31]);
  }
  return [0, 4, 8].map((i) => out.slice(i, i + 4).join("")).join("-");
}

// Ét vindue til alle værktøjer: evt. en person, altid en grund, og så handlingen.
function openToolDialog({ title, text, button, people, danger, run }) {
  const person = people ? h("select", { required: true },
    h("option", { value: "", text: "Vælg person" }),
    people.map((p) => h("option", { value: p.id, text: p.display_name }))) : null;
  const reason = h("textarea", { required: true, minlength: "3", maxlength: "500", rows: "2" });
  const error = h("p", { class: "error small", hidden: true, role: "alert" });
  const submit = h("button", { class: danger ? "danger" : "primary", type: "submit", text: button });
  const dialog = h("dialog", { class: "pw-dialog edit-dialog", onclose: () => dialog.remove() },
    h("form", {
      onsubmit: async (event) => {
        event.preventDefault();
        error.hidden = true;
        submit.disabled = true;
        try {
          const done = await run(person?.value, reason.value.trim());
          dialog.close();
          await refresh();
          openDoneDialog(done);
        } catch (err) {
          console.error(err);
          error.textContent = explain(err);
          error.hidden = false;
          submit.disabled = false;
        }
      },
    },
      h("h2", { text: title }),
      h("p", { class: "muted", text }),
      person ? h("label", {}, "Hvem?", person) : null,
      h("label", {}, "Hvorfor? Hele familien kan se grunden i loggen.", reason),
      error,
      h("div", { class: "pw-actions" },
        h("button", { type: "button", text: "Annullér", onclick: () => dialog.close() }),
        submit)));
  document.body.append(dialog);
  dialog.showModal();
}

function openDoneDialog({ title, text, secret }) {
  const dialog = h("dialog", { class: "pw-dialog", onclose: () => dialog.remove() },
    h("form", { onsubmit: (e) => { e.preventDefault(); dialog.close(); } },
      h("h2", { text: title }),
      h("p", { class: "muted", text }),
      secret ? h("p", { class: "secret", text: secret }) : null,
      h("div", { class: "pw-actions" }, h("button", { class: "primary", type: "submit", text: "Færdig" }))));
  document.body.append(dialog);
  dialog.showModal();
}

function helpSection() {
  const sorted = [...state.people].sort((a, b) => a.display_name.localeCompare(b.display_name, "da"));
  const answered = new Set(state.progress.filter((p) => p.voted > 0).map((p) => p.user_id));
  const heirs = sorted.filter((p) => !p.is_admin);
  const voters = sorted.filter((p) => answered.has(p.id));
  const tools = [
    {
      name: "En har glemt sit kodeord",
      about: "Du får et nyt kodeord, som du giver videre. Personen kan selv skifte det bagefter.",
      open: "Lav nyt kodeord",
      title: "Nyt kodeord",
      text: "Det gamle kodeord holder op med at virke, og personen bliver logget ud. Svarene bliver stående.",
      button: "Lav nyt kodeord",
      people: heirs,
      run: async (target, why) => {
        const secret = newPassword();
        await must(db.rpc("set_user_password", { target, new_password: secret, why }));
        return { title: `Nyt kodeord til ${nameOf(target)}`, text: "Skriv det ned nu. Det vises kun denne ene gang.", secret };
      },
    },
    {
      name: "En er logget ind et forkert sted",
      about: "Logger personen ud på alle telefoner og computere.",
      open: "Log en person ud",
      title: "Log en person ud overalt",
      text: "Personen skal logge ind igen med sit kodeord. En side, der allerede er åben, kan virke i op til en time.",
      button: "Log ud",
      people: heirs,
      run: async (target, why) => {
        await must(db.rpc("sign_out_user", { target, why }));
        return { title: `${nameOf(target)} er logget ud`, text: "En side, der allerede er åben, kan virke i op til en time." };
      },
    },
    {
      name: "En vil begynde forfra",
      about: "Sletter alle personens svar. Du kan hente dem tilbage fra loggen, mens afstemningen er åben.",
      blocked: state.phase !== "voting" ? "Kan kun bruges, mens afstemningen er åben." : voters.length ? null : "Ingen har svaret på noget endnu.",
      open: "Nulstil svar",
      title: "Nulstil en persons svar",
      text: "Alle personens svar slettes. De andres svar røres ikke.",
      button: "Nulstil svar",
      danger: true,
      people: voters,
      run: async (target, why) => {
        const n = await must(db.rpc("reset_votes", { target, why }));
        return { title: "Svarene er nulstillet", text: `${n} svar fra ${nameOf(target)} er fjernet. De kan hentes tilbage fra loggen.` };
      },
    },
    {
      name: "Lodtrækningen skal gå om",
      about: "Fjerner resultatet og går tilbage til lukket afstemning. Svarene ændres ikke.",
      blocked: state.phase !== "drawn" ? "Der er ikke trukket lod endnu." : null,
      open: "Fortryd lodtrækningen",
      title: "Fortryd lodtrækningen",
      text: "Resultatet forsvinder for alle, og der skal trækkes lod igen om alle ting. Det nye resultat bliver et andet. Alle får at se, at du har fortrudt, og hvorfor.",
      button: "Fortryd lodtrækningen",
      danger: true,
      run: async (_, why) => {
        await must(db.rpc("undo_draw", { why }));
        return { title: "Lodtrækningen er fortrudt", text: "Afstemningen er lukket igen. Du kan trække lod eller genåbne afstemningen under Overblik." };
      },
    },
  ];
  return h("section", { class: "panel" },
    h("h2", { text: "Hvad driller?" }),
    h("ul", { class: "tools" }, tools.map((t) => h("li", {},
      h("div", {},
        h("strong", { text: t.name }),
        h("p", { class: "small muted", text: t.blocked ?? t.about })),
      h("button", { type: "button", text: t.open, disabled: Boolean(t.blocked), onclick: () => openToolDialog(t) })))));
}

function logText(e) {
  const who = e.target_name ?? "";
  return {
    close: "lukkede afstemningen",
    reopen: "genåbnede afstemningen",
    draw: "trak lod",
    undo_draw: "fortrød lodtrækningen",
    reset_votes: `nulstillede ${e.amount} svar fra ${who}`,
    restore_votes: `hentede ${e.amount} svar tilbage for ${who}`,
    set_password: `gav ${who} et nyt kodeord`,
    sign_out: `loggede ${who} ud overalt`,
    delete_item: `slettede tingen “${who}”`,
  }[e.action] ?? e.action;
}

function logSection(tools) {
  const canRestore = tools && state.phase === "voting";
  return h("section", { class: "panel" },
    tools ? h("h2", { text: "Log" }) : null,
    h("p", { class: "muted center", text: "Her står, hvad administratoren har gjort. Alle i familien kan se loggen, og ingen kan rette i den fra siden." }),
    state.log.length
      ? h("ul", { class: "tools log" }, state.log.map((e) => h("li", {},
          h("div", {},
            h("strong", { text: `${e.admin_name} ${logText(e)}` }),
            e.reason ? h("p", { class: "small", text: `Grund: ${e.reason}` }) : null,
            h("p", { class: "small muted", text: dateTime(e.at) })),
          canRestore && e.restorable
            ? h("button", { type: "button", text: "Hent svar tilbage", onclick: () => openToolDialog({
                title: `Hent svar tilbage for ${e.target_name}`,
                text: "De slettede svar kommer tilbage. Har personen svaret igen på nogle af tingene, beholdes de nye svar.",
                button: "Hent svar tilbage",
                run: async (_, why) => {
                  const n = await must(db.rpc("restore_votes", { entry: e.id, why }));
                  return { title: "Svarene er tilbage", text: `${n} svar er hentet tilbage for ${e.target_name}.` };
                },
              }) })
            : null)))
      : h("p", { class: "empty", text: "Der er ikke sket noget endnu." }));
}

function adminView() {
  const tabs = [["overblik", "Overblik"]];
  if (state.suggestions.length) tabs.push(["forslag", "Forslag"]);
  tabs.push(["ting", "Ting"]);
  if (state.phase === "voting") tabs.push(["tilfoej", "Tilføj"]);
  tabs.push(["hjaelp", "Hjælp"]);
  state.adminTab = tabs.some(([v]) => v === route().arg) ? route().arg : "overblik";
  const nav = () => h("div", { class: "toolbar-row center spaced" }, segments(tabs,
    state.adminTab,
    (v) => go("admin", v)));

  if (state.adminTab === "forslag") return [h("h1", { class: "admin-title", text: "Administration" }), ...suggestionsView(nav)];
  const body = {
    overblik: () => [phaseSection(), outcomeSection(), suggestionTile(), progressSection()],
    ting: () => [itemsSection()],
    tilfoej: () => [uploadSection()],
    hjaelp: () => [helpSection(), logSection(true)],
  }[state.adminTab]();
  return [h("h1", { class: "admin-title", text: "Administration" }), nav(), ...body];
}

// ---------------------------------------------------------------- opstart

function render() {
  singleKeys = null;
  sugKeys = null;
  const focused = [searchBox, adminSearch].find((el) => document.activeElement === el);
  if (!state.me) {
    root.replaceChildren(h("main", {},
      h("p", { class: "loading error", text: "Din konto har ingen profil. Kontakt administratoren." }),
      h("p", { class: "loading" }, h("button", { text: "Log ud", onclick: () => db.auth.signOut() }))));
    return;
  }
  let content;
  const { page, arg, sub } = route();
  const onlyMine = page === "oensker";
  if (page === "admin" && state.me.is_admin) content = adminView();
  else if (page === "log") content = [h("h1", { class: "admin-title", text: "Log" }), logSection(false)];
  else if (state.phase === "closed") content = closedView(onlyMine);
  else if (state.phase === "drawn") content = drawnView(onlyMine);
  else if (page === "naeste") content = singleView(null);
  else if (page === "kasse" && arg) content = sub === "en" ? singleView(arg) : boxView(arg);
  else if (onlyMine) content = wishesView();
  else if (page === "soeg") content = searchView();
  else content = homeView();
  const focus = state.phase === "voting" && (page === "naeste" || sub === "en");
  root.replaceChildren(header(), h("main", { class: focus ? "focus" : page === "admin" ? "admin" : "" }, content.flat().filter(Boolean)));
  document.body.classList.toggle("is-focus", focus);
  if (focused?.isConnected) focused.focus();
}

function start() {
  if (!cfg.url || !cfg.anonKey) {
    root.replaceChildren(h("p", { class: "loading", text: "Siden er ikke sat op endnu (config.js mangler Supabase-oplysninger)." }));
    return;
  }
  db = window.supabase.createClient(cfg.url, cfg.anonKey);

  db.auth.onAuthStateChange((event, session) => {
    // Supabase må ikke kaldes direkte inde i denne callback (den kan låse sig), derfor setTimeout.
    setTimeout(async () => {
      const wasUser = state.session?.user?.id;
      state.session = session;
      if (!session) {
        state.me = null;
        state.queue = null;
        state.cursor = null;
        state.search = "";
        state.category = null;
        hideToast();
        document.body.classList.remove("is-focus");
        state.loadedAt = 0;
        state.adminTab = "overblik";
        state.sugQueue = null;
        state.sugCursor = null;
        state.uploadReport = null;
        // Billeder og valg fra den forrige person må ikke blive liggende på en delt computer.
        for (const key of ["items", "votes", "results", "people", "progress", "activity", "log", "suggestions"]) state[key] = [];
        state.thumbs = new Map();
        state.full = new Map();
        for (const d of document.querySelectorAll("dialog")) d.remove();
        searchBox.value = "";
        adminSearch.value = "";
        singleKeys = null;
        renderLogin();
      } else if (session.user.id !== wasUser) {
        await refresh();
      }
    }, 0);
  });

  // Når man vender tilbage til siden, kan der være svaret fra en anden enhed, og afstemningen
  // kan være lukket eller trukket. Er man midt i at skrive, hentes der ikke igen, så teksten bliver.
  let checkedAt = 0;
  document.addEventListener("visibilitychange", async () => {
    if (document.hidden || !state.session || !state.loadedAt) return;
    const typing = document.activeElement?.closest?.("input, textarea");
    if (!typing && Date.now() - state.loadedAt > 50 * 60 * 1000) { refresh(); return; }
    if (Date.now() - Math.max(checkedAt, state.loadedAt) < 30 * 1000) return;
    checkedAt = Date.now();
    const { data } = await db.from("portal_state").select("*").single();
    if (data && state.session && data.phase !== state.phase) refresh();
  });
}

start();
