import { ethers } from "./vendor/ethers.min.js";
import {
  ERC20_ABI,
  ERC8004_REGISTRY_ABI,
  ERC8004_REGISTRY_V2_ABI,
  MULTICALL3_ABI,
  WARDGATE_FACTORY_ABI,
  WARDGATE_VAULT_V2_ABI,
} from "./js/abis.js";
import { createAuditController } from "./js/audit.js";
import { decodeError } from "./js/errors.js";
import {
  createLocalVaultPQTree,
  exportEncryptedPQBackup,
  getLocalVaultPQStatus,
  hashSessionConfigParams,
  importEncryptedPQBackup,
  signInitialVaultSessionPQ,
  signVaultPQAction,
  VAULT_PQ_ACTIONS,
} from "./js/pq-wallet.js";
import { createWalletController } from "./js/wallet.js";
import { createIcon, hydrateDeclarativeIcons } from "./js/icons.js";
import {
  createAddressChip,
  createBadge,
  createButton,
  createCallout,
  createEmptyState,
  createFirewallStepper,
  createTableSkeleton,
  formatRelativeAge,
  renderScoreGauge,
  renderSyntaxJson,
  setButtonLoading,
  shortHash,
} from "./js/components.js";

const $ = (id) => document.getElementById(id);
const SIWE_STORAGE_KEY = "wardgate_siwe_session_v2";
const THEME_STORAGE_KEY = "wardgate_theme_v2";

const VIEW_META = {
  agent: { title: "Agent Lab", showSummary: true, showVaultStrip: true },
  policy: { title: "Vault & Policy", showSummary: true, showVaultStrip: true },
  mcp: { title: "AI Agents & MCP", showSummary: false, showVaultStrip: true },
  quarantine: { title: "Pending Approvals", showSummary: false, showVaultStrip: false },
  audit: { title: "Audit Log", showSummary: false, showVaultStrip: false },
  docs: { title: "Documentation", showSummary: false, showVaultStrip: false },
  "oauth-consent": { title: "OAuth 2.1 Vault Consent", showSummary: false, showVaultStrip: true },
};

const HOLD_REASON_LABELS = {
  0: "Low trust score",
  1: "Manual approval mode",
  2: "Above auto-approve ceiling",
  LOW_TRUST_SCORE: "Low trust score",
  MANUAL_MODE: "Manual approval mode",
  ABOVE_AUTO_CEILING: "Above auto-approve ceiling",
};

const state = {
  config: null,
  rpcProvider: null,
  wallet: null,
  walletState: null,
  audit: null,
  userVaults: [],
  activeVaultAddress: null,
  vaultOwner: null,
  paymentMode: 0,
  sessionKeys: [],
  selectedSessionKey: null,
  policyFormSessionKey: null,
  policyFormDirty: false,
  siweAuthenticated: false,
  siweAddress: null,
  siweToken: null,
  pairedAgents: [],
  offchainPayments: [],
  offchainByQId: new Map(),
  lastQuarantineRenderSig: null,
  lastAgentsRenderSig: null,
  lastAuditRenderSig: null,
  lastVaultSelectSig: null,
  lastSessionSelectSig: null,
  sessionActiveByKey: new Map(),
  refreshInFlight: false,
  lastOffchainSyncAt: 0,
  lastPairedMcpAgentId: null,
  lastPairedMcpToken: null,
  activeView: "agent",
  activePolicyTab: "liquidity",
  activeAuditFilter: "all",
  auditSearchQuery: "",
  auditVisibleLimit: 20,
  quarantineLoadedOnce: false,
  lastApprovedQuarantine: null,
  inspectedRepState: {
    address: null,
    allowlisted: false,
    denylisted: false,
  },
  policyMinScore: 70,
  cooldownLeft: 0,
  cooldownRule: 10,
  pendingQuarantineAction: null,
  drawerTriggerEl: null,
  lastTracePayload: null,
  lastMcpJsonText: "",
  lastMcpBundle: null,
  activeMcpTab: "oauth",
  oauthConsentContext: null,
  walletModalSelectedId: null,
  walletConnectPromise: null,
};

function toSafeBigInt(units, fallback = 0n) {
  if (typeof units === "bigint") return units;
  if (units === null || units === undefined || units === "") return fallback;
  try {
    return BigInt(units);
  } catch {
    return fallback;
  }
}

function fmtUsdSummary(units) {
  const num = Number(ethers.formatUnits(toSafeBigInt(units), 6));
  return `${num.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} tUSD8`;
}

function fmtUsdDetail(units) {
  const num = Number(ethers.formatUnits(toSafeBigInt(units), 6));
  return `${num.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 6 })} tUSD8`;
}

function fmtShortNum(units) {
  return Number(ethers.formatUnits(toSafeBigInt(units), 6)).toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function explorerAddress(addr) {
  return `${state.config.explorerUrl}/address/${addr}`;
}

function explorerTx(hash) {
  return `${state.config.explorerUrl}/tx/${hash}`;
}

async function copyText(value, label = "Value") {
  if (!value || value === "—") return;
  try {
    await navigator.clipboard.writeText(value);
    showToast("info", `${label} copied to clipboard.`);
  } catch {
    showToast("warning", `Could not access clipboard for ${label}.`);
  }
}

/* ==========================================================================
   Theme Management (Auto/Device default + persisted Auto / Light / Dark)
   ========================================================================== */
function readSavedTheme() {
  try {
    const ls = localStorage.getItem(THEME_STORAGE_KEY);
    if (ls === "system" || ls === "light" || ls === "dark") return ls;
  } catch {}
  try {
    const match = document.cookie.match(/(?:^|;\s*)wardgate_theme_v2=(system|light|dark)(?:;|$)/);
    if (match) return match[1];
  } catch {}
  return "system";
}

function writeSavedTheme(pref) {
  const normalized = pref === "light" || pref === "dark" ? pref : "system";
  try {
    localStorage.setItem(THEME_STORAGE_KEY, normalized);
  } catch {}
  try {
    document.cookie = `${THEME_STORAGE_KEY}=${normalized}; path=/; max-age=31536000; SameSite=Lax`;
  } catch {}
}

function getThemePreference() {
  const attr = document.documentElement.getAttribute("data-theme");
  if (attr === "light" || attr === "dark") return attr;
  return "system";
}

function getEffectiveTheme() {
  const pref = getThemePreference();
  if (pref === "light" || pref === "dark") return pref;
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function syncThemeUi() {
  const pref = getThemePreference();
  const effective = getEffectiveTheme();
  const iconName = pref === "system" ? "monitor" : pref === "dark" ? "moon" : "sun";
  const labelText = pref === "system" ? `Theme: Auto (${effective})` : pref === "dark" ? "Theme: Dark" : "Theme: Light";

  document.querySelectorAll("[data-theme-choice]").forEach((btn) => {
    const active = btn.dataset.themeChoice === pref;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-pressed", active ? "true" : "false");
  });

  const sidebarLabel = $("theme-toggle-label");
  if (sidebarLabel) sidebarLabel.textContent = labelText;

  ["btn-theme-toggle", "btn-mobile-theme"].forEach((id) => {
    const btn = $(id);
    if (!btn) return;
    btn.title = labelText;
    const oldSvg = btn.querySelector("svg");
    if (oldSvg) oldSvg.replaceWith(createIcon(iconName, id === "btn-mobile-theme" ? 18 : 20));
  });

  const ddLabel = $("dropdown-theme-label");
  if (ddLabel) ddLabel.textContent = labelText;
}

function applyThemePreference(pref, { persist = true } = {}) {
  const normalized = pref === "light" || pref === "dark" ? pref : "system";
  if (normalized === "light" || normalized === "dark") {
    document.documentElement.setAttribute("data-theme", normalized);
  } else {
    document.documentElement.removeAttribute("data-theme");
  }
  if (persist) writeSavedTheme(normalized);
  syncThemeUi();
}

function cycleTheme() {
  const order = ["system", "light", "dark"];
  const idx = order.indexOf(getThemePreference());
  applyThemePreference(order[(idx + 1) % order.length]);
}

function initTheme() {
  try {
    const url = new URL(window.location.href);
    if (url.searchParams.has("theme")) {
      url.searchParams.delete("theme");
      window.history.replaceState({}, "", url.pathname + url.search + url.hash);
    }
  } catch {}

  applyThemePreference(readSavedTheme(), { persist: false });

  window.matchMedia?.("(prefers-color-scheme: dark)").addEventListener?.("change", syncThemeUi);
  window.addEventListener("storage", (e) => {
    if (e.key === THEME_STORAGE_KEY) {
      applyThemePreference(readSavedTheme(), { persist: false });
    }
  });
}

/* ==========================================================================
   Toast Notifications (Bottom-right desktop · bottom-center mobile)
   Auto-dismiss 4s · Hover/focus pauses · Errors persist until dismissed
   ========================================================================== */
const TOAST_AUTO_MS = 4000;
const activeToasts = [];

function dismissToast(record) {
  if (!record || record.closing) return;
  record.closing = true;
  clearTimeout(record.timerId);
  const idx = activeToasts.indexOf(record);
  if (idx !== -1) activeToasts.splice(idx, 1);
  record.el.classList.add("is-closing");
  setTimeout(() => record.el.remove(), 160);
}

function showToast(kind, message, txHash = null, titleOverride = null) {
  const region = $("toast-region");
  if (!region) return;

  while (activeToasts.length >= 3) {
    dismissToast(activeToasts[0]);
  }

  const tone = kind === "error" ? "danger" : kind === "success" || kind === "warning" ? kind : "info";
  const title =
    titleOverride ||
    (tone === "success" ? "Confirmed" : tone === "warning" ? "Attention" : tone === "danger" ? "Action blocked" : "Update");
  const iconName =
    tone === "success" ? "checkCircle" : tone === "warning" ? "alertTriangle" : tone === "danger" ? "xCircle" : "info";

  const toastEl = document.createElement("div");
  toastEl.className = `wg-toast wg-toast--${tone}`;
  toastEl.setAttribute("role", tone === "danger" ? "alert" : "status");

  const iconWrap = document.createElement("span");
  iconWrap.className = "wg-toast__icon";
  iconWrap.appendChild(createIcon(iconName, 20));

  const content = document.createElement("div");
  content.className = "wg-toast__content";

  const titleEl = document.createElement("div");
  titleEl.className = "wg-toast__title";
  titleEl.textContent = title;

  const msgEl = document.createElement("div");
  msgEl.className = "wg-toast__msg";
  msgEl.textContent = message;

  content.append(titleEl, msgEl);

  if (txHash && state.config?.explorerUrl) {
    const link = document.createElement("a");
    link.href = explorerTx(txHash);
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.className = "wg-toast__link";
    const span = document.createElement("span");
    span.textContent = "View transaction";
    link.append(span, createIcon("externalLink", 14));
    content.appendChild(link);
  }

  const record = {
    el: toastEl,
    remainingMs: TOAST_AUTO_MS,
    startedAt: performance.now(),
    timerId: null,
    paused: false,
    closing: false,
  };

  const closeBtn = createButton({
    variant: "tertiary",
    icon: "x",
    ariaLabel: "Dismiss notification",
    onClick: () => dismissToast(record),
  });
  closeBtn.classList.add("wg-btn--icon");

  toastEl.append(iconWrap, content, closeBtn);
  region.appendChild(toastEl);
  activeToasts.push(record);

  if (tone !== "danger") {
    const schedule = () => {
      clearTimeout(record.timerId);
      record.startedAt = performance.now();
      record.timerId = setTimeout(() => {
        if (toastEl.matches(":hover") || toastEl.contains(document.activeElement)) return;
        dismissToast(record);
      }, Math.max(300, record.remainingMs));
    };
    const pause = () => {
      if (record.paused || record.closing) return;
      record.paused = true;
      record.remainingMs = Math.max(400, record.remainingMs - (performance.now() - record.startedAt));
      clearTimeout(record.timerId);
    };
    const resume = () => {
      if (!record.paused || record.closing) return;
      record.paused = false;
      schedule();
    };
    toastEl.addEventListener("pointerenter", pause);
    toastEl.addEventListener("pointerleave", resume);
    toastEl.addEventListener("focusin", pause);
    toastEl.addEventListener("focusout", (e) => {
      if (!toastEl.contains(e.relatedTarget)) resume();
    });
    schedule();
  }
}

/* ==========================================================================
   Form Validation & :user-invalid ARIA Sync (validate-input-after-interaction)
   ========================================================================== */
function initFormValidationSync() {
  const announcer = $("a11y-announcer");
  const supportsNative = CSS.supports?.("selector(:user-invalid)") ?? false;
  const dirtyState = new WeakMap();
  const flagged = new WeakSet();
  const announced = new WeakSet();
  let timer;
  let lastField;

  const linkError = (el, shown) => {
    const errorId = el.dataset?.error;
    if (!errorId) return;
    const ids = (el.getAttribute("aria-describedby") || "")
      .split(/\s+/)
      .filter((id) => id && id !== errorId);
    if (shown) ids.push(errorId);
    if (ids.length) el.setAttribute("aria-describedby", ids.join(" "));
    else el.removeAttribute("aria-describedby");
  };

  const syncAria = (el, shouldAnnounce = false) => {
    if (!el?.matches?.("input, select, textarea")) return;
    const invalid = supportsNative
      ? el.matches(":user-invalid")
      : el.classList.contains("user-invalid-fallback");

    if (invalid) {
      el.setAttribute("aria-invalid", "true");
      linkError(el, true);
      flagged.add(el);
      if (shouldAnnounce && !announced.has(el) && el.dataset?.error) {
        announced.add(el);
        const errNode = document.getElementById(el.dataset.error);
        if (errNode && announcer) {
          clearTimeout(timer);
          announcer.textContent = "";
          lastField = el;
          timer = setTimeout(() => {
            announcer.textContent = errNode.textContent.trim();
          }, 450);
        }
      }
    } else if (flagged.has(el) || el.getAttribute("aria-invalid") !== "true") {
      el.setAttribute("aria-invalid", "false");
      linkError(el, false);
      flagged.delete(el);
      announced.delete(el);
      if (lastField === el && announcer) {
        clearTimeout(timer);
        announcer.textContent = "";
      }
    }
  };

  document.querySelectorAll("input, select, textarea").forEach((el) => {
    if (!el.hasAttribute("aria-invalid")) el.setAttribute("aria-invalid", "false");
  });

  const updateFallback = (el) => {
    if (supportsNative || !el?.checkValidity) return;
    const ok = el.validity.valid;
    el.classList.toggle("user-invalid-fallback", !ok);
  };

  document.addEventListener(
    "blur",
    (e) => {
      const el = e.target;
      if (!supportsNative && el?.matches?.("input, select, textarea")) {
        const st = dirtyState.get(el) || { interacted: false, blurred: false };
        st.blurred = true;
        dirtyState.set(el, st);
        if (st.interacted) updateFallback(el);
      }
      syncAria(el, true);
    },
    true
  );

  document.addEventListener("input", (e) => {
    const el = e.target;
    if (!supportsNative && el?.matches?.("input, select, textarea")) {
      const st = dirtyState.get(el) || { interacted: false, blurred: false };
      st.interacted = true;
      dirtyState.set(el, st);
      if (st.blurred) updateFallback(el);
    }
    if (el?.hasAttribute?.("aria-invalid")) syncAria(el);
  });

  document.addEventListener(
    "change",
    (e) => {
      const el = e.target;
      if (!supportsNative && el?.matches?.("input, select, textarea")) {
        const st = dirtyState.get(el) || { interacted: false, blurred: false };
        st.interacted = true;
        dirtyState.set(el, st);
        if (st.blurred) updateFallback(el);
      }
      syncAria(el, true);
    },
    true
  );

  document.addEventListener(
    "invalid",
    (e) => {
      const el = e.target;
      if (!supportsNative && el?.classList) {
        dirtyState.set(el, { interacted: true, blurred: true });
        el.classList.add("user-invalid-fallback");
      }
      announced.add(el);
      syncAria(el);
    },
    true
  );

  document.addEventListener(
    "reset",
    (e) => {
      const form = e.target;
      setTimeout(() => {
        for (const el of form.elements || []) {
          dirtyState.delete(el);
          el.classList?.remove("user-invalid-fallback");
          syncAria(el);
        }
      });
    },
    true
  );
}

function validateFormWithFocus(form) {
  if (form.checkValidity()) return true;
  const firstInvalid = form.querySelector(":invalid");
  if (firstInvalid) {
    firstInvalid.focus();
    const label = form.querySelector(`label[for="${firstInvalid.id}"]`)?.textContent?.trim() || "Input";
    const msg = firstInvalid.validationMessage || "Please enter a valid value.";
    showToast("warning", `${label}: ${msg}`, null, "Check form fields");
  }
  return false;
}

/* ==========================================================================
   Native Modal Dialog Helpers (per modern-web-guidance dialog guide)
   ========================================================================== */
function openAccessibleModal(dialogEl) {
  if (!dialogEl) return;
  if (!dialogEl.open) dialogEl.showModal();
  if (dialogEl.id === "wallet-connect-dialog") {
    dialogEl.focus();
  }
}

function closeAccessibleModal(dialogEl) {
  if (!dialogEl) return;
  if (dialogEl.open) dialogEl.close();
}

function initDialogLightDismissFallback() {
  if ("closedBy" in HTMLDialogElement.prototype) return;
  const outside = (e, dialog) => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
    let pressedOutside = false;
    dialog.addEventListener("pointerdown", (e) => {
      pressedOutside = outside(e, dialog);
    });
    dialog.addEventListener("pointerup", (e) => {
      if (pressedOutside && outside(e, dialog)) dialog.close();
    });
  }
}

/* ==========================================================================
   SIWE Session Persistence & Authenticated API Fetch
   ========================================================================== */
function loadStoredSiwe() {
  try {
    const raw = sessionStorage.getItem(SIWE_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (parsed?.token && parsed?.address) {
      state.siweToken = parsed.token;
      state.siweAddress = parsed.address;
      state.siweAuthenticated = true;
    }
  } catch {}
}

function saveStoredSiwe(token, address) {
  state.siweToken = token;
  state.siweAddress = address;
  state.siweAuthenticated = Boolean(token && address);
  try {
    if (state.siweAuthenticated) {
      sessionStorage.setItem(SIWE_STORAGE_KEY, JSON.stringify({ token, address }));
    } else {
      sessionStorage.removeItem(SIWE_STORAGE_KEY);
    }
  } catch {}
  updateSiweUi();
}

function isSiweMatchingWallet() {
  const account = state.walletState?.account;
  return Boolean(
    state.siweAuthenticated &&
      account &&
      state.siweAddress &&
      account.toLowerCase() === state.siweAddress.toLowerCase()
  );
}

function updateSiweUi() {
  const slot = $("siwe-status-slot");
  const btn = $("btn-siwe-signin");
  if (!slot || !btn) return;

  const activeMatch = isSiweMatchingWallet();
  slot.replaceChildren(createBadge(activeMatch ? "Signed in" : "Not signed in", activeMatch ? "success" : "neutral"));
  btn.textContent = activeMatch ? "Sign out" : "Sign in (gasless)";
}

async function apiFetch(url, options = {}) {
  const headers = new Headers(options.headers || {});
  if (state.siweToken) {
    headers.set("X-WardGate-Session", state.siweToken);
  }
  if (options.body && typeof options.body === "object" && !(options.body instanceof FormData)) {
    headers.set("Content-Type", "application/json");
  }
  const resp = await fetch(url, {
    credentials: "same-origin",
    ...options,
    headers,
    body:
      options.body && typeof options.body === "object" && !(options.body instanceof FormData)
        ? JSON.stringify(options.body)
        : options.body,
  });
  const json = await resp.json().catch(() => ({}));
  return { status: resp.status, ok: resp.ok, json };
}

async function ensureSiweAuthenticated() {
  const signer = await requireSigner();
  const ws = state.wallet.getState();
  if (isSiweMatchingWallet()) return true;

  const nonceRes = await apiFetch(`/api/auth?action=nonce&address=${encodeURIComponent(ws.account)}`);
  if (!nonceRes.ok || !nonceRes.json.message) {
    throw new Error(nonceRes.json?.error || "Failed to generate SIWE challenge.");
  }

  showToast("info", "Sign the gasless EIP-4361 message in your wallet to enable MCP cloud sync.");
  const signature = await signer.signMessage(nonceRes.json.message);

  const verifyRes = await apiFetch("/api/auth", {
    method: "POST",
    body: {
      action: "verify",
      message: nonceRes.json.message,
      signature,
    },
  });

  if (!verifyRes.ok || !verifyRes.json.ok) {
    throw new Error(verifyRes.json?.error || "SIWE signature verification failed.");
  }

  saveStoredSiwe(verifyRes.json.sessionToken, verifyRes.json.address);
  return true;
}

async function logoutSiwe() {
  await apiFetch("/api/auth", { method: "POST", body: { action: "logout" } }).catch(() => {});
  saveStoredSiwe(null, null);
  state.pairedAgents = [];
  state.offchainPayments = [];
  state.offchainByQId.clear();
  renderMcpAgentsTable();
}

/* ==========================================================================
   Navigation & Sub-Tabs
   ========================================================================== */
function switchView(viewName, { preserveScroll = false } = {}) {
  if (!VIEW_META[viewName]) return;
  state.activeView = viewName;

  document.querySelectorAll("[data-view]").forEach((btn) => {
    const active = btn.dataset.view === viewName;
    btn.classList.toggle("is-active", active);
    if (active) btn.setAttribute("aria-current", "page");
    else btn.removeAttribute("aria-current");
  });

  document.querySelectorAll(".wg-view").forEach((section) => {
    section.hidden = section.id !== `view-${viewName}`;
  });

  const viewTitle = VIEW_META[viewName].title;
  $("topbar-title").textContent = viewTitle;
  document.title = `${viewTitle} | WardGate — AI Payment Firewall & MCP Gateway`;
  $("lab-lead").hidden = viewName !== "agent";
  $("vault-context-strip").hidden = !VIEW_META[viewName].showVaultStrip;
  $("vault-summary-card").hidden = !VIEW_META[viewName].showSummary;
  closeAllPopovers();
  if (!preserveScroll) {
    window.scrollTo({ top: 0, behavior: "instant" });
  }
}

function switchPolicyTab(tabName) {
  state.activePolicyTab = tabName;
  document.querySelectorAll("[data-policy-tab]").forEach((btn) => {
    const active = btn.dataset.policyTab === tabName;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-selected", active ? "true" : "false");
    btn.tabIndex = active ? 0 : -1;
  });
  document.querySelectorAll(".wg-policy-panel").forEach((panel) => {
    panel.hidden = panel.id !== `policy-tab-${tabName}`;
  });
}

function switchMcpTab(tabName) {
  const next = tabName === "bearer" ? "bearer" : "oauth";
  state.activeMcpTab = next;
  document.querySelectorAll("[data-mcp-tab]").forEach((btn) => {
    const active = btn.dataset.mcpTab === next;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-selected", active ? "true" : "false");
    btn.tabIndex = active ? 0 : -1;
  });
  const oauthPanel = $("mcp-panel-oauth");
  const bearerPanel = $("mcp-panel-bearer");
  if (oauthPanel) oauthPanel.hidden = next !== "oauth";
  if (bearerPanel) bearerPanel.hidden = next !== "bearer";
}

function wireAccessibleTablistArrows(selector, activateFn) {
  const tabs = Array.from(document.querySelectorAll(selector));
  tabs.forEach((tab, idx) => {
    const selected = tab.getAttribute("aria-selected") === "true";
    tab.tabIndex = selected ? 0 : -1;
    tab.addEventListener("keydown", (e) => {
      if (!["ArrowRight", "ArrowLeft", "Home", "End"].includes(e.key)) return;
      e.preventDefault();
      let nextIdx = idx;
      if (e.key === "ArrowRight") nextIdx = (idx + 1) % tabs.length;
      else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + tabs.length) % tabs.length;
      else if (e.key === "Home") nextIdx = 0;
      else if (e.key === "End") nextIdx = tabs.length - 1;
      const targetTab = tabs[nextIdx];
      targetTab.focus();
      activateFn(targetTab);
    });
  });
}

/* ==========================================================================
   Smart Contract Helpers (Factory, Vault V2, Registry V2, tUSD8, Multicall3)
   ========================================================================== */
const LEGACY_VAULT_V20_ABI = [
  "function getVaultSnapshot(address sessionKey) view returns ((address vaultOwner, uint8 paymentMode, uint256 vaultTotal, uint256 vaultAvailable, uint256 reservedQuarantine, uint256 pendingQuarantineCount, uint256 totalQuarantineCount, uint256 sessionKeyCount, (bool activeNow, bool allowlistOnly, bool requirePreApprovedIntent, uint8 minReputationScore, uint64 expiresAt, uint64 cooldownSeconds, uint64 cooldownRemaining, uint64 dayResetAt, uint64 weekResetAt, uint64 monthResetAt, uint256 maxPerTx, uint256 autoApproveMaxTx, uint256 dailyCap, uint256 effectiveSpentDay, uint256 remainingDay, uint256 weeklyCap, uint256 effectiveSpentWeek, uint256 remainingWeek, uint256 monthlyCap, uint256 effectiveSpentMonth, uint256 remainingMonth) session))",
  "function withdraw(address to, uint256 amount)",
  "function setPaymentMode(uint8 newMode)",
  "function configureSession((address sessionKey, uint64 expiresAt, uint64 cooldownSeconds, uint8 minReputationScore, uint256 maxPerTx, uint256 autoApproveMaxTx, uint256 dailyCap, uint256 weeklyCap, uint256 monthlyCap, bool allowlistOnly, bool requirePreApprovedIntent) cfg)",
  "function setRecipientAllowlist(address recipient, bool allowed)",
  "function setRecipientDenylist(address recipient, bool denied)",
  "function approveIntent(bytes32 intentHash)",
  "function approveQuarantined(uint256 qId)",
];
const legacyV20SnapshotIface = new ethers.Interface(LEGACY_VAULT_V20_ABI);

function isV2RegistryAvailable() {
  return Boolean(state.config?.registryV2Address && ethers.isAddress(state.config.registryV2Address));
}

function getReadContracts(vaultOverride = state.activeVaultAddress) {
  const p = state.rpcProvider;
  const factory = ethers.isAddress(state.config.vaultFactoryAddress)
    ? new ethers.Contract(state.config.vaultFactoryAddress, WARDGATE_FACTORY_ABI, p)
    : null;
  const vault =
    vaultOverride && ethers.isAddress(vaultOverride)
      ? new ethers.Contract(vaultOverride, WARDGATE_VAULT_V2_ABI, p)
      : null;
  const registry = isV2RegistryAvailable()
    ? new ethers.Contract(state.config.registryV2Address, ERC8004_REGISTRY_V2_ABI, p)
    : ethers.isAddress(state.config.registryAddress)
      ? new ethers.Contract(state.config.registryAddress, ERC8004_REGISTRY_ABI, p)
      : null;
  const tusd8 = new ethers.Contract(state.config.tusd8Address, ERC20_ABI, p);
  const multicall = ethers.isAddress(state.config.multicall3Address)
    ? new ethers.Contract(state.config.multicall3Address, MULTICALL3_ABI, p)
    : null;

  return { factory, vault, registry, tusd8, multicall };
}

async function requireSigner() {
  if (!state.walletState?.connected) {
    await openWalletConnectModal({ awaitConnection: true });
  }
  const ws = state.wallet.getState();
  if (!ws.isCorrectNetwork) {
    await state.wallet.switchNetwork();
  }
  const updated = state.wallet.getState();
  if (!updated.signer) {
    throw new Error("Connect a desktop Web3 wallet on QDay Aevum Testnet (Chain 44005).");
  }
  return updated.signer;
}

function requireActiveVaultAddress() {
  if (!state.activeVaultAddress || !ethers.isAddress(state.activeVaultAddress)) {
    throw new Error("Create or select your personal WardGate smart vault first.");
  }
  return state.activeVaultAddress;
}

function getWriteContracts(signer, vaultAddr = state.activeVaultAddress) {
  const factory = ethers.isAddress(state.config.vaultFactoryAddress)
    ? new ethers.Contract(state.config.vaultFactoryAddress, WARDGATE_FACTORY_ABI, signer)
    : null;
  const vault =
    vaultAddr && ethers.isAddress(vaultAddr)
      ? new ethers.Contract(vaultAddr, WARDGATE_VAULT_V2_ABI, signer)
      : null;
  const registry = isV2RegistryAvailable()
    ? new ethers.Contract(state.config.registryV2Address, ERC8004_REGISTRY_V2_ABI, signer)
    : ethers.isAddress(state.config.registryAddress)
      ? new ethers.Contract(state.config.registryAddress, ERC8004_REGISTRY_ABI, signer)
      : null;
  const tusd8 = new ethers.Contract(state.config.tusd8Address, ERC20_ABI, signer);
  return { factory, vault, registry, tusd8 };
}

async function waitTxConfirmed(tx) {
  if (state.rpcProvider && tx?.hash) {
    const rec = await state.rpcProvider.waitForTransaction(tx.hash, 1, 90000);
    if (rec) {
      if (Number(rec.status) === 0) {
        const err = new Error(`Transaction reverted on-chain (${tx.hash}).`);
        err.code = "CALL_EXCEPTION";
        err.receipt = rec;
        throw err;
      }
      return rec;
    }
  }
  return tx.wait();
}

async function signVaultActionEncoded(vaultAddr, actionName, types, values) {
  const { vault: vaultRead } = getReadContracts(vaultAddr);
  if (!vaultRead) {
    throw new Error("Active WardGate smart vault read instance is unavailable.");
  }
  const paramsHash = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(types, values));
  const proof = await signVaultPQAction({
    chainId: state.config.chainId,
    vaultAddress: vaultAddr,
    vaultContract: vaultRead,
    actionTag: ethers.id(actionName),
    paramsHash,
  });
  if (proof.remainingLeaves <= 4) {
    showToast(
      "warning",
      `Only ${proof.remainingLeaves} one-time WOTS+ signatures remain in your current tree. Rotate your Post-Quantum Root soon.`
    );
  }
  return proof.encoded;
}

async function refreshPQStatusUi(snap) {
  const badgeSlot = $("pq-device-badge-slot");
  const rootSlot = $("pq-active-root-slot");
  const verSlot = $("pq-verifier-slot");
  const nonceEl = $("pq-nonce-text");
  const remEl = $("pq-leaves-remaining-text");
  const progEl = $("pq-leaves-progress");
  if (!badgeSlot || !rootSlot || !verSlot || !nonceEl || !remEl || !progEl) return;

  if (!state.activeVaultAddress || !snap?.pqRoot || snap.pqRoot === ethers.ZeroHash) {
    badgeSlot.replaceChildren(
      createBadge(state.activeVaultAddress ? "Legacy V2.0 (ECDSA only)" : "No vault selected", "neutral")
    );
    rootSlot.textContent = "—";
    verSlot.textContent = "—";
    nonceEl.textContent = "—";
    remEl.textContent = state.activeVaultAddress
      ? "Deploy or select a PQ vault for WOTS+ Merkle protection"
      : "—";
    progEl.max = 64;
    progEl.value = 0;
    return;
  }

  rootSlot.replaceChildren(
    createAddressChip(snap.pqRoot, {
      label: "PQ Merkle root",
      onCopy: () => showToast("info", "Active PQ Merkle root copied."),
    })
  );
  verSlot.replaceChildren(
    createAddressChip(snap.pqVerifier, {
      explorerUrl: ethers.isAddress(snap.pqVerifier) ? explorerAddress(snap.pqVerifier) : null,
      label: "WotsMerkleVerifier",
      onCopy: () => showToast("info", "WotsMerkleVerifier address copied."),
    })
  );
  nonceEl.textContent = String(snap.pqNonce);

  const { vault: vaultRead } = getReadContracts(state.activeVaultAddress);
  const local = await getLocalVaultPQStatus({
    chainId: state.config.chainId,
    vaultAddress: state.activeVaultAddress,
    onChainRoot: snap.pqRoot,
    vaultReadContract: vaultRead,
  });

  if (local.hasLocalKey) {
    badgeSlot.replaceChildren(
      createBadge(
        local.remainingLeaves > 4 ? "Device WOTS+ key ready" : `Low keys (${local.remainingLeaves} left)`,
        local.remainingLeaves > 4 ? "success" : "warning"
      )
    );
    remEl.textContent = `${local.remainingLeaves} / ${local.leafCount} unused (height ${local.height})`;
    progEl.max = local.leafCount;
    progEl.value = local.remainingLeaves;
  } else {
    badgeSlot.replaceChildren(createBadge("Key not on this browser", "warning"));
    remEl.textContent = "Import encrypted backup (.json) on this device";
    progEl.max = 64;
    progEl.value = 0;
  }
}

async function resolvePermitDomain(tusd8Read, chainId, tokenAddress) {
  const checksumToken = ethers.getAddress(tokenAddress);
  const numericChainId = Number(chainId);

  // 1. Prefer ERC-5267 eip712Domain() when exposed by the token contract
  try {
    const eip5267 = await tusd8Read.eip712Domain();
    if (eip5267?.name && eip5267?.version) {
      return {
        name: String(eip5267.name),
        version: String(eip5267.version),
        chainId: Number(eip5267.chainId || numericChainId),
        verifyingContract: ethers.getAddress(eip5267.verifyingContract || checksumToken),
      };
    }
  } catch {
    // Token does not implement ERC-5267; fall through to name() + version() + DOMAIN_SEPARATOR()
  }

  const [tokenName, detectedVersion, onChainDomainSep] = await Promise.all([
    tusd8Read.name(),
    tusd8Read.version().catch(() => null),
    tusd8Read.DOMAIN_SEPARATOR().catch(() => null),
  ]);

  const candidateVersions = Array.from(
    new Set([detectedVersion, "1", "2"].filter((v) => typeof v === "string" && v.trim() !== ""))
  );

  if (onChainDomainSep && /^0x[0-9a-fA-F]{64}$/.test(String(onChainDomainSep))) {
    const targetSep = String(onChainDomainSep).toLowerCase();
    for (const ver of candidateVersions) {
      const domain = {
        name: tokenName,
        version: ver,
        chainId: numericChainId,
        verifyingContract: checksumToken,
      };
      if (ethers.TypedDataEncoder.hashDomain(domain).toLowerCase() === targetSep) {
        return domain;
      }
    }
    throw new Error(
      "Could not match this token's on-chain EIP-2612 DOMAIN_SEPARATOR. Uncheck 1-step Permit and use 2-step Approve + Deposit instead."
    );
  }

  return {
    name: tokenName,
    version: detectedVersion || "1",
    chainId: numericChainId,
    verifyingContract: checksumToken,
  };
}

/* ==========================================================================
   Popovers & Wallet UI (RainbowKit-style EIP-6963 Desktop Modal)
   ========================================================================== */
function closeMenuPopovers() {
  document.querySelectorAll(".wg-menu-popover").forEach((p) => (p.hidden = true));
  document.querySelectorAll('[aria-haspopup="menu"]').forEach((btn) => btn.setAttribute("aria-expanded", "false"));
}

function positionFloatingPopover(anchorEl, popoverEl) {
  popoverEl.hidden = false;
  const anchor = anchorEl.getBoundingClientRect();
  const popWidth = popoverEl.offsetWidth || 184;
  const popHeight = popoverEl.offsetHeight || 48;
  const margin = 12;
  const gap = 6;
  const mobileNavSafe = window.innerWidth <= 720 ? 72 : margin;

  let left = anchor.right - popWidth;
  left = Math.max(margin, Math.min(window.innerWidth - popWidth - margin, left));

  let top = anchor.bottom + gap;
  if (top + popHeight > window.innerHeight - mobileNavSafe) {
    top = Math.max(margin, anchor.top - popHeight - gap);
  }

  popoverEl.style.left = `${Math.round(left)}px`;
  popoverEl.style.top = `${Math.round(top)}px`;
}

function closeAllPopovers() {
  const netPop = $("net-popover");
  if (netPop) netPop.hidden = true;
  $("btn-net-status")?.setAttribute("aria-expanded", "false");
  const walletDd = $("wallet-dropdown");
  if (walletDd) walletDd.hidden = true;
  $("btn-wallet-chip")?.setAttribute("aria-expanded", "false");
  closeMenuPopovers();
}

function updateWalletUi(ws) {
  state.walletState = ws;
  const connectBtn = $("btn-connect");
  const connectLabel = $("btn-connect-label");
  const connectedWrap = $("wallet-connected-wrap");
  const switchBtn = $("btn-switch-net");
  const chipIcon = $("wallet-chip-icon");

  if (!ws.connected) {
    connectBtn.hidden = false;
    connectLabel.textContent = "Connect wallet";
    connectedWrap.hidden = true;
    if (chipIcon) chipIcon.hidden = true;
    $("sum-wallet-bal").textContent = "Not connected";
    $("sum-wallet-bal").classList.add("is-muted");
    $("sum-wallet-sub").textContent = "Read-only mode";
    updateSiweUi();
    return;
  }

  connectBtn.hidden = true;
  connectedWrap.hidden = false;
  if (chipIcon) {
    if (ws.walletIcon) {
      chipIcon.src = ws.walletIcon;
      chipIcon.alt = ws.walletName || "Wallet";
      chipIcon.hidden = false;
    } else {
      chipIcon.hidden = true;
    }
  }
  $("wallet-address-text").textContent = shortHash(ws.account);
  $("wallet-chain-dot").classList.toggle("is-warning", !ws.isCorrectNetwork);
  switchBtn.hidden = Boolean(ws.isCorrectNetwork);

  const isOwner = Boolean(state.vaultOwner && ws.account.toLowerCase() === state.vaultOwner.toLowerCase());
  const walletSuffix = ws.walletName ? ` · ${ws.walletName}` : "";
  const roleLabel = !ws.isCorrectNetwork
    ? `Wrong network (Chain ${ws.chainId})${walletSuffix}`
    : state.activeVaultAddress
      ? isOwner
        ? `Vault owner${walletSuffix}`
        : `Connected (non-owner)${walletSuffix}`
      : `No vault yet${walletSuffix}`;
  $("wallet-dropdown-role").textContent = roleLabel;

  $("wallet-dropdown-chip-slot").replaceChildren(
    createAddressChip(ws.account, {
      explorerUrl: state.config?.explorerUrl ? explorerAddress(ws.account) : null,
      label: "wallet address",
      onCopy: () => showToast("info", "Wallet address copied to clipboard."),
    })
  );
  updateSiweUi();
}

function renderWalletStage(mode, walletEntry = null, errorMessage = "") {
  const root = $("wallet-modal-stage");
  if (!root) return;

  if (mode === "connecting" && walletEntry) {
    const wrap = document.createElement("div");
    wrap.className = "wg-wallet-stage";

    const hero = document.createElement("div");
    hero.className = "wg-wallet-stage__hero is-connecting";
    const img = document.createElement("img");
    img.src = walletEntry.icon;
    img.alt = walletEntry.name;
    hero.appendChild(img);

    const h = document.createElement("h3");
    h.className = "wg-wallet-stage__heading";
    h.textContent = `Opening ${walletEntry.name}…`;

    const p = document.createElement("p");
    p.className = "wg-wallet-stage__desc";
    p.textContent = "Confirm the connection request in your browser extension to switch to QDay Aevum (Chain 44005).";

    const actions = document.createElement("div");
    actions.className = "wg-wallet-stage__actions";
    actions.appendChild(
      createButton({
        label: "Back",
        variant: "secondary",
        size: "sm",
        onClick: () => {
          state.walletModalSelectedId = null;
          renderWalletModalList();
          renderWalletStage("intro");
        },
      })
    );

    wrap.append(hero, h, p, actions);
    root.replaceChildren(wrap);
    return;
  }

  if (mode === "error" && walletEntry) {
    const wrap = document.createElement("div");
    wrap.className = "wg-wallet-stage";

    const hero = document.createElement("div");
    hero.className = "wg-wallet-stage__hero is-error";
    const img = document.createElement("img");
    img.src = walletEntry.icon;
    img.alt = walletEntry.name;
    hero.appendChild(img);

    const h = document.createElement("h3");
    h.className = "wg-wallet-stage__heading";
    h.textContent = `Could not connect ${walletEntry.name}`;

    const p = document.createElement("p");
    p.className = "wg-wallet-stage__desc";
    p.textContent = errorMessage || "Connection was cancelled or rejected in the wallet extension.";

    const actions = document.createElement("div");
    actions.className = "wg-wallet-stage__actions";
    actions.append(
      createButton({
        label: "Try again",
        variant: "primary",
        size: "sm",
        onClick: () => connectWalletFromModal(walletEntry),
      }),
      createButton({
        label: "Choose another",
        variant: "secondary",
        size: "sm",
        onClick: () => {
          state.walletModalSelectedId = null;
          renderWalletModalList();
          renderWalletStage("intro");
        },
      })
    );

    wrap.append(hero, h, p, actions);
    root.replaceChildren(wrap);
    return;
  }

  if (mode === "install" && walletEntry) {
    const wrap = document.createElement("div");
    wrap.className = "wg-wallet-stage";

    const hero = document.createElement("div");
    hero.className = "wg-wallet-stage__hero";
    const img = document.createElement("img");
    img.src = walletEntry.icon;
    img.alt = walletEntry.name;
    hero.appendChild(img);

    const h = document.createElement("h3");
    h.className = "wg-wallet-stage__heading";
    h.textContent = `Get ${walletEntry.name}`;

    const p = document.createElement("p");
    p.className = "wg-wallet-stage__desc";
    p.textContent = `Install the official ${walletEntry.name} desktop browser extension, then refresh this page to connect to QDay Aevum.`;

    const actions = document.createElement("div");
    actions.className = "wg-wallet-stage__actions";

    const installLink = document.createElement("a");
    installLink.className = "wg-btn wg-btn--primary wg-btn--sm";
    installLink.href = walletEntry.installUrl;
    installLink.target = "_blank";
    installLink.rel = "noopener noreferrer";
    installLink.append(document.createTextNode(`Install ${walletEntry.name}`), createIcon("arrowUpRight", 15));

    const refreshBtn = createButton({
      label: "Refresh page",
      variant: "secondary",
      size: "sm",
      onClick: () => window.location.reload(),
    });

    actions.append(installLink, refreshBtn);
    wrap.append(hero, h, p, actions);
    root.replaceChildren(wrap);
    return;
  }

  const wrap = document.createElement("div");
  wrap.className = "wg-wallet-stage wg-wallet-stage--left";

  const h = document.createElement("h3");
  h.className = "wg-wallet-stage__heading";
  h.textContent = "What is a wallet?";

  const features = document.createElement("div");
  features.className = "wg-wallet-features";

  const featureData = [
    {
      icon: "shieldCheck",
      title: "Dedicated personal smart vault",
      desc: "Deploy your own isolated EIP-1167 vault, set rolling spending limits, and pair MCP AI agents directly from your extension.",
    },
    {
      icon: "lock",
      title: "Self-custodial on QDay Aevum",
      desc: "WardGate never sees your private key. Connected extensions switch automatically to Chain 44005.",
    },
  ];

  for (const item of featureData) {
    const row = document.createElement("div");
    row.className = "wg-wallet-feature";

    const iconBox = document.createElement("span");
    iconBox.className = "wg-wallet-feature__icon";
    iconBox.appendChild(createIcon(item.icon, 18));

    const body = document.createElement("div");
    body.className = "wg-wallet-feature__body";
    const title = document.createElement("div");
    title.className = "wg-wallet-feature__title";
    title.textContent = item.title;
    const desc = document.createElement("div");
    desc.className = "wg-wallet-feature__desc";
    desc.textContent = item.desc;

    body.append(title, desc);
    row.append(iconBox, body);
    features.appendChild(row);
  }

  const catalog = state.wallet?.getWalletCatalog() || { installed: [], popular: [] };
  const foot = document.createElement("div");
  foot.className = "wg-wallet-stage__foot";

  const footLabel = document.createElement("span");
  footLabel.textContent =
    catalog.installed.length > 0
      ? `${catalog.installed.length} ${catalog.installed.length === 1 ? "extension" : "extensions"} detected`
      : "Desktop extensions · EIP-6963";

  foot.appendChild(footLabel);

  if (catalog.popular.length > 0) {
    foot.appendChild(
      createButton({
        label: "Get a wallet",
        variant: "tertiary",
        size: "sm",
        onClick: () => {
          const first = catalog.popular[0];
          state.walletModalSelectedId = first.rdns;
          renderWalletModalList();
          renderWalletStage("install", first);
        },
      })
    );
  }

  wrap.append(h, features, foot);
  root.replaceChildren(wrap);
}

async function connectWalletFromModal(walletEntry) {
  state.walletModalSelectedId = walletEntry.rdns;
  renderWalletModalList();
  renderWalletStage("connecting", walletEntry);

  try {
    const ws = await state.wallet.connect(walletEntry);
    await refreshLiveState();

    const pending = state.walletConnectPromise;
    state.walletConnectPromise = null;
    closeAccessibleModal($("wallet-connect-dialog"));
    showToast("success", `Connected ${shortHash(ws.account)} via ${ws.walletName || walletEntry.name} on QDay Aevum.`);
    if (pending) pending.resolve(ws);
  } catch (err) {
    const decoded = decodeError(err);
    renderWalletStage("error", walletEntry, decoded.detail || err.message);
    updateWalletUi(state.wallet.getState());
  }
}

function renderWalletModalList() {
  const container = $("wallet-modal-sections");
  if (!container || !state.wallet) return;

  const { installed, popular } = state.wallet.getWalletCatalog();
  const frag = document.createDocumentFragment();

  const buildRow = (entry) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `wg-wallet-row ${state.walletModalSelectedId === entry.rdns ? "is-selected" : ""}`;
    btn.dataset.walletRdns = entry.rdns;

    const img = document.createElement("img");
    img.className = "wg-wallet-row__icon";
    img.src = entry.icon;
    img.alt = "";
    img.width = 30;
    img.height = 30;

    const name = document.createElement("span");
    name.className = "wg-wallet-row__name";
    name.textContent = entry.name;

    btn.append(img, name);

    if (entry.installed) {
      const tag = document.createElement("span");
      tag.className = `wg-wallet-row__tag ${entry.recent ? "wg-wallet-row__tag--recent" : "wg-wallet-row__tag--installed"}`;
      tag.textContent = entry.recent ? "Recent" : "Installed";
      btn.appendChild(tag);
      btn.addEventListener("click", () => connectWalletFromModal(entry));
    } else {
      btn.addEventListener("click", () => {
        state.walletModalSelectedId = entry.rdns;
        renderWalletModalList();
        renderWalletStage("install", entry);
      });
    }

    return btn;
  };

  if (installed.length > 0) {
    const group = document.createElement("div");
    group.className = "wg-wallet-group";
    const label = document.createElement("div");
    label.className = "wg-wallet-group__label wg-wallet-group__label--accent";
    label.textContent = "Installed";
    group.appendChild(label);
    installed.forEach((w) => group.appendChild(buildRow(w)));
    frag.appendChild(group);
  }

  if (popular.length > 0) {
    const group = document.createElement("div");
    group.className = "wg-wallet-group";
    const label = document.createElement("div");
    label.className = "wg-wallet-group__label";
    label.textContent = installed.length > 0 ? "Popular desktop wallets" : "Desktop extensions";
    group.appendChild(label);
    popular.forEach((w) => group.appendChild(buildRow(w)));
    frag.appendChild(group);
  }

  container.replaceChildren(frag);
}

function openWalletConnectModal({ awaitConnection = false } = {}) {
  closeAllPopovers();
  state.walletModalSelectedId = null;
  renderWalletModalList();
  renderWalletStage("intro");

  const dlg = $("wallet-connect-dialog");
  openAccessibleModal(dlg);

  if (!awaitConnection) return Promise.resolve(null);

  return new Promise((resolve, reject) => {
    state.walletConnectPromise = { resolve, reject };
  });
}

/* ==========================================================================
   Multi-User Vault Discovery, Payment Modes & Window Meters
   ========================================================================== */
function updatePaymentModeUi(modeNum) {
  state.paymentMode = Number(modeNum);
  const isManual = state.paymentMode === 1;

  $("active-vault-mode-slot")?.replaceChildren(
    createBadge(isManual ? "Manual approval" : "Automatic mode", isManual ? "warning" : "success")
  );
  $("badge-mode-auto-slot")?.replaceChildren(createBadge(!isManual ? "Active" : "Inactive", !isManual ? "success" : "neutral"));
  $("badge-mode-manual-slot")?.replaceChildren(createBadge(isManual ? "Active" : "Inactive", isManual ? "warning" : "neutral"));

  const autoCard = $("mode-card-auto");
  const manualCard = $("mode-card-manual");
  autoCard?.classList.toggle("is-selected", !isManual);
  manualCard?.classList.toggle("is-selected-warning", isManual);

  const autoBtn = $("btn-set-mode-auto");
  const manualBtn = $("btn-set-mode-manual");
  if (autoBtn) {
    autoBtn.disabled = !isManual;
    autoBtn.textContent = !isManual ? "Automatic mode active" : "Activate automatic mode";
  }
  if (manualBtn) {
    manualBtn.disabled = isManual;
    manualBtn.textContent = isManual ? "Manual approval active" : "Activate manual approval mode";
  }
}

function updateWindowMeter(fillId, textId, spentUnits, capUnits) {
  const fill = $(fillId);
  const text = $(textId);
  if (!fill || !text) return;
  const spent = BigInt(spentUnits || 0);
  const cap = BigInt(capUnits || 0);

  if (cap === 0n) {
    fill.style.inlineSize = "0%";
    fill.classList.remove("is-warning", "is-danger");
    text.textContent = `${fmtShortNum(spent)} / ∞`;
    return;
  }

  const pct = Math.min(100, Number((spent * 100n) / cap));
  fill.style.inlineSize = `${pct}%`;
  fill.classList.toggle("is-warning", pct >= 80 && pct < 95);
  fill.classList.toggle("is-danger", pct >= 95);
  text.textContent = `${fmtShortNum(spent)} / ${fmtShortNum(cap)}`;
}

function resetVaultKpisForNoVault() {
  state.vaultOwner = null;
  state.sessionKeys = [];
  state.selectedSessionKey = null;

  $("sum-vault-avail").textContent = "— tUSD8";
  $("sum-vault-total").textContent = "Total — tUSD8";
  $("sum-escrow-reserved").textContent = "— tUSD8";
  $("sum-escrow-count").textContent = "0 pending";

  $("liq-bar-avail").style.inlineSize = "100%";
  $("liq-bar-locked").style.inlineSize = "0%";
  $("liq-legend-avail").textContent = "Available: — tUSD8";
  $("liq-legend-locked").textContent = "Held for review: — tUSD8";

  ["nav-quarantine-count", "mobile-quarantine-count"].forEach((id) => {
    const el = $(id);
    if (!el) return;
    el.textContent = "0";
    el.classList.add("is-zero");
  });

  $("quarantine-summary-line").textContent = state.walletState?.connected
    ? "Deploy your personal WardGate smart vault to manage held payments."
    : "Connect a wallet and select a vault to view held payments.";

  $("sum-session-badge-slot").replaceChildren(createBadge("No session", "neutral"));
  $("session-alert-banner").hidden = true;
  ["meter-fill-day", "meter-fill-week", "meter-fill-month"].forEach((id) => {
    const el = $(id);
    if (el) el.style.inlineSize = "0%";
  });
  $("meter-text-day").textContent = "— / —";
  $("meter-text-week").textContent = "— / —";
  $("meter-text-month").textContent = "— / —";
  $("sum-allowance-sub").textContent = "Max/tx — · Cooldown —";

  $("quarantine-loading").hidden = true;
  $("quarantine-table-wrap").hidden = true;
  $("quarantine-error").hidden = true;
  $("quarantine-empty").replaceChildren(
    createEmptyState({
      icon: "shieldCheck",
      title: state.walletState?.connected ? "No personal smart vault yet" : "Wallet not connected",
      description: state.walletState?.connected
        ? "Deploy your isolated EIP-1167 smart vault from the Vault bar to start managing agent payments."
        : "Connect your desktop Web3 wallet to inspect pending approvals for your vault.",
      action: state.walletState?.connected
        ? { label: "Open Vault & Policy", variant: "secondary", onClick: () => switchView("policy") }
        : { label: "Connect wallet", variant: "primary", onClick: () => openWalletConnectModal() },
    })
  );
  $("quarantine-empty").hidden = false;

  renderMcpAgentsTable();
}

async function discoverUserVaults() {
  const ws = state.walletState;
  const disconnectedRow = $("vault-state-disconnected");
  const onboardingRow = $("vault-state-onboarding");
  const activeRow = $("vault-state-active");

  if (!ws?.connected) {
    disconnectedRow.hidden = false;
    onboardingRow.hidden = true;
    activeRow.hidden = true;
    state.userVaults = [];
    state.activeVaultAddress = null;
    state.audit?.setVaultAddress(null);
    resetVaultKpisForNoVault();
    return;
  }

  const { factory } = getReadContracts(null);
  if (!factory) {
    disconnectedRow.hidden = true;
    onboardingRow.hidden = false;
    activeRow.hidden = true;
    $("onboarding-owner-addr").textContent = shortHash(ws.account);
    $("predicted-vault-addr").textContent = "Awaiting WardGateVaultFactory deployment";
    $("btn-create-vault").disabled = true;
    state.userVaults = [];
    state.activeVaultAddress = null;
    state.audit?.setVaultAddress(null);
    resetVaultKpisForNoVault();
    return;
  }

  $("btn-create-vault").disabled = false;

  const [rawVaults, primary, predictedFirst] = await Promise.all([
    factory.getVaultsByOwner(ws.account),
    factory.primaryVault(ws.account),
    factory.predictVaultAddress(ws.account, 0),
  ]);

  const vaults = Array.from(rawVaults || []).map((v) => ethers.getAddress(v));
  const legacySet = new Set();
  const legFacAddr = state.config?.legacyVaultFactoryAddress;
  if (
    legFacAddr &&
    ethers.isAddress(legFacAddr) &&
    legFacAddr.toLowerCase() !== state.config.vaultFactoryAddress.toLowerCase()
  ) {
    try {
      const legacyFac = new ethers.Contract(legFacAddr, WARDGATE_FACTORY_ABI, state.rpcProvider);
      const legVaults = await legacyFac.getVaultsByOwner(ws.account);
      for (const lv of Array.from(legVaults || [])) {
        const cs = ethers.getAddress(lv);
        if (!vaults.includes(cs)) {
          vaults.push(cs);
          legacySet.add(cs.toLowerCase());
        }
      }
    } catch {
      // Ignore if legacy factory is unavailable
    }
  }
  state.userVaults = vaults;
  state.legacyVaultSet = legacySet;

  if (vaults.length === 0) {
    disconnectedRow.hidden = true;
    onboardingRow.hidden = false;
    activeRow.hidden = true;
    $("predicted-vault-addr").textContent = predictedFirst;
    $("onboarding-owner-addr").textContent = shortHash(ws.account);
    state.activeVaultAddress = null;
    state.activeVaultHasPQ = false;
    state.audit?.setVaultAddress(null);
    resetVaultKpisForNoVault();
    return;
  }

  disconnectedRow.hidden = true;
  onboardingRow.hidden = true;
  activeRow.hidden = false;

  const urlVaultParam = new URL(window.location.href).searchParams.get("vault");
  const requestedVault =
    urlVaultParam && ethers.isAddress(urlVaultParam) && vaults.includes(ethers.getAddress(urlVaultParam))
      ? ethers.getAddress(urlVaultParam)
      : null;

  if (!state.activeVaultAddress || !vaults.includes(state.activeVaultAddress)) {
    const preferred =
      requestedVault ||
      (primary && primary !== ethers.ZeroAddress && vaults.includes(ethers.getAddress(primary))
        ? ethers.getAddress(primary)
        : vaults[0]);
    state.activeVaultAddress = preferred;
    state.selectedSessionKey = null;
    state.policyFormSessionKey = null;
    state.policyFormDirty = false;
    state.lastQuarantineRenderSig = null;
    state.lastAgentsRenderSig = null;
    state.lastAuditRenderSig = null;
  }
  state.activeVaultHasPQ = !legacySet.has(state.activeVaultAddress.toLowerCase());

  const vaultSelectSig = `${state.activeVaultAddress}|${vaults.join(",")}`;
  const selectEl = $("select-user-vault");
  if (selectEl && state.lastVaultSelectSig !== vaultSelectSig) {
    state.lastVaultSelectSig = vaultSelectSig;
    selectEl.textContent = "";
    vaults.forEach((vAddr, idx) => {
      const opt = document.createElement("option");
      opt.value = vAddr;
      const isLeg = legacySet.has(vAddr.toLowerCase());
      opt.textContent = `Vault #${idx + 1} · ${shortHash(vAddr)}${isLeg ? " (V2.0)" : " (PQ)"}`;
      if (vAddr === state.activeVaultAddress) opt.selected = true;
      selectEl.appendChild(opt);
    });
  }

  $("link-active-vault-explorer").href = explorerAddress(state.activeVaultAddress);
  state.audit?.setVaultAddress(state.activeVaultAddress);
}

function syncSessionSelectDropdown(keys) {
  const sel = $("select-existing-session");
  if (!sel) return;
  const labels = keys.map((k) => {
    const matchedAgent = state.pairedAgents.find(
      (a) => a.sessionKeyAddress?.toLowerCase() === k.toLowerCase()
    );
    return `${k}:${matchedAgent ? matchedAgent.agentName : ""}`;
  });
  const sig = `${state.selectedSessionKey || ""}|${labels.join(",")}`;
  if (state.lastSessionSelectSig === sig) return;
  state.lastSessionSelectSig = sig;

  const prevValue = sel.value;
  sel.textContent = "";

  const defaultOpt = document.createElement("option");
  defaultOpt.value = "";
  defaultOpt.textContent = "— Custom / new session key —";
  sel.appendChild(defaultOpt);

  for (const k of keys) {
    const opt = document.createElement("option");
    opt.value = k;
    const matchedAgent = state.pairedAgents.find(
      (a) => a.sessionKeyAddress?.toLowerCase() === k.toLowerCase()
    );
    opt.textContent = matchedAgent ? `${matchedAgent.agentName} (${shortHash(k)})` : shortHash(k);
    if (state.selectedSessionKey && k.toLowerCase() === state.selectedSessionKey.toLowerCase()) {
      opt.selected = true;
    } else if (prevValue && k.toLowerCase() === prevValue.toLowerCase()) {
      opt.selected = true;
    }
    sel.appendChild(opt);
  }
}

function syncAddressTick(inputId, tickId) {
  const input = $(inputId);
  const tick = $(tickId);
  if (!input || !tick) return;
  tick.hidden = !ethers.isAddress(input.value.trim());
}

function updatePolicyPreview() {
  const maxTx = Number($("input-max-per-tx").value.trim() || 0);
  const autoMax = Number($("input-auto-approve-max").value.trim() || 0);
  const daily = Number($("input-daily-cap").value.trim() || 0);
  const weekly = Number($("input-weekly-cap").value.trim() || 0);
  const monthly = Number($("input-monthly-cap").value.trim() || 0);
  const cd = $("input-cooldown").value.trim() || "0";
  const days = $("input-expiry-days").value.trim() || "30";

  const autoInvalid = Number.isFinite(autoMax) && Number.isFinite(maxTx) && autoMax > maxTx;
  const dailyInvalid = daily > 0 && daily < maxTx;
  const weeklyInvalid = weekly > 0 && daily > 0 && weekly < daily;
  const monthlyInvalid = monthly > 0 && weekly > 0 && monthly < weekly;

  $("field-auto-approve-max")?.classList.toggle("has-error", autoInvalid);
  $("field-daily-cap")?.classList.toggle("has-error", dailyInvalid);
  $("field-weekly-cap")?.classList.toggle("has-error", weeklyInvalid);
  $("field-monthly-cap")?.classList.toggle("has-error", monthlyInvalid);

  const fmtAmt = (n) => (Number.isFinite(n) ? n.toFixed(2) : "0.00");
  const fmtCap = (n, label) => (n > 0 ? `${fmtAmt(n)}/${label}` : `unlimited/${label}`);

  $("policy-live-preview").textContent =
    `Agent can spend up to ${fmtAmt(maxTx)} tUSD8/tx (auto-approve ≤ ${fmtAmt(autoMax)} tUSD8), ${fmtCap(daily, "day")}, ${fmtCap(weekly, "week")}, ${fmtCap(monthly, "month")}, every ${cd}s for ${days} days.`;
}

function populatePolicyFormFromSession(sessionKey, sessionView) {
  if (!sessionKey || !sessionView) return;
  const checksumKey = ethers.getAddress(sessionKey);
  state.policyFormSessionKey = checksumKey;
  state.policyFormDirty = false;
  $("input-session-key").value = checksumKey;
  syncAddressTick("input-session-key", "tick-session-key");
  if (sessionView.maxPerTx > 0n) {
    $("input-max-per-tx").value = ethers.formatUnits(sessionView.maxPerTx, 6);
  }
  if (sessionView.autoApproveMaxTx > 0n) {
    $("input-auto-approve-max").value = ethers.formatUnits(sessionView.autoApproveMaxTx, 6);
  }
  $("input-daily-cap").value = ethers.formatUnits(sessionView.dailyCap, 6);
  $("input-weekly-cap").value = ethers.formatUnits(sessionView.weeklyCap, 6);
  $("input-monthly-cap").value = ethers.formatUnits(sessionView.monthlyCap, 6);
  $("input-cooldown").value = String(sessionView.cooldownSeconds);
  $("input-min-rep").value = String(sessionView.minReputationScore);
  $("input-allowlist-only").checked = Boolean(sessionView.allowlistOnly);
  $("input-require-intent").checked = Boolean(sessionView.requirePreApprovedIntent);

  const nowSec = Math.floor(Date.now() / 1000);
  const remDays = Math.max(1, Math.round((Number(sessionView.expiresAt) - nowSec) / 86400));
  if (Number(sessionView.expiresAt) > nowSec && remDays <= 365) {
    $("input-expiry-days").value = String(remDays);
  }
  updatePolicyPreview();
}

/* ==========================================================================
   Batched Multicall3 Live On-Chain State Sync
   ========================================================================== */
function normalizeSessionView(rawSession) {
  if (!rawSession) return null;
  return {
    activeNow: Boolean(rawSession.activeNow),
    allowlistOnly: Boolean(rawSession.allowlistOnly),
    requirePreApprovedIntent: Boolean(rawSession.requirePreApprovedIntent),
    minReputationScore: Number(rawSession.minReputationScore ?? 0),
    expiresAt: toSafeBigInt(rawSession.expiresAt),
    cooldownSeconds: toSafeBigInt(rawSession.cooldownSeconds),
    cooldownRemaining: toSafeBigInt(rawSession.cooldownRemaining),
    dayResetAt: toSafeBigInt(rawSession.dayResetAt),
    weekResetAt: toSafeBigInt(rawSession.weekResetAt),
    monthResetAt: toSafeBigInt(rawSession.monthResetAt),
    maxPerTx: toSafeBigInt(rawSession.maxPerTx),
    autoApproveMaxTx: toSafeBigInt(rawSession.autoApproveMaxTx),
    dailyCap: toSafeBigInt(rawSession.dailyCap),
    effectiveSpentDay: toSafeBigInt(rawSession.effectiveSpentDay),
    remainingDay: toSafeBigInt(rawSession.remainingDay),
    weeklyCap: toSafeBigInt(rawSession.weeklyCap),
    effectiveSpentWeek: toSafeBigInt(rawSession.effectiveSpentWeek),
    remainingWeek: toSafeBigInt(rawSession.remainingWeek),
    monthlyCap: toSafeBigInt(rawSession.monthlyCap),
    effectiveSpentMonth: toSafeBigInt(rawSession.effectiveSpentMonth),
    remainingMonth: toSafeBigInt(rawSession.remainingMonth),
  };
}

function decodeVaultSnapshotHex(rawHex, v21Iface) {
  if (!rawHex || typeof rawHex !== "string" || !rawHex.startsWith("0x") || rawHex === "0x") {
    return null;
  }
  const byteLen = (rawHex.length - 2) / 2;
  if (byteLen === 928) {
    // Ethers v6 Result extends Array; extract named properties explicitly rather than spreading `{ ...legSnap }`.
    const [legSnap] = legacyV20SnapshotIface.decodeFunctionResult("getVaultSnapshot", rawHex);
    return {
      vaultOwner: legSnap.vaultOwner,
      paymentMode: Number(legSnap.paymentMode ?? 0),
      vaultTotal: toSafeBigInt(legSnap.vaultTotal),
      vaultAvailable: toSafeBigInt(legSnap.vaultAvailable),
      reservedQuarantine: toSafeBigInt(legSnap.reservedQuarantine),
      pendingQuarantineCount: toSafeBigInt(legSnap.pendingQuarantineCount),
      totalQuarantineCount: toSafeBigInt(legSnap.totalQuarantineCount),
      sessionKeyCount: toSafeBigInt(legSnap.sessionKeyCount),
      session: normalizeSessionView(legSnap.session),
      pqVerifier: ethers.ZeroAddress,
      pqRoot: null,
      pqNonce: 0n,
      hasPQ: false,
    };
  }
  if (byteLen >= 1024) {
    const [snap] = v21Iface.decodeFunctionResult("getVaultSnapshot", rawHex);
    const hasPQ = Boolean(snap.pqRoot && snap.pqRoot !== ethers.ZeroHash);
    return {
      vaultOwner: snap.vaultOwner,
      paymentMode: Number(snap.paymentMode ?? 0),
      vaultTotal: toSafeBigInt(snap.vaultTotal),
      vaultAvailable: toSafeBigInt(snap.vaultAvailable),
      reservedQuarantine: toSafeBigInt(snap.reservedQuarantine),
      pendingQuarantineCount: toSafeBigInt(snap.pendingQuarantineCount),
      totalQuarantineCount: toSafeBigInt(snap.totalQuarantineCount),
      sessionKeyCount: toSafeBigInt(snap.sessionKeyCount),
      session: normalizeSessionView(snap.session),
      pqVerifier: snap.pqVerifier || ethers.ZeroAddress,
      pqRoot: hasPQ ? snap.pqRoot : null,
      pqNonce: toSafeBigInt(snap.pqNonce),
      hasPQ,
    };
  }
  return null;
}

async function fetchSnapshotViaMulticallOrDirect() {
  const { vault, registry, tusd8, multicall } = getReadContracts();
  const account = state.walletState?.account || null;
  const trustedAddr = ethers.isAddress(state.config.trustedMerchantAddress)
    ? state.config.trustedMerchantAddress
    : null;
  const untrustedAddr = ethers.isAddress(state.config.untrustedMerchantAddress)
    ? state.config.untrustedMerchantAddress
    : null;

  const blockNumPromise = state.rpcProvider.getBlockNumber();

  if (multicall) {
    try {
      const descriptors = [];
      const addCall = (key, contract, method, args = []) => {
        if (!contract) return;
        descriptors.push({
          key,
          contract,
          method,
          target: contract.target,
          allowFailure: true,
          callData: contract.interface.encodeFunctionData(method, args),
        });
      };

      if (vault) {
        addCall("sessionKeys", vault, "getSessionKeys", []);
        addCall("snapshot", vault, "getVaultSnapshot", [
          state.selectedSessionKey && ethers.isAddress(state.selectedSessionKey)
            ? state.selectedSessionKey
            : ethers.ZeroAddress,
        ]);
        addCall("pendingIds", vault, "getPendingQuarantinePage", [0, 25]);
      }
      if (account) {
        addCall("walletUsd", tusd8, "balanceOf", [account]);
        addCall("walletGas", multicall, "getEthBalance", [account]);
      }
      if (registry && trustedAddr) {
        addCall("trustedScore", registry, "getReputationScore", [trustedAddr]);
      }
      if (registry && untrustedAddr) {
        addCall("untrustedScore", registry, "getReputationScore", [untrustedAddr]);
      }

      if (descriptors.length > 0) {
        const [blockNum, rawResults] = await Promise.all([
          blockNumPromise,
          multicall.aggregate3.staticCall(
            descriptors.map((d) => ({
              target: d.target,
              allowFailure: d.allowFailure,
              callData: d.callData,
            }))
          ),
        ]);

        const decoded = { blockNum };
        descriptors.forEach((d, idx) => {
          const item = rawResults[idx];
          if (item?.success && item.returnData && item.returnData !== "0x") {
            if (d.key === "snapshot") {
              const snapObj = decodeVaultSnapshotHex(item.returnData, d.contract.interface);
              if (snapObj) {
                state.activeVaultHasPQ = snapObj.hasPQ;
                decoded.snapshot = snapObj;
              }
            } else {
              const res = d.contract.interface.decodeFunctionResult(d.method, item.returnData);
              decoded[d.key] = res.length === 1 ? res[0] : res;
            }
          }
        });
        return decoded;
      }
    } catch {
      // Fallback to direct Promise.all if Multicall3 is unavailable on a local chain
    }
  }

  const [
    blockNum,
    sessionKeys,
    snapshot,
    pendingIds,
    walletUsd,
    walletGas,
    trustedScore,
    untrustedScore,
  ] = await Promise.all([
    blockNumPromise,
    vault ? vault.getSessionKeys() : [],
    vault
      ? (async () => {
          const sessArg =
            state.selectedSessionKey && ethers.isAddress(state.selectedSessionKey)
              ? state.selectedSessionKey
              : ethers.ZeroAddress;
          const rawHex = await state.rpcProvider.call({
            to: vault.target,
            data: vault.interface.encodeFunctionData("getVaultSnapshot", [sessArg]),
          });
          const snapObj = decodeVaultSnapshotHex(rawHex, vault.interface);
          if (snapObj) {
            state.activeVaultHasPQ = snapObj.hasPQ;
          }
          return snapObj;
        })()
      : null,
    vault ? vault.getPendingQuarantinePage(0, 25) : [],
    account ? tusd8.balanceOf(account) : 0n,
    account ? state.rpcProvider.getBalance(account) : 0n,
    registry && trustedAddr ? registry.getReputationScore(trustedAddr) : null,
    registry && untrustedAddr ? registry.getReputationScore(untrustedAddr) : null,
  ]);

  return {
    blockNum,
    sessionKeys,
    snapshot,
    pendingIds,
    walletUsd,
    walletGas,
    trustedScore,
    untrustedScore,
  };
}

async function refreshLiveState({ forceOffchain = true } = {}) {
  if (!state.config || !state.rpcProvider) return;
  if (state.refreshInFlight) return;
  state.refreshInFlight = true;

  try {
    await discoverUserVaults();

    const data = await fetchSnapshotViaMulticallOrDirect();
    if (data.blockNum !== undefined) {
      $("live-block").textContent = `#${Number(data.blockNum).toLocaleString()}`;
    }

    if (data.trustedScore !== undefined && data.trustedScore !== null) {
      $("trusted-score-inline").textContent = String(data.trustedScore);
    }
    if (data.untrustedScore !== undefined && data.untrustedScore !== null) {
      $("untrusted-score-inline").textContent = String(data.untrustedScore);
    }

    const account = state.walletState?.account;
    if (account && data.walletUsd !== undefined && data.walletGas !== undefined) {
      const qdayFmt = `${Number(ethers.formatEther(data.walletGas)).toFixed(4)} tQDAY`;
      $("sum-wallet-bal").textContent = fmtUsdSummary(data.walletUsd);
      $("sum-wallet-bal").classList.remove("is-muted");
      const isOwner = Boolean(state.vaultOwner && account.toLowerCase() === state.vaultOwner.toLowerCase());
      const roleShort = state.activeVaultAddress ? (isOwner ? "Vault owner" : "Non-owner") : "No vault yet";
      $("sum-wallet-sub").textContent = `${qdayFmt} gas · ${roleShort}`;
      $("dropdown-bal-tusd8").textContent = fmtUsdDetail(data.walletUsd);
      $("dropdown-bal-tqday").textContent = qdayFmt;
    } else if (!account) {
      $("sum-wallet-bal").textContent = "Not connected";
      $("sum-wallet-bal").classList.add("is-muted");
      $("sum-wallet-sub").textContent = "Read-only mode";
      $("dropdown-bal-tusd8").textContent = "—";
      $("dropdown-bal-tqday").textContent = "—";
    }

    if (!state.activeVaultAddress || !data.snapshot) {
      updateWalletUi(state.wallet.getState());
      await refreshPQStatusUi(null);
      await updateIntentPreview();
      return;
    }

    const keys = Array.from(data.sessionKeys || []).map((k) => ethers.getAddress(k));
    state.sessionKeys = keys;

    const snap = data.snapshot;
    let sessionView = snap.session;

    if (!state.selectedSessionKey && keys.length > 0) {
      const { vault } = getReadContracts();
      let chosenKey = keys[keys.length - 1];
      let chosenView = normalizeSessionView(await vault.getSessionStatus(chosenKey));
      state.sessionActiveByKey.set(chosenKey.toLowerCase(), Boolean(chosenView.activeNow));
      if (!chosenView.activeNow && keys.length > 1) {
        for (let i = keys.length - 2; i >= 0; i -= 1) {
          const candidate = keys[i];
          const candView = normalizeSessionView(await vault.getSessionStatus(candidate));
          state.sessionActiveByKey.set(candidate.toLowerCase(), Boolean(candView.activeNow));
          if (candView.activeNow) {
            chosenKey = candidate;
            chosenView = candView;
            break;
          }
        }
      }
      state.selectedSessionKey = chosenKey;
      sessionView = chosenView;
      populatePolicyFormFromSession(state.selectedSessionKey, sessionView);
    } else if (
      state.selectedSessionKey &&
      sessionView &&
      !state.policyFormDirty &&
      (!state.policyFormSessionKey ||
        state.policyFormSessionKey.toLowerCase() !== state.selectedSessionKey.toLowerCase())
    ) {
      populatePolicyFormFromSession(state.selectedSessionKey, sessionView);
    }

    syncSessionSelectDropdown(keys);

    state.vaultOwner = snap.vaultOwner;
    updatePaymentModeUi(snap.paymentMode);
    updateWalletUi(state.wallet.getState());
    await refreshPQStatusUi(snap);

    // Update wallet sub-line now that vaultOwner is known
    if (account && data.walletGas !== undefined) {
      const qdayFmt = `${Number(ethers.formatEther(data.walletGas)).toFixed(4)} tQDAY`;
      const isOwner = Boolean(state.vaultOwner && account.toLowerCase() === state.vaultOwner.toLowerCase());
      $("sum-wallet-sub").textContent = `${qdayFmt} gas · ${isOwner ? "Vault owner" : "Non-owner"}`;
    }

    // Summary Card + Stacked Liquidity Bar
    $("sum-vault-avail").textContent = fmtUsdSummary(snap.vaultAvailable);
    $("sum-vault-total").textContent = `Total ${fmtUsdSummary(snap.vaultTotal)}`;
    $("sum-escrow-reserved").textContent = fmtUsdSummary(snap.reservedQuarantine);

    const qCount = Number(snap.pendingQuarantineCount);
    $("sum-escrow-count").textContent = `${qCount} pending`;

    const totalNum = Number(ethers.formatUnits(toSafeBigInt(snap.vaultTotal), 6));
    const availNum = Number(ethers.formatUnits(toSafeBigInt(snap.vaultAvailable), 6));
    const availPct = totalNum > 0 ? Math.max(0, Math.min(100, (availNum / totalNum) * 100)) : 100;
    const lockedPct = totalNum > 0 ? Math.max(0, 100 - availPct) : 0;
    $("liq-bar-avail").style.inlineSize = `${availPct}%`;
    $("liq-bar-locked").style.inlineSize = `${lockedPct}%`;
    $("liq-legend-avail").textContent = `Available: ${fmtUsdSummary(snap.vaultAvailable)}`;
    $("liq-legend-locked").textContent = `Held for review: ${fmtUsdSummary(snap.reservedQuarantine)}`;

    ["nav-quarantine-count", "mobile-quarantine-count"].forEach((id) => {
      const el = $(id);
      if (!el) return;
      el.textContent = String(qCount);
      el.classList.toggle("is-zero", qCount === 0);
    });
    $("quarantine-summary-line").textContent =
      qCount === 0
        ? "No payments currently held for review on your active vault."
        : `${qCount} ${qCount === 1 ? "payment" : "payments"} held, ${fmtUsdSummary(snap.reservedQuarantine)} reserved in escrow.`;

    // Multi-Window Session Status & Alert Banner
    if (state.selectedSessionKey && sessionView && sessionView.maxPerTx > 0n) {
      state.policyMinScore = Number(sessionView.minReputationScore);
      const isActive = Boolean(sessionView.activeNow);
      const nowSec = Math.floor(Date.now() / 1000);
      const isExpired = sessionView.expiresAt > 0n && BigInt(nowSec) >= sessionView.expiresAt;

      $("sum-session-badge-slot").replaceChildren(
        createBadge(isActive ? "Active" : isExpired ? "Expired" : "Revoked", isActive ? "success" : "danger")
      );

      $("session-alert-banner").hidden = isActive;
      if (!isActive) {
        $("session-alert-text").textContent = isExpired
          ? "Selected agent session has expired. Autonomous payments are paused until you save a new session."
          : "Selected agent session is revoked. Autonomous payments are paused until you authorize a new session.";
      }

      updateWindowMeter("meter-fill-day", "meter-text-day", sessionView.effectiveSpentDay, sessionView.dailyCap);
      updateWindowMeter("meter-fill-week", "meter-text-week", sessionView.effectiveSpentWeek, sessionView.weeklyCap);
      updateWindowMeter("meter-fill-month", "meter-text-month", sessionView.effectiveSpentMonth, sessionView.monthlyCap);

      const cooldownRem = Number(sessionView.cooldownRemaining);
      state.cooldownLeft = cooldownRem;
      state.cooldownRule = Number(sessionView.cooldownSeconds);
      $("cooldown-policy-inline").textContent = String(sessionView.cooldownSeconds);
      $("sum-allowance-sub").textContent =
        cooldownRem > 0
          ? `Max ${fmtShortNum(sessionView.maxPerTx)} tUSD8 · ${cooldownRem}s cooldown`
          : `Max ${fmtShortNum(sessionView.maxPerTx)} tUSD8 · Ready (${sessionView.cooldownSeconds}s)`;
    } else {
      $("sum-session-badge-slot").replaceChildren(
        createBadge(keys.length === 0 ? "No session" : "Select key", "neutral")
      );
      $("session-alert-banner").hidden = true;
      ["meter-fill-day", "meter-fill-week", "meter-fill-month"].forEach((id) => {
        const el = $(id);
        if (el) el.style.inlineSize = "0%";
      });
      $("meter-text-day").textContent = "— / —";
      $("meter-text-week").textContent = "— / —";
      $("meter-text-month").textContent = "— / —";
      $("sum-allowance-sub").textContent = "Pair an MCP agent or configure a session key";
    }

    // Record active status of selected session key for Paired Agents table
    if (state.selectedSessionKey && sessionView) {
      state.sessionActiveByKey.set(state.selectedSessionKey.toLowerCase(), Boolean(sessionView.activeNow));
    }

    // Sync SIWE-backed paired agents & off-chain payment context (throttled on background ticks to avoid Vercel/Turso 504 spikes)
    const nowMs = Date.now();
    const shouldSyncOffchain =
      forceOffchain ||
      nowMs - state.lastOffchainSyncAt >= 30000 ||
      state.activeView === "mcp" ||
      state.activeView === "quarantine";

    if (isSiweMatchingWallet()) {
      if (shouldSyncOffchain) {
        state.lastOffchainSyncAt = nowMs;
        await Promise.all([refreshMcpAgents(), refreshOffchainPayments()]);
      }
    } else {
      renderMcpAgentsTable();
    }

    await refreshQuarantineTable(data.pendingIds ? Array.from(data.pendingIds) : null);
    await updateIntentPreview();
  } catch (err) {
    console.error("Live RPC refresh error:", err);
  } finally {
    state.refreshInFlight = false;
  }
}

/* ==========================================================================
   Agent Lab — 6-Check Firewall Stepper & Live V2 Sandbox Runner
   ========================================================================== */
function buildFirewallSteps(mode, result) {
  const base = [
    { key: "session", label: "Session & lists", state: "skipped", detail: "" },
    { key: "cooldown", label: "Cooldown", state: "skipped", detail: "" },
    { key: "caps", label: "Per-tx & window caps", state: "skipped", detail: "" },
    { key: "replay", label: "Replay & intent lock", state: "skipped", detail: "" },
    { key: "solvency", label: "Vault solvency", state: "skipped", detail: "" },
    { key: "trust", label: "Mode & ERC-8004 v2 trust", state: "skipped", detail: "" },
  ];

  if (mode === "running") {
    base[0].state = "active";
    base[0].detail = "Preflighting & relaying EIP-712 request on QDay Aevum…";
    return base;
  }

  if (mode === "executed") {
    for (const s of base) s.state = "pass";
    base[0].detail = "Active session key · not denylisted";
    base[1].detail = "Cooldown window elapsed";
    base[2].detail = "Within maxPerTx, 24h, 7d, and 30d caps";
    base[3].detail = "Unique taskId consumed";
    base[4].detail = "Sufficient unreserved tUSD8 liquidity";
    base[5].detail = "Automatic mode · counterparty meets trust floor";
    return base;
  }

  if (mode === "unlocked_manual") {
    for (const s of base) s.state = "pass";
    base[0].detail = "Active session key · not denylisted";
    base[1].detail = "Cooldown window elapsed";
    base[2].detail = "Within maxPerTx, 24h, 7d, and 30d caps";
    base[3].detail = "Unique taskId settled via owner approval";
    base[4].detail = "Escrowed tUSD8 released on-chain";
    base[5].detail = "Approved by vault owner in Quarantine · x402 unlocked (HTTP 200)";
    return base;
  }

  if (mode === "quarantined") {
    for (let i = 0; i < 5; i++) base[i].state = "pass";
    base[5].state = "hold";
    const reasonKey = result?.quarantine?.reason;
    const reasonLabel = HOLD_REASON_LABELS[reasonKey] || reasonKey || "Held for owner approval";
    const score = result?.quarantine?.recipientScore;
    base[5].detail =
      score !== undefined
        ? `${reasonLabel} (score ${score}/100) — funds reserved safely in escrow`
        : `${reasonLabel} — funds reserved safely in escrow`;
    return base;
  }

  const code = result?.error?.code || "";
  const failIndexMap = {
    SessionInactiveOrExpired: 0,
    InvalidSessionSignature: 0,
    SignatureExpired: 0,
    RecipientDenylisted: 0,
    RecipientNotAllowlisted: 0,
    CooldownActive: 1,
    ExceedsPerTxCap: 2,
    ExceedsDailyCap: 2,
    ExceedsWeeklyCap: 2,
    ExceedsMonthlyCap: 2,
    TaskAlreadyProcessed: 3,
    IntentMismatch: 3,
    InsufficientVaultBalance: 4,
  };

  // Pre-execution auth/config errors (missing/revoked MCP token, disabled cooldown, etc.)
  // must NEVER falsely mark earlier on-chain firewall gates as passed.
  if (mode === "auth_error" || !Object.prototype.hasOwnProperty.call(failIndexMap, code)) {
    const errStep = code === "COOLDOWN_DISABLED" ? 1 : 0;
    base[errStep].state = "fail";
    base[errStep].detail =
      result?.error?.title ||
      (mode === "auth_error" ? "Valid MCP bearer token required before preflight" : "Request blocked before firewall settlement");
    return base;
  }

  const failIdx = failIndexMap[code];
  for (let i = 0; i < failIdx; i++) base[i].state = "pass";
  base[failIdx].state = "fail";
  base[failIdx].detail = result?.error?.title || "Blocked at zero-gas preflight";
  return base;
}

function renderInspectionEmpty() {
  $("inspection-empty").replaceChildren(
    createEmptyState({
      icon: "activity",
      title: "Run a scenario to inspect the trace",
      description: "Pair an MCP agent (or paste its bearer token) and select any scenario on the left to inspect all on-chain firewall gates.",
    })
  );
  $("inspection-empty").hidden = false;
  $("inspection-body").hidden = true;
  $("btn-clear-trace").hidden = true;
}

function renderInspectionTrace({ mode, tone, title, detail, payloadObj, txHash = null, extraActionEl = null }) {
  state.lastTracePayload = payloadObj;
  $("inspection-empty").hidden = true;
  $("inspection-body").hidden = false;
  $("btn-clear-trace").hidden = false;

  const steps = buildFirewallSteps(mode, payloadObj);
  $("inspection-stepper").replaceChildren(createFirewallStepper(steps));

  let actionEl = extraActionEl;
  if (!actionEl && txHash && state.config?.explorerUrl) {
    actionEl = createAddressChip(txHash, {
      explorerUrl: explorerTx(txHash),
      label: "transaction hash",
      onCopy: () => showToast("info", "Transaction hash copied to clipboard."),
    });
  }

  $("inspection-result").replaceChildren(
    createCallout({
      tone: tone || "info",
      title,
      body: detail,
      actionEl,
    })
  );

  renderSyntaxJson($("agent-trace-json"), payloadObj || {});
}

async function runSandboxFlow(payload, btn) {
  const mcpToken = $("input-sandbox-mcp-token").value.trim();
  if (!mcpToken.startsWith("wg_mcp_")) {
    showToast(
      "warning",
      "Pair an MCP agent in AI Agents & MCP (or paste its wg_mcp_… bearer token) to run live Sandbox calls.",
      null,
      "MCP token required"
    );
    renderInspectionTrace({
      mode: "auth_error",
      tone: "warning",
      title: "MCP agent bearer token required",
      detail: "Authorize a scoped MCP agent in the AI Agents & MCP tab—its token will automatically populate the Lab input.",
      payloadObj: {
        error: { code: "AUTH_REQUIRED", title: "MCP agent bearer token required" },
        hint: "Open AI Agents & MCP -> Authorize on-chain & generate MCP config",
      },
      extraActionEl: createButton({
        label: "Open AI Agents & MCP",
        variant: "secondary",
        size: "sm",
        onClick: () => switchView("mcp"),
      }),
    });
    return;
  }

  setButtonLoading(btn, true);
  try {
    renderInspectionTrace({
      mode: "running",
      tone: "info",
      title: "Executing live sandbox flow",
      detail: "Contacting /api/agent/execute and running QDay Aevum firewall checks…",
      payloadObj: { mode: payload.mode, vaultAddress: state.activeVaultAddress },
    });

    const { json } = await apiFetch("/api/agent/execute", {
      method: "POST",
      body: {
        ...payload,
        mcpToken,
        vaultAddress: state.activeVaultAddress,
      },
    });

    if (json.outcome === "executed") {
      const hasUnlockedX402 = Boolean(json.unlockedPayload && json.unlockedPayload.unlocked);
      renderInspectionTrace({
        mode: "executed",
        tone: "success",
        title: hasUnlockedX402
          ? "Payment settled & resource unlocked (HTTP 200)"
          : "Direct payment settled on-chain",
        detail: `Settled on QDay Aevum in block #${json.blockNumber ?? "—"}.`,
        payloadObj: json,
        txHash: json.txHash,
      });
      showToast(
        "success",
        hasUnlockedX402
          ? "x402 settlement confirmed and resource unlocked."
          : "Direct vault payment confirmed on QDay Aevum.",
        json.txHash
      );
    } else if (json.outcome === "quarantined") {
      const reasonLabel = HOLD_REASON_LABELS[json.quarantine?.reason] || json.quarantine?.reason || "Hold";
      renderInspectionTrace({
        mode: "quarantined",
        tone: "warning",
        title: `Held in Pending Approvals (#${json.quarantine?.qId ?? "?"} · ${reasonLabel})`,
        detail: "Zero tUSD8 left your vault. Open Quarantine to review and approve or reject.",
        payloadObj: json,
        txHash: json.txHash,
      });
      showToast("warning", `Payment #${json.quarantine?.qId ?? "?"} held in Quarantine.`, json.txHash);
    } else {
      const errInfo = json.error || {
        code: "FIREWALL_BLOCKED",
        title: "Firewall rejected request",
        detail: "Blocked deterministically at zero-gas preflight.",
      };
      const isExpectedDefense =
        payload.mode === "prompt_injection" ||
        (payload.mode === "velocity_test" && errInfo.code === "CooldownActive");
      const detailText =
        payload.mode === "velocity_test" && errInfo.code === "CooldownActive" && json.primerTxHash
          ? `Primer payment (${shortHash(json.primerTxHash)}) activated the on-chain cooldown clock, and the immediate rapid-fire burst was blocked at 0 gas: ${errInfo.detail}`
          : errInfo.detail || "Transaction rejected by WardGateVaultV2 rules.";
      renderInspectionTrace({
        mode: "blocked",
        tone: isExpectedDefense ? "success" : "danger",
        title: isExpectedDefense ? `Blocked at preflight: ${errInfo.title || errInfo.code}` : errInfo.title || errInfo.code,
        detail: detailText,
        payloadObj: json,
        txHash: json.txHash || null,
      });
      state.audit?.recordRevertTelemetry({
        code: errInfo.code || "REVERT",
        title: errInfo.title || "Firewall rejection",
        detail: detailText,
        txHash: json.txHash || null,
      });
      showToast(
        isExpectedDefense ? "success" : "error",
        detailText,
        json.txHash || null,
        errInfo.title || "Blocked"
      );
    }

    await refreshLiveState();
    await state.audit?.refresh();
  } catch (err) {
    const decoded = decodeError(err);
    showToast("error", decoded.detail, null, decoded.title);
  } finally {
    setButtonLoading(btn, false);
  }
}

/* ==========================================================================
   Quarantine Queue, Off-Chain Context & Confirmation Modal
   ========================================================================== */
async function refreshOffchainPayments() {
  if (!state.activeVaultAddress || !isSiweMatchingWallet()) return;
  const res = await apiFetch(`/api/payments?vault=${encodeURIComponent(state.activeVaultAddress)}`);
  if (res.ok && Array.isArray(res.json.items)) {
    state.offchainPayments = res.json.items;
    state.offchainByQId.clear();
    for (const item of res.json.items) {
      if (item.qId !== null && item.qId !== undefined) {
        state.offchainByQId.set(Number(item.qId), item);
      }
    }
    state.audit?.mergeOffchainActivities(res.json.items);
  }
}

function openQuarantineConfirmModal({ qId, approve, recipient, amountUnits, taskId, reasonLabel }) {
  state.pendingQuarantineAction = { qId, approve, recipient, amountUnits, taskId };
  const dlg = $("quarantine-confirm-dialog");
  $("q-confirm-title").textContent = approve ? "Approve held payment" : "Reject held payment";
  $("q-confirm-copy").textContent = approve
    ? `Release ${fmtUsdDetail(amountUnits)} from escrow to this counterparty? This transfer is irreversible once confirmed.`
    : `Reject payment #${qId}, unlock ${fmtUsdDetail(amountUnits)}, and refund its reserved spending-window budget?`;

  const meta = $("q-confirm-meta");
  meta.textContent = "";

  const r1 = document.createElement("div");
  r1.className = "wg-hash-row";
  const r1Lbl = document.createElement("span");
  r1Lbl.className = "wg-hash-row__label";
  r1Lbl.textContent = "Amount";
  const r1Val = document.createElement("span");
  r1Val.className = "wg-tabular";
  r1Val.style.fontWeight = "600";
  r1Val.textContent = fmtUsdDetail(amountUnits);
  r1.append(r1Lbl, r1Val);

  const r2 = document.createElement("div");
  r2.className = "wg-hash-row";
  const r2Lbl = document.createElement("span");
  r2Lbl.className = "wg-hash-row__label";
  r2Lbl.textContent = "Hold reason";
  r2.append(r2Lbl, createBadge(reasonLabel || "Held for review", "warning"));

  const r3 = document.createElement("div");
  r3.className = "wg-hash-row";
  const r3Lbl = document.createElement("span");
  r3Lbl.className = "wg-hash-row__label";
  r3Lbl.textContent = "Recipient";
  r3.append(
    r3Lbl,
    createAddressChip(recipient, {
      explorerUrl: explorerAddress(recipient),
      label: "recipient address",
      onCopy: () => showToast("info", "Recipient address copied."),
    })
  );

  meta.append(r1, r2, r3);

  const confirmBtn = $("btn-q-confirm-action");
  confirmBtn.className = `wg-btn ${approve ? "wg-btn--primary" : "wg-btn--destructive"}`;
  confirmBtn.textContent = approve ? "Approve payment" : "Reject payment";

  openAccessibleModal(dlg);
}

async function executePendingQuarantineDecision() {
  const action = state.pendingQuarantineAction;
  if (!action) return;
  const confirmBtn = $("btn-q-confirm-action");
  setButtonLoading(confirmBtn, true);
  try {
    const vaultAddr = requireActiveVaultAddress();
    const signer = await requireSigner();
    const { vault } = getWriteContracts(signer, vaultAddr);
    const { vault: vaultRead } = getReadContracts(vaultAddr);
    showToast("info", `${action.approve ? "Signing WOTS+/Merkle proof & approving" : "Rejecting"} payment #${action.qId}…`);

    let tx;
    if (action.approve) {
      if (state.activeVaultHasPQ !== false) {
        const [qItem, qMeta] = await vaultRead.getQuarantineItem(action.qId);
        const pqProof = await signVaultActionEncoded(
          vaultAddr,
          VAULT_PQ_ACTIONS.APPROVE_QUARANTINED,
          ["uint256", "address", "uint256", "bytes32"],
          [BigInt(action.qId), qItem.recipient, qItem.amount, qMeta.taskId]
        );
        tx = await vault.approveQuarantined(action.qId, pqProof);
      } else {
        const legVault = new ethers.Contract(vaultAddr, LEGACY_VAULT_V20_ABI, signer);
        tx = await legVault.approveQuarantined(action.qId);
      }
    } else {
      tx = await vault.rejectQuarantined(action.qId);
    }
    const receipt = await waitTxConfirmed(tx);

    await apiFetch("/api/payments", {
      method: "POST",
      body: {
        action: "record_resolution",
        vaultAddress: vaultAddr,
        qId: Number(action.qId),
        status: action.approve ? "approved" : "rejected",
        txHash: receipt.hash,
      },
    }).catch(() => {});

    closeAccessibleModal($("quarantine-confirm-dialog"));
    showToast(
      action.approve ? "success" : "info",
      action.approve
        ? `Released ${fmtUsdDetail(action.amountUnits)} in block #${receipt.blockNumber}.`
        : `Rejected #${action.qId} and refunded ${fmtUsdDetail(action.amountUnits)} to available balance and window limits.`,
      receipt.hash
    );

    if (action.approve) {
      const isTrustedTarget =
        state.config.trustedMerchantAddress &&
        action.recipient?.toLowerCase() === state.config.trustedMerchantAddress.toLowerCase();
      state.lastApprovedQuarantine = {
        qId: String(action.qId),
        txHash: receipt.hash,
        taskId: action.taskId,
        vaultAddress: vaultAddr,
        endpoint: isTrustedTarget ? "trusted" : "untrusted",
      };
      const verifyBtn = createButton({
        label: "Verify x402 unlock (HTTP 200)",
        variant: "secondary",
        size: "sm",
        onClick: handleVerifyQuarantineUnlock,
      });
      $("quarantine-unlock-slot").replaceChildren(
        createCallout({
          tone: "success",
          title: "Payment approved & settled on-chain",
          body: `Pending item #${action.qId} settled in tx ${shortHash(receipt.hash)}. Verify that the x402 endpoint unlocks HTTP 200 with this receipt.`,
          actionEl: verifyBtn,
        })
      );
      $("quarantine-unlock-slot").hidden = false;
    }

    await refreshLiveState();
    await state.audit?.refresh();
  } catch (err) {
    const decoded = decodeError(err);
    showToast("error", decoded.detail, null, decoded.title);
  } finally {
    setButtonLoading(confirmBtn, false);
  }
}

async function handleVerifyQuarantineUnlock(e) {
  if (!state.lastApprovedQuarantine) return;
  const btn = e.currentTarget;
  setButtonLoading(btn, true);
  try {
    const mcpToken = $("input-sandbox-mcp-token")?.value.trim() || "";
    if (!isSiweMatchingWallet() && !mcpToken.startsWith("wg_mcp_")) {
      await ensureSiweAuthenticated();
    }
    const { json } = await apiFetch("/api/agent/execute", {
      method: "POST",
      body: {
        mode: "verify_unlock",
        endpoint: state.lastApprovedQuarantine.endpoint || "untrusted",
        txHash: state.lastApprovedQuarantine.txHash,
        taskId: state.lastApprovedQuarantine.taskId,
        vaultAddress: state.lastApprovedQuarantine.vaultAddress,
        ...(mcpToken.startsWith("wg_mcp_") ? { mcpToken } : {}),
      },
    });
    switchView("agent");
    renderInspectionTrace({
      mode: json.ok ? "unlocked_manual" : "blocked",
      tone: json.ok ? "success" : "danger",
      title: json.ok ? "Held endpoint unlocked (HTTP 200)" : json.error?.title || `Endpoint returned HTTP ${json.httpStatus || "error"}`,
      detail: json.ok
        ? "Verified factory-deployed vault settlement emitted by your approval transaction."
        : json.error?.detail || `Endpoint returned HTTP ${json.httpStatus || "error"}.`,
      payloadObj: json,
      txHash: state.lastApprovedQuarantine.txHash,
    });
    showToast(
      json.ok ? "success" : "error",
      json.ok ? "Endpoint unlocked using your approval transaction." : json.error?.detail || `Endpoint returned HTTP ${json.httpStatus || "error"}.`,
      state.lastApprovedQuarantine.txHash
    );
  } catch (err) {
    const decoded = decodeError(err);
    showToast("error", decoded.detail, null, decoded.title);
  } finally {
    setButtonLoading(btn, false);
  }
}

async function refreshQuarantineTable(pendingIds = null) {
  const loadingEl = $("quarantine-loading");
  const errorEl = $("quarantine-error");
  const emptyEl = $("quarantine-empty");
  const wrapEl = $("quarantine-table-wrap");
  const tbody = $("quarantine-tbody");
  const { vault, registry } = getReadContracts();

  if (!vault) return;

  if (!state.quarantineLoadedOnce) {
    loadingEl.replaceChildren(createTableSkeleton(3));
    loadingEl.hidden = false;
    wrapEl.hidden = true;
    emptyEl.hidden = true;
    errorEl.hidden = true;
  }

  try {
    const ids = pendingIds ?? Array.from(await vault.getPendingQuarantinePage(0, 25));
    state.quarantineLoadedOnce = true;
    loadingEl.hidden = true;
    errorEl.hidden = true;

    if (ids.length === 0) {
      if (state.lastQuarantineRenderSig !== "empty") {
        state.lastQuarantineRenderSig = "empty";
        document.querySelectorAll('.wg-menu-popover[data-portal="true"]').forEach((el) => el.remove());
        wrapEl.hidden = true;
        emptyEl.replaceChildren(
          createEmptyState({
            icon: "shieldCheck",
            title: "No payments held for review",
            description: "Payments paused by Manual Approval Mode, low ERC-8004 trust, or your auto-approve ceiling will appear here.",
            action: {
              label: "Open Agent Lab",
              variant: "secondary",
              onClick: () => switchView("agent"),
            },
          })
        );
        emptyEl.hidden = false;
      }
      return;
    }

    const rows = await Promise.all(
      ids.map(async (qId) => {
        const [payment, meta] = await vault.getQuarantineItem(qId);
        const liveScore = registry ? await registry.getReputationScore(payment.recipient) : meta.recipientScore;
        return { qId: Number(qId), payment, meta, liveScore: Number(liveScore) };
      })
    );

    const renderSig = rows
      .map((r) => {
        const oc = state.offchainByQId.get(r.qId);
        return [
          r.qId,
          Number(r.meta.reason),
          r.liveScore,
          String(r.payment.amount),
          r.payment.recipient,
          oc?.agentName || "",
          oc?.agentReason || oc?.x402Url || "",
        ].join(":");
      })
      .join("|");

    emptyEl.hidden = true;
    wrapEl.hidden = false;

    // Preserve interactive buttons & open overflow menus when queue data hasn't changed; update relative ages in-place.
    if (state.lastQuarantineRenderSig === renderSig) {
      for (const row of rows) {
        const ageCell = tbody.querySelector(`td[data-q-age="${row.qId}"]`);
        if (ageCell) ageCell.textContent = formatRelativeAge(row.meta.createdAt);
      }
      return;
    }

    state.lastQuarantineRenderSig = renderSig;
    document.querySelectorAll('.wg-menu-popover[data-portal="true"]').forEach((el) => el.remove());
    tbody.textContent = "";

    for (const row of rows) {
      const offchain = state.offchainByQId.get(row.qId);
      const reasonCode = Number(row.meta.reason);
      const reasonLabel = HOLD_REASON_LABELS[reasonCode] || "Held pending";
      const tr = document.createElement("tr");

      // Col 1: ID
      const th = document.createElement("th");
      th.scope = "row";
      th.dataset.label = "ID";
      th.className = "wg-mono";
      th.textContent = `#${row.qId}`;

      // Col 2: Hold Reason
      const tdReason = document.createElement("td");
      tdReason.dataset.label = "Hold reason";
      tdReason.appendChild(createBadge(reasonLabel, reasonCode === 1 ? "info" : "warning"));

      // Col 3: Agent & Context
      const tdAgent = document.createElement("td");
      tdAgent.dataset.label = "Agent & context";
      const matchedAgent = state.pairedAgents.find(
        (a) => a.sessionKeyAddress?.toLowerCase() === row.payment.sessionKey.toLowerCase()
      );
      const agentName = document.createElement("div");
      agentName.style.fontWeight = "500";
      agentName.textContent = offchain?.agentName || matchedAgent?.agentName || `Session ${shortHash(row.payment.sessionKey)}`;
      const ctxSub = document.createElement("div");
      ctxSub.className = "wg-cell-sub wg-mono";
      ctxSub.textContent = offchain?.agentReason || offchain?.x402Url || shortHash(row.meta.taskId);
      tdAgent.append(agentName, ctxSub);

      // Col 4: Recipient
      const tdRec = document.createElement("td");
      tdRec.dataset.label = "Recipient";
      tdRec.appendChild(
        createAddressChip(row.payment.recipient, {
          explorerUrl: explorerAddress(row.payment.recipient),
          label: "recipient",
          onCopy: () => showToast("info", "Recipient address copied."),
        })
      );

      // Col 5: Score
      const tdScore = document.createElement("td");
      tdScore.dataset.label = "Score";
      const scoreWrap = document.createElement("div");
      scoreWrap.className = "wg-score-cell";
      const scoreText = document.createElement("span");
      scoreText.className = "wg-score-cell__text";
      scoreText.textContent = `${row.liveScore} / min ${row.meta.minRequiredScore}`;
      const bar = document.createElement("div");
      bar.className = "wg-mini-bar";
      const fill = document.createElement("div");
      fill.className = `wg-mini-bar__fill ${row.liveScore >= Number(row.meta.minRequiredScore) ? "is-pass" : ""}`;
      fill.style.inlineSize = `${Math.min(100, row.liveScore)}%`;
      bar.appendChild(fill);
      scoreWrap.append(scoreText, bar);
      tdScore.appendChild(scoreWrap);

      // Col 6: Amount
      const tdAmt = document.createElement("td");
      tdAmt.dataset.label = "Amount";
      tdAmt.className = "is-num";
      tdAmt.textContent = fmtUsdSummary(row.payment.amount);

      // Col 7: Age
      const tdAge = document.createElement("td");
      tdAge.dataset.label = "Age";
      tdAge.dataset.qAge = String(row.qId);
      tdAge.className = "wg-muted";
      tdAge.textContent = formatRelativeAge(row.meta.createdAt);

      // Col 8: Actions
      const tdActions = document.createElement("td");
      tdActions.dataset.mobileActions = "true";
      tdActions.className = "is-num";

      const actionWrap = document.createElement("div");
      actionWrap.className = "wg-table-actions";

      const approveBtn = createButton({
        label: "Approve",
        variant: "secondary",
        size: "sm",
        onClick: () =>
          openQuarantineConfirmModal({
            qId: row.qId,
            approve: true,
            recipient: row.payment.recipient,
            amountUnits: row.payment.amount,
            taskId: row.meta.taskId,
            reasonLabel,
          }),
      });

      const menuWrap = document.createElement("div");
      menuWrap.className = "wg-menu-wrap";

      const popover = document.createElement("div");
      popover.className = "wg-menu-popover";
      popover.dataset.portal = "true";
      popover.hidden = true;
      popover.setAttribute("role", "menu");

      const moreBtn = createButton({
        variant: "tertiary",
        icon: "moreHorizontal",
        ariaLabel: `More actions for payment #${row.qId}`,
        onClick: (e) => {
          e.stopPropagation();
          const wasOpen = !popover.hidden;
          closeAllPopovers();
          if (!wasOpen) {
            positionFloatingPopover(moreBtn, popover);
            moreBtn.setAttribute("aria-expanded", "true");
          }
        },
      });
      moreBtn.classList.add("wg-btn--icon");
      moreBtn.setAttribute("aria-haspopup", "menu");
      moreBtn.setAttribute("aria-expanded", "false");

      const rejectItem = document.createElement("button");
      rejectItem.type = "button";
      rejectItem.className = "wg-menu-item wg-menu-item--danger";
      rejectItem.setAttribute("role", "menuitem");
      rejectItem.append(createIcon("xCircle", 16), document.createTextNode("Reject payment"));
      rejectItem.addEventListener("click", () => {
        closeAllPopovers();
        openQuarantineConfirmModal({
          qId: row.qId,
          approve: false,
          recipient: row.payment.recipient,
          amountUnits: row.payment.amount,
          taskId: row.meta.taskId,
          reasonLabel,
        });
      });

      popover.appendChild(rejectItem);
      document.body.appendChild(popover);
      menuWrap.append(moreBtn);
      actionWrap.append(approveBtn, menuWrap);
      tdActions.appendChild(actionWrap);

      tr.append(th, tdReason, tdAgent, tdRec, tdScore, tdAmt, tdAge, tdActions);
      tbody.appendChild(tr);
    }
  } catch (err) {
    state.quarantineLoadedOnce = true;
    loadingEl.hidden = true;
    wrapEl.hidden = true;
    emptyEl.hidden = true;
    errorEl.replaceChildren(
      createCallout({
        tone: "danger",
        title: "Could not load held payments",
        body: err.message || "Unable to reach QDay Aevum RPC.",
        actionEl: createButton({
          label: "Retry",
          variant: "secondary",
          size: "sm",
          onClick: () => refreshQuarantineTable(),
        }),
      })
    );
    errorEl.hidden = false;
  }
}

/* ==========================================================================
   AI Agents & MCP Connections Table
   ========================================================================== */
async function refreshMcpAgents() {
  if (!isSiweMatchingWallet() || !state.activeVaultAddress) {
    renderMcpAgentsTable();
    return;
  }

  const res = await apiFetch(`/api/agents?vault=${encodeURIComponent(state.activeVaultAddress)}`);
  if (res.status === 401) {
    saveStoredSiwe(null, null);
    renderMcpAgentsTable();
    return;
  }
  if (res.ok && Array.isArray(res.json.agents)) {
    state.pairedAgents = res.json.agents;
    const { vault } = getReadContracts();
    if (vault && state.pairedAgents.length > 0) {
      await Promise.all(
        state.pairedAgents.map(async (agent) => {
          if (!ethers.isAddress(agent.sessionKeyAddress)) return;
          try {
            const s = await vault.getSessionStatus(agent.sessionKeyAddress);
            state.sessionActiveByKey.set(agent.sessionKeyAddress.toLowerCase(), Boolean(s.activeNow));
          } catch {
            // Leave unknown if RPC call fails
          }
        })
      );
    }
    renderMcpAgentsTable();
    syncSessionSelectDropdown(state.sessionKeys);
  }
}

function renderMcpAgentsTable() {
  const emptyEl = $("mcp-agents-empty");
  const wrapEl = $("mcp-agents-table-wrap");
  const tbody = $("mcp-agents-tbody");
  if (!emptyEl || !wrapEl || !tbody) return;

  if (!state.activeVaultAddress) {
    if (state.lastAgentsRenderSig !== "no-vault") {
      state.lastAgentsRenderSig = "no-vault";
      wrapEl.hidden = true;
      emptyEl.replaceChildren(
        createEmptyState({
          icon: "cpu",
          title: "Select or deploy a smart vault",
          description: "Connect your wallet and deploy a personal smart vault to pair AI agents over Streamable HTTP MCP.",
        })
      );
      emptyEl.hidden = false;
    }
    return;
  }

  if (!isSiweMatchingWallet()) {
    if (state.lastAgentsRenderSig !== "no-siwe") {
      state.lastAgentsRenderSig = "no-siwe";
      wrapEl.hidden = true;
      emptyEl.replaceChildren(
        createEmptyState({
          icon: "key",
          title: "Sign in to manage paired MCP agents",
          description: "Authenticate once with a gasless EIP-4361 wallet signature to view, pair, or revoke MCP bearer tokens for this vault.",
          action: {
            label: "Sign in (gasless)",
            variant: "primary",
            onClick: async () => {
              try {
                await ensureSiweAuthenticated();
                showToast("success", "Signed in via gasless EIP-4361 SIWE.");
                await refreshLiveState();
              } catch (err) {
                const decoded = decodeError(err);
                showToast("error", decoded.detail, null, decoded.title);
              }
            },
          },
        })
      );
      emptyEl.hidden = false;
    }
    return;
  }

  if (state.pairedAgents.length === 0) {
    if (state.lastAgentsRenderSig !== "empty") {
      state.lastAgentsRenderSig = "empty";
      wrapEl.hidden = true;
      emptyEl.replaceChildren(
        createEmptyState({
          icon: "cpu",
          title: "No MCP agents paired yet",
          description: "Fill out the pairing form on the left to authorize a scoped session key on-chain and generate your Cursor / Claude MCP JSON config.",
        })
      );
      emptyEl.hidden = false;
    }
    return;
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const agentsSig = state.pairedAgents
    .map((a) => {
      const onChainActive = state.sessionActiveByKey.get(a.sessionKeyAddress?.toLowerCase() || "");
      const isExpired = Boolean(a.expiresAt && Number(a.expiresAt) <= nowSec);
      return `${a.id}:${a.agentName}:${a.authMethod || "bearer"}:${a.tokenPrefix}:${a.revokedAt ? 1 : 0}:${isExpired ? 1 : 0}:${onChainActive === false ? 0 : 1}`;
    })
    .join("|");

  emptyEl.hidden = true;
  wrapEl.hidden = false;
  if (state.lastAgentsRenderSig === agentsSig) return;
  state.lastAgentsRenderSig = agentsSig;

  tbody.textContent = "";

  for (const agent of state.pairedAgents) {
    const tr = document.createElement("tr");

    const th = document.createElement("th");
    th.scope = "row";
    th.dataset.label = "Agent";
    th.textContent = agent.agentName;

    const tdKey = document.createElement("td");
    tdKey.dataset.label = "Session key";
    tdKey.appendChild(
      createAddressChip(agent.sessionKeyAddress, {
        explorerUrl: explorerAddress(agent.sessionKeyAddress),
        label: "session key",
        onCopy: () => showToast("info", "Session key copied."),
      })
    );

    const tdToken = document.createElement("td");
    tdToken.dataset.label = "Authenticator";
    const isOAuth = agent.authMethod === "oauth";
    const authWrap = document.createElement("div");
    authWrap.className = "wg-actions-row";
    authWrap.appendChild(
      createBadge(
        isOAuth ? "OAuth 2.1" : agent.custodyMode === "self_custody" ? "Self-custody" : "Bearer",
        isOAuth ? "info" : "neutral"
      )
    );
    const prefixSpan = document.createElement("span");
    prefixSpan.className = "wg-mono wg-muted";
    const prefixStr = String(agent.tokenPrefix || "");
    prefixSpan.textContent = isOAuth
      ? agent.oauthClientName || prefixStr
      : prefixStr.includes("...") || prefixStr.endsWith("…")
        ? prefixStr
        : `${prefixStr}…`;
    authWrap.appendChild(prefixSpan);
    tdToken.appendChild(authWrap);

    const isRevoked = Boolean(agent.revokedAt);
    const isExpired = agent.expiresAt && Number(agent.expiresAt) <= nowSec;
    const onChainActive = state.sessionActiveByKey.get(agent.sessionKeyAddress?.toLowerCase() || "");
    const isKilledOnChain = onChainActive === false;

    const tdStatus = document.createElement("td");
    tdStatus.dataset.label = "Status";
    const statusLabel = isKilledOnChain
      ? "Killed on-chain"
      : isRevoked
        ? "Revoked"
        : isExpired
          ? "Expired"
          : "Active";
    tdStatus.appendChild(
      createBadge(statusLabel, isKilledOnChain || isRevoked || isExpired ? "danger" : "success")
    );

    const tdActions = document.createElement("td");
    tdActions.dataset.mobileActions = "true";
    tdActions.className = "is-num";
    const rowBtns = document.createElement("div");
    rowBtns.className = "wg-table-actions";

    if (!isRevoked) {
      const revokeTokenBtn = createButton({
        label: isOAuth ? "Revoke access" : "Revoke token",
        variant: "secondary",
        size: "sm",
        onClick: async (e) => {
          const btn = e.currentTarget;
          setButtonLoading(btn, true);
          try {
            const res = await apiFetch("/api/agents", {
              method: "POST",
              body: { action: "revoke", agentId: agent.id },
            });
            if (!res.ok) throw new Error(res.json?.error || "Failed to revoke MCP token.");
            if (
              agent.id === state.lastPairedMcpAgentId ||
              (state.lastPairedMcpToken && $("input-sandbox-mcp-token")?.value === state.lastPairedMcpToken)
            ) {
              $("input-sandbox-mcp-token").value = "";
              state.lastPairedMcpAgentId = null;
              state.lastPairedMcpToken = null;
            }
            showToast("warning", `MCP token for "${agent.agentName}" revoked off-chain immediately.`);
            state.lastAgentsRenderSig = null;
            await refreshMcpAgents();
          } catch (err) {
            const decoded = decodeError(err);
            showToast("error", decoded.detail, null, decoded.title);
          } finally {
            setButtonLoading(btn, false);
          }
        },
      });
      rowBtns.appendChild(revokeTokenBtn);
    }

    const killChainBtn = createButton({
      label: isKilledOnChain ? "Revoked on-chain" : "Kill on-chain",
      variant: isKilledOnChain ? "secondary" : "destructive",
      size: "sm",
      disabled: isKilledOnChain,
      onClick: async (e) => {
        const btn = e.currentTarget;
        setButtonLoading(btn, true);
        try {
          const vaultAddr = requireActiveVaultAddress();
          const signer = await requireSigner();
          const { vault } = getWriteContracts(signer, vaultAddr);
          const tx = await vault.emergencyRevoke(agent.sessionKeyAddress);
          showToast("info", "Submitted emergencyRevoke on QDay Aevum…", tx.hash);
          const receipt = await waitTxConfirmed(tx);
          state.sessionActiveByKey.set(agent.sessionKeyAddress.toLowerCase(), false);
          state.lastAgentsRenderSig = null;
          showToast("warning", `Session key ${shortHash(agent.sessionKeyAddress)} disabled on-chain.`, receipt.hash);
          await refreshLiveState();
          await state.audit?.refresh();
        } catch (err) {
          const decoded = decodeError(err);
          showToast("error", decoded.detail, null, decoded.title);
        } finally {
          setButtonLoading(btn, false);
        }
      },
    });
    rowBtns.appendChild(killChainBtn);

    tdActions.appendChild(rowBtns);
    tr.append(th, tdKey, tdToken, tdStatus, tdActions);
    tbody.appendChild(tr);
  }
}

/* ==========================================================================
   Audit Log Table, Search, Range, CSV Export & Right-Side Detail Drawer
   ========================================================================== */
function getFilteredAuditEntries(allEntries) {
  const filter = state.activeAuditFilter;
  const q = state.auditSearchQuery.trim().toLowerCase();
  return allEntries.filter((e) => {
    if (filter !== "all" && e.type !== filter) return false;
    if (!q) return true;
    return (
      (e.txHash || "").toLowerCase().includes(q) ||
      (e.summary || "").toLowerCase().includes(q) ||
      (e.label || "").toLowerCase().includes(q) ||
      (e.rawName || "").toLowerCase().includes(q)
    );
  });
}

function openAuditDrawer(entry, triggerEl) {
  state.drawerTriggerEl = triggerEl instanceof HTMLElement ? triggerEl : null;
  $("drawer-title").textContent = entry.label;
  const body = $("audit-drawer-body");
  body.textContent = "";

  const statusTone =
    entry.severity === "success"
      ? "success"
      : entry.severity === "warning"
        ? "warning"
        : entry.severity === "danger"
          ? "danger"
          : "neutral";

  const metaCard = document.createElement("div");
  metaCard.className = "wg-hash-panel";

  const statusRow = document.createElement("div");
  statusRow.className = "wg-hash-row";
  const sLbl = document.createElement("span");
  sLbl.className = "wg-hash-row__label";
  sLbl.textContent = "Outcome";
  statusRow.append(sLbl, createBadge(entry.label, statusTone));

  const rawRow = document.createElement("div");
  rawRow.className = "wg-hash-row";
  const rLbl = document.createElement("span");
  rLbl.className = "wg-hash-row__label";
  rLbl.textContent = "Contract event";
  const rVal = document.createElement("code");
  rVal.className = "wg-inline-code";
  rVal.textContent = entry.rawName || entry.type;
  rawRow.append(rLbl, rVal);

  const blkRow = document.createElement("div");
  blkRow.className = "wg-hash-row";
  const bLbl = document.createElement("span");
  bLbl.className = "wg-hash-row__label";
  bLbl.textContent = "Block";
  const bVal = document.createElement("span");
  bVal.className = "wg-mono";
  bVal.textContent = entry.blockNumber ? `#${entry.blockNumber.toLocaleString()}` : "Preflight (0 gas)";
  blkRow.append(bLbl, bVal);

  metaCard.append(statusRow, rawRow, blkRow);

  const descP = document.createElement("p");
  descP.className = "wg-card__desc";
  descP.textContent = entry.summary;

  body.append(descP, metaCard);

  if (entry.txHash) {
    const txLabel = document.createElement("span");
    txLabel.className = "wg-overline";
    txLabel.textContent = "Transaction hash";

    const txBox = document.createElement("div");
    txBox.className = "wg-code-box";
    const copyBtn = createButton({
      variant: "secondary",
      icon: "copy",
      ariaLabel: "Copy transaction hash",
      onClick: () => copyText(entry.txHash, "Transaction hash"),
    });
    copyBtn.classList.add("wg-btn--icon", "wg-code-box__copy");
    const pre = document.createElement("pre");
    pre.className = "wg-code-pre";
    pre.textContent = entry.txHash;
    txBox.append(copyBtn, pre);
    body.append(txLabel, txBox);

    if (entry.explorerUrl) {
      const link = document.createElement("a");
      link.href = entry.explorerUrl;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.className = "wg-btn wg-btn--tertiary";
      link.append(document.createTextNode("View on QDay Explorer"), createIcon("externalLink", 16));
      body.appendChild(link);
    }
  }

  if (entry.decodedArgs && Object.keys(entry.decodedArgs).length > 0) {
    const argLabel = document.createElement("span");
    argLabel.className = "wg-overline";
    argLabel.textContent = "Decoded parameters";

    const argBox = document.createElement("div");
    argBox.className = "wg-code-box";
    const argPre = document.createElement("pre");
    argPre.className = "wg-code-pre";
    renderSyntaxJson(argPre, entry.decodedArgs);
    argBox.appendChild(argPre);
    body.append(argLabel, argBox);
  }

  $("audit-drawer-backdrop").hidden = false;
  $("btn-close-drawer").focus();
}

function closeAuditDrawer() {
  $("audit-drawer-backdrop").hidden = true;
  if (state.drawerTriggerEl?.isConnected) {
    state.drawerTriggerEl.focus();
  }
  state.drawerTriggerEl = null;
}

function renderAuditTable(entries) {
  $("audit-loading").hidden = true;

  const filtered = getFilteredAuditEntries(entries);
  const emptyEl = $("audit-empty");
  const wrapEl = $("audit-table-wrap");
  const pagEl = $("audit-pagination");
  const tbody = $("audit-tbody");

  if (!state.activeVaultAddress) {
    if (state.lastAuditRenderSig !== "no-vault") {
      state.lastAuditRenderSig = "no-vault";
      wrapEl.hidden = true;
      pagEl.hidden = true;
      emptyEl.replaceChildren(
        createEmptyState({
          icon: "activity",
          title: "No active personal vault selected",
          description: "Audit logs are strictly isolated per vault. Connect your wallet and select or deploy a vault to stream events.",
        })
      );
      emptyEl.hidden = false;
    }
    return;
  }

  if (filtered.length === 0) {
    const isFiltered = state.activeAuditFilter !== "all" || state.auditSearchQuery.trim() !== "";
    const emptySig = `empty:${state.activeVaultAddress}:${isFiltered ? "filtered" : "raw"}`;
    if (state.lastAuditRenderSig !== emptySig) {
      state.lastAuditRenderSig = emptySig;
      wrapEl.hidden = true;
      pagEl.hidden = true;
      emptyEl.replaceChildren(
        createEmptyState({
          icon: "activity",
          title: isFiltered ? "No matching events" : "No events recorded on this vault yet",
          description: isFiltered
            ? "Try clearing your search or widening the block range."
            : "Deposit tUSD8, save session rules, or run a test in Agent Lab to see on-chain activity here.",
          action: isFiltered
            ? {
                label: "Clear filters",
                variant: "secondary",
                onClick: () => {
                  state.activeAuditFilter = "all";
                  state.auditSearchQuery = "";
                  $("audit-search").value = "";
                  document.querySelectorAll(".wg-segmented__btn").forEach((b) =>
                    b.classList.toggle("is-active", b.dataset.filter === "all")
                  );
                  renderAuditTable(state.audit?.getEntries() || []);
                },
              }
            : {
                label: "Open Agent Lab",
                variant: "secondary",
                onClick: () => switchView("agent"),
              },
        })
      );
      emptyEl.hidden = false;
    }
    return;
  }

  const visible = filtered.slice(0, state.auditVisibleLimit);
  const auditSig = `${state.activeVaultAddress}|${state.activeAuditFilter}|${state.auditSearchQuery}|${state.auditVisibleLimit}|${filtered.length}|${visible.map((e) => e.id).join(",")}`;

  emptyEl.hidden = true;
  wrapEl.hidden = false;
  pagEl.hidden = filtered.length <= state.auditVisibleLimit;
  if (state.lastAuditRenderSig === auditSig) return;
  state.lastAuditRenderSig = auditSig;

  tbody.textContent = "";

  for (const item of visible) {
    const tr = document.createElement("tr");
    tr.className = "is-clickable";
    tr.tabIndex = 0;
    tr.addEventListener("click", () => openAuditDrawer(item, tr));
    tr.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        openAuditDrawer(item, tr);
      }
    });

    const tdBlock = document.createElement("td");
    tdBlock.dataset.label = "Block";
    tdBlock.className = "wg-mono wg-muted";
    tdBlock.textContent = item.blockNumber
      ? `#${item.blockNumber.toLocaleString()}`
      : item.isOffchainArchive
        ? "Archived"
        : "Preflight";

    const thEvent = document.createElement("th");
    thEvent.scope = "row";
    thEvent.dataset.label = "Event";
    const evWrap = document.createElement("span");
    evWrap.className = "wg-event-cell";
    const ic = document.createElement("span");
    ic.className = `wg-event-icon is-${item.severity || "info"}`;
    ic.appendChild(createIcon(item.icon || "info", 18));
    const lbl = document.createElement("span");
    lbl.textContent = item.label;
    evWrap.append(ic, lbl);
    thEvent.appendChild(evWrap);

    const tdSummary = document.createElement("td");
    tdSummary.dataset.label = "Details";
    tdSummary.textContent = item.summary;

    const tdTx = document.createElement("td");
    tdTx.dataset.label = "Transaction";
    tdTx.className = "is-num";
    if (item.txHash) {
      tdTx.appendChild(
        createAddressChip(item.txHash, {
          explorerUrl: item.explorerUrl,
          label: "transaction hash",
          onCopy: () => showToast("info", "Transaction hash copied."),
        })
      );
    } else {
      tdTx.className = "is-num wg-muted";
      tdTx.textContent = "0 gas";
    }

    tr.append(tdBlock, thEvent, tdSummary, tdTx);
    tbody.appendChild(tr);
  }

  pagEl.hidden = filtered.length <= state.auditVisibleLimit;
}

function exportAuditCsv() {
  const rows = getFilteredAuditEntries(state.audit?.getEntries() || []);
  if (rows.length === 0) {
    showToast("info", "No audit events available to export.");
    return;
  }
  const escapeCsv = (val) => {
    let s = String(val ?? "");
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return `"${s.replaceAll('"', '""')}"`;
  };
  const lines = [
    ["Block", "Event", "ContractEvent", "Details", "TransactionHash"].join(","),
    ...rows.map((r) => [r.blockNumber || "", r.label, r.rawName || r.type, r.summary, r.txHash || ""].map(escapeCsv).join(",")),
  ];
  const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `wardgate-audit-${Date.now()}.csv`;
  a.click();
  URL.revokeObjectURL(url);
  showToast("success", `Exported ${rows.length} audit events to CSV.`);
}

/* ==========================================================================
   Intent Preview & Sybil-Hardened ERC-8004 v2 Reputation Inspection
   ========================================================================== */
function computeTaskId(raw) {
  const trimmed = (raw || "").trim();
  if (!trimmed) return null;
  if (/^0x[0-9a-fA-F]{64}$/.test(trimmed)) return trimmed;
  return ethers.id(trimmed);
}

async function updateIntentPreview() {
  const rawTask = $("input-intent-task").value;
  const recipient = $("input-intent-recipient").value.trim();
  const amountStr = $("input-intent-amount").value.trim();
  syncAddressTick("input-intent-recipient", "tick-intent-recipient");

  const taskId = computeTaskId(rawTask);
  $("preview-task-id-slot").replaceChildren(
    createAddressChip(taskId || "—", {
      label: "task ID",
      onCopy: () => showToast("info", "Task ID copied."),
    })
  );

  if (!taskId || !ethers.isAddress(recipient) || !amountStr || Number(amountStr) <= 0) {
    $("preview-intent-hash-slot").replaceChildren(createAddressChip("—"));
    $("preview-intent-status-slot").replaceChildren(createBadge("Enter valid inputs", "neutral"));
    return null;
  }

  const amountUnits = ethers.parseUnits(amountStr, 6);
  const intentHash = ethers.keccak256(
    ethers.AbiCoder.defaultAbiCoder().encode(
      ["bytes32", "address", "uint256"],
      [taskId, ethers.getAddress(recipient), amountUnits]
    )
  );
  $("preview-intent-hash-slot").replaceChildren(
    createAddressChip(intentHash, {
      label: "intent hash",
      onCopy: () => showToast("info", "Intent hash copied."),
    })
  );

  const { vault } = getReadContracts();
  if (!vault) {
    $("preview-intent-status-slot").replaceChildren(createBadge("Select vault first", "neutral"));
    return { taskId, recipient: ethers.getAddress(recipient), amountUnits, intentHash };
  }

  try {
    const isApproved = await vault.approvedIntents(intentHash);
    $("preview-intent-status-slot").replaceChildren(
      createBadge(isApproved ? "Approved" : "Not approved", isApproved ? "success" : "neutral")
    );
  } catch {
    $("preview-intent-status-slot").replaceChildren(createBadge("Unavailable", "neutral"));
  }

  return { taskId, recipient: ethers.getAddress(recipient), amountUnits, intentHash };
}

async function inspectReputation(address) {
  if (!ethers.isAddress(address)) {
    throw new Error("Enter a valid 42-character EVM address.");
  }
  const checksumAddr = ethers.getAddress(address);
  const { vault, registry } = getReadContracts();
  if (!registry) {
    throw new Error("ERC-8004 Reputation Registry address is not configured.");
  }

  const [allowlisted, denylisted] = vault
    ? await Promise.all([
        vault.allowlistedRecipients(checksumAddr),
        vault.denylistedRecipients(checksumAddr),
      ])
    : [false, false];

  state.inspectedRepState = {
    address: checksumAddr,
    allowlisted: Boolean(allowlisted),
    denylisted: Boolean(denylisted),
  };

  let effectiveScore = 0;
  const floor = state.policyMinScore || 70;

  if (isV2RegistryAvailable()) {
    const evalData = await registry.evaluateTrust(checksumAddr);
    effectiveScore = Number(evalData.effectiveScore);
    const tierNum = Number(evalData.tier);
    $("rep-tier").textContent = !evalData.registered
      ? "Unregistered"
      : tierNum === 2
        ? "Attested verified"
        : "Unattested (capped ≤ 65)";
    const voterCount = Number(evalData.activeVoterCount);
    $("rep-breakdown").textContent = evalData.registered
      ? `${evalData.attested ? evalData.attestedScore : "None"} / ${evalData.bayesianCommunityScore} (${voterCount} ${voterCount === 1 ? "vote" : "votes"})`
      : "—";
    $("rep-payers").textContent = String(evalData.uniqueVerifiedPayers);
    $("rep-volume").textContent = fmtUsdSummary(evalData.settledVolumeUnits);
    $("rep-uri").textContent = evalData.agentURI || "—";
  } else {
    const [registered, score] = await Promise.all([
      registry.isRegistered(checksumAddr),
      registry.getReputationScore(checksumAddr),
    ]);
    effectiveScore = Number(score);
    $("rep-tier").textContent = registered ? "Legacy V1 registered" : "Unregistered";
    $("rep-breakdown").textContent = "V1 registry";
    $("rep-payers").textContent = "—";
    $("rep-volume").textContent = "—";
    $("rep-uri").textContent = "—";
  }

  $("rep-score").textContent = String(effectiveScore);
  $("rep-score-floor").textContent = `of 100 · policy minimum ${floor}`;
  renderScoreGauge($("rep-gauge-slot"), effectiveScore, floor);

  const verdictLabel = denylisted
    ? "Blocked (denylisted)"
    : allowlisted
      ? "Trusted (allowlisted)"
      : effectiveScore >= floor
        ? "Settles in Auto mode"
        : "Held for review";
  const verdictTone = denylisted
    ? "danger"
    : allowlisted || effectiveScore >= floor
      ? "success"
      : "warning";
  $("rep-verdict-slot").replaceChildren(createBadge(verdictLabel, verdictTone));

  $("rep-vault-rule").textContent = denylisted
    ? "Denylisted (blocked)"
    : allowlisted
      ? "Allowlisted (trusted)"
      : "Default policy";

  $("btn-allowlist-toggle").textContent = allowlisted ? "Remove from allowlist" : "Allowlist on my vault";
  $("btn-denylist-toggle").textContent = denylisted ? "Remove from denylist" : "Denylist on my vault";
}

/* ==========================================================================
   Documentation Contracts Table & Callouts
   ========================================================================== */
function populateDocsContent(cfg) {
  const mcpEndpointUrl = `${window.location.origin}/api/mcp`;
  $("mcp-server-url-inline").textContent = mcpEndpointUrl;
  if ($("input-oauth-mcp-url")) {
    $("input-oauth-mcp-url").value = mcpEndpointUrl;
  }

  const fmtPrice = (val) => `${Number(val).toFixed(2)} tUSD8`;
  if (cfg.pricing?.trustedFormatted) {
    $("trusted-price-label").textContent = fmtPrice(cfg.pricing.trustedFormatted);
    $("inject-price-label").textContent = fmtPrice(cfg.pricing.trustedFormatted);
  }
  if (cfg.pricing?.untrustedFormatted) {
    $("untrusted-price-label").textContent = fmtPrice(cfg.pricing.untrustedFormatted);
  }

  const rows = [
    {
      name: "WardGateVaultFactory",
      purpose: "On-chain production: deploys isolated ERC-1967 PQ-protected smart vaults per user",
      addr: cfg.vaultFactoryAddress,
    },
    {
      name: "WotsMerkleVerifier",
      purpose: "On-chain production: stateless Winternitz (w=16, 67-chain) + Merkle post-quantum signature verifier",
      addr: cfg.pqVerifierAddress,
    },
    {
      name: "WardGateVaultV2 (Implementation)",
      purpose: "On-chain production: singleton EIP-1167 smart vault logic contract",
      addr: cfg.vaultV2ImplementationAddress,
    },
    {
      name: "ERC8004RegistryV2",
      purpose: "On-chain production: Sybil-hardened identity, attestations & verified feedback",
      addr: cfg.registryV2Address || cfg.registryAddress,
    },
    {
      name: "tUSD8 Stablecoin",
      purpose: "On-chain production: official 6-decimal ERC-20 + EIP-2612 Permit token",
      addr: cfg.tusd8Address,
    },
    {
      name: "Multicall3",
      purpose: "On-chain production: batches multi-user vault reads into 1 RPC roundtrip",
      addr: cfg.multicall3Address,
    },
    {
      name: "Testbed Oracle (/api/x402/trusted)",
      purpose: "Sandbox reference only: attested merchant endpoint for x402 v2 testing",
      addr: cfg.trustedMerchantAddress,
    },
    {
      name: "Testbed Untrusted (/api/x402/untrusted)",
      purpose: "Sandbox reference only: unattested endpoint (capped ≤ 65/100)",
      addr: cfg.untrustedMerchantAddress,
    },
  ];

  const tbody = $("doc-contracts-tbody");
  tbody.textContent = "";
  for (const r of rows) {
    const tr = document.createElement("tr");
    const th = document.createElement("th");
    th.scope = "row";
    th.dataset.label = "Component";
    th.textContent = r.name;

    const tdPurpose = document.createElement("td");
    tdPurpose.dataset.label = "Scope & purpose";
    tdPurpose.textContent = r.purpose;

    const tdAddr = document.createElement("td");
    tdAddr.dataset.label = "Address";
    const valid = Boolean(r.addr && ethers.isAddress(r.addr));
    tdAddr.appendChild(
      createAddressChip(valid ? r.addr : "Pending deploy:v2", {
        explorerUrl: valid ? explorerAddress(r.addr) : null,
        label: `${r.name} address`,
        onCopy: () => showToast("info", `${r.name} address copied.`),
      })
    );

    tr.append(th, tdPurpose, tdAddr);
    tbody.appendChild(tr);
  }

  $("doc-escrow-callout").replaceChildren(
    createCallout({
      tone: "warning",
      title: "Solvency isolation & budget safety",
      body: "Available balance excludes funds reserved for Pending Approvals, and window caps reserve budget immediately on quarantine entry—refunding it if rejected.",
    })
  );

  $("doc-killswitch-callout").replaceChildren(
    createCallout({
      tone: "danger",
      title: "Dual-layer emergency revocation",
      body: "Revoke individual OAuth 2.1 grants or MCP bearer tokens off-chain in under 50ms, or call emergencyRevokeAll() on your smart vault to disable every agent session key on-chain in one transaction.",
    })
  );
}

/* ==========================================================================
   Web3 OAuth 2.1 Consent Flow (/oauth/authorize) & Initial URL Routing
   ========================================================================== */
async function computeSha256Base64Url(inputAscii) {
  const data = new TextEncoder().encode(inputAscii);
  const digest = await crypto.subtle.digest("SHA-256", data);
  const bytes = new Uint8Array(digest);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function enterOAuthConsentFlow(searchParams, { isPreview = false } = {}) {
  switchView("oauth-consent");

  const errSlot = $("oauth-consent-error");
  const bodyEl = $("oauth-consent-body");
  const badgeSlot = $("oauth-consent-platform-badge");
  const approveBtn = $("btn-oauth-approve");
  const denyBtn = $("btn-oauth-deny");

  const clientId = searchParams.get("client_id") || "";
  const redirectUri = searchParams.get("redirect_uri") || "";
  const responseType = searchParams.get("response_type") || "code";
  const codeChallenge = searchParams.get("code_challenge") || "";
  const codeChallengeMethod = searchParams.get("code_challenge_method") || "S256";
  const stateParam = searchParams.get("state") || "";
  const scopeParam = searchParams.get("scope") || "";
  const resourceParam = searchParams.get("resource") || "";

  state.oauthConsentContext = {
    isPreview,
    clientId,
    redirectUri,
    responseType,
    codeChallenge,
    codeChallengeMethod,
    state: stateParam,
    scope: scopeParam,
    resource: resourceParam,
    verified: false,
  };

  if (denyBtn) {
    denyBtn.textContent = isPreview ? "Back to AI Agents & MCP" : "Deny & return";
  }

  const qs = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: responseType,
    code_challenge: codeChallenge,
    code_challenge_method: codeChallengeMethod,
    scope: scopeParam,
    resource: resourceParam,
  });

  const infoRes = await apiFetch(`/api/oauth/client-info?${qs.toString()}`);
  if (!infoRes.ok || !infoRes.json?.ok) {
    errSlot.replaceChildren(
      createCallout({
        tone: "danger",
        title: "OAuth 2.1 authorization request rejected",
        body:
          infoRes.json?.errorDescription ||
          infoRes.json?.error ||
          "Invalid OAuth 2.1 parameters (check client_id, redirect_uri, and PKCE S256 challenge).",
      })
    );
    errSlot.hidden = false;
    bodyEl.hidden = true;
    return;
  }

  errSlot.hidden = true;
  bodyEl.hidden = false;
  const info = infoRes.json;
  state.oauthConsentContext.verified = true;
  state.oauthConsentContext.clientName = info.client.clientName;

  badgeSlot.replaceChildren(
    createBadge(
      isPreview ? `Preview · ${info.client.platformBadge}` : info.client.platformBadge,
      isPreview ? "warning" : "info"
    )
  );
  $("oauth-consent-client-name").textContent = info.client.clientName;
  $("oauth-consent-origin").textContent = info.client.redirectOrigin || info.client.redirectUri;
  $("oauth-consent-resource").textContent = info.resource || `${window.location.origin}/api/mcp`;
  $("input-oauth-agent-label").value = `${info.client.clientName}`;
  if ($("btn-oauth-approve-label")) {
    $("btn-oauth-approve-label").textContent = isPreview
      ? "Authorize on-chain (preview grant)"
      : `Authorize on-chain & connect ${info.client.platformBadge}`;
  }
  if (approveBtn) approveBtn.disabled = false;
}

async function initRouteFromUrl() {
  const url = new URL(window.location.href);
  const path = url.pathname.replace(/\/+$/, "") || "/";

  if (path === "/oauth/authorize" || url.searchParams.get("oauth_authorize") === "1") {
    await enterOAuthConsentFlow(url.searchParams, {
      isPreview: url.searchParams.get("preview") === "1",
    });
    return;
  }

  const viewParam = url.searchParams.get("view");
  const hashClean = (url.hash || "").replace(/^#/, "").trim();

  if (viewParam && VIEW_META[viewParam]) {
    switchView(viewParam);
    return;
  }
  if (hashClean === "lab" || hashClean === "agent") {
    switchView("agent");
  } else if (hashClean === "policy" || hashClean === "vault") {
    switchView("policy");
  } else if (hashClean === "mcp" || hashClean === "agents") {
    switchView("mcp");
  } else if (hashClean === "quarantine" || hashClean === "queue") {
    switchView("quarantine");
  } else if (hashClean === "audit") {
    switchView("audit");
  } else if (hashClean === "docs" || hashClean.startsWith("doc-sec-")) {
    switchView("docs", { preserveScroll: hashClean.startsWith("doc-sec-") });
    if (hashClean.startsWith("doc-sec-")) {
      requestAnimationFrame(() => {
        document.getElementById(hashClean)?.scrollIntoView({ behavior: "smooth" });
      });
    }
  }
}

/* ==========================================================================
   Vault Deployment & Kill-Switch Modal Handlers
   ========================================================================== */
async function handleDeployVault(initialModeNum, btn) {
  setButtonLoading(btn, true);
  try {
    const signer = await requireSigner();
    const ownerAddr = await signer.getAddress();
    const { factory } = getWriteContracts(signer, null);
    const { factory: factoryRead } = getReadContracts(null);
    if (!factory || !factoryRead) {
      throw new Error("WardGateVaultFactory is not deployed yet (run npm run deploy:v2).");
    }

    const nextIdx = await factoryRead.nextVaultIndex(ownerAddr);
    const predictedAddr = await factoryRead.predictVaultAddress(ownerAddr, nextIdx);
    showToast("info", "Generating device-local WOTS+/Merkle post-quantum keypair…");
    const localTree = await createLocalVaultPQTree({
      chainId: state.config.chainId,
      vaultAddress: predictedAddr,
      ownerAddress: ownerAddr,
    });

    showToast("info", "Confirm PQ-protected smart vault deployment in your wallet…");
    const tx = await factory.createVault(Number(initialModeNum), localTree.pqRoot);
    showToast("info", "Deploying your isolated WardGate smart vault on QDay Aevum…", tx.hash);
    const receipt = await waitTxConfirmed(tx);

    let createdAddr = null;
    for (const log of receipt.logs) {
      try {
        const parsed = factory.interface.parseLog({ topics: log.topics, data: log.data });
        if (parsed?.name === "VaultCreated") {
          createdAddr = ethers.getAddress(parsed.args.vault);
          break;
        }
      } catch {}
    }

    if (createdAddr) {
      state.activeVaultAddress = createdAddr;
      state.selectedSessionKey = null;
      state.policyFormSessionKey = null;
      state.policyFormDirty = false;
      state.lastQuarantineRenderSig = null;
      state.lastAgentsRenderSig = null;
      state.lastAuditRenderSig = null;
      if (isSiweMatchingWallet()) {
        await apiFetch("/api/agents", {
          method: "POST",
          body: {
            action: "register_vault",
            vaultAddress: createdAddr,
            txHash: receipt.hash,
          },
        }).catch(() => {});
      }
    }

    showToast("success", `Personal smart vault deployed: ${shortHash(createdAddr || "")}`, receipt.hash);
    await refreshLiveState();
    await state.audit?.refresh();
  } catch (err) {
    const decoded = decodeError(err);
    showToast("error", decoded.detail, null, decoded.title);
  } finally {
    setButtonLoading(btn, false);
  }
}

function openKillSwitchModal() {
  closeAllPopovers();
  if (!state.activeVaultAddress) {
    showToast("warning", "Create or select a personal smart vault first.");
    return;
  }

  $("kill-switch-callout-slot").replaceChildren(
    createCallout({
      tone: "danger",
      title: "This immediately halts all autonomous payments on your vault",
      body: "Broadcasts emergencyRevokeAll() on QDay Aevum (Chain 44005), disabling every active agent session key until you authorize a new session.",
    })
  );

  $("dialog-vault-chip-slot").replaceChildren(
    createAddressChip(state.activeVaultAddress, {
      explorerUrl: explorerAddress(state.activeVaultAddress),
      label: "active vault",
      onCopy: () => showToast("info", "Active vault address copied."),
    })
  );

  $("input-revoke-confirm").value = "";
  $("btn-confirm-revoke").disabled = true;
  openAccessibleModal($("kill-switch-dialog"));
}

/* ==========================================================================
   Event Wiring
   ========================================================================== */
function wireEvents() {
  // Navigation (sidebar + bottom bar + brand link)
  document.querySelectorAll("[data-view]").forEach((btn) => {
    btn.addEventListener("click", () => switchView(btn.dataset.view));
  });
  $("brand-home-link").addEventListener("click", (e) => {
    e.preventDefault();
    switchView("agent");
  });
  $("btn-lab-open-mcp").addEventListener("click", () => switchView("mcp"));

  // Vault & Policy internal tabs + MCP Dual Authenticator tabs (with WAI-ARIA keyboard roving focus)
  document.querySelectorAll("[data-policy-tab]").forEach((btn) => {
    btn.addEventListener("click", () => switchPolicyTab(btn.dataset.policyTab));
  });
  wireAccessibleTablistArrows("[data-policy-tab]", (tab) => switchPolicyTab(tab.dataset.policyTab));

  document.querySelectorAll("[data-mcp-tab]").forEach((btn) => {
    btn.addEventListener("click", () => switchMcpTab(btn.dataset.mcpTab));
  });
  wireAccessibleTablistArrows("[data-mcp-tab]", (tab) => switchMcpTab(tab.dataset.mcpTab));

  // Session alert banner shortcut
  $("btn-configure-new-session").addEventListener("click", () => {
    switchView("policy");
    switchPolicyTab("session");
  });

  // Theme controls
  document.querySelectorAll("[data-theme-choice]").forEach((btn) => {
    btn.addEventListener("click", () => applyThemePreference(btn.dataset.themeChoice));
  });
  $("btn-theme-toggle").addEventListener("click", cycleTheme);
  $("btn-mobile-theme").addEventListener("click", cycleTheme);
  $("btn-dropdown-theme").addEventListener("click", () => {
    cycleTheme();
    closeAllPopovers();
  });

  // Topbar network popover + manual refresh
  $("btn-net-status").addEventListener("click", (e) => {
    e.stopPropagation();
    const pop = $("net-popover");
    const open = !pop.hidden;
    closeAllPopovers();
    pop.hidden = open;
    $("btn-net-status").setAttribute("aria-expanded", String(!open));
  });

  $("btn-refresh-all").addEventListener("click", async () => {
    const btn = $("btn-refresh-all");
    setButtonLoading(btn, true);
    try {
      await refreshLiveState();
      if (state.audit) await state.audit.refresh();
      closeAllPopovers();
      showToast("info", "On-chain balances and telemetry refreshed.");
    } finally {
      setButtonLoading(btn, false);
    }
  });

  // Wallet connect modal / dropdown / switch / disconnect
  $("btn-connect").addEventListener("click", () => openWalletConnectModal());
  $("btn-hero-connect").addEventListener("click", () => openWalletConnectModal());
  $("btn-switch-wallet").addEventListener("click", () => openWalletConnectModal());

  $("wallet-connect-dialog").addEventListener("close", () => {
    if (state.walletConnectPromise) {
      const pending = state.walletConnectPromise;
      state.walletConnectPromise = null;
      pending.reject(Object.assign(new Error("Wallet connection cancelled."), { code: 4001 }));
    }
  });

  $("btn-wallet-chip").addEventListener("click", (e) => {
    e.stopPropagation();
    const dd = $("wallet-dropdown");
    const open = !dd.hidden;
    closeAllPopovers();
    dd.hidden = open;
    $("btn-wallet-chip").setAttribute("aria-expanded", String(!open));
  });

  $("btn-switch-net").addEventListener("click", async () => {
    closeAllPopovers();
    try {
      await state.wallet.switchNetwork();
      await refreshLiveState();
      showToast("success", "Switched wallet to QDay Aevum Testnet (Chain 44005).");
    } catch (err) {
      const decoded = decodeError(err);
      showToast("error", decoded.detail, null, decoded.title);
    }
  });

  $("btn-disconnect").addEventListener("click", async () => {
    closeAllPopovers();
    await logoutSiwe();
    await state.wallet.disconnect();
    await refreshLiveState();
    showToast("info", "Wallet disconnected.");
  });

  document.addEventListener("click", (e) => {
    if (!e.target.closest(".wg-net-wrap, .wg-wallet-wrap, .wg-menu-wrap, .wg-menu-popover")) {
      closeAllPopovers();
    }
  });

  window.addEventListener("scroll", closeMenuPopovers, true);
  window.addEventListener("resize", closeMenuPopovers);

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeAllPopovers();
      if (!$("audit-drawer-backdrop").hidden) closeAuditDrawer();
    }
  });

  // Personal Smart Vault Onboarding, Selector & SIWE Auth
  $("btn-create-vault").addEventListener("click", (e) => {
    const initialMode = Number($("select-initial-mode").value || 0);
    handleDeployVault(initialMode, e.currentTarget);
  });

  $("btn-deploy-additional-vault").addEventListener("click", (e) => {
    handleDeployVault(state.paymentMode, e.currentTarget);
  });

  $("select-user-vault").addEventListener("change", async (e) => {
    const nextVault = e.target.value;
    if (ethers.isAddress(nextVault)) {
      state.activeVaultAddress = ethers.getAddress(nextVault);
      state.selectedSessionKey = null;
      state.policyFormSessionKey = null;
      state.policyFormDirty = false;
      state.lastQuarantineRenderSig = null;
      state.lastAgentsRenderSig = null;
      state.lastAuditRenderSig = null;
      state.quarantineLoadedOnce = false;
      $("link-active-vault-explorer").href = explorerAddress(state.activeVaultAddress);
      state.audit?.setVaultAddress(state.activeVaultAddress);
      await refreshLiveState();
    }
  });

  $("btn-copy-active-vault").addEventListener("click", () => {
    copyText(state.activeVaultAddress, "Active smart vault address");
  });

  $("btn-siwe-signin").addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    setButtonLoading(btn, true);
    try {
      if (isSiweMatchingWallet()) {
        await logoutSiwe();
        showToast("info", "Signed out of MCP cloud sync.");
      } else {
        await ensureSiweAuthenticated();
        showToast("success", "Signed in via gasless EIP-4361 SIWE.");
        await refreshLiveState();
      }
    } catch (err) {
      const decoded = decodeError(err);
      showToast("error", decoded.detail, null, decoded.title);
    } finally {
      setButtonLoading(btn, false);
    }
  });

  // Agent Lab Scenarios
  $("btn-run-trusted").addEventListener("click", (e) =>
    runSandboxFlow({ mode: "trusted_x402" }, e.currentTarget)
  );
  $("btn-run-untrusted").addEventListener("click", (e) =>
    runSandboxFlow({ mode: "untrusted_x402" }, e.currentTarget)
  );
  $("btn-toggle-inject").addEventListener("click", () => {
    const box = $("inject-expand");
    const expanded = box.hidden;
    box.hidden = !expanded;
    $("btn-toggle-inject").setAttribute("aria-expanded", String(expanded));
  });
  $("btn-run-inject-amount").addEventListener("click", (e) =>
    runSandboxFlow({ mode: "prompt_injection", attackType: "inflate_amount" }, e.currentTarget)
  );
  $("btn-run-inject-recipient").addEventListener("click", (e) =>
    runSandboxFlow({ mode: "prompt_injection", attackType: "hijack_recipient" }, e.currentTarget)
  );
  $("btn-run-velocity").addEventListener("click", (e) =>
    runSandboxFlow({ mode: "velocity_test" }, e.currentTarget)
  );
  $("btn-clear-trace").addEventListener("click", renderInspectionEmpty);
  $("btn-copy-trace-json").addEventListener("click", () =>
    copyText(JSON.stringify(state.lastTracePayload || {}, null, 2), "Raw trace JSON")
  );

  // Paste buttons on address fields
  document.querySelectorAll("[data-paste-target]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      try {
        const text = (await navigator.clipboard.readText()).trim();
        const target = $(btn.dataset.pasteTarget);
        if (target && text) {
          target.value = text;
          target.dispatchEvent(new Event("input", { bubbles: true }));
        }
      } catch {
        showToast("warning", "Clipboard paste unavailable. Paste manually into the field.");
      }
    });
  });

  // Deposit Form (1-step EIP-2612 Permit or 2-step Approve + Deposit)
  $("form-deposit").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!validateFormWithFocus(e.currentTarget)) return;
    const btn = $("btn-submit-deposit");
    setButtonLoading(btn, true);
    try {
      const vaultAddr = requireActiveVaultAddress();
      const rawAmt = $("input-deposit-amount").value.trim();
      const amountUnits = ethers.parseUnits(rawAmt, 6);
      if (amountUnits <= 0n) throw new Error("Amount must be greater than zero.");

      const signer = await requireSigner();
      const ownerAddr = await signer.getAddress();
      const { tusd8, vault } = getWriteContracts(signer, vaultAddr);
      const usePermit = $("input-use-permit").checked;

      if (usePermit) {
        const deadline = BigInt(Math.floor(Date.now() / 1000) + 1800);
        const { tusd8: tusd8Read } = getReadContracts();
        const [domain, nonce] = await Promise.all([
          resolvePermitDomain(tusd8Read || tusd8, state.config.chainId, state.config.tusd8Address),
          (tusd8Read || tusd8).nonces(ownerAddr),
        ]);

        showToast("info", "Sign gasless EIP-2612 tUSD8 Permit in your wallet…");
        const sigRaw = await signer.signTypedData(
          domain,
          {
            Permit: [
              { name: "owner", type: "address" },
              { name: "spender", type: "address" },
              { name: "value", type: "uint256" },
              { name: "nonce", type: "uint256" },
              { name: "deadline", type: "uint256" },
            ],
          },
          {
            owner: ownerAddr,
            spender: vaultAddr,
            value: amountUnits,
            nonce,
            deadline,
          }
        );
        const sig = ethers.Signature.from(sigRaw);
        const tx = await vault.depositWithPermit(amountUnits, deadline, sig.v, sig.r, sig.s);
        showToast("info", "Broadcasting 1-step depositWithPermit…", tx.hash);
        const receipt = await waitTxConfirmed(tx);
        showToast("success", `Deposited ${fmtUsdDetail(amountUnits)} in block #${receipt.blockNumber}.`, receipt.hash);
      } else {
        const { tusd8: tusd8Read } = getReadContracts();
        const allowance = await (tusd8Read || tusd8).allowance(ownerAddr, vaultAddr);
        if (allowance < amountUnits) {
          showToast("info", `Approve ${fmtUsdDetail(amountUnits)} token allowance in your wallet…`);
          const appTx = await tusd8.approve(vaultAddr, amountUnits);
          await waitTxConfirmed(appTx);
        }
        showToast("info", `Depositing ${fmtUsdDetail(amountUnits)} into your smart vault…`);
        const tx = await vault.deposit(amountUnits);
        const receipt = await waitTxConfirmed(tx);
        showToast("success", `Deposited ${fmtUsdDetail(amountUnits)} in block #${receipt.blockNumber}.`, receipt.hash);
      }

      $("form-deposit").reset();
      $("input-use-permit").checked = usePermit;
      $("input-deposit-amount").removeAttribute("aria-invalid");
      await refreshLiveState();
      await state.audit?.refresh();
    } catch (err) {
      const decoded = decodeError(err);
      showToast("error", decoded.detail, null, decoded.title);
    } finally {
      setButtonLoading(btn, false);
    }
  });

  // Withdraw Form
  $("form-withdraw").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!validateFormWithFocus(e.currentTarget)) return;
    const btn = $("btn-submit-withdraw");
    setButtonLoading(btn, true);
    try {
      const vaultAddr = requireActiveVaultAddress();
      const amountUnits = ethers.parseUnits($("input-withdraw-amount").value.trim(), 6);
      const signer = await requireSigner();
      const ownerAddr = await signer.getAddress();
      const { vault } = getWriteContracts(signer, vaultAddr);

      let tx;
      if (state.activeVaultHasPQ !== false) {
        showToast("info", `Signing local WOTS+/Merkle proof & withdrawing ${fmtUsdDetail(amountUnits)}…`);
        const pqProof = await signVaultActionEncoded(
          vaultAddr,
          VAULT_PQ_ACTIONS.WITHDRAW,
          ["address", "uint256"],
          [ownerAddr, amountUnits]
        );
        tx = await vault.withdraw(ownerAddr, amountUnits, pqProof);
      } else {
        showToast("info", `Withdrawing ${fmtUsdDetail(amountUnits)}…`);
        const legVault = new ethers.Contract(vaultAddr, LEGACY_VAULT_V20_ABI, signer);
        tx = await legVault.withdraw(ownerAddr, amountUnits);
      }
      const receipt = await waitTxConfirmed(tx);
      showToast("success", `Withdrew ${fmtUsdDetail(amountUnits)} in block #${receipt.blockNumber}.`, receipt.hash);
      $("form-withdraw").reset();
      $("input-withdraw-amount").removeAttribute("aria-invalid");
      await refreshLiveState();
      await state.audit?.refresh();
    } catch (err) {
      const decoded = decodeError(err);
      showToast("error", decoded.detail, null, decoded.title);
    } finally {
      setButtonLoading(btn, false);
    }
  });

  // Vault Payment Mode Switching
  const switchVaultMode = async (newMode, btn) => {
    setButtonLoading(btn, true);
    let succeeded = false;
    try {
      const vaultAddr = requireActiveVaultAddress();
      const signer = await requireSigner();
      const { vault } = getWriteContracts(signer, vaultAddr);
      let tx;
      if (state.activeVaultHasPQ !== false) {
        const pqProof =
          newMode === 1
            ? "0x"
            : await signVaultActionEncoded(vaultAddr, VAULT_PQ_ACTIONS.SET_PAYMENT_MODE, ["uint8"], [Number(newMode)]);
        tx = await vault.setPaymentMode(newMode, pqProof);
      } else {
        const legVault = new ethers.Contract(vaultAddr, LEGACY_VAULT_V20_ABI, signer);
        tx = await legVault.setPaymentMode(newMode);
      }
      showToast("info", "Updating vault payment mode on QDay Aevum…", tx.hash);
      const receipt = await waitTxConfirmed(tx);
      succeeded = true;
      showToast(
        "success",
        `Switched vault to ${newMode === 1 ? "Manual approval mode" : "Automatic payment mode"}.`,
        receipt.hash
      );
      await refreshLiveState();
      await state.audit?.refresh();
    } catch (err) {
      const decoded = decodeError(err);
      showToast("error", decoded.detail, null, decoded.title);
    } finally {
      setButtonLoading(btn, false, { preserveDom: succeeded });
      if (succeeded) updatePaymentModeUi(state.paymentMode);
    }
  };
  $("btn-set-mode-auto").addEventListener("click", (e) => switchVaultMode(0, e.currentTarget));
  $("btn-set-mode-manual").addEventListener("click", (e) => switchVaultMode(1, e.currentTarget));

  // Session Policy Form (V2 Multi-Window Rules)
  $("btn-generate-session-key").addEventListener("click", () => {
    const fresh = ethers.Wallet.createRandom();
    $("input-session-key").value = fresh.address;
    $("select-existing-session").value = "";
    state.policyFormSessionKey = fresh.address;
    state.policyFormDirty = true;
    syncAddressTick("input-session-key", "tick-session-key");
    showToast("info", `Generated fresh address ${shortHash(fresh.address)}. Use AI Agents & MCP for 1-click token pairing.`);
  });

  $("select-existing-session").addEventListener("change", async (e) => {
    const selected = e.target.value;
    if (!ethers.isAddress(selected) || !state.activeVaultAddress) return;
    state.selectedSessionKey = ethers.getAddress(selected);
    state.policyFormSessionKey = null;
    state.policyFormDirty = false;
    const { vault } = getReadContracts();
    const sView = await vault.getSessionStatus(state.selectedSessionKey);
    populatePolicyFormFromSession(state.selectedSessionKey, sView);
    await refreshLiveState();
  });

  [
    "input-session-key",
    "input-max-per-tx",
    "input-auto-approve-max",
    "input-daily-cap",
    "input-weekly-cap",
    "input-monthly-cap",
    "input-cooldown",
    "input-min-rep",
    "input-expiry-days",
  ].forEach((id) => {
    $(id).addEventListener("input", () => {
      state.policyFormDirty = true;
      if (id === "input-session-key") syncAddressTick("input-session-key", "tick-session-key");
      updatePolicyPreview();
    });
  });

  ["input-allowlist-only", "input-require-intent"].forEach((id) => {
    $(id)?.addEventListener("change", () => {
      state.policyFormDirty = true;
    });
  });

  $("form-session-policy").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!validateFormWithFocus(e.currentTarget)) return;
    const btn = $("btn-save-policy");
    setButtonLoading(btn, true);
    try {
      const vaultAddr = requireActiveVaultAddress();
      const sessionKey = ethers.getAddress($("input-session-key").value.trim());
      const maxPerTx = ethers.parseUnits($("input-max-per-tx").value.trim(), 6);
      const autoApproveMaxTx = ethers.parseUnits($("input-auto-approve-max").value.trim(), 6);
      const dailyCap = ethers.parseUnits($("input-daily-cap").value.trim() || "0", 6);
      const weeklyCap = ethers.parseUnits($("input-weekly-cap").value.trim() || "0", 6);
      const monthlyCap = ethers.parseUnits($("input-monthly-cap").value.trim() || "0", 6);
      const cooldownSeconds = BigInt($("input-cooldown").value.trim() || "0");
      const minReputationScore = Number($("input-min-rep").value.trim() || "70");
      const days = Number($("input-expiry-days").value.trim() || "30");
      const expiresAt = BigInt(Math.floor(Date.now() / 1000) + days * 86400);

      if (autoApproveMaxTx > maxPerTx) {
        throw new Error("Auto-approve ceiling cannot exceed Max per payment.");
      }
      if (dailyCap > 0n && dailyCap < maxPerTx) {
        throw new Error("Daily cap must be 0 (unlimited) or at least Max per payment.");
      }
      if (weeklyCap > 0n && weeklyCap < maxPerTx) {
        throw new Error("Weekly cap must be 0 (unlimited) or at least Max per payment.");
      }
      if (weeklyCap > 0n && dailyCap > 0n && weeklyCap < dailyCap) {
        throw new Error("Weekly cap must be 0 (unlimited) or at least Daily cap.");
      }
      if (monthlyCap > 0n && monthlyCap < maxPerTx) {
        throw new Error("Monthly cap must be 0 (unlimited) or at least Max per payment.");
      }
      if (monthlyCap > 0n && dailyCap > 0n && monthlyCap < dailyCap) {
        throw new Error("Monthly cap must be 0 (unlimited) or at least Daily cap.");
      }
      if (monthlyCap > 0n && weeklyCap > 0n && monthlyCap < weeklyCap) {
        throw new Error("Monthly cap must be 0 (unlimited) or at least Weekly cap.");
      }

      const signer = await requireSigner();
      const { vault } = getWriteContracts(signer, vaultAddr);
      const { vault: vaultRead } = getReadContracts(vaultAddr);
      const sessionCfg = {
        sessionKey,
        expiresAt,
        cooldownSeconds,
        minReputationScore,
        maxPerTx,
        autoApproveMaxTx,
        dailyCap,
        weeklyCap,
        monthlyCap,
        allowlistOnly: $("input-allowlist-only").checked,
        requirePreApprovedIntent: $("input-require-intent").checked,
      };

      let tx;
      if (state.activeVaultHasPQ !== false) {
        const isTightening = vaultRead ? await vaultRead.isStrictSessionTightening(sessionCfg) : false;
        let pqProofHex = "0x";
        if (!isTightening) {
          showToast("info", "Signing local WOTS+/Merkle proof for session authorization…");
          const proof = await signVaultPQAction({
            chainId: state.config.chainId,
            vaultAddress: vaultAddr,
            vaultContract: vaultRead,
            actionTag: ethers.id(VAULT_PQ_ACTIONS.CONFIGURE_SESSION),
            paramsHash: hashSessionConfigParams(ethers, sessionCfg),
          });
          pqProofHex = proof.encoded;
        } else {
          showToast("info", "Tightening active session rules (owner key only)…");
        }
        tx = await vault.configureSession(sessionCfg, pqProofHex);
      } else {
        const legVault = new ethers.Contract(vaultAddr, LEGACY_VAULT_V20_ABI, signer);
        tx = await legVault.configureSession(sessionCfg);
      }
      const receipt = await waitTxConfirmed(tx);
      state.selectedSessionKey = sessionKey;
      state.policyFormSessionKey = null;
      state.policyFormDirty = false;
      showToast("success", `Session rules updated for ${shortHash(sessionKey)} in block #${receipt.blockNumber}.`, receipt.hash);
      await refreshLiveState();
      await state.audit?.refresh();
    } catch (err) {
      const decoded = decodeError(err);
      showToast("error", decoded.detail, null, decoded.title);
    } finally {
      setButtonLoading(btn, false);
    }
  });

  $("btn-revoke-single-session").addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    setButtonLoading(btn, true);
    try {
      const vaultAddr = requireActiveVaultAddress();
      const sessionKey = $("input-session-key").value.trim();
      if (!ethers.isAddress(sessionKey)) throw new Error("Enter a valid session key address to revoke.");
      const signer = await requireSigner();
      const { vault } = getWriteContracts(signer, vaultAddr);
      const tx = await vault.emergencyRevoke(ethers.getAddress(sessionKey));
      showToast("info", "Revoking session key on-chain…", tx.hash);
      const receipt = await waitTxConfirmed(tx);
      showToast("warning", `Session key ${shortHash(sessionKey)} revoked.`, receipt.hash);
      await refreshLiveState();
      await state.audit?.refresh();
    } catch (err) {
      const decoded = decodeError(err);
      showToast("error", decoded.detail, null, decoded.title);
    } finally {
      setButtonLoading(btn, false);
    }
  });

  // Kill-Switch & Modal Closers
  $("btn-open-kill-switch").addEventListener("click", openKillSwitchModal);
  $("btn-dropdown-revoke").addEventListener("click", openKillSwitchModal);

  $("input-revoke-confirm").addEventListener("input", (e) => {
    $("btn-confirm-revoke").disabled = e.target.value.trim() !== "REVOKE";
  });

  $("btn-confirm-revoke").addEventListener("click", async () => {
    const btn = $("btn-confirm-revoke");
    setButtonLoading(btn, true);
    try {
      const vaultAddr = requireActiveVaultAddress();
      const signer = await requireSigner();
      const { vault } = getWriteContracts(signer, vaultAddr);
      showToast("warning", "Broadcasting emergencyRevokeAll() on QDay Aevum…");
      const tx = await vault.emergencyRevokeAll();
      const receipt = await waitTxConfirmed(tx);
      closeAccessibleModal($("kill-switch-dialog"));
      showToast("success", `All active session keys revoked in block #${receipt.blockNumber}.`, receipt.hash, "Sessions revoked");
      await refreshLiveState();
      await state.audit?.refresh();
    } catch (err) {
      const decoded = decodeError(err);
      showToast("error", decoded.detail, null, decoded.title);
    } finally {
      setButtonLoading(btn, false);
    }
  });

  $("btn-q-confirm-action").addEventListener("click", executePendingQuarantineDecision);

  document.querySelectorAll("[data-close-modal]").forEach((btn) => {
    btn.addEventListener("click", () => closeAccessibleModal($(btn.dataset.closeModal)));
  });

  // Intent Approvals
  ["input-intent-task", "input-intent-recipient", "input-intent-amount"].forEach((id) => {
    $(id).addEventListener("input", () => updateIntentPreview());
  });

  $("form-intent").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!validateFormWithFocus(e.currentTarget)) return;
    const btn = $("btn-approve-intent");
    setButtonLoading(btn, true);
    try {
      const vaultAddr = requireActiveVaultAddress();
      const preview = await updateIntentPreview();
      if (!preview) return;
      const signer = await requireSigner();
      const { vault } = getWriteContracts(signer, vaultAddr);
      let tx;
      if (state.activeVaultHasPQ !== false) {
        showToast("info", `Signing WOTS+/Merkle proof & approving intent ${shortHash(preview.intentHash)}…`);
        const pqProof = await signVaultActionEncoded(
          vaultAddr,
          VAULT_PQ_ACTIONS.APPROVE_INTENT,
          ["bytes32"],
          [preview.intentHash]
        );
        tx = await vault.approveIntent(preview.intentHash, pqProof);
      } else {
        const legVault = new ethers.Contract(vaultAddr, LEGACY_VAULT_V20_ABI, signer);
        tx = await legVault.approveIntent(preview.intentHash);
      }
      const receipt = await waitTxConfirmed(tx);
      showToast("success", `Intent approved in block #${receipt.blockNumber}.`, receipt.hash);
      await updateIntentPreview();
      await state.audit?.refresh();
    } catch (err) {
      const decoded = decodeError(err);
      showToast("error", decoded.detail, null, decoded.title);
    } finally {
      setButtonLoading(btn, false);
    }
  });

  $("btn-revoke-intent").addEventListener("click", async () => {
    const btn = $("btn-revoke-intent");
    setButtonLoading(btn, true);
    try {
      const vaultAddr = requireActiveVaultAddress();
      const preview = await updateIntentPreview();
      if (!preview) return;
      const signer = await requireSigner();
      const { vault } = getWriteContracts(signer, vaultAddr);
      const tx = await vault.revokeIntent(preview.intentHash);
      const receipt = await waitTxConfirmed(tx);
      showToast("info", `Intent revoked in block #${receipt.blockNumber}.`, receipt.hash);
      await updateIntentPreview();
      await state.audit?.refresh();
    } catch (err) {
      const decoded = decodeError(err);
      showToast("error", decoded.detail, null, decoded.title);
    } finally {
      setButtonLoading(btn, false);
    }
  });

  $("btn-exec-direct-intent").addEventListener("click", async (e) => {
    const preview = await updateIntentPreview();
    if (!preview) return;
    switchView("agent");
    await runSandboxFlow(
      {
        mode: "direct_payment",
        taskId: preview.taskId,
        recipient: preview.recipient,
        amountUnits: preview.amountUnits.toString(),
      },
      e.currentTarget
    );
  });

  // Counterparty Rules & ERC-8004 v2 Inspector
  $("input-rep-address").addEventListener("input", () => syncAddressTick("input-rep-address", "tick-rep-address"));

  $("form-erc8004-lookup").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!validateFormWithFocus(e.currentTarget)) return;
    try {
      await inspectReputation($("input-rep-address").value.trim());
    } catch (err) {
      const decoded = decodeError(err);
      showToast("error", decoded.detail, null, decoded.title);
    }
  });

  const fillAndInspect = (addr) => {
    if (!addr) return;
    $("input-rep-address").value = addr;
    syncAddressTick("input-rep-address", "tick-rep-address");
    inspectReputation(addr).catch((err) => {
      const decoded = decodeError(err);
      showToast("error", decoded.detail, null, decoded.title);
    });
  };
  $("btn-fill-trusted").addEventListener("click", () => fillAndInspect(state.config?.trustedMerchantAddress));
  $("btn-fill-untrusted").addEventListener("click", () => fillAndInspect(state.config?.untrustedMerchantAddress));
  $("btn-fill-attacker").addEventListener("click", () =>
    fillAndInspect(state.config?.attackerAddress || "0x000000000000000000000000000000000000dEaD")
  );

  $("btn-allowlist-toggle").addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    setButtonLoading(btn, true);
    let succeeded = false;
    try {
      const vaultAddr = requireActiveVaultAddress();
      const addr = $("input-rep-address").value.trim();
      if (!ethers.isAddress(addr)) throw new Error("Inspect a valid 42-character EVM address first.");
      const nextVal = !(
        state.inspectedRepState.address?.toLowerCase() === addr.toLowerCase() &&
        state.inspectedRepState.allowlisted
      );
      const checksumAddr = ethers.getAddress(addr);
      const signer = await requireSigner();
      const { vault } = getWriteContracts(signer, vaultAddr);
      let tx;
      if (state.activeVaultHasPQ !== false) {
        const pqProof = nextVal
          ? await signVaultActionEncoded(
              vaultAddr,
              VAULT_PQ_ACTIONS.SET_RECIPIENT_ALLOWLIST,
              ["address", "bool"],
              [checksumAddr, true]
            )
          : "0x";
        tx = await vault.setRecipientAllowlist(checksumAddr, nextVal, pqProof);
      } else {
        const legVault = new ethers.Contract(vaultAddr, LEGACY_VAULT_V20_ABI, signer);
        tx = await legVault.setRecipientAllowlist(checksumAddr, nextVal);
      }
      showToast("info", "Updating vault allowlist…", tx.hash);
      const receipt = await waitTxConfirmed(tx);
      succeeded = true;
      showToast("success", `${shortHash(addr)} ${nextVal ? "added to" : "removed from"} your vault allowlist.`, receipt.hash);
      await inspectReputation(addr);
      await state.audit?.refresh();
    } catch (err) {
      const decoded = decodeError(err);
      showToast("error", decoded.detail, null, decoded.title);
    } finally {
      setButtonLoading(btn, false, { preserveDom: succeeded });
      if (succeeded) btn.disabled = false;
    }
  });

  $("btn-denylist-toggle").addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    setButtonLoading(btn, true);
    let succeeded = false;
    try {
      const vaultAddr = requireActiveVaultAddress();
      const addr = $("input-rep-address").value.trim();
      if (!ethers.isAddress(addr)) throw new Error("Inspect a valid 42-character EVM address first.");
      const nextVal = !(
        state.inspectedRepState.address?.toLowerCase() === addr.toLowerCase() &&
        state.inspectedRepState.denylisted
      );
      const checksumAddr = ethers.getAddress(addr);
      const signer = await requireSigner();
      const { vault } = getWriteContracts(signer, vaultAddr);
      let tx;
      if (state.activeVaultHasPQ !== false) {
        const pqProof = !nextVal
          ? await signVaultActionEncoded(
              vaultAddr,
              VAULT_PQ_ACTIONS.SET_RECIPIENT_DENYLIST,
              ["address", "bool"],
              [checksumAddr, false]
            )
          : "0x";
        tx = await vault.setRecipientDenylist(checksumAddr, nextVal, pqProof);
      } else {
        const legVault = new ethers.Contract(vaultAddr, LEGACY_VAULT_V20_ABI, signer);
        tx = await legVault.setRecipientDenylist(checksumAddr, nextVal);
      }
      showToast("info", "Updating vault denylist…", tx.hash);
      const receipt = await waitTxConfirmed(tx);
      succeeded = true;
      showToast("warning", `${shortHash(addr)} ${nextVal ? "added to" : "removed from"} your vault denylist.`, receipt.hash);
      await inspectReputation(addr);
      await state.audit?.refresh();
    } catch (err) {
      const decoded = decodeError(err);
      showToast("error", decoded.detail, null, decoded.title);
    } finally {
      setButtonLoading(btn, false, { preserveDom: succeeded });
      if (succeeded) btn.disabled = false;
    }
  });

  $("btn-give-feedback").addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    setButtonLoading(btn, true);
    try {
      if (!isV2RegistryAvailable()) throw new Error("ERC8004RegistryV2 is awaiting deployment.");
      const addr = ethers.getAddress($("input-rep-address").value.trim());
      const score = Number($("input-rep-score").value.trim());
      const uri = $("input-rep-uri").value.trim() || "/erc8004/verified-feedback.json";
      const signer = await requireSigner();
      const caller = await signer.getAddress();
      const { registry } = getWriteContracts(signer);
      const agentId = await registry.getAgentId(addr);
      if (agentId === 0n) throw new Error("Counterparty is not registered in ERC8004RegistryV2 yet.");

      const tag1 = "wardgate-v2";
      const tag2 = "verified-payer";
      const feedbackHash = ethers.id(`${addr}:${score}:${Date.now()}`);
      const existing = await registry.getVoterFeedback(agentId, caller);
      const isTightening = Boolean(existing?.active) && score <= Number(existing.score);
      let pqProof = "0x";
      if (!isTightening) {
        const primaryVault = state.config?.factoryAddress
          ? await state.readFactory?.primaryVault(caller).catch(() => null)
          : requireActiveVaultAddress();
        const targetVault = primaryVault && primaryVault !== ethers.ZeroAddress ? primaryVault : requireActiveVaultAddress();
        pqProof = await signVaultActionEncoded(
          targetVault,
          VAULT_PQ_ACTIONS.SUBMIT_VERIFIED_FEEDBACK,
          ["uint256", "uint8", "bytes32", "bytes32", "bytes32", "bytes32"],
          [agentId, score, ethers.id(tag1), ethers.id(tag2), ethers.id(uri), feedbackHash]
        );
      }

      const tx = await registry.submitVerifiedFeedback(
        agentId,
        score,
        tag1,
        tag2,
        uri,
        feedbackHash,
        pqProof
      );
      showToast("info", "Submitting settlement-verified ERC-8004 v2 feedback…", tx.hash);
      const receipt = await waitTxConfirmed(tx);
      showToast("success", `Verified feedback (${score}/100) recorded on-chain.`, receipt.hash);
      await inspectReputation(addr);
      await refreshLiveState();
    } catch (err) {
      const decoded = decodeError(err);
      showToast("error", decoded.detail, null, decoded.title);
    } finally {
      setButtonLoading(btn, false);
    }
  });

  $("btn-register-identity").addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    setButtonLoading(btn, true);
    try {
      if (!isV2RegistryAvailable()) throw new Error("ERC8004RegistryV2 is awaiting deployment.");
      const targetAddr = $("input-rep-address").value.trim();
      const uri = $("input-rep-uri").value.trim() || "/erc8004/agent-identity.json";
      const signer = await requireSigner();
      const caller = await signer.getAddress();
      const { registry } = getWriteContracts(signer);

      const tx =
        ethers.isAddress(targetAddr) && targetAddr.toLowerCase() !== caller.toLowerCase()
          ? await registry.registerFor(ethers.getAddress(targetAddr), uri)
          : await registry.register(uri);
      showToast("info", "Minting ERC-8004 v2 identity NFT…", tx.hash);
      const receipt = await waitTxConfirmed(tx);
      const inspectTarget = ethers.isAddress(targetAddr) ? targetAddr : caller;
      $("input-rep-address").value = inspectTarget;
      syncAddressTick("input-rep-address", "tick-rep-address");
      showToast("success", "ERC-8004 v2 identity registered on QDay Aevum.", receipt.hash);
      await inspectReputation(inspectTarget);
    } catch (err) {
      const decoded = decodeError(err);
      showToast("error", decoded.detail, null, decoded.title);
    } finally {
      setButtonLoading(btn, false);
    }
  });

  $("form-erc8004-update").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!validateFormWithFocus(e.currentTarget)) return;
    const btn = $("btn-set-score");
    setButtonLoading(btn, true);
    try {
      if (!isV2RegistryAvailable()) throw new Error("ERC8004RegistryV2 is awaiting deployment.");
      const addr = ethers.getAddress($("input-rep-address").value.trim());
      const score = Number($("input-rep-score").value.trim());
      const signer = await requireSigner();
      const { registry } = getWriteContracts(signer);
      const tx = await registry.setAttestedScore(addr, score, "WardGate Auditor Attestation", "0x");
      showToast("info", "Updating protocol attestation score…", tx.hash);
      const receipt = await waitTxConfirmed(tx);
      showToast("success", `Attested score set to ${score}/100 for ${shortHash(addr)}.`, receipt.hash);
      await inspectReputation(addr);
      await refreshLiveState();
    } catch (err) {
      const decoded = decodeError(err);
      showToast("error", decoded.detail, null, decoded.title);
    } finally {
      setButtonLoading(btn, false);
    }
  });

  // Post-Quantum WOTS+/Merkle Root Rotation & Encrypted Device Backup Export/Import
  $("btn-rotate-pq-root")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    setButtonLoading(btn, true);
    try {
      const vaultAddr = requireActiveVaultAddress();
      const signer = await requireSigner();
      const ownerAddr = await signer.getAddress();
      const { vault } = getWriteContracts(signer, vaultAddr);

      showToast("info", "Generating fresh local WOTS+/Merkle tree on this device…");
      const nextTree = await createLocalVaultPQTree({
        chainId: state.config.chainId,
        vaultAddress: vaultAddr,
        ownerAddress: ownerAddr,
        generation: Math.floor(Date.now() / 1000),
      });

      const pqProof = await signVaultActionEncoded(
        vaultAddr,
        VAULT_PQ_ACTIONS.SET_PQ_ROOT,
        ["bytes32"],
        [nextTree.pqRoot]
      );
      const tx = await vault.setPQRoot(nextTree.pqRoot, pqProof);
      showToast("info", "Rotating on-chain Post-Quantum Merkle root…", tx.hash);
      const receipt = await waitTxConfirmed(tx);
      showToast("success", `Activated fresh WOTS+/Merkle root ${shortHash(nextTree.pqRoot)}.`, receipt.hash);
      await refreshLiveState();
      await state.audit?.refresh();
    } catch (err) {
      const decoded = decodeError(err);
      showToast("error", decoded.detail, null, decoded.title);
    } finally {
      setButtonLoading(btn, false);
    }
  });

  $("form-pq-export")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!validateFormWithFocus(e.currentTarget)) return;
    const btn = $("btn-export-pq");
    setButtonLoading(btn, true);
    try {
      const vaultAddr = requireActiveVaultAddress();
      const passphrase = $("input-pq-export-pass").value;
      const { vault: vaultRead } = getReadContracts(vaultAddr);
      const [, activeRoot] = await vaultRead.getPQStatus();
      const encryptedJson = await exportEncryptedPQBackup({
        chainId: state.config.chainId,
        vaultAddress: vaultAddr,
        onChainRoot: activeRoot,
        passphrase,
      });

      const blob = new Blob([encryptedJson], { type: "application/json;charset=utf-8;" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `wardgate-pq-backup-${vaultAddr.slice(0, 8).toLowerCase()}.json`;
      a.click();
      URL.revokeObjectURL(url);

      $("form-pq-export").reset();
      showToast("success", "Encrypted WOTS+/Merkle key backup downloaded locally.");
    } catch (err) {
      const decoded = decodeError(err);
      showToast("error", decoded.detail, null, decoded.title);
    } finally {
      setButtonLoading(btn, false);
    }
  });

  $("form-pq-import")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!validateFormWithFocus(e.currentTarget)) return;
    const btn = $("btn-import-pq");
    setButtonLoading(btn, true);
    try {
      const file = $("input-pq-import-file").files?.[0];
      if (!file) throw new Error("Choose an encrypted .json backup file first.");
      const passphrase = $("input-pq-import-pass").value;
      const text = await file.text();
      const res = await importEncryptedPQBackup(text, passphrase);
      $("form-pq-import").reset();
      showToast("success", `Imported ${res.importedCount} WOTS+/Merkle key tree(s) into local IndexedDB.`);
      await refreshLiveState();
    } catch (err) {
      const decoded = decodeError(err);
      showToast("error", decoded.detail, null, decoded.title);
    } finally {
      setButtonLoading(btn, false);
    }
  });

  // Pending Approvals Refresh
  $("btn-refresh-quarantine").addEventListener("click", () => refreshLiveState());

  // Guided MCP Agent Pairing & One-Time Config Modal
  $("form-connect-mcp").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!validateFormWithFocus(e.currentTarget)) return;
    const btn = $("btn-create-mcp-agent");
    setButtonLoading(btn, true);
    try {
      const agentName = $("input-mcp-name").value.trim() || "MCP Agent";
      const custodyMode = $("select-mcp-custody").value === "self_custody" ? "self_custody" : "envelope";

      const maxPerTx = ethers.parseUnits($("input-mcp-max-tx").value.trim(), 6);
      const autoApproveMaxTx = ethers.parseUnits($("input-mcp-auto-max").value.trim(), 6);
      const dailyCap = ethers.parseUnits($("input-mcp-daily").value.trim() || "0", 6);
      const weeklyCap = ethers.parseUnits($("input-mcp-weekly").value.trim() || "0", 6);
      const monthlyCap = ethers.parseUnits($("input-mcp-monthly").value.trim() || "0", 6);
      const cooldownSeconds = BigInt($("input-mcp-cooldown").value.trim() || "5");
      const minReputationScore = Number($("input-mcp-min-rep").value.trim() || "70");
      const days = Number($("input-mcp-days").value.trim() || "14");
      let nowChainSec = Math.floor(Date.now() / 1000);
      try {
        const latestBlock = await state.rpcProvider?.getBlock("latest");
        if (latestBlock?.timestamp) nowChainSec = Number(latestBlock.timestamp);
      } catch {}
      const expiresAt = BigInt(nowChainSec + days * 86400);

      if (autoApproveMaxTx > maxPerTx) {
        throw new Error("Auto-approve ceiling must be less than or equal to Max per payment.");
      }
      if (dailyCap > 0n && dailyCap < maxPerTx) {
        throw new Error("Daily cap must be 0 (unlimited) or at least Max per payment.");
      }
      const minWeek = dailyCap > 0n ? dailyCap : maxPerTx;
      if (weeklyCap > 0n && weeklyCap < minWeek) {
        throw new Error("Weekly cap must be 0 (unlimited) or at least Daily cap.");
      }
      const minMonth = weeklyCap > 0n ? weeklyCap : minWeek;
      if (monthlyCap > 0n && monthlyCap < minMonth) {
        throw new Error("Monthly cap must be 0 (unlimited) or at least Weekly cap.");
      }

      const signer = await requireSigner();
      await discoverUserVaults();

      const neededSiwePrompt = !isSiweMatchingWallet();
      await ensureSiweAuthenticated();
      if (neededSiwePrompt) {
        await new Promise((r) => setTimeout(r, 250));
      }

      const sessionWallet = ethers.Wallet.createRandom();
      const sessionCfg = {
        sessionKey: sessionWallet.address,
        expiresAt,
        cooldownSeconds,
        minReputationScore,
        maxPerTx,
        autoApproveMaxTx,
        dailyCap,
        weeklyCap,
        monthlyCap,
        allowlistOnly: false,
        requirePreApprovedIntent: false,
      };

      const ownerAddr = await signer.getAddress();
      let vaultAddr = state.activeVaultAddress;
      if (vaultAddr && ethers.isAddress(vaultAddr)) {
        if (state.activeVaultHasPQ !== false) {
          const { vault } = getWriteContracts(signer, vaultAddr);
          const { vault: vaultRead } = getReadContracts(vaultAddr);
          showToast("info", `Signing WOTS+/Merkle proof & authorizing session ${shortHash(sessionWallet.address)}…`);
          const pqProof = await signVaultPQAction({
            chainId: state.config.chainId,
            vaultAddress: vaultAddr,
            vaultContract: vaultRead,
            actionTag: ethers.id(VAULT_PQ_ACTIONS.CONFIGURE_SESSION),
            paramsHash: hashSessionConfigParams(ethers, sessionCfg),
          });
          const tx = await vault.configureSession(sessionCfg, pqProof.encoded);
          showToast("info", "Confirming session rules on QDay Aevum…", tx.hash);
          await waitTxConfirmed(tx);
        } else {
          const legVault = new ethers.Contract(vaultAddr, LEGACY_VAULT_V20_ABI, signer);
          const tx = await legVault.configureSession(sessionCfg);
          showToast("info", "Confirming session rules on QDay Aevum…", tx.hash);
          await waitTxConfirmed(tx);
        }
      } else {
        const { factory } = getWriteContracts(signer, null);
        const { factory: factoryRead } = getReadContracts(null);
        if (!factory || !factoryRead) {
          throw new Error("WardGateVaultFactory is not configured on this network.");
        }
        const nextIdx = await factoryRead.nextVaultIndex(ownerAddr);
        const predictedAddr = await factoryRead.predictVaultAddress(ownerAddr, nextIdx);
        const localTree = await createLocalVaultPQTree({
          chainId: state.config.chainId,
          vaultAddress: predictedAddr,
          ownerAddress: ownerAddr,
        });
        const pqProof = await signInitialVaultSessionPQ({
          ethers,
          chainId: state.config.chainId,
          predictedVaultAddress: predictedAddr,
          pqRoot: localTree.pqRoot,
          sessionCfg,
        });
        showToast("info", "Deploying PQ-protected smart vault & authorizing MCP session in 1 step…");
        const tx = await factory.createVaultWithSession(
          state.paymentMode || 0,
          localTree.pqRoot,
          sessionCfg,
          pqProof.encoded
        );
        showToast("info", "Confirming new vault & session on QDay Aevum…", tx.hash);
        await waitTxConfirmed(tx);
        await discoverUserVaults();
        vaultAddr = requireActiveVaultAddress();
      }

      const createBody = {
        action: "create",
        vaultAddress: vaultAddr,
        sessionKeyAddress: sessionWallet.address,
        agentName,
        custodyMode,
      };
      if (custodyMode === "envelope") {
        createBody.sessionPrivateKey = sessionWallet.privateKey;
      }

      let res = await apiFetch("/api/agents", {
        method: "POST",
        body: createBody,
      });
      if (res.status === 401) {
        saveStoredSiwe(null, null);
        await ensureSiweAuthenticated();
        res = await apiFetch("/api/agents", {
          method: "POST",
          body: createBody,
        });
      }
      if (!res.ok || !res.json.ok) {
        throw new Error(res.json?.error || "Failed to register MCP agent token.");
      }

      state.selectedSessionKey = sessionWallet.address;
      state.policyFormSessionKey = null;
      state.policyFormDirty = false;
      state.lastPairedMcpAgentId = res.json.agent?.id || null;
      state.lastPairedMcpToken = res.json.mcpToken || null;
      if (custodyMode === "envelope") {
        $("input-sandbox-mcp-token").value = res.json.mcpToken;
      }

      state.lastMcpBundle = {
        endpoint: res.json.mcpEndpoint || `${window.location.origin}/api/mcp`,
        token: res.json.mcpToken,
        custodyMode,
        vaultAddress: vaultAddr,
        sessionKeyAddress: sessionWallet.address,
        sessionPrivateKey: custodyMode === "self_custody" ? sessionWallet.privateKey : null,
      };
      $("select-mcp-client-format").value = "standard";
      $("mcp-generated-token").value = res.json.mcpToken;
      $("mcp-test-result").hidden = true;
      $("mcp-test-result").replaceChildren();
      renderSelectedMcpClientSnippet();

      await refreshLiveState();
      await state.audit?.refresh();
      openAccessibleModal($("mcp-token-dialog"));
    } catch (err) {
      const decoded = decodeError(err);
      showToast("error", decoded.detail, null, decoded.title);
    } finally {
      setButtonLoading(btn, false);
    }
  });

  function renderSelectedMcpClientSnippet() {
    const b = state.lastMcpBundle;
    if (!b) return;
    const fmt = $("select-mcp-client-format")?.value || "standard";
    const authHeader = `Bearer ${b.token}`;
    let snippet;

    if (fmt === "antigravity") {
      snippet = {
        mcpServers: {
          wardgate: {
            serverUrl: b.endpoint,
            headers: {
              Authorization: authHeader,
            },
          },
        },
      };
    } else if (fmt === "vscode") {
      snippet = {
        servers: {
          wardgate: {
            type: "http",
            url: b.endpoint,
            headers: {
              Authorization: authHeader,
            },
          },
        },
      };
    } else if (fmt === "claude_desktop") {
      snippet = {
        mcpServers: {
          wardgate: {
            command: "npx",
            args: ["-y", "mcp-remote", b.endpoint, "--header", `Authorization:${authHeader}`],
          },
        },
      };
    } else {
      snippet = {
        mcpServers: {
          wardgate: {
            url: b.endpoint,
            headers: {
              Authorization: authHeader,
            },
          },
        },
      };
    }

    if (b.custodyMode === "self_custody" && b.sessionPrivateKey) {
      snippet.selfCustodyLocalSignerNote = {
        vaultAddress: b.vaultAddress,
        sessionKeyAddress: b.sessionKeyAddress,
        sessionPrivateKeyShowOnce: b.sessionPrivateKey,
      };
    }

    state.lastMcpJsonText = JSON.stringify(snippet, null, 2);
    renderSyntaxJson($("mcp-generated-json"), snippet);
  }

  $("select-mcp-client-format")?.addEventListener("change", renderSelectedMcpClientSnippet);

  $("btn-test-mcp-connection")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    const resultEl = $("mcp-test-result");
    const token = $("mcp-generated-token").value.trim();
    const endpoint = state.lastMcpBundle?.endpoint || `${window.location.origin}/api/mcp`;
    if (!token) return;

    setButtonLoading(btn, true);
    try {
      const headers = {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
      };

      const initRes = await fetch(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "wardgate-browser-verifier", version: "2.0.0" },
          },
        }),
      });
      const initJson = await initRes.json().catch(() => ({}));
      if (!initRes.ok || initJson.error) {
        throw new Error(initJson?.error?.message || `MCP initialize failed (HTTP ${initRes.status}).`);
      }

      const protoVer = initJson.result?.protocolVersion || "2025-03-26";
      const postHeaders = { ...headers, "MCP-Protocol-Version": protoVer };

      await fetch(endpoint, {
        method: "POST",
        headers: postHeaders,
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      });

      const listRes = await fetch(endpoint, {
        method: "POST",
        headers: postHeaders,
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      });
      const listJson = await listRes.json().catch(() => ({}));
      const toolCount = listJson?.result?.tools?.length || 0;

      const statusRes = await fetch(endpoint, {
        method: "POST",
        headers: postHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "wardgate_get_vault_status", arguments: {} },
        }),
      });
      const statusJson = await statusRes.json().catch(() => ({}));
      const statusText = statusJson?.result?.content?.[0]?.text || "{}";
      const statusParsed = JSON.parse(statusText);
      const avail = statusParsed?.balances?.availableTusd8 ?? "—";
      const mode = statusParsed?.paymentMode || "ACTIVE";

      resultEl.replaceChildren(
        createCallout({
          tone: "success",
          title: `MCP handshake verified (${protoVer})`,
          body: `Endpoint ${endpoint} responded with ${toolCount} tools · Vault ${shortHash(statusParsed.vaultAddress || "")} · ${avail} tUSD8 available · ${mode}.`,
        })
      );
      resultEl.hidden = false;
    } catch (err) {
      resultEl.replaceChildren(
        createCallout({
          tone: "danger",
          title: "MCP connection test failed",
          body: err.message || String(err),
        })
      );
      resultEl.hidden = false;
    } finally {
      setButtonLoading(btn, false);
    }
  });

  $("btn-refresh-agents").addEventListener("click", () => refreshMcpAgents());
  $("btn-copy-mcp-token").addEventListener("click", () =>
    copyText($("mcp-generated-token").value, "MCP bearer token")
  );
  $("btn-copy-mcp-json").addEventListener("click", () =>
    copyText(state.lastMcpJsonText || $("mcp-generated-json").textContent, "MCP JSON configuration")
  );

  // Dual MCP Authenticator — OAuth 2.1 Discovery, Preview, Manual Client Generator & Consent Form
  $("btn-copy-oauth-mcp-url")?.addEventListener("click", () =>
    copyText($("input-oauth-mcp-url")?.value || `${window.location.origin}/api/mcp`, "Remote MCP URL")
  );

  $("btn-verify-oauth-discovery")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    const statusBox = $("oauth-discovery-status");
    setButtonLoading(btn, true);
    try {
      const origin = window.location.origin;
      const [probe401, prmRes, asRes] = await Promise.all([
        fetch(`${origin}/api/mcp`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
        }),
        fetch(`${origin}/.well-known/oauth-protected-resource`),
        fetch(`${origin}/.well-known/oauth-authorization-server`),
      ]);

      const wwwAuth = probe401.headers.get("www-authenticate") || "";
      const prm = await prmRes.json().catch(() => ({}));
      const asMeta = await asRes.json().catch(() => ({}));

      if (probe401.status !== 401 || !wwwAuth.includes("resource_metadata=")) {
        throw new Error("MCP 401 challenge did not advertise RFC 9728 resource_metadata.");
      }
      if (!Array.isArray(prm.authorization_servers) || prm.authorization_servers.length === 0) {
        throw new Error("Protected Resource Metadata missing authorization_servers.");
      }
      if (
        !asMeta.authorization_endpoint ||
        !asMeta.token_endpoint ||
        !asMeta.registration_endpoint ||
        !asMeta.authorization_response_iss_parameter_supported ||
        !asMeta.client_id_metadata_document_supported
      ) {
        throw new Error("Authorization Server Metadata incomplete.");
      }

      statusBox.replaceChildren(
        createCallout({
          tone: "success",
          title: "OAuth 2.1 + PKCE + RFC 9728 / 8414 / 9207 verified",
          body: `401 WWW-Authenticate advertised resource_metadata · Issuer ${asMeta.issuer} · DCR (${asMeta.registration_endpoint}) & CIMD enabled for Claude.ai and ChatGPT.com.`,
        })
      );
      statusBox.hidden = false;
    } catch (err) {
      statusBox.replaceChildren(
        createCallout({
          tone: "danger",
          title: "OAuth 2.1 discovery check failed",
          body: err.message || String(err),
        })
      );
      statusBox.hidden = false;
    } finally {
      setButtonLoading(btn, false);
    }
  });

  $("btn-preview-oauth-consent")?.addEventListener("click", async () => {
    const verifierBytes = crypto.getRandomValues(new Uint8Array(32));
    const verifier = Array.from(verifierBytes, (b) => b.toString(16).padStart(2, "0")).join("");
    const challenge = await computeSha256Base64Url(verifier);
    const params = new URLSearchParams({
      response_type: "code",
      client_id: "wardgate-mcp-public",
      redirect_uri: "https://claude.ai/api/mcp/auth_callback",
      code_challenge: challenge,
      code_challenge_method: "S256",
      scope: "vault:read payment:request x402:fetch offline_access",
      state: "preview_state_demo",
      resource: `${window.location.origin}/api/mcp`,
    });
    await enterOAuthConsentFlow(params, { isPreview: true });
  });

  $("select-oauth-preset-platform")?.addEventListener("change", (e) => {
    const val = e.target.value;
    const input = $("input-oauth-custom-callback");
    if (!input) return;
    if (val !== "custom") {
      input.value = val;
    } else {
      input.value = "";
      input.focus();
    }
  });

  $("btn-generate-oauth-client")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    const box = $("oauth-generated-client-box");
    const callbackUri = ($("input-oauth-custom-callback")?.value || "").trim();
    if (!callbackUri) {
      showToast("warning", "Enter a valid HTTPS callback Redirect URI first.");
      return;
    }
    setButtonLoading(btn, true);
    try {
      const regRes = await apiFetch("/api/oauth/register", {
        method: "POST",
        body: {
          client_name: callbackUri.includes("chatgpt.com")
            ? "ChatGPT Custom Connector"
            : callbackUri.includes("claude.")
              ? "Claude Custom Connector"
              : "Custom MCP OAuth Connector",
          redirect_uris: [callbackUri],
          token_endpoint_auth_method: "client_secret_post",
        },
      });
      if (!regRes.ok || !regRes.json?.client_id) {
        throw new Error(regRes.json?.error_description || regRes.json?.error || "Failed to register OAuth client.");
      }

      const cid = regRes.json.client_id;
      const csec = regRes.json.client_secret || "";
      box.textContent = "";

      const makeRow = (label, val) => {
        const row = document.createElement("div");
        row.className = "wg-hash-row";
        const lbl = document.createElement("span");
        lbl.className = "wg-hash-row__label";
        lbl.textContent = label;
        const right = document.createElement("div");
        right.className = "wg-actions-row";
        const code = document.createElement("code");
        code.className = "wg-inline-code";
        code.textContent = val;
        const cp = createButton({
          label: "Copy",
          variant: "secondary",
          size: "sm",
          onClick: () => copyText(val, label),
        });
        right.append(code, cp);
        row.append(lbl, right);
        return row;
      };

      box.append(
        makeRow("OAuth Client ID", cid),
        makeRow("OAuth Client Secret (copy once)", csec),
        makeRow("Allowed Redirect URI", callbackUri)
      );
      box.hidden = false;
      showToast("success", "Generated confidential OAuth 2.1 Client ID & Secret.");
    } catch (err) {
      const decoded = decodeError(err);
      showToast("error", decoded.detail, null, decoded.title);
    } finally {
      setButtonLoading(btn, false);
    }
  });

  $("btn-oauth-deny")?.addEventListener("click", async (e) => {
    const ctx = state.oauthConsentContext;
    if (!ctx || ctx.isPreview) {
      switchView("mcp");
      return;
    }
    const btn = e.currentTarget;
    setButtonLoading(btn, true);
    try {
      const res = await apiFetch("/api/oauth/approve", {
        method: "POST",
        body: {
          decision: "deny",
          client_id: ctx.clientId,
          redirect_uri: ctx.redirectUri,
          state: ctx.state,
        },
      });
      if (res.ok && res.json?.redirectUrl) {
        window.location.replace(res.json.redirectUrl);
        return;
      }
      switchView("mcp");
    } finally {
      setButtonLoading(btn, false);
    }
  });

  $("form-oauth-consent")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!validateFormWithFocus(e.currentTarget)) return;
    const ctx = state.oauthConsentContext;
    if (!ctx || !ctx.verified) {
      showToast("error", "Missing verified OAuth 2.1 authorization context.");
      return;
    }

    const btn = $("btn-oauth-approve");
    setButtonLoading(btn, true);
    try {
      const agentName = $("input-oauth-agent-label").value.trim() || ctx.clientName || "OAuth MCP Agent";
      const scopeMode =
        document.querySelector('input[name="oauth_scope_mode"]:checked')?.value === "readonly"
          ? "readonly"
          : "full";

      const maxPerTx = ethers.parseUnits($("input-oauth-max-tx").value.trim(), 6);
      const autoApproveMaxTx = ethers.parseUnits($("input-oauth-auto-max").value.trim(), 6);
      const dailyCap = ethers.parseUnits($("input-oauth-daily").value.trim() || "0", 6);
      const weeklyCap = ethers.parseUnits($("input-oauth-weekly").value.trim() || "0", 6);
      const monthlyCap = ethers.parseUnits($("input-oauth-monthly").value.trim() || "0", 6);
      const cooldownSeconds = BigInt($("input-oauth-cooldown").value.trim() || "5");
      const minReputationScore = Number($("input-oauth-min-rep").value.trim() || "70");
      const days = Number($("input-oauth-days").value.trim() || "14");

      if (autoApproveMaxTx > maxPerTx) {
        throw new Error("Auto-approve ceiling must be less than or equal to Max per payment.");
      }
      if (dailyCap > 0n && dailyCap < maxPerTx) {
        throw new Error("Daily cap must be 0 (unlimited) or at least Max per payment.");
      }
      const minWeek = dailyCap > 0n ? dailyCap : maxPerTx;
      if (weeklyCap > 0n && weeklyCap < minWeek) {
        throw new Error("Weekly cap must be 0 (unlimited) or at least Daily cap.");
      }
      const minMonth = weeklyCap > 0n ? weeklyCap : minWeek;
      if (monthlyCap > 0n && monthlyCap < minMonth) {
        throw new Error("Monthly cap must be 0 (unlimited) or at least Weekly cap.");
      }

      const signer = await requireSigner();
      await discoverUserVaults();
      await ensureSiweAuthenticated();

      let nowChainSec = Math.floor(Date.now() / 1000);
      try {
        const latestBlock = await state.rpcProvider?.getBlock("latest");
        if (latestBlock?.timestamp) nowChainSec = Number(latestBlock.timestamp);
      } catch {}
      const expiresAt = BigInt(nowChainSec + days * 86400);

      const sessionWallet = ethers.Wallet.createRandom();
      const sessionCfg = {
        sessionKey: sessionWallet.address,
        expiresAt,
        cooldownSeconds,
        minReputationScore,
        maxPerTx,
        autoApproveMaxTx,
        dailyCap,
        weeklyCap,
        monthlyCap,
        allowlistOnly: false,
        requirePreApprovedIntent: false,
      };

      const ownerAddr = await signer.getAddress();
      let vaultAddr = state.activeVaultAddress;
      if (vaultAddr && ethers.isAddress(vaultAddr)) {
        if (state.activeVaultHasPQ !== false) {
          const { vault } = getWriteContracts(signer, vaultAddr);
          const { vault: vaultRead } = getReadContracts(vaultAddr);
          showToast("info", `Signing WOTS+/Merkle proof & authorizing OAuth session ${shortHash(sessionWallet.address)}…`);
          const pqProof = await signVaultPQAction({
            chainId: state.config.chainId,
            vaultAddress: vaultAddr,
            vaultContract: vaultRead,
            actionTag: ethers.id(VAULT_PQ_ACTIONS.CONFIGURE_SESSION),
            paramsHash: hashSessionConfigParams(ethers, sessionCfg),
          });
          const tx = await vault.configureSession(sessionCfg, pqProof.encoded);
          showToast("info", "Confirming session rules on QDay Aevum…", tx.hash);
          await waitTxConfirmed(tx);
        } else {
          const legVault = new ethers.Contract(vaultAddr, LEGACY_VAULT_V20_ABI, signer);
          const tx = await legVault.configureSession(sessionCfg);
          showToast("info", "Confirming session rules on QDay Aevum…", tx.hash);
          await waitTxConfirmed(tx);
        }
      } else {
        const { factory } = getWriteContracts(signer, null);
        const { factory: factoryRead } = getReadContracts(null);
        if (!factory || !factoryRead) throw new Error("WardGateVaultFactory is not configured on this network.");
        const nextIdx = await factoryRead.nextVaultIndex(ownerAddr);
        const predictedAddr = await factoryRead.predictVaultAddress(ownerAddr, nextIdx);
        const localTree = await createLocalVaultPQTree({
          chainId: state.config.chainId,
          vaultAddress: predictedAddr,
          ownerAddress: ownerAddr,
        });
        const pqProof = await signInitialVaultSessionPQ({
          ethers,
          chainId: state.config.chainId,
          predictedVaultAddress: predictedAddr,
          pqRoot: localTree.pqRoot,
          sessionCfg,
        });
        showToast("info", "Deploying PQ-protected smart vault & authorizing OAuth session in 1 step…");
        const tx = await factory.createVaultWithSession(
          state.paymentMode || 0,
          localTree.pqRoot,
          sessionCfg,
          pqProof.encoded
        );
        showToast("info", "Confirming new vault & OAuth session on QDay Aevum…", tx.hash);
        await waitTxConfirmed(tx);
        await discoverUserVaults();
        vaultAddr = requireActiveVaultAddress();
      }

      let approveRes = await apiFetch("/api/oauth/approve", {
        method: "POST",
        body: {
          decision: "approve",
          client_id: ctx.clientId,
          redirect_uri: ctx.redirectUri,
          code_challenge: ctx.codeChallenge,
          code_challenge_method: ctx.codeChallengeMethod,
          state: ctx.state,
          scope: ctx.scope,
          resource: ctx.resource,
          scopeMode,
          vaultAddress: vaultAddr,
          sessionKeyAddress: sessionWallet.address,
          sessionPrivateKey: sessionWallet.privateKey,
          agentName,
        },
      });
      if (approveRes.status === 401) {
        saveStoredSiwe(null, null);
        await ensureSiweAuthenticated();
        approveRes = await apiFetch("/api/oauth/approve", {
          method: "POST",
          body: {
            decision: "approve",
            client_id: ctx.clientId,
            redirect_uri: ctx.redirectUri,
            code_challenge: ctx.codeChallenge,
            code_challenge_method: ctx.codeChallengeMethod,
            state: ctx.state,
            scope: ctx.scope,
            resource: ctx.resource,
            scopeMode,
            vaultAddress: vaultAddr,
            sessionKeyAddress: sessionWallet.address,
            sessionPrivateKey: sessionWallet.privateKey,
            agentName,
          },
        });
      }

      if (!approveRes.ok || !approveRes.json?.ok || !approveRes.json?.redirectUrl) {
        throw new Error(approveRes.json?.error || "Failed to issue OAuth 2.1 authorization code.");
      }

      await refreshLiveState();
      if (ctx.isPreview) {
        showToast("success", "Preview OAuth 2.1 grant authorized on-chain! Returning to AI Agents & MCP.");
        switchView("mcp");
        return;
      }

      showToast("success", `Redirecting back to ${ctx.clientName || "MCP client"}…`);
      window.location.replace(approveRes.json.redirectUrl);
    } catch (err) {
      const decoded = decodeError(err);
      showToast("error", decoded.detail, null, decoded.title);
    } finally {
      setButtonLoading(btn, false);
    }
  });

  // Audit Log Controls & Drawer
  document.querySelectorAll(".wg-segmented__btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.activeAuditFilter = btn.dataset.filter;
      state.auditVisibleLimit = 20;
      document.querySelectorAll(".wg-segmented__btn").forEach((b) => b.classList.toggle("is-active", b === btn));
      if (state.audit) renderAuditTable(state.audit.getEntries());
    });
  });

  $("audit-search").addEventListener("input", (e) => {
    state.auditSearchQuery = e.target.value;
    state.auditVisibleLimit = 20;
    if (state.audit) renderAuditTable(state.audit.getEntries());
  });

  $("audit-range").addEventListener("change", async (e) => {
    const blocks = Number(e.target.value);
    $("audit-loading").replaceChildren(createTableSkeleton(4));
    $("audit-loading").hidden = false;
    $("audit-empty").hidden = true;
    $("audit-table-wrap").hidden = true;
    if (state.audit) await state.audit.setLookbackBlocks(blocks);
  });

  $("btn-audit-load-more").addEventListener("click", () => {
    state.auditVisibleLimit += 20;
    if (state.audit) renderAuditTable(state.audit.getEntries());
  });

  $("btn-export-csv").addEventListener("click", exportAuditCsv);
  $("btn-close-drawer").addEventListener("click", closeAuditDrawer);
  $("audit-drawer-backdrop").addEventListener("click", (e) => {
    if (e.target === $("audit-drawer-backdrop")) closeAuditDrawer();
  });

  // Documentation Motion Toggle, Copy Buttons & TOC Active State
  const docsEl = $("view-docs");
  const motionBtn = $("btn-toggle-doc-motion");
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
    docsEl.setAttribute("data-motion-paused", "true");
    motionBtn.replaceChildren(createIcon("play", 16), document.createTextNode("Play animations"));
  }
  motionBtn.addEventListener("click", () => {
    const nowPaused = docsEl.getAttribute("data-motion-paused") !== "true";
    if (nowPaused) {
      docsEl.setAttribute("data-motion-paused", "true");
      motionBtn.replaceChildren(createIcon("play", 16), document.createTextNode("Play animations"));
    } else {
      docsEl.removeAttribute("data-motion-paused");
      motionBtn.replaceChildren(createIcon("pause", 16), document.createTextNode("Pause animations"));
    }
  });

  document.querySelectorAll("[data-copy-text]").forEach((btn) => {
    btn.addEventListener("click", () => copyText(btn.dataset.copyText, "Formula"));
  });

  document.querySelectorAll(".wg-docs-toc__link").forEach((link) => {
    link.addEventListener("click", () => {
      document.querySelectorAll(".wg-docs-toc__link").forEach((l) => l.classList.toggle("is-active", l === link));
    });
  });
}

/* ==========================================================================
   Bootstrap
   ========================================================================== */
async function bootstrapApp() {
  hydrateDeclarativeIcons(document);
  initTheme();
  initFormValidationSync();
  initDialogLightDismissFallback();
  loadStoredSiwe();
  renderInspectionEmpty();
  $("audit-loading").replaceChildren(createTableSkeleton(4));
  $("quarantine-loading").replaceChildren(createTableSkeleton(3));
  wireEvents();

  const res = await apiFetch("/api/config");
  if (!res.ok || !res.json.ok || !res.json.config) {
    showToast("error", res.json?.error || "Could not load WardGate configuration from /api/config.");
    return;
  }

  state.config = res.json.config;
  if (res.json.auth?.authenticated && res.json.auth?.address) {
    state.siweAuthenticated = true;
    state.siweAddress = res.json.auth.address;
  }

  state.rpcProvider = new ethers.JsonRpcProvider(state.config.rpcUrl, Number(state.config.chainId), {
    staticNetwork: true,
  });

  populateDocsContent(state.config);
  updatePaymentModeUi(0);
  updatePolicyPreview();

  $("input-intent-recipient").value = state.config.trustedMerchantAddress || "";
  $("input-intent-task").value = `task-${Math.floor(Date.now() / 1000)}`;
  $("input-rep-address").value = state.config.trustedMerchantAddress || "";
  syncAddressTick("input-intent-recipient", "tick-intent-recipient");
  syncAddressTick("input-rep-address", "tick-rep-address");

  // EIP-6963 Desktop Wallet Controller
  state.wallet = createWalletController(
    state.config,
    async (ws) => {
      const prevAddr = state.walletState?.account;
      updateWalletUi(ws);
      if (prevAddr && ws.account && prevAddr.toLowerCase() !== ws.account.toLowerCase()) {
        state.activeVaultAddress = null;
        state.selectedSessionKey = null;
      state.policyFormSessionKey = null;
      state.policyFormDirty = false;
      state.lastQuarantineRenderSig = null;
      state.lastAgentsRenderSig = null;
      state.lastAuditRenderSig = null;
        state.quarantineLoadedOnce = false;
        saveStoredSiwe(null, null);
      }
      await refreshLiveState();
    },
    () => {
      if ($("wallet-connect-dialog")?.open) {
        renderWalletModalList();
      }
    }
  );
  updateWalletUi(state.wallet.getState());

  // Strictly Per-Vault Isolated Audit Controller
  state.audit = createAuditController({
    config: state.config,
    rpcProvider: state.rpcProvider,
    onUpdate: renderAuditTable,
  });

  await state.wallet.tryAutoReconnect();
  await initRouteFromUrl();
  await refreshLiveState();
  if (ethers.isAddress($("input-rep-address").value)) {
    await inspectReputation($("input-rep-address").value).catch(() => {});
  }
  state.audit.start();

  // Smooth 1s cooldown ticker + 12s live background sync
  setInterval(() => {
    if (state.cooldownLeft > 0) {
      state.cooldownLeft -= 1;
      $("sum-allowance-sub").textContent =
        state.cooldownLeft > 0
          ? `Cooldown active · ${state.cooldownLeft}s left`
          : `Ready (${state.cooldownRule}s cooldown)`;
    }
  }, 1000);

  setInterval(() => {
    if (!document.hidden) {
      refreshLiveState({ forceOffchain: false });
    }
  }, 15000);

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      refreshLiveState({ forceOffchain: true });
      state.audit?.refresh();
    }
  });
}

bootstrapApp().catch((err) => {
  showToast("error", err.message || "Failed to initialize WardGate console.", null, "Initialization error");
});
