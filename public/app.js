import { ethers } from "./vendor/ethers.min.js";
import { ERC20_ABI, ERC8004_REGISTRY_ABI, WARDGATE_VAULT_ABI } from "./js/abis.js";
import { createAuditController } from "./js/audit.js";
import { decodeError } from "./js/errors.js";
import { createWalletController } from "./js/wallet.js";

const $ = (id) => document.getElementById(id);

const state = {
  config: null,
  rpcProvider: null,
  wallet: null,
  walletState: null,
  audit: null,
  vaultOwner: null,
  activeAuditFilter: "all",
  lastApprovedQuarantine: null,
  policyLoadedOnce: false,
  cooldownLeft: 0,
  cooldownRule: 15,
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

function explorerAddress(addr) {
  return `${state.config.explorerUrl}/address/${addr}`;
}

function explorerTx(hash) {
  return `${state.config.explorerUrl}/tx/${hash}`;
}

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
    path.setAttribute("d", "M12 9v4m0 4h.01M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z");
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

  // Suppress background toasts while a modal <dialog> is open; flush once dismissed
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

function hideBanner() {
  for (const record of [...activeToasts]) {
    dismissToast(record, { manual: false });
  }
}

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

function getWriteContracts(signer) {
  return {
    vault: new ethers.Contract(state.config.vaultAddress, WARDGATE_VAULT_ABI, signer),
    registry: new ethers.Contract(state.config.registryAddress, ERC8004_REGISTRY_ABI, signer),
    tusd8: new ethers.Contract(state.config.tusd8Address, ERC20_ABI, signer),
  };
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

// Form Accessibility & :user-invalid ARIA Synchronization (per modern-web-guidance)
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
    $("kpi-owner-role").textContent = "Read-Only";
    return;
  }

  connectBtn.hidden = true;
  connectedBox.hidden = false;
  addrText.textContent = shortAddr(ws.account);
  const grad = addressAvatarGradient(ws.account);
  avatar.style.background = grad;
  modalAvatar.style.background = grad;

  chainDot.classList.toggle("is-wrong-chain", !ws.isCorrectNetwork);

  // Strictly hide "Switch to QDay 44005" whenever already on Chain ID 44005
  switchBtn.hidden = Boolean(ws.isCorrectNetwork);

  const isOwner = Boolean(state.vaultOwner && ws.account.toLowerCase() === state.vaultOwner.toLowerCase());
  const roleLabel = isOwner ? "Vault Owner" : "Connected (Non-Owner)";
  $("kpi-owner-role").textContent = roleLabel;

  // Sync Web3 Account Modal fields
  $("modal-wallet-short").textContent = shortAddr(ws.account);
  $("modal-wallet-full").textContent = ws.account;
  $("modal-wallet-role").textContent = ws.isCorrectNetwork ? roleLabel : `Chain ${ws.chainId} (Switch to 44005)`;
  $("modal-wallet-role").className = `pill ${ws.isCorrectNetwork ? "pill-live" : "pill-warning"}`;
  if (state.config?.explorerUrl) {
    $("modal-wallet-explorer").href = explorerAddress(ws.account);
  }
}

async function refreshLiveState() {
  if (!state.config || !state.rpcProvider) return;

  try {
    const { vault, registry, tusd8 } = getReadContracts();
    const agentAddr = state.config.agentSessionAddress;

    const calls = [
      state.rpcProvider.getBlockNumber(),
      vault.owner(),
      vault.vaultBalance(),
      vault.availableBalance(),
      vault.reservedForQuarantine(),
      vault.getPendingQuarantineIds(),
      ethers.isAddress(agentAddr) ? vault.sessions(agentAddr) : null,
      ethers.isAddress(agentAddr) ? vault.getSessionStatus(agentAddr) : null,
      ethers.isAddress(agentAddr) ? state.rpcProvider.getBalance(agentAddr) : 0n,
      ethers.isAddress(state.config.trustedMerchantAddress)
        ? registry.getReputationScore(state.config.trustedMerchantAddress)
        : 0n,
      ethers.isAddress(state.config.untrustedMerchantAddress)
        ? registry.getReputationScore(state.config.untrustedMerchantAddress)
        : 0n,
    ];

    const [
      blockNum,
      vaultOwner,
      vaultTotal,
      vaultAvailable,
      reservedQuarantine,
      pendingIds,
      sessionPolicy,
      sessionStatus,
      agentGas,
      trustedScore,
      untrustedScore,
    ] = await Promise.all(calls);

    state.vaultOwner = vaultOwner;
    $("live-block").textContent = `#${blockNum.toLocaleString()}`;
    $("kpi-vault-available").textContent = fmtUsd(vaultAvailable);
    $("kpi-vault-total").textContent = fmtUsd(vaultTotal);
    $("kpi-quarantine-reserved").textContent = fmtUsd(reservedQuarantine);
    $("kpi-quarantine-count").textContent = String(pendingIds.length);
    $("tab-quarantine-badge").textContent = String(pendingIds.length);

    $("agent-gas-inline").textContent = `${Number(ethers.formatEther(agentGas)).toFixed(4)} tQDAY`;
    $("trusted-score-inline").textContent = String(trustedScore);
    $("untrusted-score-inline").textContent = String(untrustedScore);
    $("doc-score-trusted").textContent = String(trustedScore);
    $("doc-score-untrusted").textContent = String(untrustedScore);

    if (sessionPolicy && sessionStatus) {
      const pill = $("kpi-session-pill");
      pill.textContent = sessionStatus.activeNow ? "Active" : "Revoked / Inactive";
      pill.className = `pill ${sessionStatus.activeNow ? "pill-success" : "pill-danger"}`;

      $("kpi-session-remaining").textContent = `${fmtUsd(sessionStatus.remainingToday)} left`;
      $("kpi-session-spent").textContent = fmtUsd(sessionStatus.effectiveSpentToday);
      $("kpi-session-cap").textContent = fmtUsd(sessionPolicy.dailyCap);

      const cooldownRem = Number(sessionStatus.cooldownRemaining);
      state.cooldownLeft = cooldownRem;
      state.cooldownRule = Number(sessionPolicy.cooldownSeconds);
      $("kpi-session-cooldown").textContent =
        cooldownRem > 0 ? `${cooldownRem}s locked` : `Ready (${sessionPolicy.cooldownSeconds}s rule)`;
      $("cooldown-policy-inline").textContent = String(sessionPolicy.cooldownSeconds);

      const pct =
        sessionPolicy.dailyCap > 0n
          ? Math.min(100, Number((sessionStatus.effectiveSpentToday * 100n) / sessionPolicy.dailyCap))
          : 0;
      $("kpi-cap-fill").style.width = `${pct}%`;

      if (!state.policyLoadedOnce) {
        state.policyLoadedOnce = true;
        $("input-session-key").value = agentAddr;
        $("input-max-per-tx").value = ethers.formatUnits(sessionPolicy.maxPerTx, 6);
        $("input-daily-cap").value = ethers.formatUnits(sessionPolicy.dailyCap, 6);
        $("input-cooldown").value = String(sessionPolicy.cooldownSeconds);
        $("input-min-rep").value = String(sessionPolicy.minReputationScore);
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
      const usdFmt = fmtUsd(balUsd);
      $("kpi-wallet-tqday").textContent = qdayFmt;
      $("kpi-wallet-tusd8").textContent = usdFmt;
      $("wallet-capsule-balance").textContent = usdFmt;
      $("modal-bal-tusd8").textContent = usdFmt;
      $("modal-bal-tqday").textContent = qdayFmt;
      updateWalletUi(state.wallet.getState());
    } else {
      $("kpi-wallet-tqday").textContent = "— tQDAY";
      $("kpi-wallet-tusd8").textContent = "Connect wallet";
      $("wallet-capsule-balance").textContent = "— tUSD8";
      $("modal-bal-tusd8").textContent = "— tUSD8";
      $("modal-bal-tqday").textContent = "— tQDAY";
    }

    await refreshQuarantineTable(pendingIds);
    await updateIntentPreview();
  } catch (err) {
    console.error("Live RPC refresh error:", err);
  }
}

async function refreshQuarantineTable(pendingIds = null) {
  const tbody = $("quarantine-tbody");
  const { vault, registry } = getReadContracts();

  try {
    const ids = pendingIds ?? (await vault.getPendingQuarantineIds());
    $("tab-quarantine-badge").textContent = String(ids.length);
    $("kpi-quarantine-count").textContent = String(ids.length);

    tbody.textContent = "";
    if (ids.length === 0) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 7;
      td.className = "empty-cell";
      td.textContent = "No pending quarantined payments. Execute an Untrusted x402 call to test live Quarantine Escrow.";
      tr.append(td);
      tbody.append(tr);
      return;
    }

    const rows = await Promise.all(
      ids.map(async (qId) => {
        const [payment, meta] = await vault.getQuarantineItem(qId);
        const liveScore = await registry.getReputationScore(payment.recipient);
        return { qId, payment, meta, liveScore };
      })
    );

    for (const row of rows) {
      const tr = document.createElement("tr");

      const th = document.createElement("th");
      th.scope = "row";
      th.textContent = `#${row.qId.toString()}`;

      const tdRec = document.createElement("td");
      const recLink = document.createElement("a");
      recLink.href = explorerAddress(row.payment.recipient);
      recLink.target = "_blank";
      recLink.rel = "noopener noreferrer";
      recLink.className = "mono-link";
      recLink.textContent = shortAddr(row.payment.recipient);
      tdRec.append(recLink);

      const tdScore = document.createElement("td");
      const scorePill = document.createElement("span");
      scorePill.className = "pill pill-warning";
      scorePill.textContent = `${row.liveScore}/100 (min ${row.meta.minRequiredScore})`;
      tdScore.append(scorePill);

      const tdAmt = document.createElement("td");
      tdAmt.textContent = fmtUsd(row.payment.amount);

      const tdSess = document.createElement("td");
      tdSess.className = "mono";
      tdSess.textContent = shortAddr(row.payment.sessionKey);

      const tdStatus = document.createElement("td");
      const stPill = document.createElement("span");
      stPill.className = "pill pill-warning";
      stPill.textContent = "Pending Owner";
      tdStatus.append(stPill);

      const tdActions = document.createElement("td");
      const btnWrap = document.createElement("div");
      btnWrap.className = "button-row";

      const approveBtn = document.createElement("button");
      approveBtn.type = "button";
      approveBtn.className = "btn btn-primary btn-xs";
      approveBtn.textContent = "Approve";
      approveBtn.addEventListener("click", () => handleResolveQuarantine(row.qId, true, row.meta.taskId, approveBtn));

      const rejectBtn = document.createElement("button");
      rejectBtn.type = "button";
      rejectBtn.className = "btn btn-danger-outline btn-xs";
      rejectBtn.textContent = "Reject";
      rejectBtn.addEventListener("click", () => handleResolveQuarantine(row.qId, false, row.meta.taskId, rejectBtn));

      btnWrap.append(approveBtn, rejectBtn);
      tdActions.append(btnWrap);

      tr.append(th, tdRec, tdScore, tdAmt, tdSess, tdStatus, tdActions);
      tbody.append(tr);
    }
  } catch (err) {
    tbody.textContent = "";
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 7;
    td.className = "empty-cell";
    td.textContent = `Error loading quarantine queue: ${err.message}`;
    tr.append(td);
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
    td.textContent = "No matching events recorded yet.";
    tr.append(td);
    tbody.append(tr);
    return;
  }

  for (const item of filtered) {
    const tr = document.createElement("tr");

    const th = document.createElement("th");
    th.scope = "row";
    const pill = document.createElement("span");
    pill.className = `pill pill-${item.severity === "neutral" ? "info" : item.severity}`;
    pill.textContent = item.label;
    th.append(pill);

    const tdBlock = document.createElement("td");
    tdBlock.className = "mono";
    tdBlock.textContent = item.blockNumber ? `#${item.blockNumber}` : "—";

    const tdSummary = document.createElement("td");
    tdSummary.textContent = item.summary;

    const tdLink = document.createElement("td");
    if (item.explorerUrl && item.txHash) {
      const a = document.createElement("a");
      a.href = item.explorerUrl;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.className = "mono-link";
      const span = document.createElement("span");
      span.textContent = shortAddr(item.txHash);
      a.append(span, createExternalArrowSvg());
      tdLink.append(a);
    } else {
      tdLink.className = "muted";
      tdLink.textContent = "—";
    }

    tr.append(th, tdBlock, tdSummary, tdLink);
    tbody.append(tr);
  }
}

async function handleResolveQuarantine(qId, approve, taskId, btn) {
  btn.disabled = true;
  try {
    const signer = await requireSigner();
    const { vault } = getWriteContracts(signer);
    showBanner("info", `${approve ? "Approving" : "Rejecting"} Quarantine #${qId} on QDay Aevum...`);

    const tx = approve ? await vault.approveQuarantined(qId) : await vault.rejectQuarantined(qId);
    const receipt = await tx.wait();

    showBanner(
      approve ? "success" : "info",
      `Quarantine #${qId} ${approve ? "approved and settled in tUSD8" : "rejected and unlocked back to vault"} (block #${receipt.blockNumber}).`,
      tx.hash
    );

    if (approve) {
      state.lastApprovedQuarantine = { qId: qId.toString(), txHash: tx.hash, taskId };
      $("quarantine-unlock-detail").textContent =
        `Approval tx ${shortAddr(tx.hash)} emitted PaymentExecuted. Click below to prove /api/x402/untrusted now unlocks HTTP 200 OK.`;
      $("quarantine-unlock-box").hidden = false;
    }

    await refreshLiveState();
    await state.audit.refresh();
  } catch (err) {
    const decoded = decodeError(err);
    showBanner("error", `${decoded.title}: ${decoded.detail}`);
  } finally {
    btn.disabled = false;
  }
}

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

  const taskId = computeTaskId(rawTask);
  $("preview-task-id").textContent = taskId || "—";

  if (!taskId || !ethers.isAddress(recipient) || !amountStr || Number(amountStr) <= 0) {
    $("preview-intent-hash").textContent = "—";
    $("preview-intent-status").textContent = "Enter valid inputs";
    $("preview-intent-status").className = "pill";
    return null;
  }

  const amountUnits = ethers.parseUnits(amountStr, 6);
  const intentHash = ethers.keccak256(
    ethers.AbiCoder.defaultAbiCoder().encode(
      ["bytes32", "address", "uint256"],
      [taskId, ethers.getAddress(recipient), amountUnits]
    )
  );
  $("preview-intent-hash").textContent = intentHash;

  try {
    const { vault } = getReadContracts();
    const isApproved = await vault.approvedIntents(intentHash);
    $("preview-intent-status").textContent = isApproved ? "Approved On-Chain" : "Not Approved";
    $("preview-intent-status").className = `pill ${isApproved ? "pill-success" : "pill-warning"}`;
  } catch {
    $("preview-intent-status").textContent = "—";
  }

  return { taskId, recipient: ethers.getAddress(recipient), amountUnits, intentHash };
}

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

  showBanner("info", `Signing on-chain approveIntent(${shortAddr(intentHash)}) with Vault Owner wallet...`);
  const tx = await vault.approveIntent(intentHash);
  const receipt = await tx.wait();
  showBanner("success", `Intent approved on-chain (block #${receipt.blockNumber}). Dispatching autonomous agent...`, tx.hash);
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
  btn.disabled = true;
  try {
    const label = `trusted-x402-${Date.now()}`;
    const amountUnits = state.config.pricing.trustedUnits;
    const approval = await approveIntentFromOwner(label, state.config.trustedMerchantAddress, amountUnits);

    setTraceOutput("info", "Autonomous Agent Executing Trusted x402 Flow...", "Calling /api/x402/trusted -> 402 -> WardGateVault -> 200 OK...", { approval });
    const result = await postAgentExecution({ mode: "trusted_x402", taskId: approval.taskId });

    if (result.outcome === "executed") {
      setTraceOutput(
        "success",
        "Trusted x402 Settled & Data Unlocked (HTTP 200 OK)",
        `Autonomous agent settled ${state.config.pricing.trustedFormatted} tUSD8 on QDay Aevum (block #${result.blockNumber}) and unlocked verified live telemetry.`,
        result,
        result.txHash
      );
      showBanner("success", "Trusted x402 payment executed and API unlocked!", result.txHash);
    } else if (result.outcome === "quarantined") {
      setTraceOutput("warning", "Payment Routed to Quarantine Escrow", "Merchant score fell below policy minimum.", result, result.txHash);
      showBanner("warning", `Payment quarantined (#${result.quarantine?.qId}).`, result.txHash);
    } else {
      const e = result.error || { code: "Revert", title: "Execution Blocked", detail: "Transaction reverted." };
      state.audit.recordRevertTelemetry({
        ...e,
        txHash: result.revertedTx?.txHash,
        explorerUrl: result.revertedTx?.explorerUrl,
        blockNumber: result.revertedTx?.blockNumber,
      });
      setTraceOutput("danger", `${e.title} (${e.code})`, e.detail, result, result.revertedTx?.txHash);
      showBanner("error", `${e.title}: ${e.detail}`, result.revertedTx?.txHash);
    }

    await refreshLiveState();
    await state.audit.refresh();
  } catch (err) {
    const decoded = decodeError(err);
    showBanner("error", `${decoded.title}: ${decoded.detail}`);
  } finally {
    btn.disabled = false;
  }
}

async function runScenarioUntrusted() {
  const btn = $("btn-run-untrusted");
  btn.disabled = true;
  try {
    const label = `untrusted-x402-${Date.now()}`;
    const amountUnits = state.config.pricing.untrustedUnits;
    const approval = await approveIntentFromOwner(label, state.config.untrustedMerchantAddress, amountUnits);

    setTraceOutput("info", "Autonomous Agent Executing Untrusted x402 Flow...", "Testing ERC-8004 trust gate & Quarantine Escrow on QDay Aevum...", { approval });
    const result = await postAgentExecution({ mode: "untrusted_x402", taskId: approval.taskId });

    if (result.outcome === "quarantined") {
      setTraceOutput(
        "warning",
        `Quarantined On-Chain (Queue #${result.quarantine?.qId}) — Funds NOT Transferred`,
        `Merchant ERC-8004 score (${result.quarantine?.recipientScore}/100) < minimum (${result.quarantine?.minRequiredScore}/100). Open Quarantine Queue tab to Approve or Reject.`,
        result,
        result.txHash
      );
      showBanner("warning", `Payment quarantined on-chain (Queue #${result.quarantine?.qId}). Zero tUSD8 transferred.`, result.txHash);
    } else if (result.outcome === "executed") {
      setTraceOutput("success", "Untrusted Endpoint Settled (Policy Threshold Met)", "Merchant score satisfied current minReputationScore.", result, result.txHash);
      showBanner("success", "Payment executed.", result.txHash);
    } else {
      const e = result.error || { code: "Revert", title: "Blocked", detail: "Reverted." };
      state.audit.recordRevertTelemetry({
        ...e,
        txHash: result.revertedTx?.txHash,
        explorerUrl: result.revertedTx?.explorerUrl,
        blockNumber: result.revertedTx?.blockNumber,
      });
      setTraceOutput("danger", `${e.title} (${e.code})`, e.detail, result, result.revertedTx?.txHash);
      showBanner("error", `${e.title}: ${e.detail}`, result.revertedTx?.txHash);
    }

    await refreshLiveState();
    await state.audit.refresh();
  } catch (err) {
    const decoded = decodeError(err);
    showBanner("error", `${decoded.title}: ${decoded.detail}`);
  } finally {
    btn.disabled = false;
  }
}

async function runScenarioPromptInjection(attackType) {
  const btn = attackType === "inflate_amount" ? $("btn-run-inject-amount") : $("btn-run-inject-recipient");
  btn.disabled = true;
  try {
    const label = `prompt-inject-${attackType}-${Date.now()}`;
    const approvedUnits = state.config.pricing.trustedUnits;
    const approval = await approveIntentFromOwner(label, state.config.trustedMerchantAddress, approvedUnits);

    setTraceOutput(
      "info",
      "Executing Live Indirect Prompt-Injection Attack Test...",
      `Owner approved ${state.config.pricing.trustedFormatted} tUSD8 to Trusted Merchant; tampered payload is now broadcast live to WardGateVault on QDay Aevum...`,
      { approval, attackType }
    );

    const result = await postAgentExecution({
      mode: "prompt_injection",
      attackType,
      taskId: approval.taskId,
      approvedAmountUnits: approvedUnits,
    });

    const e = result.error || { code: "IntentMismatch", title: "Attack Blocked", detail: "Tampered payload rejected." };
    state.audit.recordRevertTelemetry({
      ...e,
      txHash: result.revertedTx?.txHash,
      explorerUrl: result.revertedTx?.explorerUrl,
      blockNumber: result.revertedTx?.blockNumber,
    });

    setTraceOutput(
      result.blocked ? "success" : "danger",
      result.blocked ? `Prompt Injection Deterministically Blocked (${e.code})` : "Unexpected Outcome",
      e.detail,
      result,
      result.revertedTx?.txHash
    );
    showBanner(result.blocked ? "success" : "error", `Firewall blocked injection: ${e.code}`, result.revertedTx?.txHash);
    await state.audit.refresh();
  } catch (err) {
    const decoded = decodeError(err);
    showBanner("error", `${decoded.title}: ${decoded.detail}`);
  } finally {
    btn.disabled = false;
  }
}

async function runScenarioVelocity() {
  const btn = $("btn-run-velocity");
  btn.disabled = true;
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
      setTraceOutput(
        "info",
        "Step 1/2: Executing Initial Payment to Arm Cooldown Window...",
        "Submitting valid payment first, then immediately firing a rapid retry inside cooldownSeconds...",
        { approval }
      );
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
      setTraceOutput(
        result.error.code === "CooldownActive" ? "success" : "warning",
        `${result.error.title} (${result.error.code})`,
        result.error.detail,
        result,
        result.revertedTx?.txHash
      );
      showBanner(
        result.error.code === "CooldownActive" ? "success" : "warning",
        `${result.error.title}: ${result.error.detail}`,
        result.revertedTx?.txHash
      );
    } else {
      setTraceOutput("info", "Velocity Probe Result", "Transaction completed.", result, result.txHash);
    }
    await refreshLiveState();
    await state.audit.refresh();
  } catch (err) {
    const decoded = decodeError(err);
    showBanner("error", `${decoded.title}: ${decoded.detail}`);
  } finally {
    btn.disabled = false;
  }
}

async function inspectErc8004(address) {
  const { registry } = getReadContracts();
  const details = await registry.getReputationDetails(ethers.getAddress(address));
  $("rep-registered").textContent = details.registered ? "Yes (ERC-721)" : "Unregistered";
  $("rep-agent-id").textContent = details.registered ? `#${details.agentId.toString()}` : "None";
  $("rep-score").textContent = `${details.score}/100`;
  $("rep-feedback").textContent = `${details.activeFeedbackCount}/${details.totalFeedbackCount}`;
  $("rep-uri").textContent = details.agentURI || "—";
  if (details.registered) {
    $("input-rep-score").value = String(details.score);
  }
}

function wireCopyButton(btnId, getValue, label) {
  const btn = $(btnId);
  btn.addEventListener("click", async () => {
    const val = getValue();
    if (!val) return;
    try {
      await navigator.clipboard.writeText(val);
      const prev = btn.textContent;
      btn.textContent = "Copied!";
      setTimeout(() => {
        btn.textContent = prev;
      }, 1400);
      showBanner("info", `Copied ${label} address: ${val}`);
    } catch {
      showBanner("info", `${label}: ${val}`);
    }
  });
}

function wireEvents() {
  // Navigation Tabs (scroll selected tab into view inside horizontal scroller)
  document.querySelectorAll(".nav-tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      const target = tab.dataset.view;
      document.querySelectorAll(".nav-tab").forEach((t) => {
        const active = t === tab;
        t.classList.toggle("is-active", active);
        if (active) t.setAttribute("aria-current", "page");
        else t.removeAttribute("aria-current");
      });
      document.querySelectorAll(".view-panel").forEach((panel) => {
        panel.hidden = panel.id !== `view-${target}`;
      });
      tab.scrollIntoView({ block: "nearest", inline: "nearest", container: "nearest" });
    });
  });

  // Documentation Pause / Play Motion Button (per modern-web-guidance motion WCAG 2.2.2)
  $("btn-toggle-doc-motion").addEventListener("click", () => {
    const docsPanel = $("view-docs");
    const btn = $("btn-toggle-doc-motion");
    const nowPaused = docsPanel.getAttribute("data-motion-paused") !== "true";
    if (nowPaused) {
      docsPanel.setAttribute("data-motion-paused", "true");
      btn.textContent = "Play Animations";
    } else {
      docsPanel.removeAttribute("data-motion-paused");
      btn.textContent = "Pause Animations";
    }
  });

  // Documentation copy buttons
  wireCopyButton("btn-copy-vault", () => state.config?.vaultAddress, "WardGateVault");
  wireCopyButton("btn-copy-registry", () => state.config?.registryAddress, "ERC8004Registry");
  wireCopyButton("btn-copy-tusd8", () => state.config?.tusd8Address, "tUSD8");
  wireCopyButton("btn-copy-agent", () => state.config?.agentSessionAddress, "Agent Session Key");
  wireCopyButton("btn-copy-trusted", () => state.config?.trustedMerchantAddress, "Trusted Merchant");
  wireCopyButton("btn-copy-untrusted", () => state.config?.untrustedMerchantAddress, "Untrusted Merchant");

  // Audit Filter Pills
  document.querySelectorAll(".filter-pill").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.activeAuditFilter = btn.dataset.filter;
      document.querySelectorAll(".filter-pill").forEach((p) => p.classList.toggle("is-active", p === btn));
      if (state.audit) renderAuditTable(state.audit.getEntries());
    });
  });

  $("btn-refresh-all").addEventListener("click", async () => {
    const policyForm = $("form-session-policy");
    if (!policyForm.contains(document.activeElement)) {
      state.policyLoadedOnce = false;
    }
    await refreshLiveState();
    if (state.audit) await state.audit.refresh();
    showBanner("info", "Live QDay Aevum state refreshed.");
  });
  $("btn-refresh-quarantine").addEventListener("click", () => refreshQuarantineTable());
  $("btn-clear-trace").addEventListener("click", () => {
    setTraceOutput("", "Trace Cleared", "Trigger any live scenario to inspect real QDay Aevum execution.", {});
  });

  $("btn-connect").addEventListener("click", async () => {
    const connectBtn = $("btn-connect");
    const connectLabel = $("btn-connect-label");
    connectBtn.disabled = true;
    connectLabel.textContent = "Connecting...";
    try {
      await state.wallet.connect();
      await refreshLiveState();
      showBanner("success", `Wallet connected on QDay Aevum (44005): ${shortAddr(state.wallet.getState().account)}`);
    } catch (err) {
      const decoded = decodeError(err);
      showBanner("error", `${decoded.title}: ${decoded.detail}`);
      updateWalletUi(state.wallet.getState());
    } finally {
      connectBtn.disabled = false;
    }
  });

  const walletModal = $("wallet-account-dialog");
  if (!("closedBy" in HTMLDialogElement.prototype)) {
    const outside = (e, dlg) => {
      const r = dlg.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    let pressedOutside = false;
    walletModal.addEventListener("pointerdown", (e) => {
      pressedOutside = outside(e, walletModal);
    });
    walletModal.addEventListener("pointerup", (e) => {
      if (pressedOutside && outside(e, walletModal)) walletModal.close();
    });
  }
  walletModal.addEventListener("close", () => {
    walletModal.returnValue = "";
  });

  $("btn-wallet-account").addEventListener("click", () => {
    if (!state.walletState?.connected) return;
    walletModal.showModal();
  });

  wireCopyButton("btn-modal-copy-addr", () => state.walletState?.account, "Connected Wallet");

  async function performWalletDisconnect() {
    if (walletModal.open) walletModal.close();
    await state.wallet.disconnect();
    await refreshLiveState();
    showBanner("info", "Wallet disconnected from WardGate console.");
  }

  $("btn-disconnect").addEventListener("click", performWalletDisconnect);
  $("btn-modal-disconnect").addEventListener("click", performWalletDisconnect);

  $("btn-switch-net").addEventListener("click", async () => {
    try {
      await state.wallet.switchNetwork();
      await refreshLiveState();
      showBanner("success", "Switched wallet to QDay Aevum Testnet (44005).");
    } catch (err) {
      const decoded = decodeError(err);
      showBanner("error", `${decoded.title}: ${decoded.detail}`);
    }
  });

  // Scenarios
  $("btn-run-trusted").addEventListener("click", runScenarioTrusted);
  $("btn-run-untrusted").addEventListener("click", runScenarioUntrusted);
  $("btn-run-inject-recipient").addEventListener("click", () => runScenarioPromptInjection("hijack_recipient"));
  $("btn-run-inject-amount").addEventListener("click", () => runScenarioPromptInjection("inflate_amount"));
  $("btn-run-velocity").addEventListener("click", runScenarioVelocity);

  $("btn-verify-quarantine-unlock").addEventListener("click", async () => {
    if (!state.lastApprovedQuarantine) return;
    const btn = $("btn-verify-quarantine-unlock");
    btn.disabled = true;
    try {
      const result = await postAgentExecution({
        mode: "verify_unlock",
        endpoint: "untrusted",
        txHash: state.lastApprovedQuarantine.txHash,
        taskId: state.lastApprovedQuarantine.taskId,
      });
      setTraceOutput(
        result.ok ? "success" : "danger",
        result.ok
          ? "Quarantined x402 Endpoint Unlocked (HTTP 200 OK)"
          : `Unlock Returned HTTP ${result.httpStatus}`,
        "Verified live on-chain PaymentExecuted emitted by approveQuarantined().",
        result,
        state.lastApprovedQuarantine.txHash
      );
      showBanner(
        result.ok ? "success" : "error",
        result.ok
          ? "Verified: /api/x402/untrusted unlocked HTTP 200 OK using your Quarantine Approval tx!"
          : "Unlock verification failed.",
        state.lastApprovedQuarantine.txHash
      );
      document.querySelector('.nav-tab[data-view="agent"]').click();
    } catch (err) {
      showBanner("error", err.message);
    } finally {
      btn.disabled = false;
    }
  });

  // Deposit Form
  $("form-deposit").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!e.target.reportValidity()) return;
    try {
      const amountUnits = ethers.parseUnits($("input-deposit-amount").value.trim(), 6);
      const signer = await requireSigner();
      const { tusd8, vault } = getWriteContracts(signer);
      const ownerAddr = await signer.getAddress();

      const allowance = await tusd8.allowance(ownerAddr, state.config.vaultAddress);
      if (allowance < amountUnits) {
        showBanner("info", `Approving ${fmtUsd(amountUnits)} allowance for WardGateVault...`);
        const appTx = await tusd8.approve(state.config.vaultAddress, amountUnits);
        await appTx.wait();
      }

      showBanner("info", `Depositing ${fmtUsd(amountUnits)} into WardGateVault...`);
      const tx = await vault.deposit(amountUnits);
      const receipt = await tx.wait();
      showBanner("success", `Deposited ${fmtUsd(amountUnits)} (block #${receipt.blockNumber}).`, tx.hash);
      $("input-deposit-amount").value = "";
      await refreshLiveState();
      await state.audit.refresh();
    } catch (err) {
      const decoded = decodeError(err);
      showBanner("error", `${decoded.title}: ${decoded.detail}`);
    }
  });

  // Withdraw Form
  $("form-withdraw").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!e.target.reportValidity()) return;
    try {
      const amountUnits = ethers.parseUnits($("input-withdraw-amount").value.trim(), 6);
      const signer = await requireSigner();
      const { vault } = getWriteContracts(signer);

      showBanner("info", `Withdrawing ${fmtUsd(amountUnits)} from WardGateVault...`);
      const tx = await vault.withdraw(amountUnits);
      const receipt = await tx.wait();
      showBanner("success", `Withdrew ${fmtUsd(amountUnits)} (block #${receipt.blockNumber}).`, tx.hash);
      $("input-withdraw-amount").value = "";
      await refreshLiveState();
      await state.audit.refresh();
    } catch (err) {
      const decoded = decodeError(err);
      showBanner("error", `${decoded.title}: ${decoded.detail}`);
    }
  });

  // Session Policy Form
  $("form-session-policy").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!e.target.reportValidity()) return;
    try {
      const sessionKey = ethers.getAddress($("input-session-key").value.trim());
      const maxPerTx = ethers.parseUnits($("input-max-per-tx").value.trim(), 6);
      const dailyCap = ethers.parseUnits($("input-daily-cap").value.trim(), 6);
      const cooldown = BigInt($("input-cooldown").value.trim());
      const minRep = Number($("input-min-rep").value.trim());
      const expiryDays = BigInt($("input-expiry-days").value.trim());

      const latestBlock = await state.rpcProvider.getBlock("latest");
      const expiresAt = BigInt(latestBlock.timestamp) + expiryDays * 86400n;

      const signer = await requireSigner();
      const { vault } = getWriteContracts(signer);
      showBanner("info", "Updating scoped SessionPolicy on QDay Aevum...");
      const tx = await vault.configureSession(sessionKey, expiresAt, cooldown, minRep, maxPerTx, dailyCap);
      const receipt = await tx.wait();
      showBanner("success", `Session policy saved on-chain (block #${receipt.blockNumber}).`, tx.hash);
      await refreshLiveState();
      await state.audit.refresh();
    } catch (err) {
      const decoded = decodeError(err);
      showBanner("error", `${decoded.title}: ${decoded.detail}`);
    }
  });

  // Emergency Kill-Switch Modal Dialog (per modern-web-guidance dialog guide)
  const killDialog = $("kill-switch-dialog");
  $("btn-open-kill-switch").addEventListener("click", () => {
    $("dialog-session-key").textContent =
      $("input-session-key").value.trim() || state.config?.agentSessionAddress || "—";
    killDialog.showModal();
  });

  killDialog.addEventListener("close", async () => {
    const choice = killDialog.returnValue;
    killDialog.returnValue = "";
    if (choice !== "confirm") return;

    try {
      const sessionKey = ethers.getAddress(
        $("input-session-key").value.trim() || state.config.agentSessionAddress
      );
      const signer = await requireSigner();
      const { vault } = getWriteContracts(signer);
      showBanner("warning", `Broadcasting Emergency Kill-Switch for ${shortAddr(sessionKey)}...`);
      const tx = await vault.emergencyRevoke(sessionKey);
      const receipt = await tx.wait();
      showBanner("error", `EMERGENCY KILL-SWITCH ACTIVATED — Session ${shortAddr(sessionKey)} revoked (block #${receipt.blockNumber}).`, tx.hash);
      await refreshLiveState();
      await state.audit.refresh();
    } catch (err) {
      const decoded = decodeError(err);
      showBanner("error", `${decoded.title}: ${decoded.detail}`);
    }
  });

  // Intent Binding Studio
  ["input-intent-task", "input-intent-recipient", "input-intent-amount"].forEach((id) => {
    $(id).addEventListener("input", () => updateIntentPreview());
  });

  $("form-intent").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!e.target.reportValidity()) return;
    try {
      const preview = await updateIntentPreview();
      if (!preview) return;
      const signer = await requireSigner();
      const { vault } = getWriteContracts(signer);
      showBanner("info", `Approving intent hash ${shortAddr(preview.intentHash)} on QDay Aevum...`);
      const tx = await vault.approveIntent(preview.intentHash);
      const receipt = await tx.wait();
      showBanner("success", `Intent approved on-chain (block #${receipt.blockNumber}).`, tx.hash);
      await updateIntentPreview();
      await state.audit.refresh();
    } catch (err) {
      const decoded = decodeError(err);
      showBanner("error", `${decoded.title}: ${decoded.detail}`);
    }
  });

  $("btn-revoke-intent").addEventListener("click", async () => {
    try {
      const preview = await updateIntentPreview();
      if (!preview) return;
      const signer = await requireSigner();
      const { vault } = getWriteContracts(signer);
      const tx = await vault.revokeIntent(preview.intentHash);
      const receipt = await tx.wait();
      showBanner("info", `Intent revoked on-chain (block #${receipt.blockNumber}).`, tx.hash);
      await updateIntentPreview();
      await state.audit.refresh();
    } catch (err) {
      const decoded = decodeError(err);
      showBanner("error", `${decoded.title}: ${decoded.detail}`);
    }
  });

  $("btn-exec-direct-intent").addEventListener("click", async () => {
    try {
      const preview = await updateIntentPreview();
      if (!preview) return;
      const result = await postAgentExecution({
        mode: "direct_payment",
        taskId: preview.taskId,
        recipient: preview.recipient,
        amountUnits: preview.amountUnits.toString(),
      });
      document.querySelector('.nav-tab[data-view="agent"]').click();
      if (result.outcome === "executed") {
        setTraceOutput("success", "Direct Agent Payment Settled", `Paid ${fmtUsd(preview.amountUnits)} to ${shortAddr(preview.recipient)}.`, result, result.txHash);
        showBanner("success", "Direct agent payment executed!", result.txHash);
      } else if (result.outcome === "quarantined") {
        setTraceOutput("warning", `Payment Quarantined (#${result.quarantine?.qId})`, "Recipient score is below policy minimum.", result, result.txHash);
        showBanner("warning", `Payment quarantined (#${result.quarantine?.qId}).`, result.txHash);
      } else if (result.error) {
        state.audit.recordRevertTelemetry({
          ...result.error,
          txHash: result.revertedTx?.txHash,
          explorerUrl: result.revertedTx?.explorerUrl,
          blockNumber: result.revertedTx?.blockNumber,
        });
        setTraceOutput("danger", `${result.error.title} (${result.error.code})`, result.error.detail, result, result.revertedTx?.txHash);
        showBanner("error", `${result.error.title}: ${result.error.detail}`, result.revertedTx?.txHash);
      }
      await refreshLiveState();
      await state.audit.refresh();
    } catch (err) {
      const decoded = decodeError(err);
      showBanner("error", `${decoded.title}: ${decoded.detail}`);
    }
  });

  // ERC-8004 Inspector & Updater
  $("form-erc8004-lookup").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!e.target.reportValidity()) return;
    try {
      await inspectErc8004($("input-rep-address").value.trim());
    } catch (err) {
      const decoded = decodeError(err);
      showBanner("error", `${decoded.title}: ${decoded.detail}`);
    }
  });

  $("btn-fill-trusted").addEventListener("click", () => {
    $("input-rep-address").value = state.config.trustedMerchantAddress;
    inspectErc8004(state.config.trustedMerchantAddress);
  });
  $("btn-fill-untrusted").addEventListener("click", () => {
    $("input-rep-address").value = state.config.untrustedMerchantAddress;
    inspectErc8004(state.config.untrustedMerchantAddress);
  });
  $("btn-fill-attacker").addEventListener("click", () => {
    $("input-rep-address").value = state.config.attackerAddress;
    inspectErc8004(state.config.attackerAddress);
  });

  $("form-erc8004-update").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!e.target.reportValidity()) return;
    try {
      const addr = ethers.getAddress($("input-rep-address").value.trim());
      const score = Number($("input-rep-score").value.trim());
      const signer = await requireSigner();
      const { registry } = getWriteContracts(signer);
      showBanner("info", `Updating ERC-8004 score for ${shortAddr(addr)} to ${score}/100...`);
      const tx = await registry.setScore(addr, score, "owner_console_update");
      const receipt = await tx.wait();
      showBanner("success", `ERC-8004 score updated to ${score}/100 (block #${receipt.blockNumber}).`, tx.hash);
      await inspectErc8004(addr);
      await refreshLiveState();
      await state.audit.refresh();
    } catch (err) {
      const decoded = decodeError(err);
      showBanner("error", `${decoded.title}: ${decoded.detail}`);
    }
  });

  $("btn-give-feedback").addEventListener("click", async () => {
    try {
      const addr = ethers.getAddress($("input-rep-address").value.trim());
      const score = Number($("input-rep-score").value.trim());
      if (Number.isNaN(score) || score < 0 || score > 100) {
        throw new Error("Score must be between 0 and 100.");
      }
      const { registry: readReg } = getReadContracts();
      const agentId = await readReg.getAgentId(addr);
      if (agentId === 0n) {
        throw new Error("Register ERC-8004 Identity for this address before submitting client feedback.");
      }

      const signer = await requireSigner();
      const { registry } = getWriteContracts(signer);
      const uri = $("input-rep-uri").value.trim() || "/erc8004/trusted-oracle.json";
      const fbHash = ethers.id(`feedback-${addr}-${score}-${Date.now()}`);

      showBanner("info", `Submitting on-chain ERC-8004 feedback (${score}/100) for Identity #${agentId}...`);
      const tx = await registry.giveFeedback(agentId, score, "x402", "settlement", uri, fbHash);
      const receipt = await tx.wait();
      showBanner("success", `ERC-8004 client feedback recorded on-chain (block #${receipt.blockNumber}).`, tx.hash);
      await inspectErc8004(addr);
      await refreshLiveState();
      await state.audit.refresh();
    } catch (err) {
      const decoded = decodeError(err);
      showBanner("error", `${decoded.title}: ${decoded.detail}`);
    }
  });

  $("btn-register-identity").addEventListener("click", async () => {
    try {
      const addr = ethers.getAddress($("input-rep-address").value.trim());
      const uri = $("input-rep-uri").value.trim() || "/erc8004/trusted-oracle.json";
      const signer = await requireSigner();
      const { registry } = getWriteContracts(signer);
      showBanner("info", `Registering ERC-8004 ERC-721 identity for ${shortAddr(addr)}...`);
      const tx = await registry.registerFor(addr, uri);
      const receipt = await tx.wait();
      showBanner("success", `ERC-8004 identity registered (block #${receipt.blockNumber}).`, tx.hash);
      await inspectErc8004(addr);
      await refreshLiveState();
      await state.audit.refresh();
    } catch (err) {
      const decoded = decodeError(err);
      showBanner("error", `${decoded.title}: ${decoded.detail}`);
    }
  });
}

function populateDocsAddresses(cfg) {
  const bindDocRow = (codeId, linkId, addr) => {
    const codeEl = $(codeId);
    const linkEl = $(linkId);
    if (ethers.isAddress(addr)) {
      codeEl.textContent = addr;
      linkEl.href = explorerAddress(addr);
    } else {
      codeEl.textContent = "Not deployed";
      linkEl.removeAttribute("href");
    }
  };

  bindDocRow("doc-addr-vault", "doc-link-vault", cfg.vaultAddress);
  bindDocRow("doc-addr-registry", "doc-link-registry", cfg.registryAddress);
  bindDocRow("doc-addr-tusd8", "doc-link-tusd8", cfg.tusd8Address);
  bindDocRow("doc-addr-agent", "doc-link-agent", cfg.agentSessionAddress);
  bindDocRow("doc-addr-trusted", "doc-link-trusted", cfg.trustedMerchantAddress);
  bindDocRow("doc-addr-untrusted", "doc-link-untrusted", cfg.untrustedMerchantAddress);
}

async function bootstrapApp() {
  initFormValidationSync();
  wireEvents();

  const res = await fetch("/api/config");
  const data = await res.json();
  if (!data.ok || !data.config) {
    showBanner("error", "Failed to load WardGate live configuration from /api/config.");
    return;
  }

  state.config = data.config;
  state.rpcProvider = new ethers.JsonRpcProvider(state.config.rpcUrl, Number(state.config.chainId), {
    staticNetwork: true,
  });

  populateDocsAddresses(state.config);

  $("agent-key-inline").textContent = shortAddr(state.config.agentSessionAddress);
  $("trusted-price-label").textContent = `${state.config.pricing.trustedFormatted} tUSD8`;
  $("untrusted-price-label").textContent = `${state.config.pricing.untrustedFormatted} tUSD8`;
  $("inject-price-label").textContent = `${state.config.pricing.trustedFormatted} tUSD8`;
  $("input-intent-recipient").value = state.config.trustedMerchantAddress || "";
  $("input-intent-task").value = `task-${Math.floor(Date.now() / 1000)}`;
  $("input-rep-address").value = state.config.trustedMerchantAddress || "";

  // Initialize wallet controller
  state.wallet = createWalletController(state.config, (ws) => {
    updateWalletUi(ws);
    refreshLiveState();
  });
  updateWalletUi(state.wallet.getState());
  await state.wallet.tryAutoReconnect();

  // Initialize live on-chain Audit Log stream
  state.audit = createAuditController({
    config: state.config,
    rpcProvider: state.rpcProvider,
    onUpdate: renderAuditTable,
  });
  state.audit.start();

  // Initial live contract & registry fetch
  await refreshLiveState();
  if (ethers.isAddress(state.config.trustedMerchantAddress)) {
    await inspectErc8004(state.config.trustedMerchantAddress);
  }

  // Smooth 1s cooldown countdown ticker + 12s live RPC sync
  setInterval(() => {
    if (state.cooldownLeft > 0) {
      state.cooldownLeft -= 1;
      $("kpi-session-cooldown").textContent =
        state.cooldownLeft > 0 ? `${state.cooldownLeft}s locked` : `Ready (${state.cooldownRule}s rule)`;
    }
  }, 1000);

  setInterval(refreshLiveState, 12000);
}

bootstrapApp().catch((err) => {
  showBanner("error", `Initialization failed: ${err.message}`);
});
