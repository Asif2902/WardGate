import { ethers } from "./vendor/ethers.min.js";
import { ERC20_ABI, ERC8004_REGISTRY_ABI, WARDGATE_VAULT_ABI } from "./js/abis.js";
import { createAuditController } from "./js/audit.js";
import { decodeError } from "./js/errors.js";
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

const VIEW_META = {
  agent: { title: "Agent Lab", showSummary: true },
  policy: { title: "Vault & Policy", showSummary: true },
  quarantine: { title: "Quarantine", showSummary: false },
  audit: { title: "Audit Log", showSummary: false },
  docs: { title: "Documentation", showSummary: false },
};

const state = {
  config: null,
  rpcProvider: null,
  wallet: null,
  walletState: null,
  audit: null,
  vaultOwner: null,
  activeView: "agent",
  activePolicyTab: "liquidity",
  activeAuditFilter: "all",
  auditSearchQuery: "",
  auditVisibleLimit: 20,
  auditLoadedOnce: false,
  quarantineLoadedOnce: false,
  lastApprovedQuarantine: null,
  policyLoadedOnce: false,
  loadedPolicySnapshot: null,
  policyMinScore: 70,
  cooldownLeft: 0,
  cooldownRule: 15,
  pendingQuarantineAction: null,
  modalTriggerEl: null,
  drawerTriggerEl: null,
  lastTracePayload: null,
  walletModalSelectedId: null,
  walletConnectPromise: null,
};

function fmtUsdSummary(units) {
  const num = Number(ethers.formatUnits(BigInt(units), 6));
  return `${num.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} tUSD8`;
}

function fmtUsdDetail(units) {
  const num = Number(ethers.formatUnits(BigInt(units), 6));
  return `${num.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 6 })} tUSD8`;
}

function explorerAddress(addr) {
  return `${state.config.explorerUrl}/address/${addr}`;
}

function explorerTx(hash) {
  return `${state.config.explorerUrl}/tx/${hash}`;
}

/* ==========================================================================
   Theme Management (Auto/Device default + persisted Auto / Light / Dark)
   ========================================================================== */
const THEME_STORAGE_KEY = "wardgate_theme_v2";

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
  if (persist) {
    writeSavedTheme(normalized);
  }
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
   Auto-dismiss 4s · Hover pauses · Errors persist until dismissed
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

  const closeBtn = createButton({
    variant: "tertiary",
    icon: "x",
    ariaLabel: "Dismiss notification",
    onClick: () => dismissToast(record),
  });
  closeBtn.classList.add("wg-btn--icon");

  toastEl.append(iconWrap, content, closeBtn);
  region.appendChild(toastEl);

  const record = {
    el: toastEl,
    remainingMs: TOAST_AUTO_MS,
    startedAt: performance.now(),
    timerId: null,
    paused: false,
    closing: false,
  };
  activeToasts.push(record);

  // Errors stay until explicitly dismissed (Section 6)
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
   Accessible Modal Helpers (Focus Trap, Esc Close, Return Focus)
   ========================================================================== */
function openAccessibleModal(dialogEl, triggerEl = document.activeElement) {
  state.modalTriggerEl = triggerEl instanceof HTMLElement ? triggerEl : null;
  dialogEl.showModal();
  if (dialogEl.id === "wallet-connect-dialog") {
    dialogEl.focus();
    return;
  }
  const focusable = dialogEl.querySelector("input:not([disabled]), button:not([disabled])");
  if (focusable) focusable.focus();
}

function closeAccessibleModal(dialogEl) {
  if (dialogEl.open) dialogEl.close();
  if (dialogEl?.id === "wallet-connect-dialog" && state.walletConnectPromise) {
    const pending = state.walletConnectPromise;
    state.walletConnectPromise = null;
    pending.reject(Object.assign(new Error("Wallet connection cancelled."), { code: 4001 }));
  }
  if (state.modalTriggerEl?.isConnected) {
    state.modalTriggerEl.focus();
  }
  state.modalTriggerEl = null;
}

function attachFocusTrap(dialogEl) {
  dialogEl.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      closeAccessibleModal(dialogEl);
      return;
    }
    if (e.key !== "Tab") return;
    const focusables = [...dialogEl.querySelectorAll('button:not([disabled]), input:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])')];
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  });
}

/* ==========================================================================
   Navigation & Sub-Tabs
   ========================================================================== */
function switchView(viewName) {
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

  $("topbar-title").textContent = VIEW_META[viewName].title;
  $("lab-lead").hidden = viewName !== "agent";
  $("vault-summary-card").hidden = !VIEW_META[viewName].showSummary;
  closeAllPopovers();
  window.scrollTo({ top: 0, behavior: "instant" });
}

function switchPolicyTab(tabName) {
  state.activePolicyTab = tabName;
  document.querySelectorAll("[data-policy-tab]").forEach((btn) => {
    const active = btn.dataset.policyTab === tabName;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-selected", active ? "true" : "false");
  });
  document.querySelectorAll(".wg-policy-panel").forEach((panel) => {
    panel.hidden = panel.id !== `policy-tab-${tabName}`;
  });
}

/* ==========================================================================
   Contract Helpers
   ========================================================================== */
function getReadContracts() {
  const p = state.rpcProvider;
  return {
    vault: new ethers.Contract(state.config.vaultAddress, WARDGATE_VAULT_ABI, p),
    registry: new ethers.Contract(state.config.registryAddress, ERC8004_REGISTRY_ABI, p),
    tusd8: new ethers.Contract(state.config.tusd8Address, ERC20_ABI, p),
  };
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
    throw new Error("Connect a Web3 wallet on QDay Aevum Testnet (Chain 44005).");
  }
  return updated.signer;
}

function getWriteContracts(signer) {
  return {
    vault: new ethers.Contract(state.config.vaultAddress, WARDGATE_VAULT_ABI, signer),
    registry: new ethers.Contract(state.config.registryAddress, ERC8004_REGISTRY_ABI, signer),
    tusd8: new ethers.Contract(state.config.tusd8Address, ERC20_ABI, signer),
  };
}

/* ==========================================================================
   Agent Lab — 6-Check Inspection Stepper & Raw Payload
   ========================================================================== */
function buildFirewallSteps(mode, result) {
  const base = [
    { key: "session", label: "Session active", state: "skipped", detail: "" },
    { key: "cooldown", label: "Cooldown", state: "skipped", detail: "" },
    { key: "perTx", label: "Per-tx cap", state: "skipped", detail: "" },
    { key: "daily", label: "Daily cap", state: "skipped", detail: "" },
    { key: "intent", label: "Intent hash", state: "skipped", detail: "" },
    { key: "reputation", label: "Reputation", state: "skipped", detail: "" },
  ];

  if (mode === "running") {
    base[0].state = "active";
    base[0].detail = "Submitting live transaction to QDay Aevum…";
    return base;
  }

  if (mode === "executed") {
    for (const s of base) s.state = "pass";
    base[0].detail = "Signer active and within expiry";
    base[1].detail = "Cooldown elapsed";
    base[2].detail = "Within single-payment limit";
    base[3].detail = "Within rolling 24h cap";
    base[4].detail = "Single-use commitment verified";
    base[5].detail = "Counterparty meets trust floor";
    return base;
  }

  if (mode === "quarantined") {
    for (let i = 0; i < 5; i++) base[i].state = "pass";
    base[5].state = "hold";
    const score = result?.quarantine?.recipientScore ?? "—";
    const min = result?.quarantine?.minRequiredScore ?? state.policyMinScore;
    base[5].detail = `Score ${score}/100 is below minimum ${min} — held for review`;
    return base;
  }

  const code = result?.error?.code || "";
  const failIndexMap = {
    SessionInactiveOrExpired: 0,
    CooldownActive: 1,
    ExceedsPerTxCap: 2,
    ExceedsDailyCap: 3,
    IntentMismatch: 4,
    InsufficientVaultBalance: 4,
  };
  const failIdx = failIndexMap[code] ?? 4;
  for (let i = 0; i < failIdx; i++) base[i].state = "pass";
  base[failIdx].state = "fail";
  base[failIdx].detail = result?.error?.title || "Blocked on-chain";
  return base;
}

function renderInspectionEmpty() {
  $("inspection-empty").replaceChildren(
    createEmptyState({
      icon: "activity",
      title: "Run a scenario to see the trace",
      description: "Select any scenario on the left to inspect all six on-chain firewall checks.",
    })
  );
  $("inspection-empty").hidden = false;
  $("inspection-body").hidden = true;
  $("btn-clear-trace").hidden = true;
}

function renderInspectionTrace({ mode, tone, title, detail, payloadObj, txHash = null }) {
  state.lastTracePayload = payloadObj;
  $("inspection-empty").hidden = true;
  $("inspection-body").hidden = false;
  $("btn-clear-trace").hidden = false;

  const steps = buildFirewallSteps(mode, payloadObj);
  $("inspection-stepper").replaceChildren(createFirewallStepper(steps));

  let actionEl = null;
  if (txHash && state.config?.explorerUrl) {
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

/* ==========================================================================
   Wallet UI & Dropdown Sync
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
  $("net-popover").hidden = true;
  $("btn-net-status").setAttribute("aria-expanded", "false");
  $("wallet-dropdown").hidden = true;
  $("btn-wallet-chip").setAttribute("aria-expanded", "false");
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
    : isOwner
      ? `Vault owner${walletSuffix}`
      : `Connected (non-owner)${walletSuffix}`;
  $("wallet-dropdown-role").textContent = roleLabel;

  $("wallet-dropdown-chip-slot").replaceChildren(
    createAddressChip(ws.account, {
      explorerUrl: state.config?.explorerUrl ? explorerAddress(ws.account) : null,
      label: "wallet address",
      onCopy: () => showToast("info", "Wallet address copied to clipboard."),
    })
  );
}

/* ==========================================================================
   RainbowKit-Style Desktop Wallet Connect Modal (EIP-6963 · No WalletConnect)
   ========================================================================== */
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

  // Default "What is a wallet?" overview pane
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
      title: "Owner-signed vault rules",
      desc: "Deposit tUSD8, update spending limits, and approve held payments directly from your desktop browser extension.",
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

function openWalletConnectModal({ triggerEl = document.activeElement, awaitConnection = false } = {}) {
  closeAllPopovers();
  state.walletModalSelectedId = null;
  renderWalletModalList();
  renderWalletStage("intro");

  const dlg = $("wallet-connect-dialog");
  openAccessibleModal(dlg, triggerEl);

  if (!awaitConnection) return Promise.resolve(null);

  return new Promise((resolve, reject) => {
    state.walletConnectPromise = { resolve, reject };
  });
}

/* ==========================================================================
   Live On-Chain State Sync
   ========================================================================== */
function updatePolicyPreviewAndDirtyState() {
  const maxTx = $("input-max-per-tx").value.trim() || "0";
  const daily = $("input-daily-cap").value.trim() || "0";
  const cd = $("input-cooldown").value.trim() || "0";
  const days = $("input-expiry-days").value.trim() || "30";

  const maxNum = Number(maxTx);
  const dailyNum = Number(daily);
  const crossInvalid = !Number.isNaN(maxNum) && !Number.isNaN(dailyNum) && maxNum > dailyNum;
  $("field-max-per-tx").classList.toggle("has-error", crossInvalid);
  $("field-daily-cap").classList.toggle("has-error", crossInvalid);

  const fmtAmt = (n) => (Number.isFinite(n) ? n.toFixed(2) : "0.00");
  $("policy-live-preview").textContent =
    `Agent can spend up to ${fmtAmt(maxNum)} tUSD8 per payment, ${fmtAmt(dailyNum)} tUSD8 per day, one payment every ${cd}s, for ${days} days.`;

  const currentSnapshot = JSON.stringify({
    key: $("input-session-key").value.trim(),
    maxPerTx: $("input-max-per-tx").value.trim(),
    dailyCap: $("input-daily-cap").value.trim(),
    cooldown: $("input-cooldown").value.trim(),
    minRep: $("input-min-rep").value.trim(),
    expiryDays: $("input-expiry-days").value.trim(),
  });

  const changed = state.loadedPolicySnapshot !== null && currentSnapshot !== state.loadedPolicySnapshot;
  $("btn-save-policy").disabled = !changed || crossInvalid;
}

function syncAddressTick(inputId, tickId) {
  const input = $(inputId);
  const tick = $(tickId);
  if (!input || !tick) return;
  tick.hidden = !ethers.isAddress(input.value.trim());
}

async function refreshLiveState() {
  if (!state.config || !state.rpcProvider) return;

  try {
    const { vault, registry, tusd8 } = getReadContracts();
    const agentAddr = state.config.agentSessionAddress;

    const [
      blockNum,
      vaultOwner,
      vaultTotal,
      vaultAvailable,
      reservedQuarantine,
      pendingIds,
      sessionPolicy,
      sessionStatus,
      trustedScore,
      untrustedScore,
    ] = await Promise.all([
      state.rpcProvider.getBlockNumber(),
      vault.owner(),
      vault.vaultBalance(),
      vault.availableBalance(),
      vault.reservedForQuarantine(),
      vault.getPendingQuarantineIds(),
      ethers.isAddress(agentAddr) ? vault.sessions(agentAddr) : null,
      ethers.isAddress(agentAddr) ? vault.getSessionStatus(agentAddr) : null,
      ethers.isAddress(state.config.trustedMerchantAddress)
        ? registry.getReputationScore(state.config.trustedMerchantAddress)
        : 0n,
      ethers.isAddress(state.config.untrustedMerchantAddress)
        ? registry.getReputationScore(state.config.untrustedMerchantAddress)
        : 0n,
    ]);

    state.vaultOwner = vaultOwner;
    $("live-block").textContent = `#${blockNum.toLocaleString()}`;

    // Summary Card (2-decimal summaries)
    $("sum-vault-avail").textContent = fmtUsdSummary(vaultAvailable);
    $("sum-vault-total").textContent = `Total ${fmtUsdSummary(vaultTotal)}`;
    $("sum-escrow-reserved").textContent = fmtUsdSummary(reservedQuarantine);
    $("sum-escrow-count").textContent = `${pendingIds.length} pending`;

    // Liquidity stacked bar
    const totalNum = Number(ethers.formatUnits(vaultTotal, 6));
    const availNum = Number(ethers.formatUnits(vaultAvailable, 6));
    const lockedNum = Number(ethers.formatUnits(reservedQuarantine, 6));
    const availPct = totalNum > 0 ? Math.max(0, Math.min(100, (availNum / totalNum) * 100)) : 100;
    const lockedPct = totalNum > 0 ? Math.max(0, 100 - availPct) : 0;
    $("liq-bar-avail").style.inlineSize = `${availPct}%`;
    $("liq-bar-locked").style.inlineSize = `${lockedPct}%`;
    $("liq-legend-avail").textContent = `Available: ${fmtUsdSummary(vaultAvailable)}`;
    $("liq-legend-locked").textContent = `Held for review: ${fmtUsdSummary(reservedQuarantine)}`;

    // Quarantine nav badges
    const qCount = pendingIds.length;
    ["nav-quarantine-count", "mobile-quarantine-count"].forEach((id) => {
      const el = $(id);
      if (!el) return;
      el.textContent = String(qCount);
      el.classList.toggle("is-zero", qCount === 0);
    });
    $("quarantine-summary-line").textContent =
      qCount === 0
        ? "No payments currently held for review."
        : `${qCount} ${qCount === 1 ? "payment" : "payments"} held, ${fmtUsdSummary(reservedQuarantine)} in escrow.`;

    // Scenario scores
    $("trusted-score-inline").textContent = String(trustedScore);
    $("untrusted-score-inline").textContent = String(untrustedScore);

    // Session policy & slim danger banner
    if (sessionPolicy && sessionStatus) {
      state.policyMinScore = Number(sessionPolicy.minReputationScore);
      const isActive = Boolean(sessionStatus.activeNow);
      const nowSec = Math.floor(Date.now() / 1000);
      const isExpired = sessionPolicy.expiresAt > 0n && BigInt(nowSec) >= sessionPolicy.expiresAt;

      $("sum-session-badge-slot").replaceChildren(
        createBadge(isActive ? "Active" : isExpired ? "Expired" : "Revoked", isActive ? "success" : "danger")
      );

      $("session-alert-banner").hidden = isActive;
      if (!isActive) {
        $("session-alert-text").textContent = isExpired
          ? "Agent session has expired. Autonomous payments are paused until a new session is configured."
          : "Agent session is revoked. Autonomous payments are paused until a new session is configured.";
      }

      $("sum-allowance-left").textContent = fmtUsdSummary(sessionStatus.remainingToday);
      const pct =
        sessionPolicy.dailyCap > 0n
          ? Math.min(100, Number((sessionStatus.effectiveSpentToday * 100n) / sessionPolicy.dailyCap))
          : 0;
      const capFill = $("sum-cap-fill");
      capFill.style.inlineSize = `${pct}%`;
      capFill.classList.toggle("is-warning", pct >= 80 && pct < 95);
      capFill.classList.toggle("is-danger", pct >= 95);

      const cooldownRem = Number(sessionStatus.cooldownRemaining);
      state.cooldownLeft = cooldownRem;
      state.cooldownRule = Number(sessionPolicy.cooldownSeconds);
      $("cooldown-policy-inline").textContent = String(sessionPolicy.cooldownSeconds);
      $("sum-allowance-sub").textContent =
        cooldownRem > 0
          ? `${fmtUsdSummary(sessionStatus.effectiveSpentToday)} used · ${cooldownRem}s cooldown`
          : `${fmtUsdSummary(sessionStatus.effectiveSpentToday)} of ${fmtUsdSummary(sessionPolicy.dailyCap)} used`;

      if (!state.policyLoadedOnce) {
        state.policyLoadedOnce = true;
        $("input-session-key").value = agentAddr;
        $("input-max-per-tx").value = ethers.formatUnits(sessionPolicy.maxPerTx, 6);
        $("input-daily-cap").value = ethers.formatUnits(sessionPolicy.dailyCap, 6);
        $("input-cooldown").value = String(sessionPolicy.cooldownSeconds);
        $("input-min-rep").value = String(sessionPolicy.minReputationScore);
        syncAddressTick("input-session-key", "tick-session-key");
        state.loadedPolicySnapshot = JSON.stringify({
          key: $("input-session-key").value.trim(),
          maxPerTx: $("input-max-per-tx").value.trim(),
          dailyCap: $("input-daily-cap").value.trim(),
          cooldown: $("input-cooldown").value.trim(),
          minRep: $("input-min-rep").value.trim(),
          expiryDays: $("input-expiry-days").value.trim(),
        });
        updatePolicyPreviewAndDirtyState();
      }
    }

    // Connected wallet balances
    const account = state.walletState?.account;
    if (account) {
      const [balQday, balUsd] = await Promise.all([
        state.rpcProvider.getBalance(account),
        tusd8.balanceOf(account),
      ]);
      const qdayFmt = `${Number(ethers.formatEther(balQday)).toFixed(4)} tQDAY`;
      $("sum-wallet-bal").textContent = fmtUsdSummary(balUsd);
      $("sum-wallet-bal").classList.remove("is-muted");
      const isOwner = Boolean(state.vaultOwner && account.toLowerCase() === state.vaultOwner.toLowerCase());
      $("sum-wallet-sub").textContent = `${qdayFmt} gas · ${isOwner ? "Vault owner" : "Non-owner"}`;
      $("dropdown-bal-tusd8").textContent = fmtUsdDetail(balUsd);
      $("dropdown-bal-tqday").textContent = qdayFmt;
      updateWalletUi(state.wallet.getState());
    }

    await refreshQuarantineTable(pendingIds);
    await updateIntentPreview();
  } catch (err) {
    console.error("Live RPC refresh error:", err);
  }
}

/* ==========================================================================
   Quarantine Table & Confirmation Modal
   ========================================================================== */
function openQuarantineConfirmModal({ qId, approve, recipient, amountUnits, taskId }, triggerEl) {
  state.pendingQuarantineAction = { qId, approve, recipient, amountUnits, taskId };
  const dlg = $("quarantine-confirm-dialog");
  $("q-confirm-title").textContent = approve ? "Approve held payment" : "Reject held payment";
  $("q-confirm-copy").textContent = approve
    ? `Release ${fmtUsdDetail(amountUnits)} from escrow to this counterparty? This transfer is irreversible once confirmed.`
    : `Reject payment #${qId} and return ${fmtUsdDetail(amountUnits)} to your available vault balance?`;

  const meta = $("q-confirm-meta");
  meta.textContent = "";

  const r1 = document.createElement("div");
  r1.className = "wg-hash-row";
  r1.innerHTML = `<span class="wg-hash-row__label">Amount</span><span class="wg-tabular" style="font-weight:600;">${fmtUsdDetail(amountUnits)}</span>`;

  const r2 = document.createElement("div");
  r2.className = "wg-hash-row";
  const r2Lbl = document.createElement("span");
  r2Lbl.className = "wg-hash-row__label";
  r2Lbl.textContent = "Recipient";
  r2.append(
    r2Lbl,
    createAddressChip(recipient, {
      explorerUrl: explorerAddress(recipient),
      label: "recipient address",
      onCopy: () => showToast("info", "Recipient address copied."),
    })
  );

  meta.append(r1, r2);

  const confirmBtn = $("btn-q-confirm-action");
  confirmBtn.className = `wg-btn ${approve ? "wg-btn--primary" : "wg-btn--destructive"}`;
  confirmBtn.textContent = approve ? "Approve payment" : "Reject payment";

  openAccessibleModal(dlg, triggerEl);
}

async function executePendingQuarantineDecision() {
  const action = state.pendingQuarantineAction;
  if (!action) return;
  const confirmBtn = $("btn-q-confirm-action");
  setButtonLoading(confirmBtn, true);
  try {
    const signer = await requireSigner();
    const { vault } = getWriteContracts(signer);
    showToast("info", `${action.approve ? "Approving" : "Rejecting"} payment #${action.qId}…`);

    const tx = action.approve
      ? await vault.approveQuarantined(action.qId)
      : await vault.rejectQuarantined(action.qId);
    const receipt = await tx.wait();

    closeAccessibleModal($("quarantine-confirm-dialog"));
    showToast(
      action.approve ? "success" : "info",
      action.approve
        ? `Released ${fmtUsdDetail(action.amountUnits)} in block #${receipt.blockNumber}.`
        : `Returned ${fmtUsdDetail(action.amountUnits)} to available balance.`,
      tx.hash
    );

    if (action.approve) {
      state.lastApprovedQuarantine = { qId: action.qId.toString(), txHash: tx.hash, taskId: action.taskId };
      const verifyBtn = createButton({
        label: "Verify x402 unlock",
        variant: "secondary",
        size: "sm",
        onClick: handleVerifyQuarantineUnlock,
      });
      $("quarantine-unlock-slot").replaceChildren(
        createCallout({
          tone: "success",
          title: "Payment released on-chain",
          body: "Confirm that the endpoint now unlocks HTTP 200 using your approval transaction.",
          actionEl: verifyBtn,
        })
      );
      $("quarantine-unlock-slot").hidden = false;
    }

    await refreshLiveState();
    await state.audit.refresh();
  } catch (err) {
    const decoded = decodeError(err);
    showToast("error", decoded.detail, null, decoded.title);
  } finally {
    setButtonLoading(confirmBtn, false);
  }
}

async function refreshQuarantineTable(pendingIds = null) {
  const loadingEl = $("quarantine-loading");
  const errorEl = $("quarantine-error");
  const emptyEl = $("quarantine-empty");
  const wrapEl = $("quarantine-table-wrap");
  const tbody = $("quarantine-tbody");

  if (!state.quarantineLoadedOnce) {
    loadingEl.replaceChildren(createTableSkeleton(3));
    loadingEl.hidden = false;
    wrapEl.hidden = true;
    emptyEl.hidden = true;
    errorEl.hidden = true;
  }

  try {
    const { vault, registry } = getReadContracts();
    const ids = pendingIds ?? (await vault.getPendingQuarantineIds());
    state.quarantineLoadedOnce = true;
    loadingEl.hidden = true;
    errorEl.hidden = true;

    if (ids.length === 0) {
      document.querySelectorAll('.wg-menu-popover[data-portal="true"]').forEach((el) => el.remove());
      wrapEl.hidden = true;
      emptyEl.replaceChildren(
        createEmptyState({
          icon: "shieldCheck",
          title: "No payments held for review",
          description: "Payments to low-reputation endpoints will pause here until you approve or reject them.",
          action: {
            label: "Open Agent Lab",
            variant: "secondary",
            onClick: () => switchView("agent"),
          },
        })
      );
      emptyEl.hidden = false;
      return;
    }

    const rows = await Promise.all(
      ids.map(async (qId) => {
        const [payment, meta] = await vault.getQuarantineItem(qId);
        const liveScore = await registry.getReputationScore(payment.recipient);
        return { qId, payment, meta, liveScore };
      })
    );

    emptyEl.hidden = true;
    wrapEl.hidden = false;
    document.querySelectorAll('.wg-menu-popover[data-portal="true"]').forEach((el) => el.remove());
    tbody.textContent = "";

    for (const row of rows) {
      const tr = document.createElement("tr");

      const th = document.createElement("th");
      th.scope = "row";
      th.dataset.label = "ID";
      th.className = "wg-mono";
      th.textContent = `#${row.qId.toString()}`;

      const tdRec = document.createElement("td");
      tdRec.dataset.label = "Recipient";
      tdRec.appendChild(
        createAddressChip(row.payment.recipient, {
          explorerUrl: explorerAddress(row.payment.recipient),
          label: "recipient",
          onCopy: () => showToast("info", "Recipient address copied."),
        })
      );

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
      fill.className = `wg-mini-bar__fill ${Number(row.liveScore) >= Number(row.meta.minRequiredScore) ? "is-pass" : ""}`;
      fill.style.inlineSize = `${Math.min(100, Number(row.liveScore))}%`;
      bar.appendChild(fill);
      scoreWrap.append(scoreText, bar);
      tdScore.appendChild(scoreWrap);

      const tdAmt = document.createElement("td");
      tdAmt.dataset.label = "Amount";
      tdAmt.className = "is-num";
      tdAmt.textContent = fmtUsdSummary(row.payment.amount);

      const tdAge = document.createElement("td");
      tdAge.dataset.label = "Age";
      tdAge.className = "wg-muted";
      tdAge.textContent = formatRelativeAge(row.meta.createdAt);

      const tdStatus = document.createElement("td");
      tdStatus.dataset.label = "Status";
      tdStatus.appendChild(createBadge("Pending", "warning"));

      const tdActions = document.createElement("td");
      tdActions.dataset.mobileActions = "true";
      tdActions.className = "is-num";

      const actionWrap = document.createElement("div");
      actionWrap.className = "wg-table-actions";

      const approveBtn = createButton({
        label: "Approve",
        variant: "secondary",
        size: "sm",
        onClick: (e) =>
          openQuarantineConfirmModal(
            {
              qId: row.qId,
              approve: true,
              recipient: row.payment.recipient,
              amountUnits: row.payment.amount,
              taskId: row.meta.taskId,
            },
            e.currentTarget
          ),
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
        openQuarantineConfirmModal(
          {
            qId: row.qId,
            approve: false,
            recipient: row.payment.recipient,
            amountUnits: row.payment.amount,
            taskId: row.meta.taskId,
          },
          moreBtn
        );
      });

      popover.appendChild(rejectItem);
      document.body.appendChild(popover);
      menuWrap.append(moreBtn);
      actionWrap.append(approveBtn, menuWrap);
      tdActions.appendChild(actionWrap);

      tr.append(th, tdRec, tdScore, tdAmt, tdAge, tdStatus, tdActions);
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
  statusRow.innerHTML = `<span class="wg-hash-row__label">Outcome</span>`;
  statusRow.appendChild(createBadge(entry.label, statusTone));

  const rawRow = document.createElement("div");
  rawRow.className = "wg-hash-row";
  rawRow.innerHTML = `<span class="wg-hash-row__label">Contract event</span><code class="wg-inline-code">${entry.rawName || entry.type}</code>`;

  const blkRow = document.createElement("div");
  blkRow.className = "wg-hash-row";
  blkRow.innerHTML = `<span class="wg-hash-row__label">Block</span><span class="wg-mono">${entry.blockNumber ? `#${entry.blockNumber.toLocaleString()}` : "—"}</span>`;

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
      onClick: async () => {
        try {
          await navigator.clipboard.writeText(entry.txHash);
          showToast("info", "Transaction hash copied.");
        } catch {}
      },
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
  state.auditLoadedOnce = true;
  $("audit-loading").hidden = true;

  const filtered = getFilteredAuditEntries(entries);
  const emptyEl = $("audit-empty");
  const wrapEl = $("audit-table-wrap");
  const pagEl = $("audit-pagination");
  const tbody = $("audit-tbody");

  if (filtered.length === 0) {
    wrapEl.hidden = true;
    pagEl.hidden = true;
    const isFiltered = state.activeAuditFilter !== "all" || state.auditSearchQuery.trim() !== "";
    emptyEl.replaceChildren(
      createEmptyState({
        icon: "activity",
        title: isFiltered ? "No matching events" : "No events yet",
        description: isFiltered
          ? "Try clearing your search or widening the block range."
          : "Run a test in the Lab to see on-chain activity here.",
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
              label: "Open Lab",
              variant: "secondary",
              onClick: () => switchView("agent"),
            },
      })
    );
    emptyEl.hidden = false;
    return;
  }

  emptyEl.hidden = true;
  wrapEl.hidden = false;
  tbody.textContent = "";

  const visible = filtered.slice(0, state.auditVisibleLimit);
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
    tdBlock.textContent = item.blockNumber ? `#${item.blockNumber.toLocaleString()}` : "—";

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
      tdTx.textContent = "—";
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
  const escapeCsv = (val) => `"${String(val ?? "").replaceAll('"', '""')}"`;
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
   Intent Preview & ERC-8004 Reputation Inspection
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

  try {
    const { vault } = getReadContracts();
    const isApproved = await vault.approvedIntents(intentHash);
    $("preview-intent-status-slot").replaceChildren(
      createBadge(isApproved ? "Approved" : "Not approved", isApproved ? "success" : "neutral")
    );
  } catch {
    $("preview-intent-status-slot").replaceChildren(createBadge("Unavailable", "neutral"));
  }

  return { taskId, recipient: ethers.getAddress(recipient), amountUnits, intentHash };
}

async function inspectErc8004(address) {
  const { registry } = getReadContracts();
  const details = await registry.getReputationDetails(ethers.getAddress(address));
  const score = Number(details.score);
  const floor = state.policyMinScore || 70;
  const passes = score >= floor;

  $("rep-score").textContent = String(score);
  $("rep-score-floor").textContent = `of 100 · policy minimum ${floor}`;
  $("rep-verdict-slot").replaceChildren(
    createBadge(passes ? "Settles autonomously" : "Held for review", passes ? "success" : "warning")
  );
  renderScoreGauge($("rep-gauge-slot"), score, floor);

  $("rep-agent-id").textContent = details.registered ? `#${details.agentId.toString()}` : "Unregistered";
  $("rep-feedback").textContent = `${details.activeFeedbackCount} active / ${details.totalFeedbackCount} total`;
  $("rep-uri").textContent = details.agentURI || "—";
  if (details.registered) {
    $("input-rep-score").value = String(score);
  }
}

/* ==========================================================================
   Scenario Execution Flows (All Live Contract & x402 API Calls Preserved)
   ========================================================================== */
async function approveIntentFromOwner(taskLabel, recipient, amountUnits) {
  const signer = await requireSigner();
  const { vault } = getWriteContracts(signer);
  const taskId = computeTaskId(taskLabel);
  const intentHash = ethers.keccak256(
    ethers.AbiCoder.defaultAbiCoder().encode(
      ["bytes32", "address", "uint256"],
      [taskId, ethers.getAddress(recipient), BigInt(amountUnits)]
    )
  );

  showToast("info", `Sign intent approval (${shortHash(intentHash)}) in your wallet.`);
  const tx = await vault.approveIntent(intentHash);
  const receipt = await tx.wait();
  showToast("success", `Intent approved in block #${receipt.blockNumber}. Running agent…`, tx.hash);
  return { taskId, intentHash, approveTxHash: tx.hash };
}

async function postAgentExecution(payload) {
  const resp = await fetch("/api/agent/execute", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return resp.json();
}

async function runScenarioTrusted() {
  const btn = $("btn-run-trusted");
  setButtonLoading(btn, true);
  try {
    const label = `trusted-x402-${Date.now()}`;
    const amountUnits = state.config.pricing.trustedUnits;
    const approval = await approveIntentFromOwner(label, state.config.trustedMerchantAddress, amountUnits);

    renderInspectionTrace({
      mode: "running",
      tone: "info",
      title: "Running trusted payment",
      detail: "Requesting /api/x402/trusted, settling on QDay Aevum, and verifying HTTP 200 receipt…",
      payloadObj: { approval },
    });

    const result = await postAgentExecution({ mode: "trusted_x402", taskId: approval.taskId });

    if (result.outcome === "executed") {
      renderInspectionTrace({
        mode: "executed",
        tone: "success",
        title: "Settled and unlocked",
        detail: `Paid ${state.config.pricing.trustedFormatted} tUSD8 in block #${result.blockNumber} and unlocked the verified oracle response.`,
        payloadObj: result,
        txHash: result.txHash,
      });
      showToast("success", "Trusted payment settled and endpoint unlocked.", result.txHash);
    } else if (result.outcome === "quarantined") {
      renderInspectionTrace({
        mode: "quarantined",
        tone: "warning",
        title: "Payment held for review",
        detail: "Merchant trust score fell below your session minimum.",
        payloadObj: result,
        txHash: result.txHash,
      });
      showToast("warning", `Payment #${result.quarantine?.qId} held for review.`, result.txHash);
    } else {
      const e = result.error || { code: "Revert", title: "Payment blocked", detail: "Transaction reverted on-chain." };
      state.audit.recordRevertTelemetry({
        ...e,
        txHash: result.revertedTx?.txHash,
        explorerUrl: result.revertedTx?.explorerUrl,
        blockNumber: result.revertedTx?.blockNumber,
      });
      renderInspectionTrace({
        mode: "blocked",
        tone: "danger",
        title: e.title,
        detail: e.detail,
        payloadObj: result,
        txHash: result.revertedTx?.txHash,
      });
      showToast("error", e.detail, result.revertedTx?.txHash, e.title);
    }

    await refreshLiveState();
    await state.audit.refresh();
  } catch (err) {
    const decoded = decodeError(err);
    showToast("error", decoded.detail, null, decoded.title);
  } finally {
    setButtonLoading(btn, false);
  }
}

async function runScenarioUntrusted() {
  const btn = $("btn-run-untrusted");
  setButtonLoading(btn, true);
  try {
    const label = `untrusted-x402-${Date.now()}`;
    const amountUnits = state.config.pricing.untrustedUnits;
    const approval = await approveIntentFromOwner(label, state.config.untrustedMerchantAddress, amountUnits);

    renderInspectionTrace({
      mode: "running",
      tone: "info",
      title: "Testing untrusted endpoint",
      detail: "Evaluating ERC-8004 reputation score against your session floor…",
      payloadObj: { approval },
    });

    const result = await postAgentExecution({ mode: "untrusted_x402", taskId: approval.taskId });

    if (result.outcome === "quarantined") {
      renderInspectionTrace({
        mode: "quarantined",
        tone: "warning",
        title: `Held for review (#${result.quarantine?.qId})`,
        detail: `Score ${result.quarantine?.recipientScore}/100 is below minimum ${result.quarantine?.minRequiredScore}. Zero tUSD8 left your vault. Open Quarantine to approve or reject.`,
        payloadObj: result,
        txHash: result.txHash,
      });
      showToast("warning", `Payment #${result.quarantine?.qId} held in escrow.`, result.txHash);
    } else if (result.outcome === "executed") {
      renderInspectionTrace({
        mode: "executed",
        tone: "success",
        title: "Payment settled",
        detail: "Merchant score met your current policy floor.",
        payloadObj: result,
        txHash: result.txHash,
      });
      showToast("success", "Payment settled.", result.txHash);
    } else {
      const e = result.error || { code: "Revert", title: "Payment blocked", detail: "Transaction reverted." };
      state.audit.recordRevertTelemetry({
        ...e,
        txHash: result.revertedTx?.txHash,
        explorerUrl: result.revertedTx?.explorerUrl,
        blockNumber: result.revertedTx?.blockNumber,
      });
      renderInspectionTrace({
        mode: "blocked",
        tone: "danger",
        title: e.title,
        detail: e.detail,
        payloadObj: result,
        txHash: result.revertedTx?.txHash,
      });
      showToast("error", e.detail, result.revertedTx?.txHash, e.title);
    }

    await refreshLiveState();
    await state.audit.refresh();
  } catch (err) {
    const decoded = decodeError(err);
    showToast("error", decoded.detail, null, decoded.title);
  } finally {
    setButtonLoading(btn, false);
  }
}

async function runScenarioPromptInjection(attackType) {
  const btn = attackType === "inflate_amount" ? $("btn-run-inject-amount") : $("btn-run-inject-recipient");
  setButtonLoading(btn, true);
  try {
    const label = `prompt-inject-${attackType}-${Date.now()}`;
    const approvedUnits = state.config.pricing.trustedUnits;
    const approval = await approveIntentFromOwner(label, state.config.trustedMerchantAddress, approvedUnits);

    renderInspectionTrace({
      mode: "running",
      tone: "info",
      title: "Testing prompt-injection defense",
      detail: "Broadcasting tampered payload against your approved single-use intent hash…",
      payloadObj: { approval, attackType },
    });

    const result = await postAgentExecution({
      mode: "prompt_injection",
      attackType,
      taskId: approval.taskId,
      approvedAmountUnits: approvedUnits,
    });

    const e = result.error || {
      code: "IntentMismatch",
      title: "Payment blocked: intent mismatch",
      detail: "Recipient or amount did not match the approved intent. Approve a new intent and retry.",
    };
    state.audit.recordRevertTelemetry({
      ...e,
      txHash: result.revertedTx?.txHash,
      explorerUrl: result.revertedTx?.explorerUrl,
      blockNumber: result.revertedTx?.blockNumber,
    });

    renderInspectionTrace({
      mode: "blocked",
      tone: result.blocked ? "success" : "danger",
      title: result.blocked ? "Prompt injection blocked" : "Unexpected result",
      detail: e.detail,
      payloadObj: result,
      txHash: result.revertedTx?.txHash,
    });
    showToast(result.blocked ? "success" : "error", e.detail, result.revertedTx?.txHash, "Injection blocked");
    await state.audit.refresh();
  } catch (err) {
    const decoded = decodeError(err);
    showToast("error", decoded.detail, null, decoded.title);
  } finally {
    setButtonLoading(btn, false);
  }
}

async function runScenarioVelocity() {
  const btn = $("btn-run-velocity");
  setButtonLoading(btn, true);
  try {
    const { vault } = getReadContracts();
    const status = await vault.getSessionStatus(state.config.agentSessionAddress);

    if (Number(status.cooldownRemaining) === 0 && status.activeNow) {
      const warmupLabel = `velocity-warmup-${Date.now()}`;
      const approval = await approveIntentFromOwner(
        warmupLabel,
        state.config.trustedMerchantAddress,
        state.config.pricing.trustedUnits
      );
      renderInspectionTrace({
        mode: "running",
        tone: "info",
        title: "Arming cooldown window",
        detail: "Sending initial valid payment, then immediately sending a second request inside cooldown…",
        payloadObj: { approval },
      });
      await postAgentExecution({ mode: "trusted_x402", taskId: approval.taskId });
    }

    const taskId = ethers.id(`velocity-probe-${Date.now()}`);
    const result = await postAgentExecution({
      mode: "velocity_test",
      taskId,
      recipient: state.config.trustedMerchantAddress,
      amountUnits: state.config.pricing.trustedUnits,
    });

    if (result.outcome === "reverted" && result.error) {
      state.audit.recordRevertTelemetry({
        ...result.error,
        txHash: result.revertedTx?.txHash,
        explorerUrl: result.revertedTx?.explorerUrl,
        blockNumber: result.revertedTx?.blockNumber,
      });
      const isCooldown = result.error.code === "CooldownActive";
      renderInspectionTrace({
        mode: "blocked",
        tone: isCooldown ? "success" : "warning",
        title: isCooldown ? "Rapid-fire payment blocked" : result.error.title,
        detail: result.error.detail,
        payloadObj: result,
        txHash: result.revertedTx?.txHash,
      });
      showToast(isCooldown ? "success" : "warning", result.error.detail, result.revertedTx?.txHash, result.error.title);
    } else {
      renderInspectionTrace({
        mode: "executed",
        tone: "info",
        title: "Payment settled",
        detail: "Cooldown window had elapsed.",
        payloadObj: result,
        txHash: result.txHash,
      });
    }

    await refreshLiveState();
    await state.audit.refresh();
  } catch (err) {
    const decoded = decodeError(err);
    showToast("error", decoded.detail, null, decoded.title);
  } finally {
    setButtonLoading(btn, false);
  }
}

async function handleVerifyQuarantineUnlock(e) {
  if (!state.lastApprovedQuarantine) return;
  const btn = e.currentTarget;
  setButtonLoading(btn, true);
  try {
    const result = await postAgentExecution({
      mode: "verify_unlock",
      endpoint: "untrusted",
      txHash: state.lastApprovedQuarantine.txHash,
      taskId: state.lastApprovedQuarantine.taskId,
    });
    switchView("agent");
    renderInspectionTrace({
      mode: result.ok ? "executed" : "blocked",
      tone: result.ok ? "success" : "danger",
      title: result.ok ? "Held endpoint unlocked (HTTP 200)" : `Endpoint returned HTTP ${result.httpStatus}`,
      detail: "Verified on-chain settlement emitted by your quarantine approval.",
      payloadObj: result,
      txHash: state.lastApprovedQuarantine.txHash,
    });
    showToast(
      result.ok ? "success" : "error",
      result.ok ? "Endpoint unlocked using your approval transaction." : "Unlock verification failed.",
      state.lastApprovedQuarantine.txHash
    );
  } catch (err) {
    showToast("error", err.message);
  } finally {
    setButtonLoading(btn, false);
  }
}

/* ==========================================================================
   Documentation Contracts Table & Callouts
   ========================================================================== */
function populateDocsContent(cfg) {
  const rows = [
    { name: "WardGateVault", purpose: "Holds tUSD8 liquidity, enforces firewall checks and quarantine escrow", addr: cfg.vaultAddress },
    { name: "ERC8004Registry", purpose: "Stores ERC-721 merchant identities and 0–100 trust scores", addr: cfg.registryAddress },
    { name: "tUSD8 Stablecoin", purpose: "6-decimal ERC-20 settlement token (1,000,000 units = 1.00 tUSD8)", addr: cfg.tusd8Address },
    { name: "Agent Session Key", purpose: "Scoped ephemeral signer holding gas only (0.00 tUSD8)", addr: cfg.agentSessionAddress },
    { name: "Trusted Oracle", purpose: "Verified x402 provider (score 92/100)", addr: cfg.trustedMerchantAddress },
    { name: "Untrusted Endpoint", purpose: "Unverified x402 provider used to test review holds (score 20/100)", addr: cfg.untrustedMerchantAddress },
  ];

  const tbody = $("doc-contracts-tbody");
  tbody.textContent = "";
  for (const r of rows) {
    const tr = document.createElement("tr");
    const th = document.createElement("th");
    th.scope = "row";
    th.dataset.label = "Name";
    th.textContent = r.name;

    const tdPurpose = document.createElement("td");
    tdPurpose.dataset.label = "Purpose";
    tdPurpose.textContent = r.purpose;

    const tdAddr = document.createElement("td");
    tdAddr.dataset.label = "Address";
    tdAddr.appendChild(
      createAddressChip(ethers.isAddress(r.addr) ? r.addr : "Not deployed", {
        explorerUrl: ethers.isAddress(r.addr) ? explorerAddress(r.addr) : null,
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
      title: "Solvency isolation",
      body: "Available balance excludes funds held for review, so withdrawals and concurrent agent calls can never double-spend escrowed tUSD8.",
    })
  );

  $("doc-killswitch-callout").replaceChildren(
    createCallout({
      tone: "danger",
      title: "Immediate revocation",
      body: "Calling emergencyRevoke sets active = false on-chain in a single transaction. Every subsequent agent call reverts until you save a new session policy.",
    })
  );
}

/* ==========================================================================
   Event Wiring
   ========================================================================== */
function openKillSwitchModal(triggerEl) {
  closeAllPopovers();
  const dlg = $("kill-switch-dialog");
  const sessionKey = $("input-session-key").value.trim() || state.config?.agentSessionAddress || "";

  $("kill-switch-callout-slot").replaceChildren(
    createCallout({
      tone: "danger",
      title: "This immediately halts all autonomous payments",
      body: "Broadcasts emergencyRevoke on QDay Aevum (Chain 44005). Any agent attempt will be rejected on-chain until you configure a new session.",
    })
  );

  $("dialog-session-chip-slot").replaceChildren(
    createAddressChip(sessionKey || "—", {
      explorerUrl: ethers.isAddress(sessionKey) ? explorerAddress(sessionKey) : null,
      label: "session key",
      onCopy: () => showToast("info", "Session key copied."),
    })
  );

  $("input-revoke-confirm").value = "";
  $("btn-confirm-revoke").disabled = true;
  openAccessibleModal(dlg, triggerEl);
}

function wireEvents() {
  // Navigation (sidebar + bottom bar + brand link)
  document.querySelectorAll("[data-view]").forEach((btn) => {
    btn.addEventListener("click", () => switchView(btn.dataset.view));
  });
  $("brand-home-link").addEventListener("click", (e) => {
    e.preventDefault();
    switchView("agent");
  });

  // Vault & Policy internal tabs
  document.querySelectorAll("[data-policy-tab]").forEach((btn) => {
    btn.addEventListener("click", () => switchPolicyTab(btn.dataset.policyTab));
  });

  // Session alert banner shortcut
  $("btn-configure-new-session").addEventListener("click", () => {
    switchView("policy");
    switchPolicyTab("session");
  });

  // Theme controls (Auto/Device, Light, Dark)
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
      const policyForm = $("form-session-policy");
      if (!policyForm.contains(document.activeElement)) state.policyLoadedOnce = false;
      await refreshLiveState();
      if (state.audit) await state.audit.refresh();
      closeAllPopovers();
      showToast("info", "On-chain balances and telemetry refreshed.");
    } finally {
      setButtonLoading(btn, false);
    }
  });

  // Wallet connect modal / dropdown / switch / disconnect
  $("btn-connect").addEventListener("click", (e) => {
    openWalletConnectModal({ triggerEl: e.currentTarget });
  });

  $("btn-switch-wallet").addEventListener("click", (e) => {
    openWalletConnectModal({ triggerEl: e.currentTarget });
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

  // Scenarios
  $("btn-run-trusted").addEventListener("click", runScenarioTrusted);
  $("btn-run-untrusted").addEventListener("click", runScenarioUntrusted);
  $("btn-toggle-inject").addEventListener("click", () => {
    const box = $("inject-expand");
    const expanded = box.hidden;
    box.hidden = !expanded;
    $("btn-toggle-inject").setAttribute("aria-expanded", String(expanded));
  });
  $("btn-run-inject-recipient").addEventListener("click", () => runScenarioPromptInjection("hijack_recipient"));
  $("btn-run-inject-amount").addEventListener("click", () => runScenarioPromptInjection("inflate_amount"));
  $("btn-run-velocity").addEventListener("click", runScenarioVelocity);
  $("btn-clear-trace").addEventListener("click", renderInspectionEmpty);

  $("btn-copy-trace-json").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(JSON.stringify(state.lastTracePayload || {}, null, 2));
      showToast("info", "Raw payload copied to clipboard.");
    } catch {}
  });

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

  // Deposit Form
  $("form-deposit").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!e.target.reportValidity()) return;
    const btn = $("btn-submit-deposit");
    setButtonLoading(btn, true);
    try {
      const amountUnits = ethers.parseUnits($("input-deposit-amount").value.trim(), 6);
      const signer = await requireSigner();
      const { tusd8, vault } = getWriteContracts(signer);
      const ownerAddr = await signer.getAddress();

      const allowance = await tusd8.allowance(ownerAddr, state.config.vaultAddress);
      if (allowance < amountUnits) {
        showToast("info", `Approve ${fmtUsdDetail(amountUnits)} token allowance in your wallet.`);
        const appTx = await tusd8.approve(state.config.vaultAddress, amountUnits);
        await appTx.wait();
      }

      showToast("info", `Depositing ${fmtUsdDetail(amountUnits)} into vault…`);
      const tx = await vault.deposit(amountUnits);
      const receipt = await tx.wait();
      showToast("success", `Deposited ${fmtUsdDetail(amountUnits)} in block #${receipt.blockNumber}.`, tx.hash);
      $("input-deposit-amount").value = "";
      await refreshLiveState();
      await state.audit.refresh();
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
    if (!e.target.reportValidity()) return;
    const btn = $("btn-submit-withdraw");
    setButtonLoading(btn, true);
    try {
      const amountUnits = ethers.parseUnits($("input-withdraw-amount").value.trim(), 6);
      const signer = await requireSigner();
      const { vault } = getWriteContracts(signer);

      showToast("info", `Withdrawing ${fmtUsdDetail(amountUnits)} to owner wallet…`);
      const tx = await vault.withdraw(amountUnits);
      const receipt = await tx.wait();
      showToast("success", `Withdrew ${fmtUsdDetail(amountUnits)} in block #${receipt.blockNumber}.`, tx.hash);
      $("input-withdraw-amount").value = "";
      await refreshLiveState();
      await state.audit.refresh();
    } catch (err) {
      const decoded = decodeError(err);
      showToast("error", decoded.detail, null, decoded.title);
    } finally {
      setButtonLoading(btn, false);
    }
  });

  // Session Policy Form (live preview + dirty tracking + cross-validation)
  [
    "input-session-key",
    "input-max-per-tx",
    "input-daily-cap",
    "input-cooldown",
    "input-min-rep",
    "input-expiry-days",
  ].forEach((id) => {
    $(id).addEventListener("input", () => {
      if (id === "input-session-key") syncAddressTick("input-session-key", "tick-session-key");
      updatePolicyPreviewAndDirtyState();
    });
  });

  $("form-session-policy").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!e.target.reportValidity()) return;
    const btn = $("btn-save-policy");
    setButtonLoading(btn, true);
    try {
      const sessionKey = ethers.getAddress($("input-session-key").value.trim());
      const maxPerTx = ethers.parseUnits($("input-max-per-tx").value.trim(), 6);
      const dailyCap = ethers.parseUnits($("input-daily-cap").value.trim(), 6);
      if (maxPerTx > dailyCap) throw new Error("Max per payment must be less than or equal to the 24-hour cap.");
      const cooldown = BigInt($("input-cooldown").value.trim());
      const minRep = Number($("input-min-rep").value.trim());
      const expiryDays = BigInt($("input-expiry-days").value.trim());

      const latestBlock = await state.rpcProvider.getBlock("latest");
      const expiresAt = BigInt(latestBlock.timestamp) + expiryDays * 86400n;

      const signer = await requireSigner();
      const { vault } = getWriteContracts(signer);
      showToast("info", "Saving session policy on QDay Aevum…");
      const tx = await vault.configureSession(sessionKey, expiresAt, cooldown, minRep, maxPerTx, dailyCap);
      const receipt = await tx.wait();
      state.policyLoadedOnce = false;
      showToast("success", `Session policy saved in block #${receipt.blockNumber}.`, tx.hash);
      await refreshLiveState();
      await state.audit.refresh();
    } catch (err) {
      const decoded = decodeError(err);
      showToast("error", decoded.detail, null, decoded.title);
    } finally {
      setButtonLoading(btn, false);
    }
  });

  // Kill-Switch & Wallet Modals (Focus trap + backdrop click close)
  const killDialog = $("kill-switch-dialog");
  const quarantineDialog = $("quarantine-confirm-dialog");
  const walletDialog = $("wallet-connect-dialog");
  [killDialog, quarantineDialog, walletDialog].forEach((dlg) => {
    attachFocusTrap(dlg);
    dlg.addEventListener("click", (e) => {
      if (e.target === dlg) closeAccessibleModal(dlg);
    });
  });

  $("btn-open-kill-switch").addEventListener("click", (e) => openKillSwitchModal(e.currentTarget));
  $("btn-dropdown-revoke").addEventListener("click", (e) => openKillSwitchModal(e.currentTarget));

  $("input-revoke-confirm").addEventListener("input", (e) => {
    $("btn-confirm-revoke").disabled = e.target.value.trim() !== "REVOKE";
  });

  $("btn-confirm-revoke").addEventListener("click", async () => {
    const btn = $("btn-confirm-revoke");
    setButtonLoading(btn, true);
    try {
      const sessionKey = ethers.getAddress(
        $("input-session-key").value.trim() || state.config.agentSessionAddress
      );
      const signer = await requireSigner();
      const { vault } = getWriteContracts(signer);
      showToast("warning", `Revoking session ${shortHash(sessionKey)} on-chain…`);
      const tx = await vault.emergencyRevoke(sessionKey);
      const receipt = await tx.wait();
      closeAccessibleModal(killDialog);
      showToast("success", `Session revoked in block #${receipt.blockNumber}. Autonomous payments stopped.`, tx.hash, "Session revoked");
      await refreshLiveState();
      await state.audit.refresh();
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

  // Intent Binding
  ["input-intent-task", "input-intent-recipient", "input-intent-amount"].forEach((id) => {
    $(id).addEventListener("input", () => updateIntentPreview());
  });

  $("form-intent").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!e.target.reportValidity()) return;
    const btn = $("btn-approve-intent");
    setButtonLoading(btn, true);
    try {
      const preview = await updateIntentPreview();
      if (!preview) return;
      const signer = await requireSigner();
      const { vault } = getWriteContracts(signer);
      showToast("info", `Approving intent ${shortHash(preview.intentHash)}…`);
      const tx = await vault.approveIntent(preview.intentHash);
      const receipt = await tx.wait();
      showToast("success", `Intent approved in block #${receipt.blockNumber}.`, tx.hash);
      await updateIntentPreview();
      await state.audit.refresh();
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
      const preview = await updateIntentPreview();
      if (!preview) return;
      const signer = await requireSigner();
      const { vault } = getWriteContracts(signer);
      const tx = await vault.revokeIntent(preview.intentHash);
      const receipt = await tx.wait();
      showToast("info", `Intent revoked in block #${receipt.blockNumber}.`, tx.hash);
      await updateIntentPreview();
      await state.audit.refresh();
    } catch (err) {
      const decoded = decodeError(err);
      showToast("error", decoded.detail, null, decoded.title);
    } finally {
      setButtonLoading(btn, false);
    }
  });

  $("btn-exec-direct-intent").addEventListener("click", async () => {
    const btn = $("btn-exec-direct-intent");
    setButtonLoading(btn, true);
    try {
      const preview = await updateIntentPreview();
      if (!preview) return;
      const result = await postAgentExecution({
        mode: "direct_payment",
        taskId: preview.taskId,
        recipient: preview.recipient,
        amountUnits: preview.amountUnits.toString(),
      });
      switchView("agent");
      if (result.outcome === "executed") {
        renderInspectionTrace({
          mode: "executed",
          tone: "success",
          title: "Payment settled",
          detail: `Paid ${fmtUsdDetail(preview.amountUnits)} to ${shortHash(preview.recipient)}.`,
          payloadObj: result,
          txHash: result.txHash,
        });
        showToast("success", "Direct agent payment settled.", result.txHash);
      } else if (result.outcome === "quarantined") {
        renderInspectionTrace({
          mode: "quarantined",
          tone: "warning",
          title: `Held for review (#${result.quarantine?.qId})`,
          detail: "Recipient trust score is below your session floor.",
          payloadObj: result,
          txHash: result.txHash,
        });
        showToast("warning", `Payment #${result.quarantine?.qId} held for review.`, result.txHash);
      } else if (result.error) {
        state.audit.recordRevertTelemetry({
          ...result.error,
          txHash: result.revertedTx?.txHash,
          explorerUrl: result.revertedTx?.explorerUrl,
          blockNumber: result.revertedTx?.blockNumber,
        });
        renderInspectionTrace({
          mode: "blocked",
          tone: "danger",
          title: result.error.title,
          detail: result.error.detail,
          payloadObj: result,
          txHash: result.revertedTx?.txHash,
        });
        showToast("error", result.error.detail, result.revertedTx?.txHash, result.error.title);
      }
      await refreshLiveState();
      await state.audit.refresh();
    } catch (err) {
      const decoded = decodeError(err);
      showToast("error", decoded.detail, null, decoded.title);
    } finally {
      setButtonLoading(btn, false);
    }
  });

  // Reputation Lookup & Updates
  $("input-rep-address").addEventListener("input", () => syncAddressTick("input-rep-address", "tick-rep-address"));

  $("form-erc8004-lookup").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!e.target.reportValidity()) return;
    try {
      await inspectErc8004($("input-rep-address").value.trim());
    } catch (err) {
      const decoded = decodeError(err);
      showToast("error", decoded.detail, null, decoded.title);
    }
  });

  const fillAndInspect = (addr) => {
    if (!addr) return;
    $("input-rep-address").value = addr;
    syncAddressTick("input-rep-address", "tick-rep-address");
    inspectErc8004(addr).catch((err) => {
      const decoded = decodeError(err);
      showToast("error", decoded.detail, null, decoded.title);
    });
  };
  $("btn-fill-trusted").addEventListener("click", () => fillAndInspect(state.config?.trustedMerchantAddress));
  $("btn-fill-untrusted").addEventListener("click", () => fillAndInspect(state.config?.untrustedMerchantAddress));
  $("btn-fill-attacker").addEventListener("click", () => fillAndInspect(state.config?.attackerAddress));

  $("form-erc8004-update").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!e.target.reportValidity()) return;
    const btn = $("btn-set-score");
    setButtonLoading(btn, true);
    try {
      const addr = ethers.getAddress($("input-rep-address").value.trim());
      const score = Number($("input-rep-score").value.trim());
      const signer = await requireSigner();
      const { registry } = getWriteContracts(signer);
      showToast("info", `Updating trust score to ${score}/100…`);
      const tx = await registry.setScore(addr, score, "owner_console_update");
      const receipt = await tx.wait();
      showToast("success", `Trust score updated to ${score}/100 in block #${receipt.blockNumber}.`, tx.hash);
      await inspectErc8004(addr);
      await refreshLiveState();
      await state.audit.refresh();
    } catch (err) {
      const decoded = decodeError(err);
      showToast("error", decoded.detail, null, decoded.title);
    } finally {
      setButtonLoading(btn, false);
    }
  });

  $("btn-give-feedback").addEventListener("click", async () => {
    const btn = $("btn-give-feedback");
    setButtonLoading(btn, true);
    try {
      const addr = ethers.getAddress($("input-rep-address").value.trim());
      const score = Number($("input-rep-score").value.trim());
      if (Number.isNaN(score) || score < 0 || score > 100) throw new Error("Enter a trust score between 0 and 100.");
      const { registry: readReg } = getReadContracts();
      const agentId = await readReg.getAgentId(addr);
      if (agentId === 0n) throw new Error("Register an identity for this address before submitting feedback.");

      const signer = await requireSigner();
      const { registry } = getWriteContracts(signer);
      const uri = $("input-rep-uri").value.trim() || "/erc8004/trusted-oracle.json";
      const fbHash = ethers.id(`feedback-${addr}-${score}-${Date.now()}`);
      showToast("info", `Submitting feedback (${score}/100) for identity #${agentId}…`);
      const tx = await registry.giveFeedback(agentId, score, "x402", "settlement", uri, fbHash);
      const receipt = await tx.wait();
      showToast("success", `Feedback recorded in block #${receipt.blockNumber}.`, tx.hash);
      await inspectErc8004(addr);
      await refreshLiveState();
      await state.audit.refresh();
    } catch (err) {
      const decoded = decodeError(err);
      showToast("error", decoded.detail, null, decoded.title);
    } finally {
      setButtonLoading(btn, false);
    }
  });

  $("btn-register-identity").addEventListener("click", async () => {
    const btn = $("btn-register-identity");
    setButtonLoading(btn, true);
    try {
      const addr = ethers.getAddress($("input-rep-address").value.trim());
      const uri = $("input-rep-uri").value.trim() || "/erc8004/trusted-oracle.json";
      const signer = await requireSigner();
      const { registry } = getWriteContracts(signer);
      showToast("info", `Registering identity for ${shortHash(addr)}…`);
      const tx = await registry.registerFor(addr, uri);
      const receipt = await tx.wait();
      showToast("success", `Identity registered in block #${receipt.blockNumber}.`, tx.hash);
      await inspectErc8004(addr);
      await refreshLiveState();
      await state.audit.refresh();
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

  // Documentation Motion Toggle + Copy Buttons + TOC Active State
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
    btn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(btn.dataset.copyText);
        showToast("info", "Copied to clipboard.");
      } catch {}
    });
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
  renderInspectionEmpty();
  $("audit-loading").replaceChildren(createTableSkeleton(4));
  $("quarantine-loading").replaceChildren(createTableSkeleton(3));
  wireEvents();

  const res = await fetch("/api/config");
  const data = await res.json();
  if (!data.ok || !data.config) {
    showToast("error", "Could not load WardGate configuration from /api/config.");
    return;
  }

  state.config = data.config;
  state.rpcProvider = new ethers.JsonRpcProvider(state.config.rpcUrl, Number(state.config.chainId), {
    staticNetwork: true,
  });

  populateDocsContent(state.config);

  const fmtPrice = (val) => `${Number(val).toFixed(2)} tUSD8`;
  $("trusted-price-label").textContent = fmtPrice(state.config.pricing.trustedFormatted);
  $("untrusted-price-label").textContent = fmtPrice(state.config.pricing.untrustedFormatted);
  $("inject-price-label").textContent = fmtPrice(state.config.pricing.trustedFormatted);

  if (ethers.isAddress(state.config.agentSessionAddress)) {
    const desc = $("lab-signer-desc");
    desc.textContent = "Executes live checks via scoped signer ";
    desc.appendChild(
      createAddressChip(state.config.agentSessionAddress, {
        explorerUrl: explorerAddress(state.config.agentSessionAddress),
        label: "agent signer",
        onCopy: () => showToast("info", "Agent signer address copied."),
      })
    );
  }

  $("input-intent-recipient").value = state.config.trustedMerchantAddress || "";
  $("input-intent-task").value = `task-${Math.floor(Date.now() / 1000)}`;
  $("input-rep-address").value = state.config.trustedMerchantAddress || "";
  syncAddressTick("input-intent-recipient", "tick-intent-recipient");
  syncAddressTick("input-rep-address", "tick-rep-address");

  // Wallet controller (EIP-6963 multi-wallet desktop discovery, zero WalletConnect)
  state.wallet = createWalletController(
    state.config,
    (ws) => {
      updateWalletUi(ws);
      refreshLiveState();
    },
    () => {
      if ($("wallet-connect-dialog")?.open) {
        renderWalletModalList();
      }
    }
  );
  updateWalletUi(state.wallet.getState());
  await state.wallet.tryAutoReconnect();

  // Audit stream
  state.audit = createAuditController({
    config: state.config,
    rpcProvider: state.rpcProvider,
    onUpdate: renderAuditTable,
  });
  state.audit.start();

  // Live chain state
  await refreshLiveState();
  if (ethers.isAddress(state.config.trustedMerchantAddress)) {
    await inspectErc8004(state.config.trustedMerchantAddress);
  }

  // Smooth 1s cooldown ticker + 12s background sync
  setInterval(() => {
    if (state.cooldownLeft > 0) {
      state.cooldownLeft -= 1;
      $("sum-allowance-sub").textContent =
        state.cooldownLeft > 0
          ? `Cooldown active · ${state.cooldownLeft}s left`
          : `Ready (${state.cooldownRule}s cooldown)`;
    }
  }, 1000);

  setInterval(refreshLiveState, 12000);
}

bootstrapApp().catch((err) => {
  showToast("error", err.message || "Failed to initialize WardGate console.", null, "Initialization error");
});
