import { ethers } from "ethers";
import {
  computeIntentHash,
  explorerTxUrl,
  getEnvConfig,
  getProvider,
  getRelayerSigner,
  getVaultV2Contract,
} from "./chain.js";
import { decodeContractError } from "./errors.js";
import { parseVaultEventsFromReceipt } from "./x402.js";

export const AGENT_PAYMENT_EIP712_TYPES = {
  AgentPaymentRequest: [
    { name: "sessionKey", type: "address" },
    { name: "recipient", type: "address" },
    { name: "amount", type: "uint256" },
    { name: "taskId", type: "bytes32" },
    { name: "deadline", type: "uint64" },
  ],
};

export async function signAgentPaymentRequestEip712({
  sessionWallet,
  chainId,
  vaultAddress,
  recipient,
  amountUnits,
  taskId,
  deadlineSeconds = 300,
}) {
  const nowSec = Math.floor(Date.now() / 1000);
  const deadline = BigInt(nowSec + deadlineSeconds);
  const request = {
    sessionKey: ethers.getAddress(sessionWallet.address),
    recipient: ethers.getAddress(recipient),
    amount: BigInt(amountUnits),
    taskId,
    deadline,
  };

  const domain = {
    name: "WardGateVaultV2",
    version: "2",
    chainId: BigInt(chainId),
    verifyingContract: ethers.getAddress(vaultAddress),
  };

  const signature = await sessionWallet.signTypedData(domain, AGENT_PAYMENT_EIP712_TYPES, request);
  return { request, signature, deadline: Number(deadline) };
}

/**
 * Executes a scoped agent payment against a user's `WardGateVaultV2` (either via gasless EIP-712 relayer
 * or direct sessionWallet transaction if self-funded with >= 0.002 tQDAY).
 * Always performs a zero-gas `eth_call` static simulation first to avoid burning gas on invalid requests.
 */
export async function executeVaultV2Payment({
  vaultAddress,
  sessionWallet = null,
  signedRequest = null,
  signature = null,
  recipient,
  amountUnits,
  taskId,
  broadcastReverts = false,
}) {
  const cfg = getEnvConfig();
  const provider = getProvider();
  const normalizedVault = ethers.getAddress(vaultAddress);
  const normalizedRecipient = ethers.getAddress(recipient);
  const amountBig = BigInt(amountUnits);
  const intentHash = computeIntentHash(taskId, normalizedRecipient, amountBig);

  // Determine whether sessionWallet can self-fund gas or if we should use gasless EIP-712 relayer
  let useDirectSessionTx = false;
  if (sessionWallet && !signedRequest) {
    try {
      const bal = await provider.getBalance(sessionWallet.address);
      if (bal >= ethers.parseEther("0.002")) {
        useDirectSessionTx = true;
      }
    } catch {
      useDirectSessionTx = false;
    }
  }

  let reqStruct = signedRequest;
  let sigBytes = signature;
  let signerUsed;

  if (useDirectSessionTx) {
    signerUsed = sessionWallet.connect(provider);
  } else {
    signerUsed = getRelayerSigner();
    if (!reqStruct || !sigBytes) {
      if (!sessionWallet) {
        throw new Error("Either sessionWallet or pre-signed EIP-712 (signedRequest, signature) is required.");
      }
      const net = await provider.getNetwork();
      const signed = await signAgentPaymentRequestEip712({
        sessionWallet,
        chainId: net.chainId,
        vaultAddress: normalizedVault,
        recipient: normalizedRecipient,
        amountUnits: amountBig,
        taskId,
      });
      reqStruct = signed.request;
      sigBytes = signed.signature;
    } else {
      reqStruct = {
        sessionKey: ethers.getAddress(reqStruct.sessionKey),
        recipient: ethers.getAddress(reqStruct.recipient),
        amount: BigInt(reqStruct.amount),
        taskId: reqStruct.taskId,
        deadline: BigInt(reqStruct.deadline),
      };
    }
  }

  const vault = getVaultV2Contract(normalizedVault, signerUsed);

  // 1. Zero-Gas Static Simulation (`eth_call`)
  try {
    if (useDirectSessionTx) {
      await vault.executeAgentPayment.staticCall(normalizedRecipient, amountBig, taskId);
    } else {
      await vault.executeRelayedAgentPayment.staticCall(reqStruct, sigBytes);
    }
  } catch (simErr) {
    const decoded = decodeContractError(simErr);
    let revertedTx = null;

    if (broadcastReverts) {
      try {
        const tx = useDirectSessionTx
          ? await vault.executeAgentPayment(normalizedRecipient, amountBig, taskId, { gasLimit: 320000n })
          : await vault.executeRelayedAgentPayment(reqStruct, sigBytes, { gasLimit: 350000n });
        const receipt = await provider.waitForTransaction(tx.hash);
        revertedTx = {
          txHash: tx.hash,
          blockNumber: receipt?.blockNumber || null,
          status: receipt?.status ?? 0,
          explorerUrl: explorerTxUrl(tx.hash),
        };
      } catch (bErr) {
        const txHash = bErr?.receipt?.hash || bErr?.transactionHash || null;
        if (txHash) {
          revertedTx = {
            txHash,
            blockNumber: bErr?.receipt?.blockNumber || null,
            status: 0,
            explorerUrl: explorerTxUrl(txHash),
          };
        }
      }
    }

    return {
      outcome: "reverted",
      vaultAddress: normalizedVault,
      executionMethod: useDirectSessionTx ? "direct_session_tx" : "eip712_relayed",
      intentHash,
      recipient: normalizedRecipient,
      amountUnits: amountBig.toString(),
      amountFormatted: ethers.formatUnits(amountBig, 6),
      error: decoded,
      revertedTx,
    };
  }

  // 2. Broadcast live transaction on QDay Aevum
  const tx = useDirectSessionTx
    ? await vault.executeAgentPayment(normalizedRecipient, amountBig, taskId)
    : await vault.executeRelayedAgentPayment(reqStruct, sigBytes);
  const receipt = await tx.wait();
  const { executed, quarantined } = parseVaultEventsFromReceipt(receipt, normalizedVault);

  if (quarantined.length > 0) {
    return {
      outcome: "quarantined",
      vaultAddress: normalizedVault,
      executionMethod: useDirectSessionTx ? "direct_session_tx" : "eip712_relayed",
      txHash: tx.hash,
      blockNumber: receipt.blockNumber,
      explorerUrl: explorerTxUrl(tx.hash),
      intentHash,
      quarantine: quarantined[0],
    };
  }

  if (executed.length > 0) {
    return {
      outcome: "executed",
      vaultAddress: normalizedVault,
      executionMethod: useDirectSessionTx ? "direct_session_tx" : "eip712_relayed",
      txHash: tx.hash,
      blockNumber: receipt.blockNumber,
      explorerUrl: explorerTxUrl(tx.hash),
      intentHash,
      execution: executed[0],
    };
  }

  return {
    outcome: "unknown",
    vaultAddress: normalizedVault,
    txHash: tx.hash,
    blockNumber: receipt.blockNumber,
    explorerUrl: explorerTxUrl(tx.hash),
    intentHash,
    chainId: cfg.chainId,
  };
}
