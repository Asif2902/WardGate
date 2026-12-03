import { expect } from "chai";
import { network } from "hardhat";
import { StatefulWotsMerkleSigner } from "../shared/wots-merkle.js";

const { ethers, networkHelpers } = await network.create();
const U = (val) => ethers.parseUnits(String(val), 6);
const coder = ethers.AbiCoder.defaultAbiCoder();

describe("WardGate V2 — Multi-User Factory, Limits, Modes, Relayed EIP-712 & Sybil-Hardened ERC-8004", function () {
  let protocolAdmin;
  let alice;
  let bob;
  let aliceAgent;
  let bobAgent;
  let relayer;
  let trustedMerchant;
  let unattestedMerchant;
  let attacker;

  let token;
  let pqVerifier;
  let vaultLib;
  let registryV2;
  let vaultImpl;
  let factory;
  let aliceVault;
  let bobVault;

  let adminRegistryPQ;
  let adminFactoryPQ;
  let alicePQ;
  let bobPQ;

  function buildSessionCfg(sessionKey, overrides = {}) {
    return {
      sessionKey,
      expiresAt: overrides.expiresAt ?? 0n,
      cooldownSeconds: overrides.cooldownSeconds ?? 10n,
      minReputationScore: overrides.minReputationScore ?? 70,
      maxPerTx: overrides.maxPerTx ?? U("5"),
      autoApproveMaxTx: overrides.autoApproveMaxTx ?? U("2"),
      dailyCap: overrides.dailyCap ?? U("10"),
      weeklyCap: overrides.weeklyCap ?? U("20"),
      monthlyCap: overrides.monthlyCap ?? U("35"),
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

  async function signVaultPQ(vault, pqSigner, actionName, paramsHash) {
    const [, , nonce] = await vault.getPQStatus();
    const digest = await vault.computePQDigest(ethers.id(actionName), paramsHash, nonce);
    return pqSigner.signNext(digest).encoded;
  }

  async function signRegistryPQ(actorAddr, pqSigner, actionName, paramsHash) {
    const nonce = await registryV2.pqNonceOf(actorAddr);
    const digest = await registryV2.computePQDigest(actorAddr, ethers.id(actionName), paramsHash, nonce);
    return pqSigner.signNext(digest).encoded;
  }

  beforeEach(async function () {
    [
      protocolAdmin,
      alice,
      bob,
      aliceAgent,
      bobAgent,
      relayer,
      trustedMerchant,
      unattestedMerchant,
      attacker,
    ] = await ethers.getSigners();

    adminRegistryPQ = new StatefulWotsMerkleSigner({ height: 5 });
    adminFactoryPQ = new StatefulWotsMerkleSigner({ height: 5 });
    alicePQ = new StatefulWotsMerkleSigner({ height: 5 });
    bobPQ = new StatefulWotsMerkleSigner({ height: 5 });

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
    await registryV2.connect(protocolAdmin).setVaultFactory(factoryAddr, linkProof);

    await registryV2.connect(protocolAdmin).registerFor(trustedMerchant.address, "ipfs://trusted-v2");
    const attestReason = "audited_provider";
    const attestProof = await signRegistryPQ(
      protocolAdmin.address,
      adminRegistryPQ,
      "SET_ATTESTED_SCORE",
      ethers.keccak256(
        coder.encode(["address", "uint8", "bytes32"], [trustedMerchant.address, 92, ethers.id(attestReason)])
      )
    );
    await registryV2
      .connect(protocolAdmin)
      .setAttestedScore(trustedMerchant.address, 92, attestReason, attestProof);

    await registryV2.connect(unattestedMerchant).register("ipfs://community-unattested");

    const now = BigInt(await networkHelpers.time.latest());
    const net = await ethers.provider.getNetwork();

    // Alice deploys her vault in AUTOMATIC mode (0)
    const predictedAlice = await factory.predictVaultAddress(alice.address, 0);
    await expect(factory.connect(alice).createVault(0, alicePQ.pqRoot))
      .to.emit(factory, "VaultCreated")
      .withArgs(alice.address, predictedAlice, 0, 0, alicePQ.pqRoot);
    aliceVault = await ethers.getContractAt("WardGateVaultV2", predictedAlice);

    const aliceInitCfg = buildSessionCfg(aliceAgent.address, { expiresAt: now + 86400n * 60n });
    const aliceSessProof = await signVaultPQ(
      aliceVault,
      alicePQ,
      "CONFIGURE_SESSION",
      hashSessionCfg(aliceInitCfg)
    );
    await aliceVault.connect(alice).configureSession(aliceInitCfg, aliceSessProof);

    // Bob deploys his vault + session in 1 tx in MANUAL_APPROVAL mode (1)
    const predictedBob = await factory.predictVaultAddress(bob.address, 0);
    const bobInitCfg = buildSessionCfg(bobAgent.address, { expiresAt: now + 86400n * 60n });
    const bobInitDigest = ethers.keccak256(
      coder.encode(
        ["bytes32", "uint256", "address", "bytes32", "bytes32", "uint256"],
        [
          ethers.id("WardGateVaultV2.WOTS_MERKLE.v1"),
          net.chainId,
          predictedBob,
          ethers.id("CONFIGURE_SESSION"),
          hashSessionCfg(bobInitCfg),
          0n,
        ]
      )
    );
    const bobInitProof = bobPQ.signNext(bobInitDigest).encoded;
    await factory.connect(bob).createVaultWithSession(1, bobPQ.pqRoot, bobInitCfg, bobInitProof);
    bobVault = await ethers.getContractAt("WardGateVaultV2", predictedBob);

    await token.mint(alice.address, U("500"));
    await token.mint(bob.address, U("500"));

    await token.connect(alice).approve(predictedAlice, U("500"));
    await aliceVault.connect(alice).deposit(U("100"));

    await token.connect(bob).approve(predictedBob, U("500"));
    await bobVault.connect(bob).deposit(U("100"));
  });

  describe("1. Multi-User Smart Vault Isolation & EIP-2612 Permit Deposit", function () {
    it("isolates funds, policies, permissions, and session keys strictly per user vault", async function () {
      expect(await factory.isWardGateVault(await aliceVault.getAddress())).to.equal(true);
      expect(await factory.isWardGateVault(await bobVault.getAddress())).to.equal(true);
      expect(await factory.isWardGateVault(attacker.address)).to.equal(false);
      expect(await factory.primaryVault(alice.address)).to.equal(await aliceVault.getAddress());
      expect(await factory.primaryVault(bob.address)).to.equal(await bobVault.getAddress());

      // Implementation contract itself cannot be initialized by an attacker
      await expect(
        vaultImpl.initialize(
          {
            token: await token.getAddress(),
            reputationRegistry: await registryV2.getAddress(),
            pqVerifier: await pqVerifier.getAddress(),
            factory: await factory.getAddress(),
            initialOwner: attacker.address,
            initialMode: 0,
            initialPQRoot: alicePQ.pqRoot,
          },
          buildSessionCfg(ethers.ZeroAddress),
          "0x"
        )
      ).to.be.revertedWithCustomError(vaultImpl, "InvalidInitialization");

      // Alice cannot withdraw, change mode, or revoke sessions on Bob's vault
      await expect(bobVault.connect(alice).withdraw(alice.address, U("1"), "0x")).to.be.revertedWithCustomError(
        bobVault,
        "OwnableUnauthorizedAccount"
      );
      await expect(bobVault.connect(alice).setPaymentMode(1, "0x")).to.be.revertedWithCustomError(
        bobVault,
        "OwnableUnauthorizedAccount"
      );

      // Alice's authorized session key cannot execute payments on Bob's vault
      await expect(
        bobVault.connect(aliceAgent).executeAgentPayment(trustedMerchant.address, U("1"), ethers.id("cross-1"))
      ).to.be.revertedWithCustomError(bobVault, "SessionInactiveOrExpired");
    });

    it("supports 1-step depositWithPermit using EIP-2612 signature without prior approve()", async function () {
      const freshUser = attacker;
      const freshPQ = new StatefulWotsMerkleSigner({ height: 4 });
      await token.mint(freshUser.address, U("25"));
      await factory.connect(freshUser).createVault(0, freshPQ.pqRoot);
      const freshVaultAddr = await factory.primaryVault(freshUser.address);
      const freshVault = await ethers.getContractAt("WardGateVaultV2", freshVaultAddr);

      const now = BigInt(await networkHelpers.time.latest());
      const deadline = now + 3600n;
      const nonce = await token.nonces(freshUser.address);
      const net = await ethers.provider.getNetwork();

      const sig = await freshUser.signTypedData(
        {
          name: "tUSD8 Permit Unit Fixture",
          version: "1",
          chainId: net.chainId,
          verifyingContract: await token.getAddress(),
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
          owner: freshUser.address,
          spender: freshVaultAddr,
          value: U("25"),
          nonce,
          deadline,
        }
      );
      const { v, r, s } = ethers.Signature.from(sig);

      await expect(freshVault.connect(freshUser).depositWithPermit(U("25"), deadline, v, r, s))
        .to.emit(freshVault, "Deposited")
        .withArgs(freshUser.address, U("25"), U("25"));
      expect(await freshVault.availableBalance()).to.equal(U("25"));
    });
  });

  describe("2. Daily, Weekly, and Monthly Rolling Spending Limits", function () {
    it("enforces maxPerTx, dailyCap (24h), weeklyCap (7d), and monthlyCap (30d) with independent rollovers", async function () {
      const now = BigInt(await networkHelpers.time.latest());
      const updatedCfg = buildSessionCfg(aliceAgent.address, {
        expiresAt: now + 86400n * 90n,
        cooldownSeconds: 0n,
        maxPerTx: U("4"),
        autoApproveMaxTx: U("4"),
        dailyCap: U("6"),
        weeklyCap: U("10"),
        monthlyCap: U("14"),
      });
      const proof = await signVaultPQ(aliceVault, alicePQ, "CONFIGURE_SESSION", hashSessionCfg(updatedCfg));
      await aliceVault.connect(alice).configureSession(updatedCfg, proof);

      await expect(
        aliceVault.connect(aliceAgent).executeAgentPayment(trustedMerchant.address, U("5"), ethers.id("lim-0"))
      ).to.be.revertedWithCustomError(aliceVault, "ExceedsPerTxCap");

      await aliceVault.connect(aliceAgent).executeAgentPayment(trustedMerchant.address, U("4"), ethers.id("lim-1"));
      await aliceVault.connect(aliceAgent).executeAgentPayment(trustedMerchant.address, U("2"), ethers.id("lim-2"));

      await expect(
        aliceVault.connect(aliceAgent).executeAgentPayment(trustedMerchant.address, U("1"), ethers.id("lim-3"))
      )
        .to.be.revertedWithCustomError(vaultLib, "ExceedsDailyCap")
        .withArgs(U("1"), 0n, U("6"));

      await networkHelpers.time.increase(25 * 3600);
      await aliceVault.connect(aliceAgent).executeAgentPayment(trustedMerchant.address, U("4"), ethers.id("lim-4"));

      await expect(
        aliceVault.connect(aliceAgent).executeAgentPayment(trustedMerchant.address, U("1"), ethers.id("lim-5"))
      )
        .to.be.revertedWithCustomError(vaultLib, "ExceedsWeeklyCap")
        .withArgs(U("1"), 0n, U("10"));

      await networkHelpers.time.increase(7 * 86400);
      await aliceVault.connect(aliceAgent).executeAgentPayment(trustedMerchant.address, U("4"), ethers.id("lim-6"));

      await expect(
        aliceVault.connect(aliceAgent).executeAgentPayment(trustedMerchant.address, U("1"), ethers.id("lim-7"))
      )
        .to.be.revertedWithCustomError(vaultLib, "ExceedsMonthlyCap")
        .withArgs(U("1"), 0n, U("14"));

      await networkHelpers.time.increase(30 * 86400);
      await expect(
        aliceVault.connect(aliceAgent).executeAgentPayment(trustedMerchant.address, U("3"), ethers.id("lim-8"))
      ).to.emit(aliceVault, "PaymentExecuted");
    });
  });

  describe("3. Automatic Mode vs. Manual Approval Mode & Automated Rules", function () {
    it("holds 100% of payments in MANUAL_APPROVAL mode even for attested + allowlisted merchants", async function () {
      const allowProof = await signVaultPQ(
        bobVault,
        bobPQ,
        "SET_RECIPIENT_ALLOWLIST",
        ethers.keccak256(coder.encode(["address", "bool"], [trustedMerchant.address, true]))
      );
      await bobVault.connect(bob).setRecipientAllowlist(trustedMerchant.address, true, allowProof);

      const taskId = ethers.id("bob-manual-1");
      await expect(
        bobVault.connect(bobAgent).executeAgentPayment(trustedMerchant.address, U("1"), taskId)
      )
        .to.emit(bobVault, "PaymentQuarantined")
        .withArgs(
          0n,
          bobAgent.address,
          trustedMerchant.address,
          U("1"),
          taskId,
          await bobVault.computeIntentHash(taskId, trustedMerchant.address, U("1")),
          92,
          70,
          1 // QuarantineReason.MANUAL_MODE
        );

      expect(await token.balanceOf(trustedMerchant.address)).to.equal(0n);
      expect(await bobVault.reservedForQuarantine()).to.equal(U("1"));

      // Bob approves from website with WOTS+/Merkle proof -> settles tUSD8
      const relProof = await signVaultPQ(
        bobVault,
        bobPQ,
        "APPROVE_QUARANTINED",
        ethers.keccak256(
          coder.encode(
            ["uint256", "address", "uint256", "bytes32"],
            [0n, trustedMerchant.address, U("1"), taskId]
          )
        )
      );
      await expect(bobVault.connect(bob).approveQuarantined(0n, relProof))
        .to.emit(bobVault, "QuarantineApproved")
        .and.to.emit(bobVault, "PaymentExecuted");
      expect(await token.balanceOf(trustedMerchant.address)).to.equal(U("1"));
    });

    it("enforces autoApproveMaxTx ceiling, personal allowlist, denylist, and Quarantine budget reservation", async function () {
      await expect(
        aliceVault.connect(aliceAgent).executeAgentPayment(trustedMerchant.address, U("3"), ethers.id("auto-ceil"))
      ).to.emit(aliceVault, "PaymentQuarantined");
      const [, meta0] = await aliceVault.getQuarantineItem(0n);
      expect(meta0.reason).to.equal(2n);

      let snap = await aliceVault.getVaultSnapshot(aliceAgent.address);
      expect(snap.session.effectiveSpentDay).to.equal(U("3"));
      // Rejecting needs ONLY normal owner key!
      await aliceVault.connect(alice).rejectQuarantined(0n);
      snap = await aliceVault.getVaultSnapshot(aliceAgent.address);
      expect(snap.session.effectiveSpentDay).to.equal(0n);

      await networkHelpers.time.increase(11);

      await expect(
        aliceVault
          .connect(aliceAgent)
          .executeAgentPayment(unattestedMerchant.address, U("1"), ethers.id("unatt-1"))
      ).to.emit(aliceVault, "PaymentQuarantined");

      const allowProof = await signVaultPQ(
        aliceVault,
        alicePQ,
        "SET_RECIPIENT_ALLOWLIST",
        ethers.keccak256(coder.encode(["address", "bool"], [unattestedMerchant.address, true]))
      );
      await aliceVault.connect(alice).setRecipientAllowlist(unattestedMerchant.address, true, allowProof);
      await networkHelpers.time.increase(11);
      await expect(
        aliceVault
          .connect(aliceAgent)
          .executeAgentPayment(unattestedMerchant.address, U("1"), ethers.id("unatt-allow"))
      ).to.emit(aliceVault, "PaymentExecuted");

      // Denylisting (tightening!) needs ONLY normal owner key (`"0x"`)!
      await aliceVault.connect(alice).setRecipientDenylist(trustedMerchant.address, true, "0x");
      await networkHelpers.time.increase(11);
      await expect(
        aliceVault
          .connect(aliceAgent)
          .executeAgentPayment(trustedMerchant.address, U("0.5"), ethers.id("deny-1"))
      )
        .to.be.revertedWithCustomError(aliceVault, "RecipientDenylisted")
        .withArgs(trustedMerchant.address);
    });
  });

  describe("4. Gasless EIP-712 Relayed Session Signatures & Replay Protection", function () {
    it("verifies EIP-712 session signature relayed by third party and blocks taskId replay", async function () {
      const now = BigInt(await networkHelpers.time.latest());
      const deadline = now + 600n;
      const taskId = ethers.id("mcp-relayed-001");
      const net = await ethers.provider.getNetwork();
      const vaultAddr = await aliceVault.getAddress();

      const req = {
        sessionKey: aliceAgent.address,
        recipient: trustedMerchant.address,
        amount: U("0.25"),
        taskId,
        deadline,
      };

      const sig = await aliceAgent.signTypedData(
        {
          name: "WardGateVaultV2",
          version: "2",
          chainId: net.chainId,
          verifyingContract: vaultAddr,
        },
        {
          AgentPaymentRequest: [
            { name: "sessionKey", type: "address" },
            { name: "recipient", type: "address" },
            { name: "amount", type: "uint256" },
            { name: "taskId", type: "bytes32" },
            { name: "deadline", type: "uint64" },
          ],
        },
        req
      );

      await expect(aliceVault.connect(relayer).executeRelayedAgentPayment(req, sig))
        .to.emit(aliceVault, "PaymentExecuted")
        .withArgs(
          aliceAgent.address,
          trustedMerchant.address,
          U("0.25"),
          taskId,
          await aliceVault.computeIntentHash(taskId, trustedMerchant.address, U("0.25")),
          92
        );

      await networkHelpers.time.increase(12);
      await expect(aliceVault.connect(relayer).executeRelayedAgentPayment(req, sig))
        .to.be.revertedWithCustomError(aliceVault, "TaskAlreadyProcessed")
        .withArgs(taskId);
    });
  });

  describe("5. Sybil-Hardened ERC8004RegistryV2 Security Properties", function () {
    it("blocks non-payer Sybil reviews, enforces 1-owner-1-vote, caps unattested <= 65, and clears attestation on NFT transfer", async function () {
      const unattestedId = await registryV2.getAgentId(unattestedMerchant.address);
      const trustedId = await registryV2.getAgentId(trustedMerchant.address);

      const signFeedbackPQ = (vault, pqSigner, agentId, score, tag1, tag2, uri, fbHash) =>
        signVaultPQ(
          vault,
          pqSigner,
          "SUBMIT_VERIFIED_FEEDBACK",
          ethers.keccak256(
            coder.encode(
              ["uint256", "uint8", "bytes32", "bytes32", "bytes32", "bytes32"],
              [agentId, score, ethers.id(tag1), ethers.id(tag2), ethers.id(uri), fbHash]
            )
          )
        );

      await expect(
        registryV2
          .connect(attacker)
          .submitVerifiedFeedback(unattestedId, 100, "sybil", "fake", "ipfs://fake", ethers.id("f1"), "0x")
      ).to.be.revertedWithCustomError(registryV2, "NoVerifiedSettlement");

      const payTask = ethers.id("real-pay-1");
      await aliceVault
        .connect(aliceAgent)
        .executeAgentPayment(unattestedMerchant.address, U("0.2"), payTask);
      const relProof = await signVaultPQ(
        aliceVault,
        alicePQ,
        "APPROVE_QUARANTINED",
        ethers.keccak256(
          coder.encode(
            ["uint256", "address", "uint256", "bytes32"],
            [0n, unattestedMerchant.address, U("0.2"), payTask]
          )
        )
      );
      await aliceVault.connect(alice).approveQuarantined(0n, relProof);

      const fbProof1 = await signFeedbackPQ(
        aliceVault,
        alicePQ,
        unattestedId,
        100,
        "x402",
        "ok",
        "ipfs://ok",
        ethers.id("f2")
      );
      await registryV2
        .connect(alice)
        .submitVerifiedFeedback(unattestedId, 100, "x402", "ok", "ipfs://ok", ethers.id("f2"), fbProof1);
      // Updating active vote without increasing score (`100 -> 100`) needs only normal owner ECDSA key (`"0x"`):
      await registryV2
        .connect(alice)
        .submitVerifiedFeedback(unattestedId, 100, "x402", "repeat", "ipfs://ok2", ethers.id("f3"), "0x");

      const evalUnattested = await registryV2.evaluateTrust(unattestedMerchant.address);
      expect(evalUnattested.activeVoterCount).to.equal(1n);
      expect(evalUnattested.effectiveScore).to.be.at.most(65);

      await networkHelpers.time.increase(12);
      await aliceVault
        .connect(aliceAgent)
        .executeAgentPayment(trustedMerchant.address, U("0.2"), ethers.id("real-pay-2"));
      const fbProofPos1 = await signFeedbackPQ(
        aliceVault,
        alicePQ,
        trustedId,
        94,
        "x402",
        "reliable",
        "ipfs://pos1",
        ethers.id("f4-pos")
      );
      await registryV2
        .connect(alice)
        .submitVerifiedFeedback(trustedId, 94, "x402", "reliable", "ipfs://pos1", ethers.id("f4-pos"), fbProofPos1);
      const evalTrustedPos = await registryV2.evaluateTrust(trustedMerchant.address);
      expect(evalTrustedPos.attestedScore).to.equal(92n);
      expect(evalTrustedPos.effectiveScore).to.be.at.least(92);

      // Tightening attested score (92 -> 75) needs ONLY normal owner ECDSA key (`"0x"`)!
      await registryV2.connect(protocolAdmin).setAttestedScore(trustedMerchant.address, 75, "Mid-tier attestation", "0x");
      const fbProofPos2 = await signFeedbackPQ(
        aliceVault,
        alicePQ,
        trustedId,
        100,
        "x402",
        "perfect",
        "ipfs://pos2",
        ethers.id("f4-pos2")
      );
      await registryV2
        .connect(alice)
        .submitVerifiedFeedback(trustedId, 100, "x402", "perfect", "ipfs://pos2", ethers.id("f4-pos2"), fbProofPos2);
      const evalMidPos = await registryV2.evaluateTrust(trustedMerchant.address);
      expect(evalMidPos.effectiveScore).to.be.at.least(75);

      // Raising attested score back up (75 -> 92) requires WOTS+/Merkle proof!
      const restoreReason = "Trusted oracle";
      const restoreProof = await signRegistryPQ(
        protocolAdmin.address,
        adminRegistryPQ,
        "SET_ATTESTED_SCORE",
        ethers.keccak256(
          coder.encode(["address", "uint8", "bytes32"], [trustedMerchant.address, 92, ethers.id(restoreReason)])
        )
      );
      await registryV2
        .connect(protocolAdmin)
        .setAttestedScore(trustedMerchant.address, 92, restoreReason, restoreProof);

      // Lowering active feedback score (`100 -> 0`) needs ONLY normal owner ECDSA key (`"0x"`)!
      await registryV2
        .connect(alice)
        .submitVerifiedFeedback(trustedId, 0, "grief", "attempt", "ipfs://g", ethers.id("f4"), "0x");
      const evalTrusted = await registryV2.evaluateTrust(trustedMerchant.address);
      expect(evalTrusted.attestedScore).to.equal(92n);
      expect(evalTrusted.effectiveScore).to.be.at.least(70);

      await registryV2
        .connect(trustedMerchant)
        .transferFrom(trustedMerchant.address, attacker.address, trustedId);
      const evalAfterTransfer = await registryV2.evaluateTrust(attacker.address);
      expect(evalAfterTransfer.attested).to.equal(false);
      expect(evalAfterTransfer.attestedScore).to.equal(0n);
      expect(evalAfterTransfer.effectiveScore).to.be.at.most(65);
    });
  });
});
