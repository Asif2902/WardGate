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
import { createWalletController } from "./js/wallet.js";

const $ = (id) => document.getElementById(id);
const SIWE_STORAGE_KEY = "wardgate_siwe_session_v2";

const HOLD_REASON_LABELS = {
  0: "Low Trust Score",
  1: "Manual Approval Mode",
  2: "Above Auto-Approve Ceiling",
  LOW_TRUST_SCORE: "Low Trust Score",
  MANUAL_MODE: "Manual Approval Mode",
  ABOVE_AUTO_CEILING: "Above Auto-Approve Ceiling",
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
  siweAuthenticated: false,
  siweAddress: null,
  siweToken: null,
  pairedAgents: [],
  offchainPayments: [],
  offchainByQId: new Map(),
  activeAuditFilter: "all",
  lastApprovedQuarantine: null,
  inspectedRepState: {
    address: null,
    allowlisted: false,
    denylisted: false,
  },
  cooldownLeft: 0,
  cooldownRule: 10,
};

function shortAddr(addr) {
  if (!addr || addr.length < 12) return String(addr || "—");
  return `${addr.slice(0, 6)}...${addr.slice(-4)}`;
}

function fmtUsd(units) {
  return `${Number(ethers.formatUnits(BigInt(units), 6)).toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 6,
  })} tUSD8`;
}

function fmtShortUsd(units) {
  return Number(ethers.formatUnits(BigInt(units), 6)).toLocaleString(undefined, {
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
    showBanner("success", `${label} copied to clipboard.`);
  } catch {
    showBanner("warning", `Could not access clipboard automatically for ${label}.`);
  }
}

// ============================================================================
// Persistent 5s Top-Layer Toast Manager (per modern-web-guidance)
// ============================================================================

const TOAST_DURATION_MS = 5000;
const MAX_VISIBLE_TOASTS = 4;
const activeToasts = [];
const queuedModalToasts = [];
let toastSeq = 0;
let supportsDisplayTransition;

function canTransitionDisplay() {
  if (supportsDisplayTransition !== undefined) return supportsDisplayTransition;
  if (!window.CSS?.supports?.("transition-behavior", "allow-discrete") || !document.body) {
    return false;
  }
  const probe = document.createElement("div");
  probe.style.cssText = "transition: display 1s allow-discrete !important; display: block;";
  document.body.appendChild(probe);
  getComputedStyle(probe).display;
  probe.style.display = "none";
  supportsDisplayTransition = getComputedStyle(probe).display === "block";
  probe.remove();
  return supportsDisplayTransition;
}

function createToastIconSvg(tone) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("width", "13");
  svg.setAttribute("height", "13");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2.4");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");

  const path = document.createElementNS(ns, "path");
  if (tone === "success") {
    path.setAttribute("d", "M20 6 9 17l-5-5");
  } else if (tone === "warning") {
    path.setAttribute(
      "d",
      "M12 9v4m0 4h.01M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"
    );
  } else if (tone === "danger") {
    path.setAttribute("d", "M12 8v4m0 4h.01M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20z");
  } else {
    path.setAttribute("d", "M12 16v-4m0-4h.01M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20z");
  }
  svg.appendChild(path);
  return svg;
}

function createExternalArrowSvg() {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("width", "11");
  svg.setAttribute("height", "11");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2.2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");

  const p1 = document.createElementNS(ns, "path");
  p1.setAttribute("d", "M7 17 17 7");
  const p2 = document.createElementNS(ns, "path");
  p2.setAttribute("d", "M7 7h10v10");
  svg.append(p1, p2);
  return svg;
}

function layoutToasts() {
  const topbar = document.querySelector(".topbar");
  const viewportHeight = window.innerHeight || 800;
  let baseTop = 14;
  if (topbar && viewportHeight > 320) {
    const rect = topbar.getBoundingClientRect();
    if (rect.bottom > 0 && rect.bottom < viewportHeight * 0.45) {
      baseTop = Math.round(rect.bottom + 12);
    }
  }

  let offset = baseTop;
  for (const item of activeToasts) {
    if (!item.el.isConnected) continue;
    item.el.style.setProperty("--toast-top", `${offset}px`);
    offset += (item.el.offsetHeight || 76) + 10;
  }
}

window.addEventListener("resize", () => requestAnimationFrame(layoutToasts), { passive: true });

function announceToastToScreenReader(badgeLabel, message, hasAction) {
  const spoken = hasAction
    ? `${badgeLabel}: ${message} Actions available.`
    : `${badgeLabel}: ${message}`;
  if (typeof document.body?.ariaNotify === "function") {
    document.body.ariaNotify(spoken);
    return;
  }
  const srContext = $("toast-sr-context");
  const liveFallback = $("toast-live-fallback");
  if (srContext) srContext.hidden = false;
  if (liveFallback) {
    liveFallback.textContent = "";
    setTimeout(() => {
      liveFallback.textContent = spoken;
    }, 30);
  }
}

async function dismissToast(record, { manual = false, alreadyHidden = false } = {}) {
  if (!record || record.closing) return;
  record.closing = true;
  clearTimeout(record.timerId);

  const hadFocus = record.el.contains(document.activeElement);
  const idx = activeToasts.indexOf(record);
  if (idx !== -1) activeToasts.splice(idx, 1);
  layoutToasts();

  if (manual && hadFocus) {
    const nextToast = activeToasts[Math.min(idx, activeToasts.length - 1)];
    const nextClose = nextToast?.el?.querySelector(".toast-close");
    if (nextClose) {
      nextClose.focus({ preventScroll: true });
    } else if (record.triggerEl?.isConnected && typeof record.triggerEl.focus === "function") {
      record.triggerEl.focus({ preventScroll: true });
    }
  }

  const hasNativePopover = Object.hasOwn(HTMLElement.prototype, "popover");
  if (hasNativePopover && canTransitionDisplay()) {
    if (!alreadyHidden && record.el.matches(":popover-open")) {
      try {
        record.el.hidePopover();
      } catch {
        // Ignore if already closed
      }
    }
  } else {
    record.el.setAttribute("data-closing", "");
  }

  const animations = record.el.getAnimations?.() || [];
  if (animations.length > 0) {
    await Promise.race([
      Promise.allSettled(animations.map((a) => a.finished)),
      new Promise((resolve) => setTimeout(resolve, 450)),
    ]);
  }

  if (hasNativePopover && !alreadyHidden) {
    try {
      if (record.el.matches(":popover-open")) record.el.hidePopover();
    } catch {
      // Ignore if already hidden
    }
  }
  record.el.remove();
}

function showBanner(kind, message, txHash = null) {
  const region = $("toast-region");
  if (!region) return;

  const openModal = document.querySelector("dialog:modal");
  if (openModal) {
    queuedModalToasts.splice(0, queuedModalToasts.length, { kind, message, txHash });
    if (!openModal.dataset.toastFlushBound) {
      openModal.dataset.toastFlushBound = "1";
      openModal.addEventListener(
        "close",
        () => {
          delete openModal.dataset.toastFlushBound;
          const pending = queuedModalToasts.splice(0);
          for (const item of pending) {
            showBanner(item.kind, item.message, item.txHash);
          }
        },
        { once: true }
      );
    }
    return;
  }

  while (activeToasts.length >= MAX_VISIBLE_TOASTS) {
    dismissToast(activeToasts[0]);
  }

  const tone = kind === "error" ? "danger" : kind === "success" || kind === "warning" ? kind : "info";
  const badgeLabel =
    kind === "success" ? "Confirmed" : kind === "warning" ? "Warning" : kind === "error" ? "Blocked / Error" : "Live";

  const toastId = `wardgate-toast-${++toastSeq}`;
  const toastEl = document.createElement("div");
  toastEl.id = toastId;
  toastEl.className = `toast-card is-${tone}`;
  toastEl.setAttribute("popover", "manual");

  const head = document.createElement("div");
  head.className = "toast-head";

  const badgeWrap = document.createElement("div");
  badgeWrap.className = "toast-badge-wrap";

  const iconSpan = document.createElement("span");
  iconSpan.className = "toast-icon";
  iconSpan.appendChild(createToastIconSvg(tone));

  const badge = document.createElement("span");
  badge.className = `pill pill-${tone}`;
  badge.textContent = badgeLabel;
  badgeWrap.append(iconSpan, badge);

  const controls = document.createElement("div");
  controls.className = "toast-controls";

  const hasExplorerAction = Boolean(txHash && state.config?.explorerUrl);
  if (hasExplorerAction) {
    const link = document.createElement("a");
    link.href = explorerTx(txHash);
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.className = "mono-link toast-action-link";
    const span = document.createElement("span");
    span.textContent = "Explorer";
    link.append(span, createExternalArrowSvg());
    controls.appendChild(link);
  }

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "btn-icon toast-close";
  closeBtn.setAttribute("popovertarget", toastId);
  closeBtn.setAttribute("popovertargetaction", "hide");
  closeBtn.setAttribute("aria-label", "Dismiss notification");
  closeBtn.textContent = "×";
  controls.appendChild(closeBtn);

  head.append(badgeWrap, controls);

  const msgEl = document.createElement("p");
  msgEl.className = "toast-message";
  msgEl.textContent = message;

  const progress = document.createElement("div");
  progress.className = "toast-progress";
  progress.setAttribute("aria-hidden", "true");
  const progressBar = document.createElement("div");
  progressBar.className = "toast-progress-bar";
  progress.appendChild(progressBar);

  toastEl.append(head, msgEl, progress);
  region.appendChild(toastEl);

  const record = {
    el: toastEl,
    triggerEl: document.activeElement instanceof HTMLElement ? document.activeElement : null,
    remainingMs: TOAST_DURATION_MS,
    startedAt: performance.now(),
    timerId: null,
    paused: false,
    closing: false,
  };

  activeToasts.push(record);
  layoutToasts();

  const hasNativePopover = Object.hasOwn(HTMLElement.prototype, "popover");
  if (hasNativePopover && typeof toastEl.showPopover === "function") {
    toastEl.showPopover();
  } else {
    toastEl.classList.add("is-fallback-open");
  }

  requestAnimationFrame(layoutToasts);
  announceToastToScreenReader(badgeLabel, message, hasExplorerAction);

  const scheduleAutoDismiss = () => {
    clearTimeout(record.timerId);
    record.startedAt = performance.now();
    record.timerId = setTimeout(() => {
      if (toastEl.contains(document.activeElement) || toastEl.matches(":hover")) {
        pauseTimer();
        return;
      }
      dismissToast(record, { manual: false });
    }, Math.max(300, record.remainingMs));
  };

  const pauseTimer = () => {
    if (record.paused || record.closing) return;
    record.paused = true;
    const elapsed = performance.now() - record.startedAt;
    record.remainingMs = Math.max(400, record.remainingMs - elapsed);
    clearTimeout(record.timerId);
    toastEl.setAttribute("data-paused", "true");
  };

  const resumeTimer = () => {
    if (!record.paused || record.closing) return;
    if (toastEl.contains(document.activeElement) || toastEl.matches(":hover")) return;
    record.paused = false;
    toastEl.removeAttribute("data-paused");
    scheduleAutoDismiss();
  };

  toastEl.addEventListener("pointerenter", pauseTimer);
  toastEl.addEventListener("pointerleave", resumeTimer);
  toastEl.addEventListener("focusin", pauseTimer);
  toastEl.addEventListener("focusout", (e) => {
    if (!toastEl.contains(e.relatedTarget)) {
      setTimeout(resumeTimer, 0);
    }
  });

  closeBtn.addEventListener("click", (e) => {
    if (!hasNativePopover || !canTransitionDisplay()) {
      e.preventDefault();
      dismissToast(record, { manual: true });
    }
  });

  toastEl.addEventListener("toggle", (e) => {
    if (e.newState === "closed" && !record.closing) {
      dismissToast(record, { manual: true, alreadyHidden: true });
    }
  });

  scheduleAutoDismiss();
}

// ============================================================================
// Form Accessibility & :user-invalid ARIA Sync
// ============================================================================

function initFormValidationSync() {
  const announcer = $("a11y-announcer");
  const flagged = new WeakSet();
  const announced = new WeakSet();
  let timer;
  let lastField;

  const linkError = (el, shown) => {
    const errorId = el.dataset.error;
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
    const supportsNative = CSS.supports("selector(:user-invalid)");
    const invalid = supportsNative
      ? el.matches(":user-invalid")
      : el.classList.contains("user-invalid-fallback");

    if (invalid) {
      el.setAttribute("aria-invalid", "true");
      linkError(el, true);
      flagged.add(el);
      if (shouldAnnounce && !announced.has(el)) {
        announced.add(el);
        const errNode = document.getElementById(el.dataset.error);
        if (errNode) {
          clearTimeout(timer);
          announcer.textContent = "";
          lastField = el;
          timer = setTimeout(() => {
            announcer.textContent = errNode.textContent.trim();
          }, 400);
        }
      }
    } else if (flagged.has(el) || el.getAttribute("aria-invalid") !== "true") {
      el.setAttribute("aria-invalid", "false");
      linkError(el, false);
      flagged.delete(el);
      announced.delete(el);
      if (lastField === el) {
        clearTimeout(timer);
        announcer.textContent = "";
      }
    }
  };

  document.querySelectorAll("input, select, textarea").forEach((el) => {
    el.setAttribute("aria-invalid", "false");
  });

  document.addEventListener("blur", (e) => syncAria(e.target, true), true);
  document.addEventListener("input", (e) => {
    if (e.target?.hasAttribute?.("aria-invalid")) syncAria(e.target);
  });
  document.addEventListener(
    "invalid",
    (e) => {
      if (!CSS.supports("selector(:user-invalid)")) {
        e.target.classList.add("user-invalid-fallback");
      }
      announced.add(e.target);
      syncAria(e.target);
    },
    true
  );
}

// ============================================================================
// SIWE Session Persistence & Authenticated API Fetch
// ============================================================================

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
  } catch {
    // Ignore storage read issues
  }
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
  } catch {
    // Ignore storage write issues
  }
  updateSiweUi();
}

function updateSiweUi() {
  const pill = $("siwe-status-pill");
  const btn = $("btn-siwe-signin");
  if (!pill || !btn) return;

  const account = state.walletState?.account;
  const activeMatch =
    state.siweAuthenticated &&
    account &&
    state.siweAddress &&
    account.toLowerCase() === state.siweAddress.toLowerCase();

  if (activeMatch) {
    pill.textContent = "Signed In";
    pill.className = "pill pill-success";
    btn.textContent = "Sign Out";
  } else {
    pill.textContent = "Not Signed In";
    pill.className = "pill pill-subtle";
    btn.textContent = "Sign In (Gasless)";
  }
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
  if (
    state.siweAuthenticated &&
    state.siweAddress &&
    ws.account &&
    state.siweAddress.toLowerCase() === ws.account.toLowerCase()
  ) {
    return true;
  }

  const nonceRes = await apiFetch(`/api/auth?action=nonce&address=${encodeURIComponent(ws.account)}`);
  if (!nonceRes.ok || !nonceRes.json.message) {
    throw new Error(nonceRes.json?.error || "Failed to generate SIWE challenge.");
  }

  showBanner("info", "Sign the gasless EIP-4361 message in your wallet to authenticate MCP sync.");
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

// ============================================================================
// Smart Contract Helpers (Factory, Vault V2, Registry V2, tUSD8, Multicall3)
// ============================================================================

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
    await state.wallet.connect();
  }
  const ws = state.wallet.getState();
  if (!ws.isCorrectNetwork) {
    await state.wallet.switchNetwork();
  }
  const updated = state.wallet.getState();
  if (!updated.signer) {
    throw new Error("Connect an injected wallet on QDay Aevum Testnet (Chain ID 44005).");
  }
  return updated.signer;
}

function requireActiveVaultAddress() {
  if (!state.activeVaultAddress || !ethers.isAddress(state.activeVaultAddress)) {
    throw new Error("Create or select your personal WardGate Smart Vault first.");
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

// ============================================================================
// Wallet UI & Multi-User Vault Discovery / Onboarding
// ============================================================================

function addressAvatarGradient(address) {
  if (!address || address.length < 14) {
    return "linear-gradient(135deg, #38bdf8, #22c55e)";
  }
  const h1 = Number.parseInt(address.slice(2, 8), 16) % 360;
  const h2 = (h1 + 65 + (Number.parseInt(address.slice(8, 14), 16) % 110)) % 360;
  return `linear-gradient(135deg, hsl(${h1} 82% 56%), hsl(${h2} 78% 44%))`;
}

function updateWalletUi(ws) {
  state.walletState = ws;
  const connectBtn = $("btn-connect");
  const connectLabel = $("btn-connect-label");
  const connectedBox = $("wallet-connected-box");
  const addrText = $("wallet-address-text");
  const chainDot = $("wallet-chain-dot");
  const switchBtn = $("btn-switch-net");
  const avatar = $("wallet-avatar");
  const modalAvatar = $("modal-wallet-avatar");

  if (!ws.connected) {
    connectBtn.hidden = false;
    connectLabel.textContent = ws.hasInjectedWallet ? "Connect Wallet" : "Install Wallet";
    connectedBox.hidden = true;
    switchBtn.hidden = true;
    $("wallet-capsule-balance").textContent = "— tUSD8";
    $("kpi-owner-role").textContent = "Disconnected";
    updateSiweUi();
    return;
  }

  connectBtn.hidden = true;
  connectedBox.hidden = false;
  addrText.textContent = shortAddr(ws.account);
  const grad = addressAvatarGradient(ws.account);
  avatar.style.background = grad;
  modalAvatar.style.background = grad;

  chainDot.classList.toggle("is-wrong-chain", !ws.isCorrectNetwork);
  switchBtn.hidden = Boolean(ws.isCorrectNetwork);

  const isOwner = Boolean(
    state.vaultOwner && ws.account.toLowerCase() === state.vaultOwner.toLowerCase()
  );
  const roleLabel = state.activeVaultAddress
    ? isOwner
      ? "Vault Owner"
      : "Non-Owner"
    : "No Vault Yet";
  $("kpi-owner-role").textContent = roleLabel;

  $("modal-wallet-short").textContent = shortAddr(ws.account);
  $("modal-wallet-full").textContent = ws.account;
  $("modal-wallet-role").textContent = ws.isCorrectNetwork
    ? roleLabel
    : `Chain ${ws.chainId} (Switch to 44005)`;
  $("modal-wallet-role").className = `pill ${ws.isCorrectNetwork ? "pill-live" : "pill-warning"}`;
  if (state.config?.explorerUrl) {
    $("modal-wallet-explorer").href = explorerAddress(ws.account);
  }
  updateSiweUi();
}

function resetVaultKpisForNoVault() {
  state.vaultOwner = null;
  state.sessionKeys = [];
  state.selectedSessionKey = null;
  $("kpi-vault-available").textContent = "— tUSD8";
  $("kpi-vault-total").textContent = "—";
  $("kpi-quarantine-reserved").textContent = "— tUSD8";
  $("kpi-quarantine-count").textContent = "0";
  $("tab-quarantine-badge").textContent = "0";

  const pill = $("kpi-session-pill");
  pill.textContent = "No Session";
  pill.className = "pill pill-subtle";
  $("meter-fill-day").style.width = "0%";
  $("meter-text-day").textContent = "— / —";
  $("meter-fill-week").style.width = "0%";
  $("meter-text-week").textContent = "— / —";
  $("meter-fill-month").style.width = "0%";
  $("meter-text-month").textContent = "— / —";
  $("kpi-max-per-tx").textContent = "—";
  $("kpi-session-cooldown").textContent = "—";

  const qTbody = $("quarantine-tbody");
  qTbody.textContent = "";
  const tr = document.createElement("tr");
  const td = document.createElement("td");
  td.colSpan = 6;
  td.className = "empty-cell";
  td.textContent = state.walletState?.connected
    ? "Deploy your personal WardGate Smart Vault above to manage pending approvals."
    : "Connect your wallet and select a vault to inspect pending approvals.";
  tr.append(td);
  qTbody.append(tr);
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
    $("onboarding-owner-addr").textContent = shortAddr(ws.account);
    $("predicted-vault-addr").textContent = "Awaiting WardGateVaultFactory deployment (npm run deploy:v2)";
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
  state.userVaults = vaults;

  if (vaults.length === 0) {
    disconnectedRow.hidden = true;
    onboardingRow.hidden = false;
    activeRow.hidden = true;
    $("predicted-vault-addr").textContent = predictedFirst;
    $("onboarding-owner-addr").textContent = shortAddr(ws.account);
    state.activeVaultAddress = null;
    state.audit?.setVaultAddress(null);
    resetVaultKpisForNoVault();
    return;
  }

  disconnectedRow.hidden = true;
  onboardingRow.hidden = true;
  activeRow.hidden = false;

  if (!state.activeVaultAddress || !vaults.includes(state.activeVaultAddress)) {
    const preferred =
      primary && primary !== ethers.ZeroAddress && vaults.includes(ethers.getAddress(primary))
        ? ethers.getAddress(primary)
        : vaults[0];
    state.activeVaultAddress = preferred;
    state.selectedSessionKey = null;
  }

  const selectEl = $("select-user-vault");
  selectEl.textContent = "";
  vaults.forEach((vAddr, idx) => {
    const opt = document.createElement("option");
    opt.value = vAddr;
    opt.textContent = `Vault #${idx + 1} · ${shortAddr(vAddr)}`;
    if (vAddr === state.activeVaultAddress) opt.selected = true;
    selectEl.appendChild(opt);
  });

  $("link-active-vault-explorer").href = explorerAddress(state.activeVaultAddress);
  $("dialog-vault-addr").textContent = shortAddr(state.activeVaultAddress);
  state.audit?.setVaultAddress(state.activeVaultAddress);
}

// ============================================================================
// Batched Multicall3 Live State & Window Meters
// ============================================================================

function updatePaymentModeUi(modeNum) {
  state.paymentMode = Number(modeNum);
  const isManual = state.paymentMode === 1;

  const topPill = $("active-vault-mode-pill");
  topPill.textContent = isManual ? "Manual Approval Mode" : "Automatic Mode";
  topPill.className = `pill ${isManual ? "pill-warning" : "pill-success"}`;

  const autoCard = $("mode-card-auto");
  const manualCard = $("mode-card-manual");
  const autoBadge = $("badge-mode-auto");
  const manualBadge = $("badge-mode-manual");
  const autoBtn = $("btn-set-mode-auto");
  const manualBtn = $("btn-set-mode-manual");

  autoCard.classList.toggle("is-selected", !isManual);
  manualCard.classList.toggle("is-selected", isManual);

  autoBadge.textContent = !isManual ? "Active" : "Inactive";
  autoBadge.className = `pill ${!isManual ? "pill-success" : "pill-subtle"}`;
  autoBtn.disabled = !isManual;
  autoBtn.textContent = !isManual ? "Automatic Mode Active" : "Activate Automatic Mode";

  manualBadge.textContent = isManual ? "Active" : "Inactive";
  manualBadge.className = `pill ${isManual ? "pill-warning" : "pill-subtle"}`;
  manualBtn.disabled = isManual;
  manualBtn.textContent = isManual ? "Manual Mode Active" : "Activate Manual Approval Mode";
}

function updateWindowMeter(fillId, textId, spentUnits, capUnits) {
  const fill = $(fillId);
  const text = $(textId);
  const spent = BigInt(spentUnits || 0);
  const cap = BigInt(capUnits || 0);

  if (cap === 0n) {
    fill.style.width = "0%";
    text.textContent = `${fmtShortUsd(spent)} / Unlimited`;
    return;
  }

  const pct = Math.min(100, Number((spent * 100n) / cap));
  fill.style.width = `${pct}%`;
  text.textContent = `${fmtShortUsd(spent)} / ${fmtShortUsd(cap)}`;
}

function syncSessionSelectDropdown(keys) {
  const sel = $("select-existing-session");
  const prevValue = sel.value;
  sel.textContent = "";

  const defaultOpt = document.createElement("option");
  defaultOpt.value = "";
  defaultOpt.textContent = "— Custom / New Session Key —";
  sel.appendChild(defaultOpt);

  for (const k of keys) {
    const opt = document.createElement("option");
    opt.value = k;
    const matchedAgent = state.pairedAgents.find(
      (a) => a.sessionKeyAddress?.toLowerCase() === k.toLowerCase()
    );
    opt.textContent = matchedAgent
      ? `${matchedAgent.agentName} (${shortAddr(k)})`
      : shortAddr(k);
    if (state.selectedSessionKey && k.toLowerCase() === state.selectedSessionKey.toLowerCase()) {
      opt.selected = true;
    } else if (prevValue && k.toLowerCase() === prevValue.toLowerCase()) {
      opt.selected = true;
    }
    sel.appendChild(opt);
  }
}

function populatePolicyFormFromSession(sessionKey, sessionView) {
  if (!sessionKey || !sessionView) return;
  $("input-session-key").value = sessionKey;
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

  // Try single-roundtrip Multicall3 first when deployed on the target network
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
            const res = d.contract.interface.decodeFunctionResult(d.method, item.returnData);
            decoded[d.key] = res.length === 1 ? res[0] : res;
          }
        });
        return decoded;
      }
    } catch {
      // Fallback to direct Promise.all if Multicall3 is absent on a local dev chain
    }
  }

  // Standard Promise.all fallback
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
      ? vault.getVaultSnapshot(
          state.selectedSessionKey && ethers.isAddress(state.selectedSessionKey)
            ? state.selectedSessionKey
            : ethers.ZeroAddress
        )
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

async function refreshLiveState() {
  if (!state.config || !state.rpcProvider) return;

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
      const usdFmt = fmtUsd(data.walletUsd);
      $("kpi-wallet-tqday").textContent = qdayFmt;
      $("kpi-wallet-tusd8").textContent = usdFmt;
      $("wallet-capsule-balance").textContent = usdFmt;
      $("modal-bal-tusd8").textContent = usdFmt;
      $("modal-bal-tqday").textContent = qdayFmt;
    } else if (!account) {
      $("kpi-wallet-tqday").textContent = "— tQDAY";
      $("kpi-wallet-tusd8").textContent = "— tUSD8";
      $("wallet-capsule-balance").textContent = "— tUSD8";
      $("modal-bal-tusd8").textContent = "— tUSD8";
      $("modal-bal-tqday").textContent = "— tQDAY";
    }

    if (!state.activeVaultAddress || !data.snapshot) {
      updateWalletUi(state.wallet.getState());
      return;
    }

    const keys = Array.from(data.sessionKeys || []).map((k) => ethers.getAddress(k));
    state.sessionKeys = keys;

    let snap = data.snapshot;
    let sessionView = snap.session;

    // Auto-select latest session key on first load if user already has sessions configured
    if (!state.selectedSessionKey && keys.length > 0) {
      state.selectedSessionKey = keys[keys.length - 1];
      const { vault } = getReadContracts();
      sessionView = await vault.getSessionStatus(state.selectedSessionKey);
      populatePolicyFormFromSession(state.selectedSessionKey, sessionView);
    }

    syncSessionSelectDropdown(keys);

    state.vaultOwner = snap.vaultOwner;
    updatePaymentModeUi(snap.paymentMode);
    updateWalletUi(state.wallet.getState());

    $("kpi-vault-available").textContent = fmtUsd(snap.vaultAvailable);
    $("kpi-vault-total").textContent = fmtUsd(snap.vaultTotal);
    $("kpi-quarantine-reserved").textContent = fmtUsd(snap.reservedQuarantine);
    $("kpi-quarantine-count").textContent = String(snap.pendingQuarantineCount);
    $("tab-quarantine-badge").textContent = String(snap.pendingQuarantineCount);

    const pill = $("kpi-session-pill");
    if (state.selectedSessionKey && sessionView && sessionView.maxPerTx > 0n) {
      pill.textContent = sessionView.activeNow ? "Active" : "Revoked / Expired";
      pill.className = `pill ${sessionView.activeNow ? "pill-success" : "pill-danger"}`;

      updateWindowMeter("meter-fill-day", "meter-text-day", sessionView.effectiveSpentDay, sessionView.dailyCap);
      updateWindowMeter("meter-fill-week", "meter-text-week", sessionView.effectiveSpentWeek, sessionView.weeklyCap);
      updateWindowMeter("meter-fill-month", "meter-text-month", sessionView.effectiveSpentMonth, sessionView.monthlyCap);

      $("kpi-max-per-tx").textContent = fmtUsd(sessionView.maxPerTx);
      const cooldownRem = Number(sessionView.cooldownRemaining);
      state.cooldownLeft = cooldownRem;
      state.cooldownRule = Number(sessionView.cooldownSeconds);
      $("kpi-session-cooldown").textContent =
        cooldownRem > 0 ? `${cooldownRem}s locked` : `Ready (${sessionView.cooldownSeconds}s)`;
    } else {
      pill.textContent = keys.length === 0 ? "No Session" : "Select Key";
      pill.className = "pill pill-subtle";
      $("meter-fill-day").style.width = "0%";
      $("meter-text-day").textContent = "— / —";
      $("meter-fill-week").style.width = "0%";
      $("meter-text-week").textContent = "— / —";
      $("meter-fill-month").style.width = "0%";
      $("meter-text-month").textContent = "— / —";
      $("kpi-max-per-tx").textContent = "—";
      $("kpi-session-cooldown").textContent = "—";
    }

    // Sync SIWE-backed agent list and off-chain payment context when signed in
    if (
      state.siweAuthenticated &&
      account &&
      state.siweAddress?.toLowerCase() === account.toLowerCase()
    ) {
      await Promise.all([refreshMcpAgents(), refreshOffchainPayments()]);
    }

    await refreshQuarantineTable(data.pendingIds ? Array.from(data.pendingIds) : null);
  } catch (err) {
    console.error("Live RPC refresh error:", err);
  }
}

// ============================================================================
// Quarantine Queue, Off-Chain Context &MCP Agents Table Rendering
// ============================================================================

async function refreshOffchainPayments() {
  if (!state.activeVaultAddress || !state.siweAuthenticated) return;
  const res = await apiFetch(`/api/payments?vault=${encodeURIComponent(state.activeVaultAddress)}`);
  if (res.ok && Array.isArray(res.json.items)) {
    state.offchainPayments = res.json.items;
    state.offchainByQId.clear();
    for (const item of res.json.items) {
      if (item.qId !== null && item.qId !== undefined) {
        state.offchainByQId.set(Number(item.qId), item);
      }
    }
  }
}

async function refreshQuarantineTable(pendingIds = null) {
  const tbody = $("quarantine-tbody");
  const { vault, registry } = getReadContracts();

  if (!vault) {
    return;
  }

  try {
    const ids = pendingIds ?? Array.from(await vault.getPendingQuarantinePage(0, 25));
    $("tab-quarantine-badge").textContent = String(ids.length);
    $("kpi-quarantine-count").textContent = String(ids.length);

    tbody.textContent = "";
    if (ids.length === 0) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 6;
      td.className = "empty-cell";
      td.textContent =
        "No pending payments on this vault. Switch to Manual Approval Mode or call an unattested endpoint to test holding.";
      tr.append(td);
      tbody.append(tr);
      return;
    }

    const rows = await Promise.all(
      ids.map(async (qId) => {
        const [payment, meta] = await vault.getQuarantineItem(qId);
        const liveScore = registry ? await registry.getReputationScore(payment.recipient) : meta.recipientScore;
        return { qId: Number(qId), payment, meta, liveScore: Number(liveScore) };
      })
    );

    for (const row of rows) {
      const offchain = state.offchainByQId.get(row.qId);
      const tr = document.createElement("tr");

      // Col 1: ID
      const th = document.createElement("th");
      th.scope = "row";
      th.textContent = `#${row.qId}`;

      // Col 2: Hold Reason
      const tdReason = document.createElement("td");
      tdReason.dataset.label = "Hold Reason";
      const reasonCode = Number(row.meta.reason);
      const reasonPill = document.createElement("span");
      reasonPill.className = `pill ${reasonCode === 1 ? "pill-info" : "pill-warning"}`;
      reasonPill.textContent = HOLD_REASON_LABELS[reasonCode] || "Held Pending";
      tdReason.appendChild(reasonPill);

      // Col 3: Agent & Context
      const tdAgent = document.createElement("td");
      tdAgent.dataset.label = "Agent & Context";
      const agentStrong = document.createElement("strong");
      const matchedAgent = state.pairedAgents.find(
        (a) => a.sessionKeyAddress?.toLowerCase() === row.payment.sessionKey.toLowerCase()
      );
      agentStrong.textContent =
        offchain?.agentName || matchedAgent?.agentName || `Session ${shortAddr(row.payment.sessionKey)}`;
      const contextSub = document.createElement("div");
      contextSub.className = "muted mono";
      contextSub.style.fontSize = "var(--fs-2xs)";
      contextSub.textContent = offchain?.agentReason || offchain?.x402Url || shortAddr(row.meta.taskId);
      tdAgent.append(agentStrong, contextSub);

      // Col 4: Recipient & Trust
      const tdRec = document.createElement("td");
      tdRec.dataset.label = "Recipient & Trust";
      const recLink = document.createElement("a");
      recLink.href = explorerAddress(row.payment.recipient);
      recLink.target = "_blank";
      recLink.rel = "noopener noreferrer";
      recLink.className = "mono-link";
      recLink.textContent = shortAddr(row.payment.recipient);
      const scoreSpan = document.createElement("div");
      scoreSpan.className = "muted";
      scoreSpan.style.fontSize = "var(--fs-2xs)";
      scoreSpan.textContent = `Score ${row.liveScore}/100 (min ${row.meta.minRequiredScore})`;
      tdRec.append(recLink, scoreSpan);

      // Col 5: Amount
      const tdAmt = document.createElement("td");
      tdAmt.dataset.label = "Amount";
      tdAmt.className = "mono";
      tdAmt.textContent = fmtUsd(row.payment.amount);

      // Col 6: Owner Decision
      const tdActions = document.createElement("td");
      tdActions.dataset.label = "Decision";
      const btnWrap = document.createElement("div");
      btnWrap.className = "button-row";

      const approveBtn = document.createElement("button");
      approveBtn.type = "button";
      approveBtn.className = "btn btn-primary btn-xs";
      approveBtn.textContent = "Approve";
      approveBtn.addEventListener("click", () =>
        handleResolveQuarantine(row.qId, true, row.meta.taskId, row.payment.recipient, approveBtn)
      );

      const rejectBtn = document.createElement("button");
      rejectBtn.type = "button";
      rejectBtn.className = "btn btn-danger-outline btn-xs";
      rejectBtn.textContent = "Reject";
      rejectBtn.addEventListener("click", () =>
        handleResolveQuarantine(row.qId, false, row.meta.taskId, row.payment.recipient, rejectBtn)
      );

      btnWrap.append(approveBtn, rejectBtn);
      tdActions.append(btnWrap);

      tr.append(th, tdReason, tdAgent, tdRec, tdAmt, tdActions);
      tbody.append(tr);
    }
  } catch (err) {
    tbody.textContent = "";
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 6;
    td.className = "empty-cell";
    td.textContent = `Error loading pending queue: ${err.message}`;
    tr.append(td);
    tbody.append(tr);
  }
}

async function refreshMcpAgents() {
  if (!state.siweAuthenticated || !state.activeVaultAddress) {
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
    renderMcpAgentsTable();
    syncSessionSelectDropdown(state.sessionKeys);
  }
}

function renderMcpAgentsTable() {
  const tbody = $("mcp-agents-tbody");
  tbody.textContent = "";

  if (!state.siweAuthenticated) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 5;
    td.className = "empty-cell";
    td.textContent = "Click Sign In (Gasless) in the vault bar above to view and manage paired MCP agents.";
    tr.append(td);
    tbody.append(tr);
    return;
  }

  if (state.pairedAgents.length === 0) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 5;
    td.className = "empty-cell";
    td.textContent = "No MCP agents paired to this vault yet. Authorize an agent on the left to generate your config.";
    tr.append(td);
    tbody.append(tr);
    return;
  }

  const nowSec = Math.floor(Date.now() / 1000);
  for (const agent of state.pairedAgents) {
    const tr = document.createElement("tr");

    const th = document.createElement("th");
    th.scope = "row";
    th.textContent = agent.agentName;

    const tdKey = document.createElement("td");
    tdKey.dataset.label = "Session Key";
    tdKey.className = "mono";
    tdKey.textContent = shortAddr(agent.sessionKeyAddress);

    const tdToken = document.createElement("td");
    tdToken.dataset.label = "Token";
    tdToken.className = "mono";
    tdToken.textContent = `${agent.tokenPrefix}...`;

    const isRevoked = Boolean(agent.revokedAt);
    const isExpired = agent.expiresAt && Number(agent.expiresAt) <= nowSec;

    const tdStatus = document.createElement("td");
    tdStatus.dataset.label = "Status";
    const pill = document.createElement("span");
    pill.className = `pill ${isRevoked || isExpired ? "pill-danger" : "pill-success"}`;
    pill.textContent = isRevoked ? "Revoked" : isExpired ? "Expired" : "Active";
    tdStatus.appendChild(pill);

    const tdActions = document.createElement("td");
    tdActions.dataset.label = "Actions";
    const rowBtns = document.createElement("div");
    rowBtns.className = "button-row";

    if (!isRevoked) {
      const revokeTokenBtn = document.createElement("button");
      revokeTokenBtn.type = "button";
      revokeTokenBtn.className = "btn btn-ghost btn-xs";
      revokeTokenBtn.textContent = "Revoke Token";
      revokeTokenBtn.addEventListener("click", async () => {
        await withBusy(revokeTokenBtn, "Revoking...", async () => {
          const res = await apiFetch("/api/agents", {
            method: "POST",
            body: { action: "revoke", agentId: agent.id },
          });
          if (!res.ok) throw new Error(res.json?.error || "Failed to revoke MCP token.");
          showBanner("warning", `MCP token for "${agent.agentName}" revoked off-chain immediately.`);
          await refreshMcpAgents();
        });
      });
      rowBtns.appendChild(revokeTokenBtn);
    }

    const killChainBtn = document.createElement("button");
    killChainBtn.type = "button";
    killChainBtn.className = "btn btn-danger-outline btn-xs";
    killChainBtn.textContent = "Kill Key On-Chain";
    killChainBtn.addEventListener("click", async () => {
      await withBusy(killChainBtn, "Revoking...", async () => {
        const signer = await requireSigner();
        const { vault } = getWriteContracts(signer);
        const tx = await vault.emergencyRevoke(agent.sessionKeyAddress);
        showBanner("info", "Submitted emergencyRevoke(...)...", tx.hash);
        const receipt = await tx.wait();
        showBanner("warning", `Session key ${shortAddr(agent.sessionKeyAddress)} disabled on-chain.`, receipt.hash);
        await refreshLiveState();
        await state.audit.refresh();
      });
    });
    rowBtns.appendChild(killChainBtn);

    tdActions.appendChild(rowBtns);
    tr.append(th, tdKey, tdToken, tdStatus, tdActions);
    tbody.append(tr);
  }
}

function renderAuditTable(entries) {
  const tbody = $("audit-tbody");
  const filter = state.activeAuditFilter;
  const filtered = filter === "all" ? entries : entries.filter((e) => e.type === filter);

  tbody.textContent = "";
  if (filtered.length === 0) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 4;
    td.className = "empty-cell";
    td.textContent = state.activeVaultAddress
      ? "No matching events recorded on this vault yet."
      : "Select a personal vault to stream isolated on-chain events.";
    tr.append(td);
    tbody.append(tr);
    return;
  }

  for (const e of filtered) {
    const tr = document.createElement("tr");

    const th = document.createElement("th");
    th.scope = "row";
    const pill = document.createElement("span");
    const pillClass =
      e.severity === "success"
        ? "pill-success"
        : e.severity === "warning"
          ? "pill-warning"
          : e.severity === "danger"
            ? "pill-danger"
            : e.severity === "info"
              ? "pill-info"
              : "pill-subtle";
    pill.className = `pill ${pillClass}`;
    pill.textContent = e.label;
    th.append(pill);

    const tdBlock = document.createElement("td");
    tdBlock.dataset.label = "Block";
    tdBlock.className = "mono";
    tdBlock.textContent = e.blockNumber ? `#${e.blockNumber.toLocaleString()}` : "eth_call";

    const tdSummary = document.createElement("td");
    tdSummary.dataset.label = "Details";
    tdSummary.textContent = e.summary;

    const tdTx = document.createElement("td");
    tdTx.dataset.label = "Explorer";
    if (e.txHash && e.explorerUrl) {
      const a = document.createElement("a");
      a.href = e.explorerUrl;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.className = "mono-link";
      const span = document.createElement("span");
      span.textContent = shortAddr(e.txHash);
      a.append(span, createExternalArrowSvg());
      tdTx.append(a);
    } else {
      tdTx.className = "muted";
      tdTx.textContent = "Preflight (0 gas)";
    }

    tr.append(th, tdBlock, tdSummary, tdTx);
    tbody.append(tr);
  }
}

// ============================================================================
// Transaction Execution Helpers & Handlers
// ============================================================================

async function withBusy(button, busyText, fn) {
  const prevText = button.textContent;
  button.disabled = true;
  button.textContent = busyText;
  try {
    return await fn();
  } catch (err) {
    const decoded = decodeError(err);
    showBanner("error", `${decoded.title}: ${decoded.detail}`);
    throw err;
  } finally {
    button.disabled = false;
    button.textContent = prevText;
  }
}

async function handleDeployVault(initialModeNum, btn) {
  await withBusy(btn, "Deploying Vault...", async () => {
    const signer = await requireSigner();
    const { factory } = getWriteContracts(signer, null);
    if (!factory) {
      throw new Error("WardGateVaultFactory is not deployed yet (run npm run deploy:v2).");
    }

    showBanner("info", "Confirm Smart Vault deployment (~62k gas EIP-1167 clone) in your wallet...");
    const tx = await factory.createVault(Number(initialModeNum));
    showBanner("info", "Deploying your isolated WardGate Smart Vault on QDay Aevum...", tx.hash);
    const receipt = await tx.wait();

    let createdAddr = null;
    for (const log of receipt.logs) {
      try {
        const parsed = factory.interface.parseLog({ topics: log.topics, data: log.data });
        if (parsed?.name === "VaultCreated") {
          createdAddr = ethers.getAddress(parsed.args.vault);
          break;
        }
      } catch {
        // Ignore non-factory logs
      }
    }

    if (createdAddr) {
      state.activeVaultAddress = createdAddr;
      state.selectedSessionKey = null;
      if (state.siweAuthenticated) {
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

    showBanner(
      "success",
      `Personal Smart Vault deployed: ${shortAddr(createdAddr || "")}`,
      receipt.hash
    );
    await refreshLiveState();
    await state.audit.refresh();
  });
}

async function handleResolveQuarantine(qId, approve, taskId, recipientAddr, btn) {
  await withBusy(btn, approve ? "Approving..." : "Rejecting...", async () => {
    const vaultAddr = requireActiveVaultAddress();
    const signer = await requireSigner();
    const { vault } = getWriteContracts(signer, vaultAddr);

    const tx = approve ? await vault.approveQuarantined(qId) : await vault.rejectQuarantined(qId);
    showBanner(
      "info",
      `${approve ? "Approving" : "Rejecting"} pending item #${qId} on QDay Aevum...`,
      tx.hash
    );
    const receipt = await tx.wait();

    if (state.siweAuthenticated) {
      await apiFetch("/api/payments", {
        method: "POST",
        body: {
          action: "record_resolution",
          vaultAddress: vaultAddr,
          qId,
          status: approve ? "approved" : "rejected",
          txHash: receipt.hash,
        },
      }).catch(() => {});
    }

    if (approve) {
      const isTrustedTarget =
        state.config.trustedMerchantAddress &&
        recipientAddr?.toLowerCase() === state.config.trustedMerchantAddress.toLowerCase();
      state.lastApprovedQuarantine = {
        qId,
        txHash: receipt.hash,
        taskId,
        vaultAddress: vaultAddr,
        endpoint: isTrustedTarget ? "trusted" : "untrusted",
      };
      $("quarantine-unlock-box").hidden = false;
      $("quarantine-unlock-detail").textContent =
        `Pending item #${qId} settled in tx ${shortAddr(receipt.hash)}. Click Verify to present this receipt to the x402 endpoint.`;
      showBanner("success", `Pending item #${qId} approved and settled on-chain.`, receipt.hash);
    } else {
      showBanner(
        "warning",
        `Pending item #${qId} rejected. Reserved tUSD8 and window budget unlocked.`,
        receipt.hash
      );
    }

    await refreshLiveState();
    await state.audit.refresh();
  });
}

async function inspectReputation(address) {
  if (!ethers.isAddress(address)) {
    throw new Error("Provide a valid 42-character 0x address.");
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

  if (isV2RegistryAvailable()) {
    const evalData = await registry.evaluateTrust(checksumAddr);
    const tierNum = Number(evalData.tier);
    $("rep-tier").textContent = !evalData.registered
      ? "Unregistered"
      : tierNum === 2
        ? "Attested Verified"
        : "Unattested (Capped <= 65)";
    $("rep-score").textContent = `${evalData.effectiveScore} / 100`;
    $("rep-breakdown").textContent = evalData.registered
      ? `${evalData.attested ? evalData.attestedScore : "None"} / ${evalData.bayesianCommunityScore} (${evalData.activeVoterCount} votes)`
      : "—";
    $("rep-payers").textContent = String(evalData.uniqueVerifiedPayers);
    $("rep-volume").textContent = fmtUsd(evalData.settledVolumeUnits);
    $("rep-uri").textContent = evalData.agentURI || "—";
  } else {
    const [registered, score] = await Promise.all([
      registry.isRegistered(checksumAddr),
      registry.getReputationScore(checksumAddr),
    ]);
    $("rep-tier").textContent = registered ? "Legacy V1 Registered" : "Unregistered";
    $("rep-score").textContent = `${score} / 100`;
    $("rep-breakdown").textContent = "V1 Registry";
    $("rep-payers").textContent = "—";
    $("rep-volume").textContent = "—";
    $("rep-uri").textContent = "—";
  }

  $("rep-vault-rule").textContent = denylisted
    ? "Denylisted (Blocked)"
    : allowlisted
      ? "Allowlisted (Trusted)"
      : "Default Policy";

  $("btn-allowlist-toggle").textContent = allowlisted
    ? "Remove from Allowlist"
    : "Allowlist on My Vault";
  $("btn-denylist-toggle").textContent = denylisted
    ? "Remove from Denylist"
    : "Denylist on My Vault";
}

function setTraceOutput(tone, heading, detail, payloadObj, txHash = null) {
  const box = $("agent-trace-summary");
  box.className = `trace-summary${tone ? ` is-${tone}` : ""}`;
  box.textContent = "";

  const strong = document.createElement("strong");
  strong.textContent = heading;
  const p = document.createElement("p");
  p.className = "muted";
  p.textContent = detail;
  box.append(strong, p);

  $("agent-trace-json").textContent = JSON.stringify(payloadObj, null, 2);

  const link = $("trace-explorer-link");
  if (txHash && state.config?.explorerUrl) {
    link.href = explorerTx(txHash);
    link.textContent = "";
    const span = document.createElement("span");
    span.textContent = `Explorer Tx ${shortAddr(txHash)}`;
    link.append(span, createExternalArrowSvg());
    link.hidden = false;
  } else {
    link.hidden = true;
  }
}

async function runSandboxFlow(payload, btn) {
  const mcpToken = $("input-sandbox-mcp-token").value.trim();
  if (!mcpToken.startsWith("wg_mcp_")) {
    showBanner(
      "warning",
      "Pair an MCP agent in the AI Agents & MCP tab (or paste its wg_mcp_... token) to run live Sandbox calls."
    );
    setTraceOutput(
      "warning",
      "MCP Agent Bearer Token Required",
      "Authorize a scoped MCP agent in the AI Agents & MCP tab, then paste its wg_mcp_... token above.",
      { hint: "Open the AI Agents & MCP tab -> click Authorize On-Chain & Generate MCP Config" }
    );
    return;
  }

  await withBusy(btn, "Executing...", async () => {
    setTraceOutput("info", "Executing Live Sandbox Flow...", "Contacting /api/agent/execute on QDay Aevum (44005)...", {
      mode: payload.mode,
      vaultAddress: state.activeVaultAddress,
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
      setTraceOutput(
        "success",
        "Payment Settled & x402 Resource Unlocked (HTTP 200)",
        `Settled on QDay Aevum in block #${json.blockNumber ?? "—"}.`,
        json,
        json.txHash
      );
      showBanner("success", "x402 settlement confirmed and resource unlocked.", json.txHash);
    } else if (json.outcome === "quarantined") {
      setTraceOutput(
        "warning",
        `Held in Pending Approvals (#${json.quarantine?.qId ?? "?"} · ${json.quarantine?.reason ?? "Hold"})`,
        "No tUSD8 left your vault. Review and Approve or Reject in the Pending Approvals tab.",
        json,
        json.txHash
      );
      showBanner(
        "warning",
        `Payment held in Pending Approvals (#${json.quarantine?.qId ?? "?"}).`,
        json.txHash
      );
    } else if (json.outcome === "reverted" || !json.ok) {
      const errInfo = json.error || {
        code: "FIREWALL_BLOCKED",
        title: "Firewall Rejected Request",
        detail: "Blocked deterministically before execution.",
      };
      setTraceOutput(
        "danger",
        `Blocked at Zero-Gas Preflight: ${errInfo.title || errInfo.code}`,
        errInfo.detail || "Transaction rejected by WardGateVaultV2 rules.",
        json,
        json.txHash
      );
      state.audit.recordRevertTelemetry({
        code: errInfo.code || "REVERT",
        title: errInfo.title || "Firewall Rejection",
        detail: errInfo.detail || "Blocked at preflight",
        txHash: json.txHash || null,
      });
      showBanner("error", `${errInfo.title || "Blocked"}: ${errInfo.detail || ""}`);
    }

    await refreshLiveState();
    await state.audit.refresh();
  });
}

// ============================================================================
// Navigation, Documentation Table & Event Bindings
// ============================================================================

function initTabs() {
  const tabs = document.querySelectorAll(".nav-tab");
  const panels = {
    vault: $("view-vault"),
    policy: $("view-policy"),
    quarantine: $("view-quarantine"),
    mcp: $("view-mcp"),
    audit: $("view-audit"),
    docs: $("view-docs"),
  };

  tabs.forEach((tab) => {
    tab.addEventListener("click", () => {
      const target = tab.dataset.view;
      tabs.forEach((t) => {
        const active = t === tab;
        t.classList.toggle("is-active", active);
        if (active) t.setAttribute("aria-current", "page");
        else t.removeAttribute("aria-current");
      });
      Object.entries(panels).forEach(([key, panel]) => {
        if (panel) panel.hidden = key !== target;
      });
    });
  });
}

function populateDocsMetadata(cfg) {
  $("mcp-server-url-inline").textContent = `${window.location.origin}/api/mcp`;
  if (cfg.pricing?.trustedFormatted) {
    $("trusted-price-label").textContent = `${cfg.pricing.trustedFormatted} tUSD8`;
  }
  if (cfg.pricing?.untrustedFormatted) {
    $("untrusted-price-label").textContent = `${cfg.pricing.untrustedFormatted} tUSD8`;
  }

  const bindDocRow = (suffix, addr, label) => {
    const codeEl = $(`doc-addr-${suffix}`);
    const linkEl = $(`doc-link-${suffix}`);
    const copyBtn = $(`btn-copy-${suffix}`);
    const valid = Boolean(addr && ethers.isAddress(addr));

    if (codeEl) {
      codeEl.textContent = valid ? addr : "Pending deploy:v2";
    }
    if (linkEl) {
      if (valid) {
        linkEl.href = explorerAddress(addr);
        linkEl.textContent = "";
        const span = document.createElement("span");
        span.textContent = "Explorer";
        linkEl.append(span, createExternalArrowSvg());
        linkEl.hidden = false;
      } else {
        linkEl.hidden = true;
      }
    }
    if (copyBtn) {
      copyBtn.disabled = !valid;
      copyBtn.addEventListener("click", () => copyText(addr, label));
    }
  };

  bindDocRow("factory", cfg.vaultFactoryAddress, "WardGateVaultFactory");
  bindDocRow("registry", cfg.registryV2Address || cfg.registryAddress, "ERC8004RegistryV2");
  bindDocRow("tusd8", cfg.tusd8Address, "tUSD8 Address");
  bindDocRow("multicall", cfg.multicall3Address, "Multicall3 Address");
  bindDocRow("trusted", cfg.trustedMerchantAddress, "Testbed Oracle Address");
  bindDocRow("untrusted", cfg.untrustedMerchantAddress, "Testbed Untrusted Address");
}

function bindEvents() {
  // Topbar & Wallet Lifecycle
  const handleConnect = async () => {
    try {
      const ws = await state.wallet.connect();
      if (ws?.connected) {
        showBanner("success", `Wallet connected on QDay Aevum (44005): ${shortAddr(ws.account)}`);
      }
      await refreshLiveState();
    } catch (err) {
      showBanner("error", err.message || "Wallet connection failed.");
    }
  };

  $("btn-connect").addEventListener("click", handleConnect);
  $("btn-hero-connect").addEventListener("click", handleConnect);

  $("btn-wallet-account").addEventListener("click", () => {
    $("wallet-account-dialog")?.showModal();
  });

  $("btn-modal-copy-addr").addEventListener("click", () => {
    copyText(state.walletState?.account, "Wallet address");
  });

  const handleDisconnect = async () => {
    try {
      const dialog = $("wallet-account-dialog");
      if (dialog?.open) dialog.close();
      await logoutSiwe();
      await state.wallet.disconnect();
      showBanner("info", "Wallet disconnected from WardGate.");
      await refreshLiveState();
    } catch (err) {
      showBanner("error", err.message || "Failed to disconnect wallet.");
    }
  };

  $("btn-disconnect").addEventListener("click", handleDisconnect);
  $("btn-modal-disconnect").addEventListener("click", handleDisconnect);

  $("btn-switch-net").addEventListener("click", async () => {
    try {
      await state.wallet.switchNetwork();
      showBanner("success", "Switched wallet network to QDay Aevum Testnet (44005).");
      await refreshLiveState();
    } catch (err) {
      showBanner("error", err.message || "Network switch rejected.");
    }
  });

  $("btn-refresh-all").addEventListener("click", async (e) => {
    await withBusy(e.currentTarget, "Refreshing...", async () => {
      await refreshLiveState();
      await state.audit.refresh();
      showBanner("info", "Synchronized live QDay Aevum state.");
    });
  });

  // Personal Vault Onboarding & Vault Selector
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
      $("link-active-vault-explorer").href = explorerAddress(state.activeVaultAddress);
      $("dialog-vault-addr").textContent = shortAddr(state.activeVaultAddress);
      state.audit.setVaultAddress(state.activeVaultAddress);
      await refreshLiveState();
    }
  });

  $("btn-copy-active-vault").addEventListener("click", () => {
    copyText(state.activeVaultAddress, "Active Smart Vault address");
  });

  $("btn-siwe-signin").addEventListener("click", async (e) => {
    await withBusy(e.currentTarget, "Signing...", async () => {
      const account = state.walletState?.account;
      const isSignedIn =
        state.siweAuthenticated &&
        account &&
        state.siweAddress?.toLowerCase() === account.toLowerCase();

      if (isSignedIn) {
        await logoutSiwe();
        showBanner("info", "Signed out of MCP Cloud Sync.");
      } else {
        await ensureSiweAuthenticated();
        showBanner("success", "Signed in via gasless EIP-4361 SIWE.");
        await refreshLiveState();
      }
    });
  });

  // View 1: Deposit (with EIP-2612 Permit) & Withdraw
  $("form-deposit").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!e.currentTarget.checkValidity()) return;
    const submitBtn = e.currentTarget.querySelector('button[type="submit"]');

    await withBusy(submitBtn, "Depositing...", async () => {
      const vaultAddr = requireActiveVaultAddress();
      const rawAmt = $("input-deposit-amount").value.trim();
      const amountUnits = ethers.parseUnits(rawAmt, 6);
      if (amountUnits <= 0n) throw new Error("Amount must be greater than 0.");

      const signer = await requireSigner();
      const ownerAddr = await signer.getAddress();
      const { vault, tusd8 } = getWriteContracts(signer, vaultAddr);
      const usePermit = $("input-use-permit").checked;

      if (usePermit) {
        const deadline = BigInt(Math.floor(Date.now() / 1000) + 1800);
        const [tokenName, nonce, net] = await Promise.all([
          tusd8.name(),
          tusd8.nonces(ownerAddr),
          signer.provider.getNetwork(),
        ]);

        showBanner("info", "Sign gasless EIP-2612 tUSD8 Permit in your wallet...");
        const sigRaw = await signer.signTypedData(
          {
            name: tokenName,
            version: "1",
            chainId: Number(net.chainId),
            verifyingContract: state.config.tusd8Address,
          },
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
        showBanner("info", "Broadcasting 1-step depositWithPermit(...)...", tx.hash);
        const receipt = await tx.wait();
        showBanner("success", `Deposited ${rawAmt} tUSD8 into your Smart Vault.`, receipt.hash);
      } else {
        const currentAllowance = await tusd8.allowance(ownerAddr, vaultAddr);
        if (currentAllowance < amountUnits) {
          const approveTx = await tusd8.approve(vaultAddr, amountUnits);
          showBanner("info", "Approving tUSD8 allowance (1/2)...", approveTx.hash);
          await approveTx.wait();
        }
        const depTx = await vault.deposit(amountUnits);
        showBanner("info", "Depositing tUSD8 into your Smart Vault (2/2)...", depTx.hash);
        const receipt = await depTx.wait();
        showBanner("success", `Deposited ${rawAmt} tUSD8 into your Smart Vault.`, receipt.hash);
      }

      $("input-deposit-amount").value = "";
      await refreshLiveState();
      await state.audit.refresh();
    });
  });

  $("form-withdraw").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!e.currentTarget.checkValidity()) return;
    const submitBtn = e.currentTarget.querySelector('button[type="submit"]');

    await withBusy(submitBtn, "Withdrawing...", async () => {
      const vaultAddr = requireActiveVaultAddress();
      const rawAmt = $("input-withdraw-amount").value.trim();
      const amountUnits = ethers.parseUnits(rawAmt, 6);
      if (amountUnits <= 0n) throw new Error("Amount must be greater than 0.");

      const signer = await requireSigner();
      const { vault } = getWriteContracts(signer, vaultAddr);
      const tx = await vault.withdraw(amountUnits);
      showBanner("info", "Withdrawing unreserved tUSD8 to your wallet...", tx.hash);
      const receipt = await tx.wait();

      $("input-withdraw-amount").value = "";
      showBanner("success", `Withdrew ${rawAmt} tUSD8 to your wallet.`, receipt.hash);
      await refreshLiveState();
      await state.audit.refresh();
    });
  });

  // Payment Mode Switching
  const switchVaultMode = async (newMode, btn) => {
    await withBusy(btn, "Updating Mode...", async () => {
      const vaultAddr = requireActiveVaultAddress();
      const signer = await requireSigner();
      const { vault } = getWriteContracts(signer, vaultAddr);
      const tx = await vault.setPaymentMode(newMode);
      showBanner("info", "Updating vault payment mode on QDay Aevum...", tx.hash);
      const receipt = await tx.wait();
      showBanner(
        "success",
        `Vault switched to ${newMode === 1 ? "Manual Approval Mode" : "Automatic Payment Mode"}.`,
        receipt.hash
      );
      await refreshLiveState();
      await state.audit.refresh();
    });
  };

  $("btn-set-mode-auto").addEventListener("click", (e) => switchVaultMode(0, e.currentTarget));
  $("btn-set-mode-manual").addEventListener("click", (e) => switchVaultMode(1, e.currentTarget));

  // Emergency Global Kill-Switch Dialog
  const killDialog = $("kill-switch-dialog");
  $("btn-open-kill-switch").addEventListener("click", () => {
    if (!state.activeVaultAddress) {
      showBanner("warning", "Create or select a Smart Vault first.");
      return;
    }
    $("dialog-vault-addr").textContent = shortAddr(state.activeVaultAddress);
    killDialog.showModal();
  });

  killDialog.addEventListener("close", async () => {
    if (killDialog.returnValue !== "confirm") return;
    killDialog.returnValue = "";
    try {
      const vaultAddr = requireActiveVaultAddress();
      const signer = await requireSigner();
      const { vault } = getWriteContracts(signer, vaultAddr);
      const tx = await vault.emergencyRevokeAll();
      showBanner("info", "Broadcasting emergencyRevokeAll()...", tx.hash);
      const receipt = await tx.wait();
      showBanner("warning", "All active agent session keys revoked on your vault.", receipt.hash);
      await refreshLiveState();
      await state.audit.refresh();
    } catch (err) {
      const decoded = decodeError(err);
      showBanner("error", `${decoded.title}: ${decoded.detail}`);
    }
  });

  // View 2: Spending Limits & Session Rules
  $("btn-generate-session-key").addEventListener("click", () => {
    const fresh = ethers.Wallet.createRandom();
    $("input-session-key").value = fresh.address;
    $("select-existing-session").value = "";
    showBanner(
      "info",
      `Generated fresh address ${shortAddr(fresh.address)}. Use the AI Agents & MCP tab for full 1-click MCP token pairing.`
    );
  });

  $("select-existing-session").addEventListener("change", async (e) => {
    const selected = e.target.value;
    if (!ethers.isAddress(selected) || !state.activeVaultAddress) return;
    state.selectedSessionKey = ethers.getAddress(selected);
    const { vault } = getReadContracts();
    const sView = await vault.getSessionStatus(state.selectedSessionKey);
    populatePolicyFormFromSession(state.selectedSessionKey, sView);
    await refreshLiveState();
  });

  $("form-session-policy").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!e.currentTarget.checkValidity()) return;
    const submitBtn = e.currentTarget.querySelector('button[type="submit"]');

    await withBusy(submitBtn, "Saving Rules...", async () => {
      const vaultAddr = requireActiveVaultAddress();
      const sessionKey = $("input-session-key").value.trim();
      if (!ethers.isAddress(sessionKey)) throw new Error("Invalid session key address.");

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
        throw new Error("Auto-Approve Ceiling cannot exceed Max Per Payment.");
      }

      const signer = await requireSigner();
      const { vault } = getWriteContracts(signer, vaultAddr);
      const tx = await vault.configureSession({
        sessionKey: ethers.getAddress(sessionKey),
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
      });

      showBanner("info", "Saving multi-window session limits on-chain...", tx.hash);
      const receipt = await tx.wait();
      state.selectedSessionKey = ethers.getAddress(sessionKey);
      showBanner("success", `Session rules updated for ${shortAddr(sessionKey)}.`, receipt.hash);
      await refreshLiveState();
      await state.audit.refresh();
    });
  });

  $("btn-revoke-single-session").addEventListener("click", async (e) => {
    await withBusy(e.currentTarget, "Revoking...", async () => {
      const vaultAddr = requireActiveVaultAddress();
      const sessionKey = $("input-session-key").value.trim();
      if (!ethers.isAddress(sessionKey)) throw new Error("Enter a valid session key address to revoke.");

      const signer = await requireSigner();
      const { vault } = getWriteContracts(signer, vaultAddr);
      const tx = await vault.emergencyRevoke(ethers.getAddress(sessionKey));
      showBanner("info", "Revoking session key on-chain...", tx.hash);
      const receipt = await tx.wait();
      showBanner("warning", `Session key ${shortAddr(sessionKey)} revoked.`, receipt.hash);
      await refreshLiveState();
      await state.audit.refresh();
    });
  });

  // View 2: Counterparty Rules & ERC-8004 v2 Inspector
  $("form-erc8004-lookup").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      await inspectReputation($("input-rep-address").value.trim());
    } catch (err) {
      showBanner("error", err.message);
    }
  });

  $("btn-fill-trusted").addEventListener("click", () => {
    $("input-rep-address").value = state.config.trustedMerchantAddress || "";
    if ($("input-rep-address").value) inspectReputation($("input-rep-address").value).catch(() => {});
  });
  $("btn-fill-untrusted").addEventListener("click", () => {
    $("input-rep-address").value = state.config.untrustedMerchantAddress || "";
    if ($("input-rep-address").value) inspectReputation($("input-rep-address").value).catch(() => {});
  });
  $("btn-fill-attacker").addEventListener("click", () => {
    $("input-rep-address").value =
      state.config.attackerAddress || "0x000000000000000000000000000000000000dEaD";
    inspectReputation($("input-rep-address").value).catch(() => {});
  });

  $("btn-allowlist-toggle").addEventListener("click", async (e) => {
    await withBusy(e.currentTarget, "Updating...", async () => {
      const vaultAddr = requireActiveVaultAddress();
      const addr = $("input-rep-address").value.trim();
      if (!ethers.isAddress(addr)) throw new Error("Inspect a valid 0x counterparty address first.");
      const nextVal = !(
        state.inspectedRepState.address?.toLowerCase() === addr.toLowerCase() &&
        state.inspectedRepState.allowlisted
      );
      const signer = await requireSigner();
      const { vault } = getWriteContracts(signer, vaultAddr);
      const tx = await vault.setRecipientAllowlist(ethers.getAddress(addr), nextVal);
      showBanner("info", "Updating vault allowlist...", tx.hash);
      const receipt = await tx.wait();
      showBanner(
        "success",
        `${shortAddr(addr)} ${nextVal ? "added to" : "removed from"} your Vault Allowlist.`,
        receipt.hash
      );
      await inspectReputation(addr);
      await state.audit.refresh();
    });
  });

  $("btn-denylist-toggle").addEventListener("click", async (e) => {
    await withBusy(e.currentTarget, "Updating...", async () => {
      const vaultAddr = requireActiveVaultAddress();
      const addr = $("input-rep-address").value.trim();
      if (!ethers.isAddress(addr)) throw new Error("Inspect a valid 0x counterparty address first.");
      const nextVal = !(
        state.inspectedRepState.address?.toLowerCase() === addr.toLowerCase() &&
        state.inspectedRepState.denylisted
      );
      const signer = await requireSigner();
      const { vault } = getWriteContracts(signer, vaultAddr);
      const tx = await vault.setRecipientDenylist(ethers.getAddress(addr), nextVal);
      showBanner("info", "Updating vault denylist...", tx.hash);
      const receipt = await tx.wait();
      showBanner(
        "warning",
        `${shortAddr(addr)} ${nextVal ? "added to" : "removed from"} your Vault Denylist.`,
        receipt.hash
      );
      await inspectReputation(addr);
      await state.audit.refresh();
    });
  });

  $("btn-give-feedback").addEventListener("click", async (e) => {
    await withBusy(e.currentTarget, "Submitting...", async () => {
      if (!isV2RegistryAvailable()) {
        throw new Error("ERC8004RegistryV2 is awaiting deployment (npm run deploy:v2).");
      }
      const addr = $("input-rep-address").value.trim();
      if (!ethers.isAddress(addr)) throw new Error("Provide a valid 0x counterparty address.");
      const score = Number($("input-rep-score").value.trim());
      const uri = $("input-rep-uri").value.trim() || "/erc8004/verified-feedback.json";

      const signer = await requireSigner();
      const { registry } = getWriteContracts(signer);
      const agentId = await registry.getAgentId(ethers.getAddress(addr));
      if (agentId === 0n) {
        throw new Error("Counterparty is not registered in ERC8004RegistryV2 yet.");
      }

      const tx = await registry.submitVerifiedFeedback(
        agentId,
        score,
        "wardgate-v2",
        "verified-payer",
        uri,
        ethers.id(`${addr}:${score}:${Date.now()}`)
      );
      showBanner("info", "Submitting settlement-verified ERC-8004 v2 feedback...", tx.hash);
      const receipt = await tx.wait();
      showBanner("success", `Verified feedback (${score}/100) recorded on-chain.`, receipt.hash);
      await inspectReputation(addr);
      await refreshLiveState();
    });
  });

  $("btn-register-identity").addEventListener("click", async (e) => {
    await withBusy(e.currentTarget, "Registering...", async () => {
      if (!isV2RegistryAvailable()) {
        throw new Error("ERC8004RegistryV2 is awaiting deployment (npm run deploy:v2).");
      }
      const targetAddr = $("input-rep-address").value.trim();
      const uri = $("input-rep-uri").value.trim() || "/erc8004/agent-identity.json";
      const signer = await requireSigner();
      const caller = await signer.getAddress();
      const { registry } = getWriteContracts(signer);

      const tx =
        ethers.isAddress(targetAddr) && targetAddr.toLowerCase() !== caller.toLowerCase()
          ? await registry.registerFor(ethers.getAddress(targetAddr), uri)
          : await registry.register(uri);

      showBanner("info", "Minting ERC-8004 v2 Identity NFT...", tx.hash);
      const receipt = await tx.wait();
      const inspectTarget = ethers.isAddress(targetAddr) ? targetAddr : caller;
      $("input-rep-address").value = inspectTarget;
      showBanner("success", "ERC-8004 v2 identity registered on QDay Aevum.", receipt.hash);
      await inspectReputation(inspectTarget);
    });
  });

  $("form-erc8004-update").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!e.currentTarget.checkValidity()) return;
    const submitBtn = e.currentTarget.querySelector('button[type="submit"]');

    await withBusy(submitBtn, "Attesting...", async () => {
      if (!isV2RegistryAvailable()) {
        throw new Error("ERC8004RegistryV2 is awaiting deployment (npm run deploy:v2).");
      }
      const addr = $("input-rep-address").value.trim();
      if (!ethers.isAddress(addr)) throw new Error("Provide a valid 0x address to attest.");
      const score = Number($("input-rep-score").value.trim());

      const signer = await requireSigner();
      const { registry } = getWriteContracts(signer);
      const tx = await registry.setAttestedScore(
        ethers.getAddress(addr),
        score,
        "WardGate Auditor Attestation"
      );
      showBanner("info", "Updating protocol attestation score...", tx.hash);
      const receipt = await tx.wait();
      showBanner("success", `Attested score set to ${score}/100 for ${shortAddr(addr)}.`, receipt.hash);
      await inspectReputation(addr);
      await refreshLiveState();
    });
  });

  // View 3: Pending Approvals Refresh & Unlock Verification
  $("btn-refresh-quarantine").addEventListener("click", () => refreshLiveState());

  $("btn-verify-quarantine-unlock").addEventListener("click", async (e) => {
    if (!state.lastApprovedQuarantine) return;
    await withBusy(e.currentTarget, "Verifying...", async () => {
      const { json } = await apiFetch("/api/agent/execute", {
        method: "POST",
        body: {
          mode: "verify_unlock",
          endpoint: state.lastApprovedQuarantine.endpoint || "untrusted",
          txHash: state.lastApprovedQuarantine.txHash,
          taskId: state.lastApprovedQuarantine.taskId,
          vaultAddress: state.lastApprovedQuarantine.vaultAddress,
        },
      });
      if (json.ok) {
        showBanner(
          "success",
          `x402 endpoint returned HTTP ${json.httpStatus} OK using approved Quarantine receipt.`,
          state.lastApprovedQuarantine.txHash
        );
      } else {
        showBanner("error", `Endpoint returned HTTP ${json.httpStatus}.`);
      }
    });
  });

  // View 4: Guided MCP Pairing & Token Generation
  $("form-connect-mcp").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!e.currentTarget.checkValidity()) return;
    const submitBtn = $("btn-create-mcp-agent");

    await withBusy(submitBtn, "Pairing Agent...", async () => {
      const vaultAddr = requireActiveVaultAddress();
      const signer = await requireSigner();
      await ensureSiweAuthenticated();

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
      const expiresAt = BigInt(Math.floor(Date.now() / 1000) + days * 86400);

      if (autoApproveMaxTx > maxPerTx) {
        throw new Error("Auto-Approve Ceiling must be <= Max Per Payment.");
      }

      // 1. Generate scoped ephemeral session keypair in browser
      const sessionWallet = ethers.Wallet.createRandom();

      // 2. Authorize session key on user's smart vault on QDay Aevum
      const { vault } = getWriteContracts(signer, vaultAddr);
      showBanner("info", `Authorize scoped session key ${shortAddr(sessionWallet.address)} in your wallet...`);
      const tx = await vault.configureSession({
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
      });
      showBanner("info", "Confirming session rules on QDay Aevum...", tx.hash);
      await tx.wait();

      // 3. Issue split-secret MCP Bearer token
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

      const res = await apiFetch("/api/agents", {
        method: "POST",
        body: createBody,
      });
      if (!res.ok || !res.json.ok) {
        throw new Error(res.json?.error || "Failed to register MCP agent token.");
      }

      state.selectedSessionKey = sessionWallet.address;
      if (custodyMode === "envelope") {
        $("input-sandbox-mcp-token").value = res.json.mcpToken;
      }

      const displaySnippet =
        custodyMode === "self_custody"
          ? {
              ...res.json.mcpConfigJson,
              selfCustodyLocalSignerNote: {
                vaultAddress: vaultAddr,
                sessionKeyAddress: sessionWallet.address,
                sessionPrivateKeyShowOnce: sessionWallet.privateKey,
              },
            }
          : res.json.mcpConfigJson;

      $("mcp-generated-token").value = res.json.mcpToken;
      $("mcp-generated-json").textContent = JSON.stringify(displaySnippet, null, 2);

      await refreshLiveState();
      await state.audit.refresh();
      $("mcp-token-dialog").showModal();
    });
  });

  $("btn-refresh-agents").addEventListener("click", () => refreshMcpAgents());
  $("btn-copy-mcp-token").addEventListener("click", () =>
    copyText($("mcp-generated-token").value, "MCP Bearer token")
  );
  $("btn-copy-mcp-json").addEventListener("click", () =>
    copyText($("mcp-generated-json").textContent, "MCP JSON configuration")
  );

  // View 5: Audit Filter Pills
  document.querySelectorAll(".filter-pill").forEach((pill) => {
    pill.addEventListener("click", () => {
      document.querySelectorAll(".filter-pill").forEach((p) => p.classList.remove("is-active"));
      pill.classList.add("is-active");
      state.activeAuditFilter = pill.dataset.filter;
      renderAuditTable(state.audit.getEntries());
    });
  });

  // View 6: Sandbox Testbed & Docs Controls
  $("btn-run-trusted").addEventListener("click", (e) =>
    runSandboxFlow({ mode: "trusted_x402" }, e.currentTarget)
  );
  $("btn-run-untrusted").addEventListener("click", (e) =>
    runSandboxFlow({ mode: "untrusted_x402" }, e.currentTarget)
  );
  $("btn-run-inject-amount").addEventListener("click", (e) =>
    runSandboxFlow({ mode: "prompt_injection", attackType: "inflate_amount" }, e.currentTarget)
  );
  $("btn-run-velocity").addEventListener("click", (e) =>
    runSandboxFlow({ mode: "velocity_test" }, e.currentTarget)
  );

  $("btn-clear-trace").addEventListener("click", () => {
    setTraceOutput(
      "",
      "Sandbox Trace Cleared",
      "Trigger any testbed scenario on the left to inspect HTTP 402 headers and QDay Aevum firewall receipts.",
      {}
    );
  });

  const motionToggleBtn = $("btn-toggle-doc-motion");
  const docsPanel = $("view-docs");
  motionToggleBtn?.addEventListener("click", () => {
    const paused = docsPanel.classList.toggle("is-motion-paused");
    motionToggleBtn.textContent = paused ? "Resume Animations" : "Pause Animations";
  });
}

// ============================================================================
// Bootstrap
// ============================================================================

async function boot() {
  initTabs();
  initFormValidationSync();
  loadStoredSiwe();

  try {
    const res = await apiFetch("/api/config");
    if (!res.ok || !res.json.ok) {
      throw new Error(res.json?.error || "Failed to load /api/config");
    }

    state.config = res.json.config;
    if (res.json.auth?.authenticated && res.json.auth?.address) {
      state.siweAuthenticated = true;
      state.siweAddress = res.json.auth.address;
    }

    state.rpcProvider = new ethers.JsonRpcProvider(state.config.rpcUrl, state.config.chainId, {
      staticNetwork: true,
    });

    populateDocsMetadata(state.config);
    if (ethers.isAddress(state.config.trustedMerchantAddress)) {
      $("input-rep-address").value = state.config.trustedMerchantAddress;
    }

    state.wallet = createWalletController(state.config, async (ws) => {
      const prevAddr = state.walletState?.account;
      updateWalletUi(ws);
      if (prevAddr && ws.account && prevAddr.toLowerCase() !== ws.account.toLowerCase()) {
        state.activeVaultAddress = null;
        state.selectedSessionKey = null;
        saveStoredSiwe(null, null);
      }
      await refreshLiveState();
    });

    state.audit = createAuditController({
      config: state.config,
      rpcProvider: state.rpcProvider,
      onUpdate: renderAuditTable,
    });

    bindEvents();
    await state.wallet.tryAutoReconnect();
    await refreshLiveState();
    if (ethers.isAddress($("input-rep-address").value)) {
      await inspectReputation($("input-rep-address").value).catch(() => {});
    }
    state.audit.start();

    setInterval(refreshLiveState, 12000);
    setInterval(() => {
      if (state.cooldownLeft > 0) {
        state.cooldownLeft -= 1;
        $("kpi-session-cooldown").textContent =
          state.cooldownLeft > 0
            ? `${state.cooldownLeft}s locked`
            : `Ready (${state.cooldownRule}s)`;
      }
    }, 1000);
  } catch (err) {
    showBanner("error", `Initialization error: ${err.message}`);
  }
}

boot();
