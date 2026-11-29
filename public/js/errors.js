import { ethers } from "../vendor/ethers.min.js";
import {
  ERC8004_REGISTRY_ABI,
  ERC8004_REGISTRY_V2_ABI,
  WARDGATE_FACTORY_ABI,
  WARDGATE_VAULT_ABI,
  WARDGATE_VAULT_V2_ABI,
} from "./abis.js";

const EXTRA_ERROR_ABI = [
  "error OwnableUnauthorizedAccount(address account)",
  "error SafeERC20FailedOperation(address token)",
  "error ERC20InsufficientBalance(address sender, uint256 balance, uint256 needed)",
  "error ERC20InsufficientAllowance(address spender, uint256 allowance, uint256 needed)",
  "error InvalidInitialization()",
];

const interfaces = [
  new ethers.Interface([...WARDGATE_VAULT_V2_ABI, ...EXTRA_ERROR_ABI]),
  new ethers.Interface(ERC8004_REGISTRY_V2_ABI),
  new ethers.Interface(WARDGATE_FACTORY_ABI),
  new ethers.Interface(WARDGATE_VAULT_ABI),
  new ethers.Interface(ERC8004_REGISTRY_ABI),
];

function fmtTusd8(value) {
  try {
    return `${ethers.formatUnits(BigInt(value), 6)} tUSD8`;
  } catch {
    return String(value);
  }
}

export function extractRevertData(err) {
  if (!err) return null;
  const candidates = [
    err.data,
    err.revert?.data,
    err.error?.data,
    err.info?.error?.data,
    err.info?.error?.data?.originalError?.data,
    err.cause?.data,
  ];
  for (const c of candidates) {
    if (typeof c === "string" && c.startsWith("0x") && c.length >= 10) return c;
    if (c && typeof c === "object" && typeof c.data === "string" && c.data.startsWith("0x")) return c.data;
  }
  const msg = String(err.message || err.shortMessage || "");
  const match = msg.match(/0x[0-9a-fA-F]{8,}/);
  return match ? match[0] : null;
}

export function decodeCustomErrorData(hexData) {
  if (!hexData || typeof hexData !== "string" || !hexData.startsWith("0x") || hexData.length < 10) {
    return null;
  }

  let parsed = null;
  for (const iface of interfaces) {
    try {
      parsed = iface.parseError(hexData);
      if (parsed) break;
    } catch {
      // Continue
    }
  }
  if (!parsed) return null;

  const args = parsed.args;
  switch (parsed.name) {
    case "SessionInactiveOrExpired": {
      const expiresAt = Number(args.expiresAt ?? args[1]);
      const now = Number(args.currentTimestamp ?? args[2]);
      const expired = expiresAt > 0 && now >= expiresAt;
      return {
        code: "SessionInactiveOrExpired",
        title: expired ? "Session Key Expired" : "Session Key Revoked / Inactive",
        detail: expired
          ? `Session expired at ${new Date(expiresAt * 1000).toLocaleString()}. Reconfigure session to resume.`
          : `Session key ${args[0]} is inactive or disabled by the Emergency Kill-Switch.`,
      };
    }
    case "CooldownActive": {
      const nextAllowed = Number(args[0]);
      const now = Number(args[1]);
      const remaining = Math.max(1, nextAllowed - now);
      return {
        code: "CooldownActive",
        title: "Velocity Circuit Breaker Triggered",
        detail: `Cooldown active — retry in ${remaining}s.`,
      };
    }
    case "ExceedsPerTxCap":
      return {
        code: "ExceedsPerTxCap",
        title: "Exceeds Per-Payment Cap",
        detail: `Requested ${fmtTusd8(args[0])} exceeds session maxPerTx (${fmtTusd8(args[1])}).`,
      };
    case "ExceedsDailyCap":
      return {
        code: "ExceedsDailyCap",
        title: "Exceeds Rolling 24-Hour Daily Cap",
        detail: `Requested ${fmtTusd8(args[0])}, only ${fmtTusd8(args[1])} remains of ${fmtTusd8(args[2])}.`,
      };
    case "ExceedsWeeklyCap":
      return {
        code: "ExceedsWeeklyCap",
        title: "Exceeds Rolling 7-Day Weekly Cap",
        detail: `Requested ${fmtTusd8(args[0])}, only ${fmtTusd8(args[1])} remains of ${fmtTusd8(args[2])}.`,
      };
    case "ExceedsMonthlyCap":
      return {
        code: "ExceedsMonthlyCap",
        title: "Exceeds Rolling 30-Day Monthly Cap",
        detail: `Requested ${fmtTusd8(args[0])}, only ${fmtTusd8(args[1])} remains of ${fmtTusd8(args[2])}.`,
      };
    case "RecipientDenylisted":
      return {
        code: "RecipientDenylisted",
        title: "Recipient Blocked by Denylist",
        detail: `Counterparty ${args[0]} is on your vault's explicit denylist.`,
      };
    case "RecipientNotAllowlisted":
      return {
        code: "RecipientNotAllowlisted",
        title: "Recipient Not in Allowlist",
        detail: `Allowlist-only rule is active and ${args[0]} is not allowlisted.`,
      };
    case "TaskAlreadyProcessed":
      return {
        code: "TaskAlreadyProcessed",
        title: "Duplicate Task Blocked",
        detail: `Task ${args[0]} was already processed by this vault.`,
      };
    case "SignatureExpired":
      return {
        code: "SignatureExpired",
        title: "Session Signature Expired",
        detail: "Signed EIP-712 agent payment request passed its deadline.",
      };
    case "InvalidSessionSignature":
      return {
        code: "InvalidSessionSignature",
        title: "Invalid Session Signature",
        detail: `Expected signature from ${args[0]}, recovered ${args[1]}.`,
      };
    case "IntentMismatch":
      return {
        code: "IntentMismatch",
        title: "Cryptographic Intent Mismatch (Blocked)",
        detail: `Intent hash ${args[0]} was not pre-approved or was already consumed.`,
      };
    case "InsufficientVaultBalance":
      return {
        code: "InsufficientVaultBalance",
        title: "Insufficient Available Vault Balance",
        detail: `Available unreserved vault balance is ${fmtTusd8(args[0])}; ${fmtTusd8(args[1])} required.`,
      };
    case "QuarantineItemNotFound":
      return { code: "QuarantineItemNotFound", title: "Queue Entry Not Found", detail: `Entry #${args[0]} does not exist.` };
    case "QuarantineAlreadyResolved":
      return { code: "QuarantineAlreadyResolved", title: "Entry Already Resolved", detail: `Entry #${args[0]} was already approved or rejected.` };
    case "NoVerifiedSettlement":
      return {
        code: "NoVerifiedSettlement",
        title: "Verified Settlement Required",
        detail: "Only vault owners who have settled >= 0.05 tUSD8 to this counterparty can submit ERC-8004 feedback.",
      };
    case "FeedbackNotActive":
      return { code: "FeedbackNotActive", title: "No Active Feedback", detail: "You do not have an active review for this identity." };
    case "NotVaultOwner":
      return { code: "NotVaultOwner", title: "Vault Owner Required", detail: `Wallet ${args[0]} does not own vault ${args[1]}.` };
    case "InvalidPolicy":
      return { code: "InvalidPolicy", title: "Invalid Policy Parameter", detail: String(args[0]) };
    case "ZeroAddress":
      return { code: "ZeroAddress", title: "Invalid Zero Address", detail: "Address cannot be 0x0000...0000." };
    case "ZeroAmount":
      return { code: "ZeroAmount", title: "Zero Amount Rejected", detail: "Amount must be greater than zero." };
    case "OwnableUnauthorizedAccount":
      return {
        code: "OwnableUnauthorizedAccount",
        title: "Vault Owner Wallet Required",
        detail: `Connected wallet ${args[0]} is not the owner of this vault.`,
      };
    case "ERC20InsufficientAllowance":
      return {
        code: "ERC20InsufficientAllowance",
        title: "Insufficient tUSD8 Allowance",
        detail: `Current allowance is ${fmtTusd8(args[1])}; ${fmtTusd8(args[2])} needed.`,
      };
    case "ERC20InsufficientBalance":
      return {
        code: "ERC20InsufficientBalance",
        title: "Insufficient Wallet tUSD8 Balance",
        detail: `Wallet holds ${fmtTusd8(args[1])}; ${fmtTusd8(args[2])} needed.`,
      };
    case "AlreadyRegistered":
      return { code: "AlreadyRegistered", title: "Already Registered in ERC-8004", detail: `Entity ${args[0]} already holds Agent ID #${args[1]}.` };
    case "EntityNotRegistered":
      return { code: "EntityNotRegistered", title: "Unregistered Entity", detail: `Register ${args[0]} in ERC-8004 before assigning an attestation.` };
    case "ScoreOutOfRange":
      return { code: "ScoreOutOfRange", title: "Score Out of Range", detail: `Score ${args[0]} exceeds max allowed (${args[1]}).` };
    case "SelfFeedbackNotAllowed":
      return { code: "SelfFeedbackNotAllowed", title: "Self-Feedback Blocked", detail: "An identity cannot submit feedback for itself." };
    case "UnauthorizedActor":
      return { code: "UnauthorizedActor", title: "Unauthorized Registry Actor", detail: `${args[0]} lacks registry permission.` };
    default:
      return { code: parsed.name, title: parsed.name, detail: `Reverted with ${parsed.name}.` };
  }
}

export function decodeError(err) {
  if (!err) return { code: "Unknown", title: "Unknown Error", detail: "Unexpected failure." };
  if (err.code === "ACTION_REJECTED" || err.code === 4001) {
    return { code: "UserRejected", title: "Signature Cancelled", detail: "You rejected the wallet request." };
  }
  const hexData = extractRevertData(err);
  if (hexData) {
    const decoded = decodeCustomErrorData(hexData);
    if (decoded) return decoded;
  }
  const msg = String(err.shortMessage || err.reason || err.message || err);
  if (msg.toLowerCase().includes("insufficient funds")) {
    return { code: "InsufficientGas", title: "Insufficient tQDAY Gas", detail: "Claim tQDAY from https://faucet.qday.info/en." };
  }
  return { code: err.code || "Error", title: "Operation Failed", detail: msg };
}
