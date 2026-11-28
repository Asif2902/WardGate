import "dotenv/config";
import assert from "node:assert/strict";
import test from "node:test";
import { ethers } from "ethers";
import { WARDGATE_VAULT_ABI, ERC8004_REGISTRY_ABI } from "../shared/abis.js";
import { decodeContractError, decodeCustomErrorData } from "../lib/errors.js";
import {
  buildPaymentRequiredChallenge,
  decodeX402Header,
  encodeX402Header,
} from "../lib/x402.js";

const vaultIface = new ethers.Interface(WARDGATE_VAULT_ABI);
const registryIface = new ethers.Interface(ERC8004_REGISTRY_ABI);

test("x402 v2 header codec round-trips structured payment payloads", () => {
  const payload = { txHash: "0x" + "ab".repeat(32), taskId: ethers.id("demo"), amount: "100000" };
  const encoded = encodeX402Header(payload);
  assert.equal(typeof encoded, "string");
  assert.deepEqual(decodeX402Header(encoded), payload);
  assert.deepEqual(decodeX402Header(JSON.stringify(payload)), payload);
});

test("x402 v2 challenge builder includes standard PAYMENT-REQUIRED and 6-decimal tUSD8 fields", () => {
  const merchant = "0xa344eBdb6BEe18fAdA8480772EEc90eaE1d08DBE";
  const challenge = buildPaymentRequiredChallenge({
    resource: "/api/x402/trusted",
    description: "Test oracle",
    amountUnits: "100000",
    recipient: merchant,
    merchantTrustTier: "trusted",
  });

  assert.equal(challenge.requirement.x402Version, 2);
  assert.equal(challenge.requirement.chainId, 44005);
  assert.equal(challenge.requirement.assetDecimals, 6);
  assert.equal(challenge.requirement.amount, "100000");
  assert.equal(challenge.requirement.amountFormatted, "0.1");
  assert.equal(challenge.headers["X-Payment-Chain-Id"], "44005");
  assert.deepEqual(decodeX402Header(challenge.headers["PAYMENT-REQUIRED"]), challenge.requirement);
});

test("error decoder translates all WardGateVault and ERC8004Registry custom errors into plain English", () => {
  const intentData = vaultIface.encodeErrorResult("IntentMismatch", [ethers.id("tampered")]);
  const intentDecoded = decodeCustomErrorData(intentData);
  assert.equal(intentDecoded.code, "IntentMismatch");
  assert.match(intentDecoded.detail, /Prompt injection/i);

  const cooldownData = vaultIface.encodeErrorResult("CooldownActive", [1700000045n, 1700000030n]);
  const cooldownDecoded = decodeCustomErrorData(cooldownData);
  assert.equal(cooldownDecoded.code, "CooldownActive");
  assert.equal(cooldownDecoded.args.remainingSeconds, 15);
  assert.match(cooldownDecoded.detail, /15s/);

  const perTxData = vaultIface.encodeErrorResult("ExceedsPerTxCap", [6_000_000n, 5_000_000n]);
  const perTxDecoded = decodeCustomErrorData(perTxData);
  assert.equal(perTxDecoded.code, "ExceedsPerTxCap");
  assert.match(perTxDecoded.detail, /6\.0 tUSD8/);
  assert.match(perTxDecoded.detail, /5\.0 tUSD8/);

  const dailyData = vaultIface.encodeErrorResult("ExceedsDailyCap", [5_000_000n, 1_500_000n, 20_000_000n]);
  const dailyDecoded = decodeCustomErrorData(dailyData);
  assert.equal(dailyDecoded.code, "ExceedsDailyCap");
  assert.match(dailyDecoded.detail, /1\.5 tUSD8/);

  const inactiveData = vaultIface.encodeErrorResult("SessionInactiveOrExpired", [
    "0x435b0C9D33e47d7A6C21919909591e42F4074e6F",
    1700000000n,
    1700000100n,
  ]);
  const inactiveDecoded = decodeCustomErrorData(inactiveData);
  assert.equal(inactiveDecoded.code, "SessionInactiveOrExpired");
  assert.match(inactiveDecoded.title, /Expired/);

  const scoreData = registryIface.encodeErrorResult("ScoreOutOfRange", [105, 100]);
  const scoreDecoded = decodeCustomErrorData(scoreData);
  assert.equal(scoreDecoded.code, "ScoreOutOfRange");
  assert.equal(scoreDecoded.args.provided, 105);

  const wrappedErr = decodeContractError({ info: { error: { data: intentData } } });
  assert.equal(wrappedErr.code, "IntentMismatch");
});
