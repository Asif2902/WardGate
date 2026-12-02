/* ==========================================================================
   WardGate Component Library Primitives
   Button · Card · Badge · Input · Table · Modal · Toast · Callout
   EmptyState · Stepper · AddressChip · Skeleton · ScoreGauge · CodeBlock
   ========================================================================== */

import { createIcon } from "./icons.js";

export function shortHash(value) {
  if (!value || value.length < 12) return String(value || "—");
  return `${value.slice(0, 6)}…${value.slice(-4)}`;
}

export function formatRelativeAge(unixSeconds) {
  const ts = Number(unixSeconds || 0);
  if (!ts) return "Just now";
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - ts);
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

/** Button (exactly 4 variants: primary | secondary | tertiary | destructive) */
export function createButton({
  label,
  variant = "secondary",
  icon = null,
  type = "button",
  size = "md",
  onClick = null,
  ariaLabel = null,
  disabled = false,
} = {}) {
  const btn = document.createElement("button");
  btn.type = type;
  const cls = ["wg-btn", `wg-btn--${variant}`];
  if (size === "sm") cls.push("wg-btn--sm");
  if (!label && icon) cls.push("wg-btn--icon");
  btn.className = cls.join(" ");
  if (ariaLabel) btn.setAttribute("aria-label", ariaLabel);
  if (disabled) btn.disabled = true;
  if (icon) btn.appendChild(createIcon(icon, size === "sm" ? 16 : 20));
  if (label) {
    const span = document.createElement("span");
    span.textContent = label;
    btn.appendChild(span);
  }
  if (onClick) btn.addEventListener("click", onClick);
  return btn;
}

export function setButtonLoading(btn, loading, { preserveDom = false } = {}) {
  if (!btn) return;
  if (loading) {
    if (!btn.classList.contains("is-loading")) {
      btn.dataset.prevWidth = `${btn.offsetWidth}px`;
      btn.style.minInlineSize = btn.dataset.prevWidth;
      btn.dataset.prevHtml = btn.innerHTML;
    }
    const spinnerHtml =
      '<span class="wg-spinner" aria-hidden="true"></span><span class="visually-hidden">Working</span>';
    btn.disabled = true;
    btn.classList.add("is-loading");
    btn.innerHTML = spinnerHtml;
    btn.dataset.loadingHtml = btn.innerHTML;
  } else {
    btn.classList.remove("is-loading");
    const wasUpdatedByState =
      preserveDom ||
      (btn.dataset.loadingHtml !== undefined && btn.innerHTML !== btn.dataset.loadingHtml);
    if (!wasUpdatedByState) {
      btn.disabled = false;
      if (btn.dataset.prevHtml !== undefined) {
        btn.innerHTML = btn.dataset.prevHtml;
      }
    } else if (!preserveDom) {
      btn.disabled = false;
    }
    delete btn.dataset.prevHtml;
    delete btn.dataset.loadingHtml;
    btn.style.minInlineSize = "";
  }
}

/** Badge (status ONLY: success | warning | danger | info | neutral) */
export function createBadge(label, tone = "neutral") {
  const el = document.createElement("span");
  el.className = `wg-badge wg-badge--${tone}`;
  const dot = document.createElement("span");
  dot.className = "wg-badge__dot";
  dot.setAttribute("aria-hidden", "true");
  const text = document.createElement("span");
  text.textContent = label;
  el.append(dot, text);
  return el;
}

/** AddressChip: shortened 0x435b…4e6F + copy icon + optional explorer icon */
export function createAddressChip(
  value,
  { explorerUrl = null, label = "value", onCopy = null } = {}
) {
  const wrap = document.createElement("span");
  wrap.className = "wg-addr-chip";

  if (!value || value === "—" || value === "Not deployed") {
    const empty = document.createElement("span");
    empty.className = "wg-addr-chip__text wg-muted";
    empty.textContent = value || "—";
    wrap.appendChild(empty);
    return wrap;
  }

  const text = document.createElement("code");
  text.className = "wg-addr-chip__text";
  text.textContent = shortHash(value);
  text.title = value;
  wrap.appendChild(text);

  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.className = "wg-icon-action";
  copyBtn.setAttribute("aria-label", `Copy ${label}`);
  copyBtn.title = `Copy ${value}`;
  copyBtn.appendChild(createIcon("copy", 16));
  copyBtn.addEventListener("click", async (e) => {
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(value);
      copyBtn.replaceChildren(createIcon("check", 16));
      copyBtn.classList.add("is-copied");
      setTimeout(() => {
        copyBtn.replaceChildren(createIcon("copy", 16));
        copyBtn.classList.remove("is-copied");
      }, 1400);
      if (onCopy) onCopy(value, label);
    } catch {
      if (onCopy) onCopy(value, label);
    }
  });
  wrap.appendChild(copyBtn);

  if (explorerUrl) {
    const link = document.createElement("a");
    link.href = explorerUrl;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.className = "wg-icon-action";
    link.setAttribute("aria-label", `Open ${label} in explorer`);
    link.title = "View on QDay Explorer";
    link.appendChild(createIcon("externalLink", 16));
    link.addEventListener("click", (e) => e.stopPropagation());
    wrap.appendChild(link);
  }

  return wrap;
}

/** Callout (info | success | warning | danger, 1px 30% border, no left stripe) */
export function createCallout({ tone = "info", title, body, actionEl = null } = {}) {
  const box = document.createElement("div");
  box.className = `wg-callout wg-callout--${tone}`;
  const iconName =
    tone === "success"
      ? "checkCircle"
      : tone === "warning"
        ? "alertTriangle"
        : tone === "danger"
          ? "xCircle"
          : "info";

  const iconWrap = document.createElement("span");
  iconWrap.className = "wg-callout__icon";
  iconWrap.appendChild(createIcon(iconName, 20));

  const content = document.createElement("div");
  content.className = "wg-callout__content";
  if (title) {
    const t = document.createElement("div");
    t.className = "wg-callout__title";
    t.textContent = title;
    content.appendChild(t);
  }
  if (body) {
    const b = document.createElement("p");
    b.className = "wg-callout__body";
    b.textContent = body;
    content.appendChild(b);
  }
  if (actionEl) {
    const act = document.createElement("div");
    act.className = "wg-callout__action";
    act.appendChild(actionEl);
    content.appendChild(act);
  }

  box.append(iconWrap, content);
  return box;
}

/** EmptyState (centered 48px muted icon, H3 title, text-2 line, optional action) */
export function createEmptyState({ icon = "shieldCheck", title, description, action = null } = {}) {
  const wrap = document.createElement("div");
  wrap.className = "wg-empty";

  const iconEl = document.createElement("div");
  iconEl.className = "wg-empty__icon";
  iconEl.appendChild(createIcon(icon, 48));

  const h3 = document.createElement("h3");
  h3.className = "wg-empty__title";
  h3.textContent = title;

  const p = document.createElement("p");
  p.className = "wg-empty__desc";
  p.textContent = description;

  wrap.append(iconEl, h3, p);
  if (action) {
    const btn = createButton(action);
    wrap.appendChild(btn);
  }
  return wrap;
}

/** Vertical 6-Check Firewall Stepper */
export function createFirewallStepper(steps) {
  const list = document.createElement("ol");
  list.className = "wg-stepper";

  for (const step of steps) {
    const li = document.createElement("li");
    li.className = `wg-stepper__item is-${step.state || "skipped"}`;

    const marker = document.createElement("span");
    marker.className = "wg-stepper__marker";
    const iconName =
      step.state === "pass"
        ? "check"
        : step.state === "fail"
          ? "x"
          : step.state === "hold"
            ? "alertTriangle"
            : step.state === "active"
              ? "clock"
              : "minus";
    marker.appendChild(createIcon(iconName, 14));

    const body = document.createElement("div");
    body.className = "wg-stepper__body";
    const title = document.createElement("span");
    title.className = "wg-stepper__title";
    title.textContent = step.label;
    body.appendChild(title);

    if (step.detail) {
      const detail = document.createElement("span");
      detail.className = "wg-stepper__detail";
      detail.textContent = step.detail;
      body.appendChild(detail);
    }

    li.append(marker, body);
    list.appendChild(li);
  }

  return list;
}

/** Skeleton loading block rows */
export function createTableSkeleton(rows = 3) {
  const wrap = document.createElement("div");
  wrap.className = "wg-skeleton-stack";
  wrap.setAttribute("aria-busy", "true");
  wrap.setAttribute("aria-label", "Loading");
  for (let i = 0; i < rows; i++) {
    const row = document.createElement("div");
    row.className = "wg-skeleton-row";
    row.innerHTML =
      '<span class="wg-skeleton wg-sk-sm"></span><span class="wg-skeleton wg-sk-md"></span><span class="wg-skeleton wg-sk-lg"></span><span class="wg-skeleton wg-sk-sm"></span>';
    wrap.appendChild(row);
  }
  return wrap;
}

/** Syntax-highlighted JSON renderer (strictly text-escaped DOM nodes, muted theme colours) */
export function renderSyntaxJson(preEl, payloadObj) {
  preEl.textContent = "";
  const raw = typeof payloadObj === "string" ? payloadObj : JSON.stringify(payloadObj, null, 2);
  const tokenRegex =
    /("(?:\\u[a-fA-F0-9]{4}|\\[^u]|[^\\"])*"(?:\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+\-]?\d+)?)/g;

  let lastIdx = 0;
  let match;
  while ((match = tokenRegex.exec(raw)) !== null) {
    if (match.index > lastIdx) {
      preEl.appendChild(document.createTextNode(raw.slice(lastIdx, match.index)));
    }
    const token = match[0];
    const span = document.createElement("span");
    if (token.startsWith('"')) {
      if (token.endsWith(":")) {
        span.className = "tok-key";
      } else if (/error|revert|mismatch|blocked|revoked|inactive/i.test(token)) {
        span.className = "tok-err";
      } else {
        span.className = "tok-str";
      }
    } else if (/^(true|false|null)$/.test(token)) {
      span.className = token === "false" ? "tok-err" : "tok-num";
    } else {
      span.className = "tok-num";
    }
    span.textContent = token;
    preEl.appendChild(span);
    lastIdx = tokenRegex.lastIndex;
  }
  if (lastIdx < raw.length) {
    preEl.appendChild(document.createTextNode(raw.slice(lastIdx)));
  }
}

/** Reputation 0-100 Score Gauge with Policy Minimum Marker */
export function renderScoreGauge(container, score, minFloor = 70) {
  container.textContent = "";
  const safeScore = Math.max(0, Math.min(100, Number(score) || 0));
  const safeFloor = Math.max(0, Math.min(100, Number(minFloor) || 70));

  const track = document.createElement("div");
  track.className = "wg-gauge";
  track.setAttribute("role", "meter");
  track.setAttribute("aria-valuemin", "0");
  track.setAttribute("aria-valuemax", "100");
  track.setAttribute("aria-valuenow", String(safeScore));
  track.setAttribute("aria-label", `Trust score ${safeScore} out of 100, minimum ${safeFloor}`);

  const fill = document.createElement("div");
  fill.className = `wg-gauge__fill ${safeScore >= safeFloor ? "is-pass" : "is-hold"}`;
  fill.style.inlineSize = `${safeScore}%`;

  const marker = document.createElement("div");
  marker.className = "wg-gauge__marker";
  marker.style.insetInlineStart = `${safeFloor}%`;
  marker.title = `Policy minimum: ${safeFloor}`;

  track.append(fill, marker);
  container.appendChild(track);
}
