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
  new ethers.Interface([...ERC8004_REGISTRY_V2_ABI, ...EXTRA_ERROR_ABI]),
  new ethers.Interface(WARDGATE_FACTORY_ABI),
  new ethers.Interface([...WARDGATE_VAULT_ABI, ...EXTRA_ERROR_ABI]),
  new ethers.Interface([...ERC8004_REGISTRY_ABI, ...EXTRA_ERROR_ABI]),
];

function fmtTusd8(value) {
  try {
    const num = Number(ethers.formatUnits(BigInt(value), 6));
    return `${num.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 6 })} tUSD8`;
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
        title: expired ? "Agent session expired" : "Agent session is inactive",
        detail: expired
          ? "This session key has expired. Configure a new session in Vault & Policy to resume payments."
          : "This session key was disabled. Configure a new session in Vault & Policy to resume payments.",
      };
    }
    case "CooldownActive": {
      const nextAllowed = Number(args[0]);
      const now = Number(args[1]);
      const remaining = Math.max(1, nextAllowed - now);
      return {
        code: "CooldownActive",
        title: "Payment blocked by cooldown",
        detail: `Too many requests in a row. Wait ${remaining}s before sending another payment.`,
      };
    }
    case "ExceedsPerTxCap":
      return {
        code: "ExceedsPerTxCap",
        title: "Payment exceeds single-transfer limit",
        detail: `Requested ${fmtTusd8(args[0])}, which is above the ${fmtTusd8(args[1])} per-payment limit. Raise the limit in Session policy or reduce the amount.`,
      };
    case "ExceedsDailyCap":
      return {
        code: "ExceedsDailyCap",
        title: "Payment exceeds 24-hour allowance",
        detail: `Requested ${fmtTusd8(args[0])}, but only ${fmtTusd8(args[1])} remains of your ${fmtTusd8(args[2])} daily cap. Wait for the window to reset or increase the daily cap.`,
      };
    case "ExceedsWeeklyCap":
      return {
        code: "ExceedsWeeklyCap",
        title: "Payment exceeds 7-day allowance",
        detail: `Requested ${fmtTusd8(args[0])}, but only ${fmtTusd8(args[1])} remains of your ${fmtTusd8(args[2])} weekly cap.`,
      };
    case "ExceedsMonthlyCap":
      return {
        code: "ExceedsMonthlyCap",
        title: "Payment exceeds 30-day allowance",
        detail: `Requested ${fmtTusd8(args[0])}, but only ${fmtTusd8(args[1])} remains of your ${fmtTusd8(args[2])} monthly cap.`,
      };
    case "RecipientDenylisted":
      return {
        code: "RecipientDenylisted",
        title: "Recipient blocked by denylist",
        detail: `Counterparty ${args[0]} is on your vault's explicit denylist.`,
      };
    case "RecipientNotAllowlisted":
      return {
        code: "RecipientNotAllowlisted",
        title: "Recipient not in allowlist",
        detail: `Allowlist-only mode is active and ${args[0]} is not on your vault allowlist.`,
      };
    case "TaskAlreadyProcessed":
      return {
        code: "TaskAlreadyProcessed",
        title: "Duplicate task blocked",
        detail: `Task ${args[0]} was already processed by this vault.`,
      };
    case "SignatureExpired":
      return {
        code: "SignatureExpired",
        title: "Session signature expired",
        detail: "The signed EIP-712 agent payment request passed its deadline.",
      };
    case "InvalidSessionSignature":
      return {
        code: "InvalidSessionSignature",
        title: "Invalid session signature",
        detail: `Expected a signature from ${args[0]}, but recovered ${args[1]}.`,
      };
    case "IntentMismatch":
      return {
        code: "IntentMismatch",
        title: "Payment blocked: intent mismatch",
        detail: "The recipient or amount does not match an approved intent, or the intent was already used. Approve a new intent and retry.",
      };
    case "InsufficientVaultBalance":
      return {
        code: "InsufficientVaultBalance",
        title: "Insufficient available balance",
        detail: `Available vault balance is ${fmtTusd8(args[0])}, but ${fmtTusd8(args[1])} is required. Deposit more tUSD8 or resolve held payments.`,
      };
    case "QuarantineItemNotFound":
      return {
        code: "QuarantineItemNotFound",
        title: "Held payment not found",
        detail: `Payment #${args[0]} does not exist. Refresh the Pending Approvals list to see current items.`,
      };
    case "QuarantineAlreadyResolved":
      return {
        code: "QuarantineAlreadyResolved",
        title: "Payment already resolved",
        detail: `Payment #${args[0]} was already approved or rejected.`,
      };
    case "NoVerifiedSettlement":
      return {
        code: "NoVerifiedSettlement",
        title: "Verified settlement required",
        detail: "Only vault owners who have settled at least 0.05 tUSD8 to this counterparty can submit ERC-8004 feedback.",
      };
    case "FeedbackNotActive":
      return {
        code: "FeedbackNotActive",
        title: "No active feedback",
        detail: "You do not have an active review for this identity.",
      };
    case "NotVaultOwner":
      return {
        code: "NotVaultOwner",
        title: "Vault owner required",
        detail: `Wallet ${args[0]} does not own vault ${args[1]}.`,
      };
    case "InvalidPolicy":
      return {
        code: "InvalidPolicy",
        title: "Invalid policy settings",
        detail: `${String(args[0])}. Adjust the form fields and save again.`,
      };
    case "ZeroAddress":
      return {
        code: "ZeroAddress",
        title: "Invalid address",
        detail: "Enter a valid non-zero EVM address and try again.",
      };
    case "ZeroAmount":
      return {
        code: "ZeroAmount",
        title: "Amount must be greater than zero",
        detail: "Enter a positive tUSD8 amount and try again.",
      };
    case "OwnableUnauthorizedAccount":
      return {
        code: "OwnableUnauthorizedAccount",
        title: "Vault owner wallet required",
        detail: "Connect the vault owner wallet to perform this administrative action.",
      };
    case "ERC20InsufficientAllowance":
      return {
        code: "ERC20InsufficientAllowance",
        title: "Token allowance too low",
        detail: `Current allowance is ${fmtTusd8(args[1])}, but ${fmtTusd8(args[2])} is needed. Approve the token allowance and retry.`,
      };
    case "ERC20InsufficientBalance":
      return {
        code: "ERC20InsufficientBalance",
        title: "Insufficient wallet balance",
        detail: `Your wallet holds ${fmtTusd8(args[1])}, but ${fmtTusd8(args[2])} is needed. Claim testnet funds from the faucet first.`,
      };
    case "AlreadyRegistered":
      return {
        code: "AlreadyRegistered",
        title: "Identity already registered",
        detail: `This address already holds ERC-8004 identity #${args[1]}.`,
      };
    case "EntityNotRegistered":
      return {
        code: "EntityNotRegistered",
        title: "Address not registered",
        detail: "Register an ERC-8004 identity for this address before assigning an attestation or trust score.",
      };
    case "ScoreOutOfRange":
      return {
        code: "ScoreOutOfRange",
        title: "Score out of range",
        detail: `Enter a trust score between 0 and ${args[1]}.`,
      };
    case "SelfFeedbackNotAllowed":
      return {
        code: "SelfFeedbackNotAllowed",
        title: "Self-feedback not allowed",
        detail: "Switch to a different wallet to submit client feedback for this identity.",
      };
    case "UnauthorizedActor":
      return {
        code: "UnauthorizedActor",
        title: "Permission required",
        detail: "Your connected wallet is not authorized to update protocol attestations.",
      };
    case "PQSignatureRequired":
      return {
        code: "PQSignatureRequired",
        title: "Post-quantum WOTS+ signature required",
        detail: `Action ${args[0]} loosens limits or moves funds and must be signed locally with your device's WOTS+/Merkle key.`,
      };
    case "PQLeafAlreadyUsed":
      return {
        code: "PQLeafAlreadyUsed",
        title: "One-time WOTS+ key already used",
        detail: `Leaf #${args[1]} was already consumed on-chain. Refresh or rotate your Post-Quantum Root and retry.`,
      };
    case "InvalidPQSignature":
      return {
        code: "InvalidPQSignature",
        title: "Post-quantum verification failed",
        detail: "The on-chain WOTS+/Merkle verifier rejected this proof. Refresh vault state and retry.",
      };
    case "PQRootAlreadyUsed":
      return {
        code: "PQRootAlreadyUsed",
        title: "Historical PQ root rejected",
        detail: "A previously used WOTS+/Merkle root cannot be re-installed. Generate a fresh tree instead.",
      };
    case "OwnershipRenunciationDisabled":
      return {
        code: "OwnershipRenunciationDisabled",
        title: "Renouncing ownership is disabled",
        detail: "Use Post-Quantum ownership transfer instead so vault funds can never be permanently locked.",
      };
    case "Error": {
      const reason = String(args[0] || "").trim();
      return {
        code: "RevertString",
        title: "Transaction reverted",
        detail: reason || "The contract rejected this call. Review parameters and retry.",
      };
    }
    case "Panic": {
      const panicCode = args[0] !== undefined ? `0x${BigInt(args[0]).toString(16)}` : "unknown";
      return {
        code: "Panic",
        title: "Contract panic",
        detail: `The contract aborted with Solidity panic code ${panicCode}.`,
      };
    }
    default: {
      const argSummary = args && args.length > 0 ? `: ${Array.from(args).map(String).join(", ")}` : "";
      return {
        code: parsed.name,
        title: "Transaction reverted",
        detail: `The contract rejected this call (${parsed.name}${argSummary}). Review parameters and retry.`,
      };
    }
  }
}

export function decodeError(err) {
  if (!err) return { code: "Unknown", title: "Action failed", detail: "An unexpected error occurred. Try again." };
  if (err.code === "PQ_KEY_MISSING") {
    return {
      code: "PQ_KEY_MISSING",
      title: "Local post-quantum key required",
      detail: err.message,
    };
  }
  if (err.code === "ACTION_REJECTED" || err.code === 4001) {
    return { code: "UserRejected", title: "Signature cancelled", detail: "You cancelled the request in your wallet." };
  }
  const hexData = extractRevertData(err);
  if (hexData) {
    const decoded = decodeCustomErrorData(hexData);
    if (decoded) return decoded;
  }
  const msg = String(err.shortMessage || err.reason || err.message || err);
  if (msg.toLowerCase().includes("insufficient funds")) {
    return {
      code: "InsufficientGas",
      title: "Insufficient tQDAY gas",
      detail: "Claim tQDAY from the QDay faucet and retry the transaction.",
    };
  }
  return { code: err.code || "Error", title: "Action failed", detail: msg };
}
