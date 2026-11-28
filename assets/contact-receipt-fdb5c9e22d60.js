// The receipt token identifies a form already submitted in this browser. Looking it
// up never resends the form or any notifications.
const brand = "petto";
const pixel = "1463326381880869";
const endpoint = "https://n8n.aleip.com/webhook/website-contact-receipt";
const pendingKey = brand + ".pendingContactReceipt";
const deliveryKey = brand + ".deliveredContactLeads";
const ttl = 24 * 60 * 60 * 1000;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let pendingInMemory;
let deliveredInMemory = {};

function read(storage, key) {
  try { return JSON.parse(window[storage].getItem(key)); } catch { return null; }
}
function save(storage, key, value) {
  try { window[storage].setItem(key, JSON.stringify(value)); } catch { /* Private browsing */ }
}
function remember(value) {
  pendingInMemory = value;
  save("sessionStorage", pendingKey, value);
}
function pending() {
  const p = pendingInMemory || read("sessionStorage", pendingKey);
  return p && Date.now() - p.at < ttl && /^[a-f0-9]{48}$/.test(p.token) ? p : null;
}
function receiptIsValid(row) {
  return row?.success === true && /^[1-9]\d+$/.test(row.task_id) &&
    Number(row.subtasks_created) === 27 && (!row.brand || row.brand === brand);
}
async function lookup(token) {
  const response = await fetch(endpoint, {
    method: "POST", mode: "cors", credentials: "omit", cache: "no-store",
    headers: {"Content-Type":"application/json"},
    body: JSON.stringify({brand, token}), signal: AbortSignal.timeout(8000)
  });
  if (!response.ok) throw new Error("回條查詢未完成");
  const row = await response.json();
  return receiptIsValid(row) && row.brand === brand ? row : null;
}
async function waitForReceipt(token, budgetMs) {
  const deadline = Date.now() + budgetMs;
  let delayMs = 1500;
  do {
    try {
      const row = await lookup(token);
      if (row) return row;
    } catch { /* The next lookup is read-only. */ }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(delayMs, remaining));
    delayMs = Math.min(12000, delayMs * 2);
  } while (Date.now() < deadline);
  throw new Error("官網尚未確認這筆填單");
}
function annotateLink(token) {
  const form = document.querySelector("#contact form") || document.querySelector("form");
  if (!form || form.querySelector("[data-receipt-link]")) return;
  const link = document.createElement("a");
  link.dataset.receiptLink = "";
  link.href = "/?contact=receipt";
  link.textContent = "重新查詢這筆填單的結果";
  link.style.cssText = "display:inline-block;margin:12px 0;text-decoration:underline";
  form.append(link);
}
export async function submitContactWithReceipt(data, sendForm, sendEmail, requireEmail) {
  const fields = Object.entries(data).sort(([a], [b]) => a.localeCompare(b));
  const bytes = new TextEncoder().encode(JSON.stringify(fields));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const fingerprint = Array.from(digest, n => n.toString(16).padStart(2, "0")).join("");
  const prior = pending();
  if (prior?.fingerprint === fingerprint) {
    annotateLink(prior.token);
    if (prior.emailFailed && requireEmail) throw new Error("Email 通知未確認");
    return waitForReceipt(prior.token, 30000);
  }
  const token = Array.from(crypto.getRandomValues(new Uint8Array(24)), n => n.toString(16).padStart(2,"0")).join("");
  const state = {token, fingerprint, at:Date.now()};
  remember(state);
  const email = Promise.resolve().then(sendEmail).then(() => true, () => false);
  let row;
  try {
    try { row = await sendForm({...data,receipt_token:token}); } catch { /* Check the committed receipt below. */ }
    if (!receiptIsValid(row)) row = await waitForReceipt(token, Math.max(10000, 150000 - (Date.now() - state.at)));
    if (requireEmail && !(await email)) {
      state.emailFailed = true;
      remember(state);
      throw new Error("Email 通知未確認");
    }
    return row;
  } catch (error) {
    annotateLink(token);
    throw error;
  }
}

async function trackLead(row) {
  if (!receiptIsValid(row)) return;
  const eventID = brand + "-contact-" + row.task_id;
  const deliver = async () => {
    const now = Date.now();
    const history = {...(read("localStorage", deliveryKey) || {}), ...deliveredInMemory};
    if (history[eventID] && now-history[eventID] < ttl) return;
    for (let i = 0; typeof window.fbq !== "function" && i < 40; i++) await sleep(200);
    if (typeof window.fbq !== "function") return;
    window.fbq("trackSingle", pixel, "Lead", {}, {eventID});
    if (brand === "hando") { try { window.gtag?.("event", "generate_lead", {form_name:"hando_contact"}); } catch {} }
    for (const [id, at] of Object.entries(history)) if (now-at >= ttl) delete history[id];
    history[eventID] = now;
    deliveredInMemory = history;
    save("localStorage", deliveryKey, history);
  };
  if (navigator.locks) await navigator.locks.request(eventID, deliver);
  else await deliver();
}
const confirmedKey = brand + ".confirmedContact";
export async function finishContact(row) {
  if (!receiptIsValid(row)) throw new Error("無效的填單回條");
  remember(null);
  if (brand === "petto" && location.pathname.replace(/\/+$/, "") !== "/thank-you") {
    save("sessionStorage", confirmedKey, {row, at:Date.now()});
    if (!read("sessionStorage", confirmedKey)) await trackLead(row);
    location.assign("/thank-you/?contact=confirmed");
    return;
  }
  try { await trackLead(row); } catch { /* The business inquiry has been received. */ }
}
async function recover() {
  if (brand === "petto" && location.pathname.replace(/\/+$/, "") === "/thank-you") {
    const confirmed = read("sessionStorage", confirmedKey);
    if (confirmed && Date.now()-confirmed.at < 300000 && receiptIsValid(confirmed.row)) {
      await trackLead(confirmed.row);
      save("sessionStorage", confirmedKey, null);
    }
    return;
  }
  const incoming = window.__websiteContactReceipt;
  delete window.__websiteContactReceipt;
  const p = pending();
  if (!incoming && !(new URLSearchParams(location.search).get("contact") === "receipt" && p)) {
    if (p) annotateLink(p.token);
    return;
  }
  const token = incoming || p.token;
  history.replaceState(null, "", location.pathname + "?contact=receipt");
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  status.style.cssText = "margin:0;padding:16px;text-align:center;background:#f1f6f7;color:#183c48;font:500 16px/1.5 system-ui";
  document.body.prepend(status);
  status.textContent = "正在查詢這筆填單的結果…";
  try {
    if (p?.token === token && p.emailFailed && brand === "petto") throw new Error("Email 通知未確認");
    const row = await waitForReceipt(token, incoming ? 0 : 30000);
    status.textContent = "我們已收到您的詢問，謝謝您。";
    await finishContact(row);
  } catch { status.textContent = "目前尚未確認這筆填單，請透過官網客服查詢。"; }
}
if (document.readyState === "complete") void recover();
else window.addEventListener("load", recover, {once:true});
