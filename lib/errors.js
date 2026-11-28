import { ethers } from "ethers";
import { ERC8004_REGISTRY_ABI, WARDGATE_VAULT_ABI } from "../shared/abis.js";

const EXTRA_ERROR_ABI = [
  "error OwnableUnauthorizedAccount(address account)",
  "error SafeERC20FailedOperation(address token)",
  "error ERC20InsufficientBalance(address sender, uint256 balance, uint256 needed)",
  "error ERC20InsufficientAllowance(address spender, uint256 allowance, uint256 needed)",
];

const vaultIface = new ethers.Interface([...WARDGATE_VAULT_ABI, ...EXTRA_ERROR_ABI]);
const registryIface = new ethers.Interface([...ERC8004_REGISTRY_ABI, ...EXTRA_ERROR_ABI]);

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
  for (const iface of [vaultIface, registryIface]) {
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
          ? `Agent session expired at ${new Date(expiresAt * 1000).toISOString()}. Reconfigure the session policy to resume.`
          : `Agent session key ${args.sessionKey ?? args[0]} is disabled or was revoked by the Emergency Kill-Switch.`,
        args: { sessionKey: args.sessionKey ?? args[0], expiresAt, currentTimestamp: now },
      };
    }
    case "CooldownActive": {
      const nextAllowed = Number(args.nextAllowedTimestamp ?? args[0]);
      const now = Number(args.currentTimestamp ?? args[1]);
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
        title: "Exceeds Per-Transaction Cap",
        detail: `Requested ${fmtTusd8(args.requested ?? args[0])}, which exceeds the session maxPerTx limit of ${fmtTusd8(args.maxPerTx ?? args[1])}.`,
        args: { requested: String(args[0]), maxPerTx: String(args[1]) },
      };
    case "ExceedsDailyCap":
      return {
        code: "ExceedsDailyCap",
        title: "Exceeds Rolling 24-Hour Daily Cap",
        detail: `Requested ${fmtTusd8(args[0])}, but only ${fmtTusd8(args[1])} remains of the ${fmtTusd8(args[2])} rolling 24h cap.`,
        args: { requested: String(args[0]), remainingToday: String(args[1]), dailyCap: String(args[2]) },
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
        title: "Quarantine Item Not Found",
        detail: `Quarantine queue entry #${args[0]} does not exist.`,
        args: { qId: String(args[0]) },
      };
    case "QuarantineAlreadyResolved":
      return {
        code: "QuarantineAlreadyResolved",
        title: "Quarantine Item Already Resolved",
        detail: `Quarantine entry #${args[0]} was already approved or rejected.`,
        args: { qId: String(args[0]) },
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
        detail: `Account ${args[0]} is not the contract owner. Switch to the Vault Owner wallet.`,
        args: { account: String(args[0]) },
      };
    case "ERC20InsufficientAllowance":
      return {
        code: "ERC20InsufficientAllowance",
        title: "Insufficient tUSD8 Allowance",
        detail: `Approved allowance is ${fmtTusd8(args[1])}, but ${fmtTusd8(args[2])} is needed. Approve tUSD8 first.`,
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
        detail: `Address ${args[0]} must be registered in ERC8004Registry before setting a score.`,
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
        detail: `Address ${args[0]} cannot submit ERC-8004 reputation feedback for its own identity #${args[1]}.`,
        args: { caller: String(args[0]), agentId: String(args[1]) },
      };
    case "UnauthorizedActor":
      return {
        code: "UnauthorizedActor",
        title: "Unauthorized Registry Actor",
        detail: `Caller ${args[0]} is not authorized to perform this ERC-8004 registry action.`,
        args: { caller: String(args[0]) },
      };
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
