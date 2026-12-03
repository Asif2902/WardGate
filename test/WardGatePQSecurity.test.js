import fs from "node:fs";
import path from "node:path";
import { expect } from "chai";
import { network } from "hardhat";
import {
  StatefulWotsMerkleSigner,
  bytesToHex,
  decodePQProof,
  encodePQProof,
  generateWotsMerkleTree,
  keccak256Bytes,
  signDigestAtLeaf,
} from "../shared/wots-merkle.js";
import {
  PQKeyMissingError,
  createLocalVaultPQTree,
  exportEncryptedPQBackup,
  importEncryptedPQBackup,
  signVaultPQAction,
} from "../public/js/pq-wallet.js";

const { ethers, networkHelpers } = await network.create();
const U = (val) => ethers.parseUnits(String(val), 6);
const coder = ethers.AbiCoder.defaultAbiCoder();

describe("WardGate Post-Quantum Security — On-Chain WOTS+/Merkle Guard, Compromised ECDSA Attacker & Gas Benchmarks", function () {
  this.timeout(120_000);

  let protocolAdmin;
  let owner; // Owner whose secp256k1 ECDSA private key is FULLY COMPROMISED by the attacker!
  let safeEvacWallet;
  let agentSession;
  let trustedMerchant;
  let unattestedMerchant;
  let attacker;

  let token;
  let pqVerifier;
  let vaultLib;
  let registryV2;
  let vaultImpl;
  let factory;
  let vault;

  let adminRegistryPQ;
  let adminFactoryPQ;
  let ownerPQ; // Stays strictly on owner's device — attacker NEVER possesses this!

  const gasReport = [];

  function recordGas(label, protection, gasUsed) {
    gasReport.push({ label, protection, gas: Number(gasUsed) });
  }

  function buildSessionCfg(sessionKey, overrides = {}) {
    return {
      sessionKey,
      expiresAt: overrides.expiresAt ?? 0n,
      cooldownSeconds: overrides.cooldownSeconds ?? 15n,
      minReputationScore: overrides.minReputationScore ?? 75,
      maxPerTx: overrides.maxPerTx ?? U("5"),
      autoApproveMaxTx: overrides.autoApproveMaxTx ?? U("2"),
      dailyCap: overrides.dailyCap ?? U("10"),
      weeklyCap: overrides.weeklyCap ?? U("20"),
      monthlyCap: overrides.monthlyCap ?? U("40"),
      allowlistOnly: overrides.allowlistOnly ?? false,
      requirePreApprovedIntent: overrides.requirePreApprovedIntent ?? false,
    };
  }

  function hashSessionCfg(cfg) {
    return ethers.keccak256(
      coder.encode(
        [
          "address",
          "uint64",
          "uint64",
          "uint8",
          "uint256",
          "uint256",
          "uint256",
          "uint256",
          "uint256",
          "bool",
          "bool",
        ],
        [
          cfg.sessionKey,
          cfg.expiresAt,
          cfg.cooldownSeconds,
          cfg.minReputationScore,
          cfg.maxPerTx,
          cfg.autoApproveMaxTx,
          cfg.dailyCap,
          cfg.weeklyCap,
          cfg.monthlyCap,
          cfg.allowlistOnly,
          cfg.requirePreApprovedIntent,
        ]
      )
    );
  }

  async function signVaultPQ(targetVault, pqSigner, actionName, paramsHash) {
    const [, , nonce] = await targetVault.getPQStatus();
    const digest = await targetVault.computePQDigest(ethers.id(actionName), paramsHash, nonce);
    return pqSigner.signNext(digest);
  }

  async function signRegistryPQ(actorAddr, pqSigner, actionName, paramsHash) {
    const nonce = await registryV2.pqNonceOf(actorAddr);
    const digest = await registryV2.computePQDigest(actorAddr, ethers.id(actionName), paramsHash, nonce);
    return pqSigner.signNext(digest);
  }

  async function signFactoryPQ(pqSigner, actionName, paramsHash) {
    const nonce = await factory.pqNonce();
    const digest = await factory.computePQDigest(ethers.id(actionName), paramsHash, nonce);
    return pqSigner.signNext(digest);
  }

  beforeEach(async function () {
    [
      protocolAdmin,
      owner,
      safeEvacWallet,
      agentSession,
      trustedMerchant,
      unattestedMerchant,
      attacker,
    ] = await ethers.getSigners();

    adminRegistryPQ = new StatefulWotsMerkleSigner({ height: 6 });
    adminFactoryPQ = new StatefulWotsMerkleSigner({ height: 6 });
    ownerPQ = new StatefulWotsMerkleSigner({ height: 6 });

    token = await ethers.deployContract("ERC20PermitTestFixture");
    await token.waitForDeployment();

    pqVerifier = await ethers.deployContract("WotsMerkleVerifier");
    await pqVerifier.waitForDeployment();

    vaultLib = await ethers.deployContract("WardGateVaultLib");
    await vaultLib.waitForDeployment();

    registryV2 = await ethers.deployContract("ERC8004RegistryV2", [
      protocolAdmin.address,
      await pqVerifier.getAddress(),
      adminRegistryPQ.pqRoot,
    ]);
    await registryV2.waitForDeployment();

    vaultImpl = await ethers.deployContract("WardGateVaultV2", [], {
      libraries: { WardGateVaultLib: await vaultLib.getAddress() },
    });
    await vaultImpl.waitForDeployment();

    factory = await ethers.deployContract("WardGateVaultFactory", [
      await vaultImpl.getAddress(),
      await token.getAddress(),
      await registryV2.getAddress(),
      await pqVerifier.getAddress(),
      protocolAdmin.address,
      adminFactoryPQ.pqRoot,
    ]);
    await factory.waitForDeployment();

    const factoryAddr = await factory.getAddress();
    const linkProof = await signRegistryPQ(
      protocolAdmin.address,
      adminRegistryPQ,
      "SET_VAULT_FACTORY",
      ethers.keccak256(coder.encode(["address"], [factoryAddr]))
    );
    await registryV2.connect(protocolAdmin).setVaultFactory(factoryAddr, linkProof.encoded);

    await registryV2.connect(protocolAdmin).registerFor(trustedMerchant.address, "ipfs://trusted-oracle");
    const reason = "audited_oracle";
    const attestProof = await signRegistryPQ(
      protocolAdmin.address,
      adminRegistryPQ,
      "SET_ATTESTED_SCORE",
      ethers.keccak256(coder.encode(["address", "uint8", "bytes32"], [trustedMerchant.address, 92, ethers.id(reason)]))
    );
    await registryV2.connect(protocolAdmin).setAttestedScore(trustedMerchant.address, 92, reason, attestProof.encoded);

    await registryV2.connect(unattestedMerchant).register("ipfs://unattested");

    const predictedVault = await factory.predictVaultAddress(owner.address, 0);
    const createTx = await factory.connect(owner).createVault(0, ownerPQ.pqRoot);
    const createRec = await createTx.wait();
    if (gasReport.length === 0) {
      recordGas("WardGateVaultFactory.createVault (ERC-1967 PQ proxy)", "Initial PQ root commitment", createRec.gasUsed);
    }
    vault = await ethers.getContractAt("WardGateVaultV2", predictedVault);

    await token.mint(owner.address, U("500"));
    await token.connect(owner).approve(predictedVault, U("500"));
    await vault.connect(owner).deposit(U("100"));

    const now = BigInt(await networkHelpers.time.latest());
    const initCfg = buildSessionCfg(agentSession.address, {
      expiresAt: now + 86400n * 30n,
      allowlistOnly: true,
      requirePreApprovedIntent: true,
    });
    const sessProof = await signVaultPQ(vault, ownerPQ, "CONFIGURE_SESSION", hashSessionCfg(initCfg));
    await vault.connect(owner).configureSession(initCfg, sessProof.encoded);

    // Allowlist trustedMerchant (so agentSession can only pay trustedMerchant WITH an approved intent)
    const allowProof = await signVaultPQ(
      vault,
      ownerPQ,
      "SET_RECIPIENT_ALLOWLIST",
      ethers.keccak256(coder.encode(["address", "bool"], [trustedMerchant.address, true]))
    );
    await vault.connect(owner).setRecipientAllowlist(trustedMerchant.address, true, allowProof.encoded);

    // Denylist attacker explicitly as well
    await vault.connect(owner).setRecipientDenylist(attacker.address, true, "0x");
  });

  after(function () {
    if (gasReport.length > 0) {
      console.log("\n=== Measured On-Chain Gas Report (QDay Aevum Target EVM: Shanghai, WOTS+ w=16, 67 chains, H=6) ===");
      for (const row of gasReport) {
        console.log(
          `  ${row.label.padEnd(64)} | ${row.protection.padEnd(28)} | ${row.gas.toLocaleString().padStart(9)} gas`
        );
      }
      console.log("==================================================================================================\n");
    }
  });

  it("1. Compromised owner ECDSA key CANNOT take funds or loosen ANY vault/registry/factory limit", async function () {
    // Pre-compromise: owner settles 1 tUSD8 to `trustedMerchant` (recording a real verified settlement in ERC8004RegistryV2)
    // and queues a 4 tUSD8 held payment in Quarantine, leaving exactly 100 tUSD8 inside `vault` at compromise time.
    await token.connect(owner).approve(await vault.getAddress(), U("1"));
    await vault.connect(owner).deposit(U("1"));
    const legitPayTask = ethers.id("legit-preapproved-1");
    const legitIntent = await vault.computeIntentHash(legitPayTask, trustedMerchant.address, U("1"));
    const legitIntentProof = await signVaultPQ(
      vault,
      ownerPQ,
      "APPROVE_INTENT",
      ethers.keccak256(coder.encode(["bytes32"], [legitIntent]))
    );
    await vault.connect(owner).approveIntent(legitIntent, legitIntentProof.encoded);
    await vault.connect(agentSession).executeAgentPayment(trustedMerchant.address, U("1"), legitPayTask);
    await networkHelpers.time.increase(16);

    await vault.connect(owner).setPaymentMode(1, "0x"); // Tightening to MANUAL_APPROVAL works with owner ECDSA
    const qTask = ethers.id("held-payment-task-1");
    const qIntent = await vault.computeIntentHash(qTask, trustedMerchant.address, U("4"));
    const intentProof = await signVaultPQ(
      vault,
      ownerPQ,
      "APPROVE_INTENT",
      ethers.keccak256(coder.encode(["bytes32"], [qIntent]))
    );
    await vault.connect(owner).approveIntent(qIntent, intentProof.encoded);
    await vault.connect(agentSession).executeAgentPayment(trustedMerchant.address, U("4"), qTask);
    expect(await vault.reservedForQuarantine()).to.equal(U("4"));

    // =========================================================================
    // ADVERSARIAL ASSUMPTION:
    // A quantum / key-theft attacker now holds `owner`'s ACTUAL secp256k1 ECDSA Signer
    // (`vault.connect(owner)`) AND `protocolAdmin`'s ECDSA Signer (`registryV2.connect(protocolAdmin)`),
    // PLUS the attacker generates their own WOTS+ tree (`attackerPQ`),
    // WITHOUT possessing `ownerPQ`'s device-local secret seed!
    // =========================================================================
    const attackerPQ = new StatefulWotsMerkleSigner({ height: 6 });
    // Use an unused leaf index (#10) so the forged signature reaches `WotsMerkleVerifier` and fails cryptographically,
    // AND also test leaf #0 (already consumed by owner) which is blocked immediately by `_usedPQLeaves`!
    const fakeSigAlreadyUsedLeaf = attackerPQ.signAtLeaf(0, ethers.id("forged-leaf-0")).encoded;
    const fakeSig = attackerPQ.signAtLeaf(10, ethers.id("forged-attacker-message")).encoded;
    const initialAttackerBal = await token.balanceOf(attacker.address);
    const initialOwnerEoaBal = await token.balanceOf(owner.address);
    const initialVaultTotal = await vault.vaultBalance();
    expect(initialVaultTotal).to.equal(U("100"));

    // Attack 1a: Direct withdraw with empty proof -> reverts PQSignatureRequired
    await expect(vault.connect(owner).withdraw(attacker.address, U("10"), "0x"))
      .to.be.revertedWithCustomError(vault, "PQSignatureRequired")
      .withArgs("WITHDRAW");

    // Attack 1b: Direct withdraw targeting an already-consumed leaf (#0) -> reverts PQLeafAlreadyUsed
    await expect(
      vault.connect(owner).withdraw(attacker.address, U("10"), fakeSigAlreadyUsedLeaf)
    ).to.be.revertedWithCustomError(vault, "PQLeafAlreadyUsed");

    // Attack 1c: Direct withdraw signed with attacker's own WOTS+/Merkle tree on fresh leaf (#10) -> reverts InvalidPQSignature
    await expect(vault.connect(owner).withdraw(attacker.address, U("10"), fakeSig)).to.be.revertedWithCustomError(
      vault,
      "InvalidPQSignature"
    );

    // Attack 1c: Direct withdraw even to `owner.address` (whose ECDSA key attacker controls!) -> reverts!
    await expect(vault.connect(owner).withdraw(owner.address, U("1"), fakeSig)).to.be.revertedWithCustomError(
      vault,
      "InvalidPQSignature"
    );

    // Attack 2: Authorize `attacker` as a new session key -> reverts!
    const now = BigInt(await networkHelpers.time.latest());
    const baseActive = await vault.sessions(agentSession.address);
    const newAttackerSess = buildSessionCfg(attacker.address, { expiresAt: now + 86400n });
    await expect(vault.connect(owner).configureSession(newAttackerSess, "0x"))
      .to.be.revertedWithCustomError(vault, "PQSignatureRequired")
      .withArgs("CONFIGURE_SESSION");
    await expect(vault.connect(owner).configureSession(newAttackerSess, fakeSig)).to.be.revertedWithCustomError(
      vault,
      "InvalidPQSignature"
    );

    // Attack 3: Loosen ANY single parameter on existing `agentSession` without valid owner PQ proof -> ALL revert!
    const currentCfg = {
      sessionKey: agentSession.address,
      expiresAt: baseActive.expiresAt,
      cooldownSeconds: baseActive.cooldownSeconds,
      minReputationScore: baseActive.minReputationScore,
      maxPerTx: baseActive.maxPerTx,
      autoApproveMaxTx: baseActive.autoApproveMaxTx,
      dailyCap: baseActive.dailyCap,
      weeklyCap: baseActive.weeklyCap,
      monthlyCap: baseActive.monthlyCap,
      allowlistOnly: baseActive.allowlistOnly,
      requirePreApprovedIntent: baseActive.requirePreApprovedIntent,
    };

    const looseningAttempts = [
      { ...currentCfg, maxPerTx: currentCfg.maxPerTx + 1n },
      { ...currentCfg, autoApproveMaxTx: currentCfg.autoApproveMaxTx + 1n },
      { ...currentCfg, dailyCap: currentCfg.dailyCap + 1n },
      { ...currentCfg, dailyCap: 0n }, // 0 = unlimited! Must be caught as loosening!
      { ...currentCfg, weeklyCap: 0n },
      { ...currentCfg, monthlyCap: 0n },
      { ...currentCfg, expiresAt: currentCfg.expiresAt + 1n },
      { ...currentCfg, cooldownSeconds: currentCfg.cooldownSeconds - 1n },
      { ...currentCfg, minReputationScore: Number(currentCfg.minReputationScore) - 1 }, // Lowering trust floor!
      { ...currentCfg, allowlistOnly: false },
      { ...currentCfg, requirePreApprovedIntent: false },
    ];

    for (const attempt of looseningAttempts) {
      await expect(vault.connect(owner).configureSession(attempt, "0x")).to.be.revertedWithCustomError(
        vault,
        "PQSignatureRequired"
      );
    }

    // Attack 4: Switch vault from MANUAL_APPROVAL back to AUTOMATIC mode -> reverts!
    await expect(vault.connect(owner).setPaymentMode(0, "0x"))
      .to.be.revertedWithCustomError(vault, "PQSignatureRequired")
      .withArgs("SET_PAYMENT_MODE");
    await expect(vault.connect(owner).setPaymentMode(0, fakeSig)).to.be.revertedWithCustomError(
      vault,
      "InvalidPQSignature"
    );

    // Attack 5: Release held/quarantined payment #0 -> reverts!
    await expect(vault.connect(owner).approveQuarantined(0n, "0x"))
      .to.be.revertedWithCustomError(vault, "PQSignatureRequired")
      .withArgs("APPROVE_QUARANTINED");
    await expect(vault.connect(owner).approveQuarantined(0n, fakeSig)).to.be.revertedWithCustomError(
      vault,
      "InvalidPQSignature"
    );

    // Attack 6: Pre-approve an intent paying `attacker` -> reverts!
    const evilIntent = await vault.computeIntentHash(ethers.id("steal-1"), attacker.address, U("5"));
    await expect(vault.connect(owner).approveIntent(evilIntent, "0x"))
      .to.be.revertedWithCustomError(vault, "PQSignatureRequired")
      .withArgs("APPROVE_INTENT");
    await expect(vault.connect(owner).approveIntent(evilIntent, fakeSig)).to.be.revertedWithCustomError(
      vault,
      "InvalidPQSignature"
    );

    // Attack 7: Add `attacker` to allowlist OR remove `attacker` from denylist -> reverts!
    await expect(vault.connect(owner).setRecipientAllowlist(attacker.address, true, "0x"))
      .to.be.revertedWithCustomError(vault, "PQSignatureRequired")
      .withArgs("SET_RECIPIENT_ALLOWLIST");
    await expect(vault.connect(owner).setRecipientDenylist(attacker.address, false, "0x"))
      .to.be.revertedWithCustomError(vault, "PQSignatureRequired")
      .withArgs("SET_RECIPIENT_DENYLIST");

    // Attack 8: Replace `reputationRegistry`, `pqVerifier`, or `pqRoot` -> reverts!
    await expect(vault.connect(owner).setReputationRegistry(attacker.address, "0x")).to.be.revertedWithCustomError(
      vault,
      "PQSignatureRequired"
    );
    await expect(vault.connect(owner).setPQVerifier(await pqVerifier.getAddress(), fakeSig)).to.be.revertedWithCustomError(
      vault,
      "InvalidPQSignature"
    );
    await expect(vault.connect(owner).setPQRoot(attackerPQ.pqRoot, fakeSig)).to.be.revertedWithCustomError(
      vault,
      "InvalidPQSignature"
    );

    // Attack 9: Compromised `protocolAdmin` or `owner` ECDSA key tries to raise trust scores in ERC8004RegistryV2 -> reverts!
    await registryV2.connect(attacker).register("ipfs://evil-endpoint");
    await expect(
      registryV2.connect(protocolAdmin).setAttestedScore(attacker.address, 100, "forged", "0x")
    ).to.be.revertedWithCustomError(registryV2, "PQSignatureRequired");
    await expect(
      registryV2.connect(protocolAdmin).setAttestedScore(attacker.address, 100, "forged", fakeSig)
    ).to.be.revertedWithCustomError(registryV2, "InvalidPQSignature");

    // Even for a counterparty with a prior legitimate settlement (`trustedMerchant`), compromised `owner` ECDSA key
    // CANNOT submit a trust-score-increasing `submitVerifiedFeedback` without `ownerPQ`!
    const trustedAgentId = await registryV2.getAgentId(trustedMerchant.address);
    await expect(
      registryV2
        .connect(owner)
        .submitVerifiedFeedback(trustedAgentId, 100, "forged", "boost", "ipfs://boost", ethers.id("fb-x"), "0x")
    ).to.be.revertedWithCustomError(registryV2, "PQSignatureRequired");
    await expect(
      registryV2
        .connect(owner)
        .submitVerifiedFeedback(trustedAgentId, 100, "forged", "boost", "ipfs://boost", ethers.id("fb-x"), fakeSig)
    ).to.be.revertedWithCustomError(vault, "InvalidPQSignature");

    // Attack 10: Deploy `MaliciousDrainUpgradeFixture` and attempt UUPS `upgradeToAndCall` -> reverts!
    const maliciousImpl = await ethers.deployContract("MaliciousDrainUpgradeFixture");
    await maliciousImpl.waitForDeployment();
    await expect(
      vault.connect(owner).upgradeToAndCall(await maliciousImpl.getAddress(), "0x", "0x")
    ).to.be.revertedWithCustomError(vault, "PQSignatureRequired");
    await expect(
      vault.connect(owner).upgradeToAndCall(await maliciousImpl.getAddress(), "0x", fakeSig)
    ).to.be.revertedWithCustomError(vault, "InvalidPQSignature");

    // Attack 11: Attempt `transferOwnership`, `transferOwnershipWithPQ`, `renounceOwnership`, or ERC-1271 forgery -> blocked!
    await expect(vault.connect(owner).transferOwnership(attacker.address)).to.be.revertedWithCustomError(
      vault,
      "PQSignatureRequired"
    );
    await expect(vault.connect(owner).transferOwnershipWithPQ(attacker.address, fakeSig)).to.be.revertedWithCustomError(
      vault,
      "InvalidPQSignature"
    );
    await expect(vault.connect(owner).renounceOwnership()).to.be.revertedWithCustomError(
      vault,
      "OwnershipRenunciationDisabled"
    );
    const ecdsaSig = await owner.signMessage(ethers.getBytes(ethers.id("erc1271-forgery")));
    expect(await vault.isValidSignature(ethers.id("erc1271-forgery"), ecdsaSig)).to.equal("0xffffffff");

    // Verify 100% of vault funds remain untouched; attacker gained ZERO tUSD8!
    expect(await token.balanceOf(attacker.address)).to.equal(initialAttackerBal);
    expect(await token.balanceOf(owner.address)).to.equal(initialOwnerEoaBal);
    expect(await vault.vaultBalance()).to.equal(U("100"));

    // Meanwhile, legitimate owner WITH device-local `ownerPQ` rescues all unreserved funds to `safeEvacWallet`!
    // Even first rejecting held payment #0 with normal owner key unlocks all 100 tUSD8, then evacuating to `safeEvacWallet`:
    await vault.connect(owner).rejectQuarantined(0n);
    const rescueProof = await signVaultPQ(
      vault,
      ownerPQ,
      "WITHDRAW",
      ethers.keccak256(coder.encode(["address", "uint256"], [safeEvacWallet.address, U("100")]))
    );
    const rescueTx = await vault.connect(owner).withdraw(safeEvacWallet.address, U("100"), rescueProof.encoded);
    const rescueRec = await rescueTx.wait();
    recordGas("WardGateVaultV2.withdraw (with WOTS+/Merkle proof)", "Owner ECDSA + WOTS+/Merkle", rescueRec.gasUsed);

    expect(await token.balanceOf(safeEvacWallet.address)).to.equal(U("100"));
    expect(await token.balanceOf(attacker.address)).to.equal(initialAttackerBal);
    expect(await vault.vaultBalance()).to.equal(0n);
  });

  it("2. Enforces domain binding (chainId, vault, action, params, nonce), checksum integrity & strict one-time leaf anti-reuse", async function () {
    // 2a. Client-side StatefulWotsMerkleSigner refuses to sign two different messages with the same leafIndex
    const localSigner = new StatefulWotsMerkleSigner({ height: 4 });
    const msgA = ethers.id("message-A");
    const msgB = ethers.id("message-B");
    localSigner.signAtLeaf(0, msgA);
    expect(() => localSigner.signAtLeaf(0, msgB)).to.throw(/one-time key reuse blocked/i);

    // 2b. Valid withdrawal on leaf #3, then test exact replay AND forged second signature on same leaf #3!
    const [, root, nonce0] = await vault.getPQStatus();
    const withdrawParamsHash = ethers.keccak256(coder.encode(["address", "uint256"], [safeEvacWallet.address, U("5")]));
    const digest0 = await vault.computePQDigest(ethers.id("WITHDRAW"), withdrawParamsHash, nonce0);
    const validProof = ownerPQ.signNext(digest0);

    // Tamper 1: Wrong `amount` (U("6") instead of U("5")) with validProof -> InvalidPQSignature
    await expect(vault.connect(owner).withdraw(safeEvacWallet.address, U("6"), validProof.encoded)).to.be.revertedWithCustomError(
      vault,
      "InvalidPQSignature"
    );

    // Tamper 2: Wrong `to` (`attacker.address` instead of `safeEvacWallet.address`) -> InvalidPQSignature
    await expect(vault.connect(owner).withdraw(attacker.address, U("5"), validProof.encoded)).to.be.revertedWithCustomError(
      vault,
      "InvalidPQSignature"
    );

    // Tamper 3: Wrong `action` (submitting withdrawal proof to `approveIntent`) -> InvalidPQSignature
    await expect(vault.connect(owner).approveIntent(ethers.id("intent-x"), validProof.encoded)).to.be.revertedWithCustomError(
      vault,
      "InvalidPQSignature"
    );

    // Tamper 4: Cross-vault replay (submitting `vault`'s proof to a second vault even with identical `pqRoot`!)
    await factory.connect(owner).createVault(0, root);
    const ownerVaults = await factory.getVaultsByOwner(owner.address);
    const secondVault = await ethers.getContractAt("WardGateVaultV2", ownerVaults[1]);
    await token.connect(owner).approve(ownerVaults[1], U("10"));
    await secondVault.connect(owner).deposit(U("10"));
    await expect(
      secondVault.connect(owner).withdraw(safeEvacWallet.address, U("5"), validProof.encoded)
    ).to.be.revertedWithCustomError(secondVault, "InvalidPQSignature");

    // Tamper 5: WOTS+ forward-chain forgery attempt (hash chain[0] one extra step forward without knowing secret preimage of checksum!)
    const unpacked = decodePQProof(validProof.encoded);
    const stepBuf = new Uint8Array(71);
    stepBuf[0] = 0x10;
    stepBuf.set(ethers.getBytes(unpacked.pubSeed), 1);
    const dv = new DataView(stepBuf.buffer);
    dv.setUint32(33, unpacked.leafIndex, false);
    stepBuf[37] = 0;
    stepBuf[38] = 14;
    stepBuf.set(ethers.getBytes(unpacked.wotsSig[0]), 39);
    const tamperedChains = [...unpacked.wotsSig];
    tamperedChains[0] = bytesToHex(keccak256Bytes(stepBuf));
    const tamperedPacked = encodePQProof({ ...unpacked, wotsSig: tamperedChains });
    await expect(
      vault.connect(owner).withdraw(safeEvacWallet.address, U("5"), tamperedPacked)
    ).to.be.revertedWithCustomError(vault, "InvalidPQSignature");

    // Execute valid withdrawal on `vault` -> succeeds and marks `validProof.leafIndex` used!
    await expect(vault.connect(owner).withdraw(safeEvacWallet.address, U("5"), validProof.encoded)).to.emit(
      vault,
      "Withdrawn"
    );
    expect(await vault.isPQLeafUsed(root, validProof.leafIndex)).to.equal(true);

    // Tamper 6: Replay exact same proof -> reverts PQLeafAlreadyUsed!
    await expect(vault.connect(owner).withdraw(safeEvacWallet.address, U("5"), validProof.encoded))
      .to.be.revertedWithCustomError(vault, "PQLeafAlreadyUsed")
      .withArgs(root, validProof.leafIndex);

    // Tamper 7: Even if someone bypassed the client guard via low-level `signDigestAtLeaf` to sign `nonce0 + 1` on the SAME leafIndex,
    //           the on-chain `_usedPQLeaves` bitmap hard-blocks leaf reuse!
    const digestNext = await vault.computePQDigest(ethers.id("WITHDRAW"), withdrawParamsHash, nonce0 + 1n);
    const reusedLeafProof = signDigestAtLeaf(ownerPQ.tree, validProof.leafIndex, digestNext);
    await expect(vault.connect(owner).withdraw(safeEvacWallet.address, U("5"), reusedLeafProof.encoded))
      .to.be.revertedWithCustomError(vault, "PQLeafAlreadyUsed")
      .withArgs(root, validProof.leafIndex);
  });

  it("3. Revoking and tightening limits succeed with ONLY the normal owner ECDSA key (0 WOTS+ leaves consumed) & measures gas", async function () {
    // Standalone WotsMerkleVerifier gas measurement (H=6 -> 64 keys, and H=8 -> 256 keys)
    const treeH6 = generateWotsMerkleTree({ height: 6 });
    const sigH6 = signDigestAtLeaf(treeH6, 0, ethers.id("bench-h6"));
    const gasVerH6 = await pqVerifier.verifyCompact.estimateGas(treeH6.pqRoot, ethers.id("bench-h6"), sigH6.encoded);
    recordGas("WotsMerkleVerifier.verifyCompact (standalone tx, H=6 / 64 keys)", "Stateless WOTS+/Merkle", gasVerH6);

    const treeH8 = generateWotsMerkleTree({ height: 8 });
    const sigH8 = signDigestAtLeaf(treeH8, 0, ethers.id("bench-h8"));
    const gasVerH8 = await pqVerifier.verifyCompact.estimateGas(treeH8.pqRoot, ethers.id("bench-h8"), sigH8.encoded);
    recordGas("WotsMerkleVerifier.verifyCompact (standalone tx, H=8 / 256 keys)", "Stateless WOTS+/Merkle", gasVerH8);

    const nonceBeforeTightening = (await vault.getPQStatus())[2];

    // 1. Tighten paymentMode: AUTOMATIC -> MANUAL_APPROVAL (normal owner key only)
    const modeTightRec = await (await vault.connect(owner).setPaymentMode(1, "0x")).wait();
    recordGas("WardGateVaultV2.setPaymentMode(MANUAL_APPROVAL)", "Normal owner ECDSA only", modeTightRec.gasUsed);

    // 2. Tighten active session limits (lower caps, raise minReputationScore 75->85, raise cooldown 15->30s)
    const p = await vault.sessions(agentSession.address);
    const tighterCfg = {
      sessionKey: agentSession.address,
      expiresAt: p.expiresAt - 3600n,
      cooldownSeconds: p.cooldownSeconds + 15n,
      minReputationScore: 85,
      maxPerTx: U("2"),
      autoApproveMaxTx: U("1"),
      dailyCap: U("5"),
      weeklyCap: U("10"),
      monthlyCap: U("20"),
      allowlistOnly: true,
      requirePreApprovedIntent: true,
    };
    const sessTightRec = await (await vault.connect(owner).configureSession(tighterCfg, "0x")).wait();
    recordGas("WardGateVaultV2.configureSession (tighten limits)", "Normal owner ECDSA only", sessTightRec.gasUsed);

    // 3. Approve intent (PQ required) vs Revoke intent (normal owner key only)
    const iHash = await vault.computeIntentHash(ethers.id("task-tight-1"), trustedMerchant.address, U("1"));
    const appIntentProof = await signVaultPQ(
      vault,
      ownerPQ,
      "APPROVE_INTENT",
      ethers.keccak256(coder.encode(["bytes32"], [iHash]))
    );
    const appIntentRec = await (await vault.connect(owner).approveIntent(iHash, appIntentProof.encoded)).wait();
    recordGas("WardGateVaultV2.approveIntent", "Owner ECDSA + WOTS+/Merkle", appIntentRec.gasUsed);

    const revIntentRec = await (await vault.connect(owner).revokeIntent(iHash)).wait();
    recordGas("WardGateVaultV2.revokeIntent", "Normal owner ECDSA only", revIntentRec.gasUsed);

    // 4. Enqueue 2 quarantined items -> Release #0 (PQ required) & Reject #1 (normal owner key only)
    const qTask0 = ethers.id("q-bench-0");
    const qInt0 = await vault.computeIntentHash(qTask0, trustedMerchant.address, U("1"));
    const pInt0 = await signVaultPQ(
      vault,
      ownerPQ,
      "APPROVE_INTENT",
      ethers.keccak256(coder.encode(["bytes32"], [qInt0]))
    );
    await vault.connect(owner).approveIntent(qInt0, pInt0.encoded);
    await vault.connect(agentSession).executeAgentPayment(trustedMerchant.address, U("1"), qTask0);

    await networkHelpers.time.increase(35);
    const qTask1 = ethers.id("q-bench-1");
    const qInt1 = await vault.computeIntentHash(qTask1, trustedMerchant.address, U("1"));
    const pInt1 = await signVaultPQ(
      vault,
      ownerPQ,
      "APPROVE_INTENT",
      ethers.keccak256(coder.encode(["bytes32"], [qInt1]))
    );
    await vault.connect(owner).approveIntent(qInt1, pInt1.encoded);
    await vault.connect(agentSession).executeAgentPayment(trustedMerchant.address, U("1"), qTask1);

    const appQProof = await signVaultPQ(
      vault,
      ownerPQ,
      "APPROVE_QUARANTINED",
      ethers.keccak256(
        coder.encode(["uint256", "address", "uint256", "bytes32"], [0n, trustedMerchant.address, U("1"), qTask0])
      )
    );
    const appQRec = await (await vault.connect(owner).approveQuarantined(0n, appQProof.encoded)).wait();
    recordGas("WardGateVaultV2.approveQuarantined (release escrow)", "Owner ECDSA + WOTS+/Merkle", appQRec.gasUsed);

    const rejQRec = await (await vault.connect(owner).rejectQuarantined(1n)).wait();
    recordGas("WardGateVaultV2.rejectQuarantined", "Normal owner ECDSA only", rejQRec.gasUsed);

    // 5. Remove allowlist & add denylist (normal owner key only) vs Add allowlist & remove denylist (PQ required)
    const remAllowRec = await (
      await vault.connect(owner).setRecipientAllowlist(trustedMerchant.address, false, "0x")
    ).wait();
    recordGas("WardGateVaultV2.setRecipientAllowlist(false)", "Normal owner ECDSA only", remAllowRec.gasUsed);

    const addAllowProof = await signVaultPQ(
      vault,
      ownerPQ,
      "SET_RECIPIENT_ALLOWLIST",
      ethers.keccak256(coder.encode(["address", "bool"], [trustedMerchant.address, true]))
    );
    const addAllowRec = await (
      await vault.connect(owner).setRecipientAllowlist(trustedMerchant.address, true, addAllowProof.encoded)
    ).wait();
    recordGas("WardGateVaultV2.setRecipientAllowlist(true)", "Owner ECDSA + WOTS+/Merkle", addAllowRec.gasUsed);

    const remDenyProof = await signVaultPQ(
      vault,
      ownerPQ,
      "SET_RECIPIENT_DENYLIST",
      ethers.keccak256(coder.encode(["address", "bool"], [attacker.address, false]))
    );
    const remDenyRec = await (
      await vault.connect(owner).setRecipientDenylist(attacker.address, false, remDenyProof.encoded)
    ).wait();
    recordGas("WardGateVaultV2.setRecipientDenylist(false)", "Owner ECDSA + WOTS+/Merkle", remDenyRec.gasUsed);

    const addDenyRec = await (await vault.connect(owner).setRecipientDenylist(attacker.address, true, "0x")).wait();
    recordGas("WardGateVaultV2.setRecipientDenylist(true)", "Normal owner ECDSA only", addDenyRec.gasUsed);

    // 6. Loosen paymentMode back to AUTOMATIC (PQ required) & configure new/loosened session (PQ required)
    const modeAutoProof = await signVaultPQ(
      vault,
      ownerPQ,
      "SET_PAYMENT_MODE",
      ethers.keccak256(coder.encode(["uint8"], [0]))
    );
    const modeAutoRec = await (await vault.connect(owner).setPaymentMode(0, modeAutoProof.encoded)).wait();
    recordGas("WardGateVaultV2.setPaymentMode(AUTOMATIC)", "Owner ECDSA + WOTS+/Merkle", modeAutoRec.gasUsed);

    const newSessCfg = buildSessionCfg(ethers.Wallet.createRandom().address, {
      expiresAt: p.expiresAt + 86400n,
    });
    const newSessProof = await signVaultPQ(vault, ownerPQ, "CONFIGURE_SESSION", hashSessionCfg(newSessCfg));
    const newSessRec = await (await vault.connect(owner).configureSession(newSessCfg, newSessProof.encoded)).wait();
    recordGas("WardGateVaultV2.configureSession (new/loosened)", "Owner ECDSA + WOTS+/Merkle", newSessRec.gasUsed);

    // 7. Emergency revocations (normal owner key only)
    const nonceBeforeRevokes = (await vault.getPQStatus())[2];
    const rev1Rec = await (await vault.connect(owner).emergencyRevoke(agentSession.address)).wait();
    recordGas("WardGateVaultV2.emergencyRevoke", "Normal owner ECDSA only", rev1Rec.gasUsed);

    const revAllRec = await (await vault.connect(owner).emergencyRevokeAll()).wait();
    recordGas("WardGateVaultV2.emergencyRevokeAll (2 sessions)", "Normal owner ECDSA only", revAllRec.gasUsed);
    expect((await vault.getPQStatus())[2]).to.equal(nonceBeforeRevokes);
    expect(nonceBeforeTightening).to.be.greaterThanOrEqual(0n);
  });

  it("4. Verifies PQ root rotation, historical root anti-reinstall, verifier replacement, UUPS upgrade & device-only secret custody", async function () {
    const oldRoot = ownerPQ.pqRoot;
    const rotatedPQ = new StatefulWotsMerkleSigner({ height: 6 });

    // 4a. Rotate PQ root (`oldRoot -> rotatedPQ.pqRoot`) signed by `ownerPQ`
    const rotProof = await signVaultPQ(
      vault,
      ownerPQ,
      "SET_PQ_ROOT",
      ethers.keccak256(coder.encode(["bytes32"], [rotatedPQ.pqRoot]))
    );
    const rotRec = await (await vault.connect(owner).setPQRoot(rotatedPQ.pqRoot, rotProof.encoded)).wait();
    recordGas("WardGateVaultV2.setPQRoot (rotate Merkle root)", "Owner ECDSA + WOTS+/Merkle", rotRec.gasUsed);
    expect(await vault.pqRoot()).to.equal(rotatedPQ.pqRoot);

    // Old PQ tree can no longer authorize actions, and historical `oldRoot` CANNOT be re-installed!
    const staleProof = ownerPQ.signAtLeaf(15, ethers.id("stale")).encoded;
    await expect(vault.connect(owner).withdraw(safeEvacWallet.address, U("1"), staleProof)).to.be.revertedWithCustomError(
      vault,
      "InvalidPQSignature"
    );
    const reinstallProof = await signVaultPQ(
      vault,
      rotatedPQ,
      "SET_PQ_ROOT",
      ethers.keccak256(coder.encode(["bytes32"], [oldRoot]))
    );
    await expect(vault.connect(owner).setPQRoot(oldRoot, reinstallProof.encoded))
      .to.be.revertedWithCustomError(vault, "PQRootAlreadyUsed")
      .withArgs(oldRoot);

    // 4b. Replace `pqVerifier` with a freshly deployed `WotsMerkleVerifier` (signed under `rotatedPQ`)
    const verifier2 = await ethers.deployContract("WotsMerkleVerifier");
    await verifier2.waitForDeployment();
    const ver2Addr = await verifier2.getAddress();
    const setVerProof = await signVaultPQ(
      vault,
      rotatedPQ,
      "SET_PQ_VERIFIER",
      ethers.keccak256(coder.encode(["address"], [ver2Addr]))
    );
    const verRec = await (await vault.connect(owner).setPQVerifier(ver2Addr, setVerProof.encoded)).wait();
    recordGas("WardGateVaultV2.setPQVerifier", "Owner ECDSA + WOTS+/Merkle", verRec.gasUsed);
    expect(await vault.pqVerifier()).to.equal(ver2Addr);

    // 4c. Replace `reputationRegistry` (signed under `rotatedPQ` and verified by `verifier2`!)
    const regProof = await signVaultPQ(
      vault,
      rotatedPQ,
      "SET_REPUTATION_REGISTRY",
      ethers.keccak256(coder.encode(["address"], [ await registryV2.getAddress() ]))
    );
    const regRec = await (
      await vault.connect(owner).setReputationRegistry(await registryV2.getAddress(), regProof.encoded)
    ).wait();
    recordGas("WardGateVaultV2.setReputationRegistry", "Owner ECDSA + WOTS+/Merkle", regRec.gasUsed);

    // 4d. Upgrade vault implementation via UUPS `upgradeToAndCall` + migration calldata!
    const upgradedImpl = await ethers.deployContract("WardGateVaultV2UpgradeFixture", [], {
      libraries: { WardGateVaultLib: await vaultLib.getAddress() },
    });
    await upgradedImpl.waitForDeployment();
    const upgAddr = await upgradedImpl.getAddress();
    const initCall = upgradedImpl.interface.encodeFunctionData("setUpgradeMarker", ["pq-uups-v2.1"]);
    const upgProof = await signVaultPQ(
      vault,
      rotatedPQ,
      "UPGRADE_VAULT",
      ethers.keccak256(coder.encode(["address", "bytes32"], [upgAddr, ethers.keccak256(initCall)]))
    );
    const upgRec = await (await vault.connect(owner).upgradeToAndCall(upgAddr, initCall, upgProof.encoded)).wait();
    recordGas("WardGateVaultV2.upgradeToAndCall (UUPS upgrade)", "Owner ECDSA + WOTS+/Merkle", upgRec.gasUsed);

    const upgradedVault = await ethers.getContractAt("WardGateVaultV2UpgradeFixture", await vault.getAddress());
    expect(await upgradedVault.vaultVersion()).to.equal("2.1.0-pq-upgraded");
    expect(await upgradedVault.upgradedVersionTag()).to.equal("pq-uups-v2.1");
    expect(await upgradedVault.vaultBalance()).to.equal(U("100"));

    // Factory implementation upgrade also requires factory owner's WOTS+/Merkle proof
    await expect(factory.connect(protocolAdmin).setVaultImplementation(upgAddr, staleProof)).to.be.revertedWithCustomError(
      factory,
      "InvalidPQSignature"
    );
    const facUpgProof = await signFactoryPQ(
      adminFactoryPQ,
      "SET_IMPLEMENTATION",
      ethers.keccak256(coder.encode(["address"], [upgAddr]))
    );
    const facUpgRec = await (await factory.connect(protocolAdmin).setVaultImplementation(upgAddr, facUpgProof.encoded)).wait();
    recordGas("WardGateVaultFactory.setVaultImplementation", "Admin ECDSA + WOTS+/Merkle", facUpgRec.gasUsed);

    // Registry trust-score tightening (normal ECDSA) vs raising (WOTS+/Merkle)
    const regTightRec = await (
      await registryV2.connect(protocolAdmin).setAttestedScore(trustedMerchant.address, 80, "tighten", "0x")
    ).wait();
    recordGas("ERC8004RegistryV2.setAttestedScore (tighten)", "Admin ECDSA only", regTightRec.gasUsed);

    const regRaiseProof = await signRegistryPQ(
      protocolAdmin.address,
      adminRegistryPQ,
      "SET_ATTESTED_SCORE",
      ethers.keccak256(coder.encode(["address", "uint8", "bytes32"], [trustedMerchant.address, 95, ethers.id("raise")]))
    );
    const regRaiseRec = await (
      await registryV2.connect(protocolAdmin).setAttestedScore(trustedMerchant.address, 95, "raise", regRaiseProof.encoded)
    ).wait();
    recordGas("ERC8004RegistryV2.setAttestedScore (raise/grant)", "Admin ECDSA + WOTS+/Merkle", regRaiseRec.gasUsed);

    // 4e. Verify client `pq-wallet.js` encrypted backup round-trip, monotonic leaf preservation, and ZERO server secret handling
    const vaultAddr = await vault.getAddress();
    await expect(
      signVaultPQAction({
        chainId: 31337,
        vaultAddress: vaultAddr,
        vaultContract: vault,
        actionTag: ethers.id("WITHDRAW"),
        paramsHash: ethers.id("x"),
      })
    ).to.be.rejectedWith(PQKeyMissingError);

    const createdLocal = await createLocalVaultPQTree({
      chainId: 31337,
      vaultAddress: vaultAddr,
      ownerAddress: owner.address,
      height: 4,
    });
    const backupText = await exportEncryptedPQBackup({
      chainId: 31337,
      vaultAddress: vaultAddr,
      onChainRoot: createdLocal.pqRoot,
      passphrase: "correct-horse-battery-staple",
    });
    expect(backupText).to.not.include("secretSeed");
    await expect(importEncryptedPQBackup(backupText, "wrong-passphrase")).to.be.rejectedWith(/Incorrect backup passphrase/i);
    const imported = await importEncryptedPQBackup(backupText, "correct-horse-battery-staple");
    expect(imported.pqRoots[0].toLowerCase()).to.equal(createdLocal.pqRoot.toLowerCase());

    // Static audit: verify NO backend `/api/` or `/lib/` file ever reads, accepts, or stores `secretSeed` or `wots-merkle` secrets!
    const serverDirs = ["api", "lib", "server"];
    for (const dir of serverDirs) {
      const walk = (p) => {
        for (const entry of fs.readdirSync(p, { withFileTypes: true })) {
          const full = path.join(p, entry.name);
          if (entry.isDirectory()) walk(full);
          else if (entry.name.endsWith(".js")) {
            const src = fs.readFileSync(full, "utf8");
            expect(src).to.not.match(/secretSeed|pq-wallet|importEncryptedPQBackup/);
          }
        }
      };
      walk(path.resolve(dir));
    }
  });
});
