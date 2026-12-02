import { expect } from "chai";
import { network } from "hardhat";

const { ethers, networkHelpers } = await network.create();
const U = (val) => ethers.parseUnits(String(val), 6);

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
  let registryV2;
  let vaultImpl;
  let factory;
  let aliceVault;
  let bobVault;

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

    token = await ethers.deployContract("ERC20PermitTestFixture");
    await token.waitForDeployment();

    registryV2 = await ethers.deployContract("ERC8004RegistryV2", [protocolAdmin.address]);
    await registryV2.waitForDeployment();

    vaultImpl = await ethers.deployContract("WardGateVaultV2");
    await vaultImpl.waitForDeployment();

    factory = await ethers.deployContract("WardGateVaultFactory", [
      await vaultImpl.getAddress(),
      await token.getAddress(),
      await registryV2.getAddress(),
      protocolAdmin.address,
    ]);
    await factory.waitForDeployment();

    await registryV2.connect(protocolAdmin).setVaultFactory(await factory.getAddress());

    // Register & attest trustedMerchant (score 92); register unattestedMerchant WITHOUT attestation
    await registryV2.connect(protocolAdmin).registerFor(trustedMerchant.address, "ipfs://trusted-v2");
    await registryV2.connect(protocolAdmin).setAttestedScore(trustedMerchant.address, 92, "audited_provider");

    await registryV2.connect(unattestedMerchant).register("ipfs://community-unattested");

    const now = BigInt(await networkHelpers.time.latest());

    // Alice deploys her vault in AUTOMATIC mode (0)
    const predictedAlice = await factory.predictVaultAddress(alice.address, 0);
    await expect(factory.connect(alice).createVault(0))
      .to.emit(factory, "VaultCreated")
      .withArgs(alice.address, predictedAlice, 0, 0);
    aliceVault = await ethers.getContractAt("WardGateVaultV2", predictedAlice);
    await aliceVault
      .connect(alice)
      .configureSession(buildSessionCfg(aliceAgent.address, { expiresAt: now + 86400n * 60n }));

    // Bob deploys his vault + session in 1 tx in MANUAL_APPROVAL mode (1)
    const predictedBob = await factory.predictVaultAddress(bob.address, 0);
    await factory
      .connect(bob)
      .createVaultWithSession(1, buildSessionCfg(bobAgent.address, { expiresAt: now + 86400n * 60n }));
    bobVault = await ethers.getContractAt("WardGateVaultV2", predictedBob);

    // Fund Alice & Bob with tUSD8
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
          await token.getAddress(),
          await registryV2.getAddress(),
          await factory.getAddress(),
          attacker.address,
          0,
          buildSessionCfg(ethers.ZeroAddress)
        )
      ).to.be.revertedWithCustomError(vaultImpl, "InvalidInitialization");

      // Alice cannot withdraw, change mode, or revoke sessions on Bob's vault
      await expect(bobVault.connect(alice).withdraw(U("1"))).to.be.revertedWithCustomError(
        bobVault,
        "OwnableUnauthorizedAccount"
      );
      await expect(bobVault.connect(alice).setPaymentMode(0)).to.be.revertedWithCustomError(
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
      await token.mint(freshUser.address, U("25"));
      await factory.connect(freshUser).createVault(0);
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
      await aliceVault.connect(alice).configureSession(
        buildSessionCfg(aliceAgent.address, {
          expiresAt: now + 86400n * 90n,
          cooldownSeconds: 0n,
          maxPerTx: U("4"),
          autoApproveMaxTx: U("4"),
          dailyCap: U("6"),
          weeklyCap: U("10"),
          monthlyCap: U("14"),
        })
      );

      // Over maxPerTx (5 > 4)
      await expect(
        aliceVault.connect(aliceAgent).executeAgentPayment(trustedMerchant.address, U("5"), ethers.id("lim-0"))
      ).to.be.revertedWithCustomError(aliceVault, "ExceedsPerTxCap");

      // Day 1: spend 4 + 2 = 6 tUSD8 (hits dailyCap=6)
      await aliceVault.connect(aliceAgent).executeAgentPayment(trustedMerchant.address, U("4"), ethers.id("lim-1"));
      await aliceVault.connect(aliceAgent).executeAgentPayment(trustedMerchant.address, U("2"), ethers.id("lim-2"));

      await expect(
        aliceVault.connect(aliceAgent).executeAgentPayment(trustedMerchant.address, U("1"), ethers.id("lim-3"))
      )
        .to.be.revertedWithCustomError(aliceVault, "ExceedsDailyCap")
        .withArgs(U("1"), 0n, U("6"));

      // Advance +25 hours (Day 2 inside Week 1): dailyCap resets, but weekly spent is 6/10 -> 4 left!
      await networkHelpers.time.increase(25 * 3600);
      await aliceVault.connect(aliceAgent).executeAgentPayment(trustedMerchant.address, U("4"), ethers.id("lim-4"));

      // Now daily spent = 4/6 (2 left), weekly spent = 10/10 (0 left) -> ExceedsWeeklyCap!
      await expect(
        aliceVault.connect(aliceAgent).executeAgentPayment(trustedMerchant.address, U("1"), ethers.id("lim-5"))
      )
        .to.be.revertedWithCustomError(aliceVault, "ExceedsWeeklyCap")
        .withArgs(U("1"), 0n, U("10"));

      // Advance +7 days (Week 2 inside Month 1): weeklyCap resets, monthly spent is 10/14 -> 4 left!
      await networkHelpers.time.increase(7 * 86400);
      await aliceVault.connect(aliceAgent).executeAgentPayment(trustedMerchant.address, U("4"), ethers.id("lim-6"));

      // Now monthly spent = 14/14 (0 left) -> ExceedsMonthlyCap!
      await expect(
        aliceVault.connect(aliceAgent).executeAgentPayment(trustedMerchant.address, U("1"), ethers.id("lim-7"))
      )
        .to.be.revertedWithCustomError(aliceVault, "ExceedsMonthlyCap")
        .withArgs(U("1"), 0n, U("14"));

      // Advance +30 days (Month 2): monthlyCap resets cleanly!
      await networkHelpers.time.increase(30 * 86400);
      await expect(
        aliceVault.connect(aliceAgent).executeAgentPayment(trustedMerchant.address, U("3"), ethers.id("lim-8"))
      ).to.emit(aliceVault, "PaymentExecuted");
    });
  });

  describe("3. Automatic Mode vs. Manual Approval Mode & Automated Rules", function () {
    it("holds 100% of payments in MANUAL_APPROVAL mode even for attested + allowlisted merchants", async function () {
      // Bob's vault is in MANUAL_APPROVAL mode; even if Bob allowlists trustedMerchant (92/100), it MUST hold!
      await bobVault.connect(bob).setRecipientAllowlist(trustedMerchant.address, true);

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

      // Bob approves from website -> settles tUSD8
      await expect(bobVault.connect(bob).approveQuarantined(0n))
        .to.emit(bobVault, "QuarantineApproved")
        .and.to.emit(bobVault, "PaymentExecuted");
      expect(await token.balanceOf(trustedMerchant.address)).to.equal(U("1"));
    });

    it("enforces autoApproveMaxTx ceiling, personal allowlist, denylist, and Quarantine budget reservation", async function () {
      // 1. Above autoApproveMaxTx (3.00 > 2.00 auto ceiling, <= 5.00 maxPerTx) -> Quarantines with ABOVE_AUTO_CEILING (2)
      await expect(
        aliceVault.connect(aliceAgent).executeAgentPayment(trustedMerchant.address, U("3"), ethers.id("auto-ceil"))
      ).to.emit(aliceVault, "PaymentQuarantined");
      const [, meta0] = await aliceVault.getQuarantineItem(0n);
      expect(meta0.reason).to.equal(2n); // ABOVE_AUTO_CEILING

      // Verify spentDay was reserved (3 / 10 spent) and rejecting refunds spentDay back to 0!
      let snap = await aliceVault.getVaultSnapshot(aliceAgent.address);
      expect(snap.session.effectiveSpentDay).to.equal(U("3"));
      await aliceVault.connect(alice).rejectQuarantined(0n);
      snap = await aliceVault.getVaultSnapshot(aliceAgent.address);
      expect(snap.session.effectiveSpentDay).to.equal(0n);

      await networkHelpers.time.increase(11);

      // 2. Unattested merchant (< 70) quarantines by default, UNLESS owner adds to personal allowlist
      await expect(
        aliceVault
          .connect(aliceAgent)
          .executeAgentPayment(unattestedMerchant.address, U("1"), ethers.id("unatt-1"))
      ).to.emit(aliceVault, "PaymentQuarantined");

      await aliceVault.connect(alice).setRecipientAllowlist(unattestedMerchant.address, true);
      await networkHelpers.time.increase(11);
      await expect(
        aliceVault
          .connect(aliceAgent)
          .executeAgentPayment(unattestedMerchant.address, U("1"), ethers.id("unatt-allow"))
      ).to.emit(aliceVault, "PaymentExecuted");

      // 3. Denylisting overrides everything and hard-reverts
      await aliceVault.connect(alice).setRecipientDenylist(trustedMerchant.address, true);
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

      // Relayer submits gasless session signature on-chain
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

      // Replay of same signed payload reverts with TaskAlreadyProcessed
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

      // 1. Sybil wallet with zero verified settlements CANNOT submit feedback
      await expect(
        registryV2
          .connect(attacker)
          .submitVerifiedFeedback(unattestedId, 100, "sybil", "fake", "ipfs://fake", ethers.id("f1"))
      ).to.be.revertedWithCustomError(registryV2, "NoVerifiedSettlement");

      // 2. Settle a real payment from Alice's vault (via quarantine approval) to unattestedMerchant
      await aliceVault
        .connect(aliceAgent)
        .executeAgentPayment(unattestedMerchant.address, U("0.2"), ethers.id("real-pay-1"));
      await aliceVault.connect(alice).approveQuarantined(0n);

      // Alice now has verified settlement credit and submits 100/100
      await registryV2
        .connect(alice)
        .submitVerifiedFeedback(unattestedId, 100, "x402", "ok", "ipfs://ok", ethers.id("f2"));

      // Repeating 100/100 from Alice updates her 1 slot (activeVoterCount stays 1!) and stays <= 65!
      await registryV2
        .connect(alice)
        .submitVerifiedFeedback(unattestedId, 100, "x402", "repeat", "ipfs://ok2", ethers.id("f3"));

      const evalUnattested = await registryV2.evaluateTrust(unattestedMerchant.address);
      expect(evalUnattested.activeVoterCount).to.equal(1n);
      expect(evalUnattested.effectiveScore).to.be.at.most(65);

      // 3. Positive feedback on attested merchant NEVER drops effectiveScore (monotonicity & continuity at 0 -> 1 votes!)
      await networkHelpers.time.increase(12);
      await aliceVault
        .connect(aliceAgent)
        .executeAgentPayment(trustedMerchant.address, U("0.2"), ethers.id("real-pay-2"));
      await registryV2
        .connect(alice)
        .submitVerifiedFeedback(trustedId, 94, "x402", "reliable", "ipfs://pos1", ethers.id("f4-pos"));
      const evalTrustedPos = await registryV2.evaluateTrust(trustedMerchant.address);
      expect(evalTrustedPos.attestedScore).to.equal(92n);
      expect(evalTrustedPos.effectiveScore).to.be.at.least(92);

      // Even a 100/100 review on a 75/100 attested merchant increases (never drops below 75)
      await registryV2.connect(protocolAdmin).setAttestedScore(trustedMerchant.address, 75, "Mid-tier attestation");
      await registryV2
        .connect(alice)
        .submitVerifiedFeedback(trustedId, 100, "x402", "perfect", "ipfs://pos2", ethers.id("f4-pos2"));
      const evalMidPos = await registryV2.evaluateTrust(trustedMerchant.address);
      expect(evalMidPos.effectiveScore).to.be.at.least(75);

      // Restore 92/100 attestation and confirm single 0/100 griefing vote still cannot tank score below 70
      await registryV2.connect(protocolAdmin).setAttestedScore(trustedMerchant.address, 92, "Trusted oracle");
      await registryV2
        .connect(alice)
        .submitVerifiedFeedback(trustedId, 0, "grief", "attempt", "ipfs://g", ethers.id("f4"));
      const evalTrusted = await registryV2.evaluateTrust(trustedMerchant.address);
      expect(evalTrusted.attestedScore).to.equal(92n);
      expect(evalTrusted.effectiveScore).to.be.at.least(70); // Attested prior protects against 1-voter griefing!

      // 4. Transferring attested ERC-8004 NFT to attacker clears attestation immediately!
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
