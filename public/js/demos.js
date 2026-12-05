const THEME_STORAGE_KEY = "wardgate_theme_v2";
const timers = new WeakMap();
let lastAnnouncement = "";

function getThemePreference() {
  const attr = document.documentElement.getAttribute("data-theme");
  if (attr === "light" || attr === "dark") return attr;
  return "system";
}

function syncThemeButtons() {
  const pref = getThemePreference();
  document.querySelectorAll("[data-theme-choice]").forEach((btn) => {
    const active = btn.dataset.themeChoice === pref;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-pressed", active ? "true" : "false");
  });
}

function applyThemePreference(pref) {
  const normalized = pref === "light" || pref === "dark" ? pref : "system";
  if (normalized === "light" || normalized === "dark") {
    document.documentElement.setAttribute("data-theme", normalized);
  } else {
    document.documentElement.removeAttribute("data-theme");
  }
  try {
    localStorage.setItem(THEME_STORAGE_KEY, normalized);
  } catch {}
  try {
    document.cookie = `${THEME_STORAGE_KEY}=${normalized}; path=/; max-age=31536000; SameSite=Lax`;
  } catch {}
  syncThemeButtons();
}

document.addEventListener("click", (event) => {
  const themeBtn = event.target.closest("[data-theme-choice]");
  if (!themeBtn) return;
  applyThemePreference(themeBtn.dataset.themeChoice);
});

window.matchMedia?.("(prefers-color-scheme: dark)").addEventListener("change", () => {
  syncThemeButtons();
});

syncThemeButtons();

function reportCopy(button, ok) {
  const tip = button.nextElementSibling;
  clearTimeout(timers.get(button));
  button.removeAttribute("data-copied");
  button.removeAttribute("data-failed");

  let message = ok ? "Copied" : "Copy failed";
  if (message === lastAnnouncement) {
    message += "\u00A0";
  }
  lastAnnouncement = message;

  if (tip) tip.textContent = "";
  void button.offsetWidth;
  button.setAttribute(ok ? "data-copied" : "data-failed", "");
  if (tip) {
    requestAnimationFrame(() => {
      tip.textContent = message;
    });
  }
  timers.set(
    button,
    setTimeout(() => {
      button.removeAttribute("data-copied");
      button.removeAttribute("data-failed");
      if (tip) tip.textContent = "";
    }, 2000)
  );
}

async function copyFromTarget(button, target) {
  const text = target.matches("input, textarea") ? target.value : target.innerText.trim();
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    reportCopy(button, true);
  } catch {
    reportCopy(button, false);
  }
}

if ("CommandEvent" in window) {
  document.addEventListener(
    "command",
    (event) => {
      if (event.command?.startsWith("--copy") && event.target) {
        copyFromTarget(event.source, event.target);
      }
    },
    true
  );
} else {
  document.addEventListener("click", (event) => {
    if (event.defaultPrevented) return;
    const button = event.target.closest('button[command^="--copy"]');
    if (!button) return;
    const target = document.getElementById(button.getAttribute("commandfor"));
    if (target) copyFromTarget(button, target);
  });
}

function shortAddr(addr) {
  if (!addr || addr.length < 12) return addr || "—";
  return `${addr.slice(0, 10)}…${addr.slice(-8)}`;
}

async function hydrateLiveCatalog() {
  const origin = window.location.origin;
  const slugToIds = {
    weather: { url: "url-weather", addr: "addr-weather", score: "score-weather", bal: "bal-weather" },
    "market-report": { url: "url-market", addr: "addr-market", score: "score-market", bal: "bal-market" },
    "cheap-signals": { url: "url-signals", addr: "addr-signals", score: "score-signals", bal: "bal-signals" },
    "bulk-data": { url: "url-bulk", addr: "addr-bulk", score: "score-bulk", bal: "bal-bulk" },
  };

  Object.entries(slugToIds).forEach(([slug, ids]) => {
    const urlEl = document.getElementById(ids.url);
    if (urlEl) urlEl.textContent = `${origin}/api/x402/demo/${slug}`;
  });

  try {
    const res = await fetch("/api/x402/demo", { headers: { Accept: "application/json" } });
    if (!res.ok) return;
    const catalog = await res.json();
    for (const item of catalog.sellers || []) {
      const ids = slugToIds[item.slug];
      if (!ids) continue;
      const addrEl = document.getElementById(ids.addr);
      if (addrEl && item.sellerAddress) {
        addrEl.textContent = shortAddr(item.sellerAddress);
        if (item.sellerExplorerUrl) addrEl.href = item.sellerExplorerUrl;
      }
      const scoreEl = document.getElementById(ids.score);
      if (scoreEl && item.onChainErc8004Score !== null) {
        scoreEl.textContent = `${item.onChainErc8004Score}/100`;
      }
      const balEl = document.getElementById(ids.bal);
      if (balEl && item.sellerReceivedBalanceTusd8 !== null) {
        balEl.textContent = item.sellerReceivedBalanceTusd8;
      }
    }
  } catch {
    // Keep static fallback metadata
  }
}

document.addEventListener("click", async (event) => {
  const probeBtn = event.target.closest("button[data-probe]");
  if (!probeBtn) return;
  const path = probeBtn.getAttribute("data-probe");
  const out = document.getElementById("probe-output");
  if (!out || !path) return;

  out.textContent = `Probing GET ${path} …`;
  try {
    const res = await fetch(path, { headers: { Accept: "application/json" } });
    const paymentReqB64 = res.headers.get("payment-required");
    let decodedHeader = null;
    if (paymentReqB64) {
      try {
        const bytes = Uint8Array.from(atob(paymentReqB64), (ch) => ch.charCodeAt(0));
        decodedHeader = JSON.parse(new TextDecoder().decode(bytes));
      } catch {
        decodedHeader = paymentReqB64;
      }
    }
    const body = await res.json().catch(() => ({}));
    out.textContent = JSON.stringify(
      {
        httpStatus: res.status,
        endpoint: `${window.location.origin}${path}`,
        decodedPaymentRequiredHeader: decodedHeader,
        responseBody: body,
      },
      null,
      2
    );
  } catch (err) {
    out.textContent = `Probe error: ${err.message || String(err)}`;
  }
});

hydrateLiveCatalog();
