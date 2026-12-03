import { ethers } from "ethers";
import {
  ERC8004_REGISTRY_ABI,
  ERC8004_REGISTRY_V2_ABI,
  WARDGATE_FACTORY_ABI,
  WARDGATE_VAULT_ABI,
  WARDGATE_VAULT_V2_ABI,
} from "../shared/abis.js";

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
    if (typeof c === "string" && c.startsWith("0x") && c.length >= 10) {
      return c;
    }
    if (c && typeof c === "object" && typeof c.data === "string" && c.data.startsWith("0x")) {
      return c.data;
    }
  }
  const msg = String(err.message || err.shortMessage || "");
  const hexMatch = msg.match(/0x[0-9a-fA-F]{8,}/);
  return hexMatch ? hexMatch[0] : null;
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
      // Try next ABI interface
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
        title: expired ? "Session Key Expired" : "Session Key Inactive / Revoked",
        detail: expired
          ? `Agent session expired at ${new Date(expiresAt * 1000).toISOString()}. Authorize or extend the session policy to resume.`
          : `Agent session key ${args[0]} is inactive or was revoked by the Emergency Kill-Switch.`,
        args: { sessionKey: String(args[0]), expiresAt, currentTimestamp: now },
      };
    }
    case "CooldownActive": {
      const nextAllowed = Number(args[0]);
      const now = Number(args[1]);
      const remaining = Math.max(1, nextAllowed - now);
      return {
        code: "CooldownActive",
        title: "Velocity Circuit Breaker Triggered",
        detail: `Payment blocked by on-chain cooldown window. Wait ${remaining}s (until ${new Date(nextAllowed * 1000).toISOString()}) before retrying.`,
        args: { nextAllowedTimestamp: nextAllowed, currentTimestamp: now, remainingSeconds: remaining },
      };
    }
    case "ExceedsPerTxCap":
      return {
        code: "ExceedsPerTxCap",
        title: "Exceeds Per-Payment Cap",
        detail: `Requested ${fmtTusd8(args[0])}, which exceeds the session maxPerTx limit of ${fmtTusd8(args[1])}.`,
        args: { requested: String(args[0]), maxPerTx: String(args[1]) },
      };
    case "ExceedsDailyCap":
      return {
        code: "ExceedsDailyCap",
        title: "Exceeds Rolling 24-Hour Daily Cap",
        detail: `Requested ${fmtTusd8(args[0])}, but only ${fmtTusd8(args[1])} remains of the ${fmtTusd8(args[2])} rolling 24h cap.`,
        args: { requested: String(args[0]), remainingToday: String(args[1]), dailyCap: String(args[2]) },
      };
    case "ExceedsWeeklyCap":
      return {
        code: "ExceedsWeeklyCap",
        title: "Exceeds Rolling 7-Day Weekly Cap",
        detail: `Requested ${fmtTusd8(args[0])}, but only ${fmtTusd8(args[1])} remains of the ${fmtTusd8(args[2])} rolling 7d cap.`,
        args: { requested: String(args[0]), remainingWeek: String(args[1]), weeklyCap: String(args[2]) },
      };
    case "ExceedsMonthlyCap":
      return {
        code: "ExceedsMonthlyCap",
        title: "Exceeds Rolling 30-Day Monthly Cap",
        detail: `Requested ${fmtTusd8(args[0])}, but only ${fmtTusd8(args[1])} remains of the ${fmtTusd8(args[2])} rolling 30d cap.`,
        args: { requested: String(args[0]), remainingMonth: String(args[1]), monthlyCap: String(args[2]) },
      };
    case "RecipientDenylisted":
      return {
        code: "RecipientDenylisted",
        title: "Counterparty Blocked by Vault Denylist",
        detail: `Recipient ${args[0]} is on this vault's explicit denylist.`,
        args: { recipient: String(args[0]) },
      };
    case "RecipientNotAllowlisted":
      return {
        code: "RecipientNotAllowlisted",
        title: "Counterparty Not in Vault Allowlist",
        detail: `This session enforces allowlist-only mode, and ${args[0]} is not allowlisted.`,
        args: { recipient: String(args[0]) },
      };
    case "TaskAlreadyProcessed":
      return {
        code: "TaskAlreadyProcessed",
        title: "Duplicate Payment Task Blocked (Replay Prevention)",
        detail: `Task ID ${args[0]} was already processed by this vault.`,
        args: { taskId: String(args[0]) },
      };
    case "SignatureExpired":
      return {
        code: "SignatureExpired",
        title: "EIP-712 Session Signature Expired",
        detail: `Signed payment request expired at ${new Date(Number(args[0]) * 1000).toISOString()}.`,
        args: { deadline: Number(args[0]), currentTimestamp: Number(args[1]) },
      };
    case "InvalidSessionSignature":
      return {
        code: "InvalidSessionSignature",
        title: "Invalid EIP-712 Session Signature",
        detail: `Expected signature from ${args[0]}, but recovered ${args[1]}.`,
        args: { expectedSessionKey: String(args[0]), recoveredSigner: String(args[1]) },
      };
    case "IntentMismatch":
      return {
        code: "IntentMismatch",
        title: "Cryptographic Intent Mismatch (Blocked)",
        detail: `Computed intent hash ${args[0]} is not pre-approved or was already consumed. Prompt injection tampering with recipient, amount, or taskId was deterministically blocked on-chain.`,
        args: { expectedHash: String(args[0]) },
      };
    case "InsufficientVaultBalance":
      return {
        code: "InsufficientVaultBalance",
        title: "Insufficient Unreserved Vault Balance",
        detail: `Available unreserved vault liquidity is ${fmtTusd8(args[0])}, but ${fmtTusd8(args[1])} is required.`,
        args: { available: String(args[0]), required: String(args[1]) },
      };
    case "QuarantineItemNotFound":
      return {
        code: "QuarantineItemNotFound",
        title: "Pending Approval Item Not Found",
        detail: `Queue entry #${args[0]} does not exist.`,
        args: { qId: String(args[0]) },
      };
    case "QuarantineAlreadyResolved":
      return {
        code: "QuarantineAlreadyResolved",
        title: "Pending Item Already Resolved",
        detail: `Queue entry #${args[0]} was already approved or rejected.`,
        args: { qId: String(args[0]) },
      };
    case "NoVerifiedSettlement":
      return {
        code: "NoVerifiedSettlement",
        title: "Verified Settlement Required for Feedback",
        detail: `Wallet ${args[0]} has not settled a qualifying payment (>= 0.05 tUSD8) to ${args[1]} through a genuine WardGate vault. Unpaid Sybil reviews are blocked.`,
        args: { voter: String(args[0]), recipient: String(args[1]) },
      };
    case "FeedbackNotActive":
      return {
        code: "FeedbackNotActive",
        title: "No Active Feedback Found",
        detail: `Wallet ${args[1]} does not have an active review on Agent #${args[0]}.`,
        args: { agentId: String(args[0]), voter: String(args[1]) },
      };
    case "NotVaultOwner":
      return {
        code: "NotVaultOwner",
        title: "Vault Ownership Required",
        detail: `Wallet ${args[0]} does not own vault ${args[1]}.`,
        args: { caller: String(args[0]), vault: String(args[1]) },
      };
    case "InvalidPolicy":
      return {
        code: "InvalidPolicy",
        title: "Invalid Policy Parameter",
        detail: String(args[0]),
        args: { reason: String(args[0]) },
      };
    case "ZeroAddress":
      return { code: "ZeroAddress", title: "Zero Address Rejected", detail: "Address parameter cannot be 0x0000...0000.", args: {} };
    case "ZeroAmount":
      return { code: "ZeroAmount", title: "Zero Amount Rejected", detail: "Payment or transfer amount must be greater than 0.", args: {} };
    case "OwnableUnauthorizedAccount":
      return {
        code: "OwnableUnauthorizedAccount",
        title: "Vault Owner Signature Required",
        detail: `Account ${args[0]} is not the owner of this WardGate vault.`,
        args: { account: String(args[0]) },
      };
    case "ERC20InsufficientAllowance":
      return {
        code: "ERC20InsufficientAllowance",
        title: "Insufficient tUSD8 Allowance",
        detail: `Approved allowance is ${fmtTusd8(args[1])}, but ${fmtTusd8(args[2])} is needed.`,
        args: { spender: String(args[0]), allowance: String(args[1]), needed: String(args[2]) },
      };
    case "ERC20InsufficientBalance":
      return {
        code: "ERC20InsufficientBalance",
        title: "Insufficient tUSD8 Wallet Balance",
        detail: `Wallet balance is ${fmtTusd8(args[1])}, but ${fmtTusd8(args[2])} is required.`,
        args: { sender: String(args[0]), balance: String(args[1]), needed: String(args[2]) },
      };
    case "AlreadyRegistered":
      return {
        code: "AlreadyRegistered",
        title: "ERC-8004 Identity Already Registered",
        detail: `Address ${args[0]} already holds ERC-8004 Identity #${args[1]}.`,
        args: { entity: String(args[0]), existingAgentId: String(args[1]) },
      };
    case "EntityNotRegistered":
      return {
        code: "EntityNotRegistered",
        title: "Entity Not Registered in ERC-8004",
        detail: `Address ${args[0]} must be registered in ERC-8004 before setting an attestation score.`,
        args: { entity: String(args[0]) },
      };
    case "ScoreOutOfRange":
      return {
        code: "ScoreOutOfRange",
        title: "Reputation Score Out of Range",
        detail: `Score ${args[0]} exceeds the maximum allowed value of ${args[1]}.`,
        args: { provided: Number(args[0]), maxAllowed: Number(args[1]) },
      };
    case "SelfFeedbackNotAllowed":
      return {
        code: "SelfFeedbackNotAllowed",
        title: "Self-Feedback Blocked",
        detail: `Address ${args[0]} cannot submit ERC-8004 feedback for its own identity #${args[1]}.`,
        args: { caller: String(args[0]), agentId: String(args[1]) },
      };
    case "UnauthorizedActor":
      return {
        code: "UnauthorizedActor",
        title: "Unauthorized Registry Actor",
        detail: `Caller ${args[0]} is not authorized to perform this registry action.`,
        args: { caller: String(args[0]) },
      };
    case "PQSignatureRequired":
      return {
        code: "PQSignatureRequired",
        title: "Post-Quantum WOTS+/Merkle Signature Required",
        detail: `Action ${args[0]} moves owner-controlled funds or loosens security limits and requires an on-chain WOTS+/Merkle proof.`,
        args: { action: String(args[0]) },
      };
    case "PQLeafAlreadyUsed":
      return {
        code: "PQLeafAlreadyUsed",
        title: "One-Time WOTS+ Leaf Already Consumed",
        detail: `WOTS+ leaf #${args[1]} under root ${args[0]} was already used on-chain. One-time keys cannot sign twice.`,
        args: { pqRoot: String(args[0]), leafIndex: Number(args[1]) },
      };
    case "InvalidPQSignature":
      return {
        code: "InvalidPQSignature",
        title: "Invalid Post-Quantum WOTS+/Merkle Signature",
        detail: `On-chain WOTS+/Merkle verification failed for action ${args[0]} at nonce ${args[1]} (leaf #${args[2]}).`,
        args: { action: String(args[0]), nonce: String(args[1]), leafIndex: Number(args[2]) },
      };
    case "PQRootAlreadyUsed":
      return {
        code: "PQRootAlreadyUsed",
        title: "Historical PQ Root Rejected",
        detail: `Post-quantum Merkle root ${args[0]} was already used previously and cannot be re-installed.`,
        args: { root: String(args[0]) },
      };
    case "OwnershipRenunciationDisabled":
      return {
        code: "OwnershipRenunciationDisabled",
        title: "Ownership Renunciation Disabled",
        detail: "Vault ownership cannot be renounced to zero to prevent permanent fund lockup.",
        args: {},
      };
    case "Error": {
      const reason = String(args[0] || "").trim();
      return {
        code: "RevertString",
        title: "Transaction Reverted",
        detail: reason || "The contract rejected this call.",
        args: { reason },
      };
    }
    case "Panic": {
      const panicHex = args[0] !== undefined ? `0x${BigInt(args[0]).toString(16)}` : "unknown";
      return {
        code: "Panic",
        title: "Contract Panic",
        detail: `The contract aborted with Solidity panic code ${panicHex}.`,
        args: { panicCode: panicHex },
      };
    }
    default:
      return {
        code: parsed.name,
        title: parsed.name,
        detail: `Contract reverted with ${parsed.name}(${Array.from(args).map(String).join(", ")})`,
        args: {},
      };
  }
}

export function decodeContractError(err) {
  if (!err) {
    return { code: "UnknownError", title: "Unknown Error", detail: "An unknown error occurred." };
  }

  if (err.code === "ACTION_REJECTED" || err.code === 4001) {
    return {
      code: "UserRejected",
      title: "Transaction Rejected in Wallet",
      detail: "You cancelled the signature prompt in your wallet.",
    };
  }

  const hexData = extractRevertData(err);
  if (hexData) {
    const decoded = decodeCustomErrorData(hexData);
    if (decoded) return { ...decoded, revertData: hexData };
  }

  const msg = String(err.shortMessage || err.reason || err.message || err);
  if (msg.toLowerCase().includes("insufficient funds")) {
    return {
      code: "InsufficientGas",
      title: "Insufficient tQDAY Gas",
      detail: "Wallet does not have enough tQDAY to pay gas. Claim tQDAY at https://faucet.qday.info/en.",
    };
  }

  return {
    code: err.code || "ContractError",
    title: "Transaction Failed",
    detail: msg,
  };
}
