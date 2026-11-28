import { expect } from "chai";
import { network } from "hardhat";

const { ethers, networkHelpers } = await network.create();

const U = (amountStr) => ethers.parseUnits(amountStr, 6); // tUSD8 = 6 decimals

describe("WardGateVault", function () {
  let owner;
  let agentKey;
  let trustedMerchant;
  let untrustedMerchant;
  let unregisteredMerchant;
  let attacker;
  let token;
  let registry;
  let vault;

  const MAX_PER_TX = U("5");      // 5.00 tUSD8
  const DAILY_CAP = U("12");      // 12.00 tUSD8
  const COOLDOWN_SECONDS = 30n;
  const MIN_REPUTATION = 70;

  async function configureDefaultSession(overrides = {}) {
    const now = BigInt(await networkHelpers.time.latest());
    const expiresAt = overrides.expiresAt ?? now + 86400n * 7n;
    const cooldown = overrides.cooldownSeconds ?? COOLDOWN_SECONDS;
    const minScore = overrides.minReputationScore ?? MIN_REPUTATION;
    const maxPerTx = overrides.maxPerTx ?? MAX_PER_TX;
    const dailyCap = overrides.dailyCap ?? DAILY_CAP;
    const key = overrides.sessionKey ?? agentKey.address;

    await vault
      .connect(owner)
      .configureSession(key, expiresAt, cooldown, minScore, maxPerTx, dailyCap);
    return { expiresAt, cooldown, minScore, maxPerTx, dailyCap };
  }

  async function approveTaskIntent(taskLabel, recipient, amount) {
    const taskId = ethers.id(taskLabel);
    const intentHash = ethers.keccak256(
      ethers.AbiCoder.defaultAbiCoder().encode(
        ["bytes32", "address", "uint256"],
        [taskId, recipient, amount]
      )
    );
    await vault.connect(owner).approveIntent(intentHash);
    return { taskId, intentHash };
  }

  beforeEach(async function () {
    [owner, agentKey, trustedMerchant, untrustedMerchant, unregisteredMerchant, attacker] =
      await ethers.getSigners();

    token = await ethers.deployContract("ERC20TestFixture");
    await token.waitForDeployment();

    registry = await ethers.deployContract("ERC8004Registry", [owner.address]);
    await registry.waitForDeployment();

    vault = await ethers.deployContract("WardGateVault", [
      await token.getAddress(),
      await registry.getAddress(),
      owner.address,
    ]);
    await vault.waitForDeployment();

    // Register merchants in ERC-8004 Registry
    await registry.connect(owner).registerFor(trustedMerchant.address, "ipfs://trusted-api");
    await registry.connect(owner).setScore(trustedMerchant.address, 92, "verified_x402_provider");

    await registry.connect(owner).registerFor(untrustedMerchant.address, "ipfs://low-trust-api");
    await registry.connect(owner).setScore(untrustedMerchant.address, 25, "unverified_provider");

    // Fund owner with 1,000 tUSD8 (6 decimals) and deposit 100 tUSD8 into WardGateVault
    await token.mint(owner.address, U("1000"));
    await token.connect(owner).approve(await vault.getAddress(), U("1000"));
    await vault.connect(owner).deposit(U("100"));
  });

  describe("Vault Liquidity (6-decimal tUSD8)", function () {
    it("handles deposit and withdraw with exact 6-decimal precision", async function () {
      expect(await token.decimals()).to.equal(6n);
      expect(await vault.vaultBalance()).to.equal(U("100"));
      expect(await vault.availableBalance()).to.equal(U("100"));

      await expect(vault.connect(owner).withdraw(U("25.5")))
        .to.emit(vault, "Withdrawn")
        .withArgs(owner.address, U("25.5"), U("74.5"));

      expect(await vault.vaultBalance()).to.equal(U("74.5"));
      expect(await token.balanceOf(owner.address)).to.equal(U("925.5"));
    });

    it("rejects non-owner deposits, withdrawals, and policy updates", async function () {
      await expect(vault.connect(attacker).withdraw(U("1"))).to.be.revertedWithCustomError(
        vault,
        "OwnableUnauthorizedAccount"
      );
      await expect(vault.connect(attacker).emergencyRevoke(agentKey.address)).to.be.revertedWithCustomError(
        vault,
        "OwnableUnauthorizedAccount"
      );
    });
  });

  describe("Layer 1: Cryptographic Intent Binding & Replay Protection", function () {
    beforeEach(async function () {
      await configureDefaultSession();
    });

    it("executes autonomous tUSD8 settlement for a valid pre-approved intent & trusted merchant", async function () {
      const amount = U("2.5");
      const { taskId, intentHash } = await approveTaskIntent("task-001", trustedMerchant.address, amount);

      // Confirm on-chain computeIntentHash matches off-chain keccak256(abi.encode(...))
      expect(await vault.computeIntentHash(taskId, trustedMerchant.address, amount)).to.equal(intentHash);

      await expect(vault.connect(agentKey).executeAgentPayment(trustedMerchant.address, amount, taskId))
        .to.emit(vault, "PaymentExecuted")
        .withArgs(agentKey.address, trustedMerchant.address, amount, taskId, intentHash, 92);

      expect(await token.balanceOf(trustedMerchant.address)).to.equal(amount);
      expect(await vault.vaultBalance()).to.equal(U("97.5"));
      expect(await vault.approvedIntents(intentHash)).to.equal(false);
    });

    it("deterministically blocks prompt-injection recipient hijacking with IntentMismatch", async function () {
      const amount = U("2");
      const { taskId } = await approveTaskIntent("task-inject-recipient", trustedMerchant.address, amount);

      const expectedHijackHash = await vault.computeIntentHash(taskId, attacker.address, amount);
      await expect(vault.connect(agentKey).executeAgentPayment(attacker.address, amount, taskId))
        .to.be.revertedWithCustomError(vault, "IntentMismatch")
        .withArgs(expectedHijackHash);

      expect(await token.balanceOf(attacker.address)).to.equal(0n);
    });

    it("deterministically blocks prompt-injection amount inflation with IntentMismatch", async function () {
      const approvedAmount = U("1");
      const inflatedAmount = U("4");
      const { taskId } = await approveTaskIntent("task-inject-amount", trustedMerchant.address, approvedAmount);

      const expectedInflatedHash = await vault.computeIntentHash(
        taskId,
        trustedMerchant.address,
        inflatedAmount
      );
      await expect(
        vault.connect(agentKey).executeAgentPayment(trustedMerchant.address, inflatedAmount, taskId)
      )
        .to.be.revertedWithCustomError(vault, "IntentMismatch")
        .withArgs(expectedInflatedHash);
    });

    it("prevents intent replay attacks after single-use consumption", async function () {
      const amount = U("1");
      const { taskId, intentHash } = await approveTaskIntent("task-replay", trustedMerchant.address, amount);

      await vault.connect(agentKey).executeAgentPayment(trustedMerchant.address, amount, taskId);
      await networkHelpers.time.increase(35);

      await expect(vault.connect(agentKey).executeAgentPayment(trustedMerchant.address, amount, taskId))
        .to.be.revertedWithCustomError(vault, "IntentMismatch")
        .withArgs(intentHash);
    });

    it("supports owner revoking an unused intent before execution", async function () {
      const amount = U("1");
      const { taskId, intentHash } = await approveTaskIntent("task-cancel", trustedMerchant.address, amount);
      await expect(vault.connect(owner).revokeIntent(intentHash))
        .to.emit(vault, "IntentRevoked")
        .withArgs(intentHash);

      await expect(vault.connect(agentKey).executeAgentPayment(trustedMerchant.address, amount, taskId))
        .to.be.revertedWithCustomError(vault, "IntentMismatch")
        .withArgs(intentHash);
    });
  });

  describe("Layer 2: ERC-8004 Reputation Gating & Quarantine Escrow", function () {
    beforeEach(async function () {
      await configureDefaultSession();
    });

    it("routes low-reputation counterparty payment to Quarantine Escrow and reserves liquidity", async function () {
      const amount = U("3");
      const { taskId, intentHash } = await approveTaskIntent("task-low-rep", untrustedMerchant.address, amount);

      await expect(vault.connect(agentKey).executeAgentPayment(untrustedMerchant.address, amount, taskId))
        .to.emit(vault, "PaymentQuarantined")
        .withArgs(0n, agentKey.address, untrustedMerchant.address, amount, taskId, intentHash, 25, 70);

      // Funds NOT transferred to untrusted merchant; reserved inside vault
      expect(await token.balanceOf(untrustedMerchant.address)).to.equal(0n);
      expect(await vault.vaultBalance()).to.equal(U("100"));
      expect(await vault.reservedForQuarantine()).to.equal(U("3"));
      expect(await vault.availableBalance()).to.equal(U("97"));

      // Owner cannot withdraw reserved funds
      await expect(vault.connect(owner).withdraw(U("98")))
        .to.be.revertedWithCustomError(vault, "InsufficientVaultBalance")
        .withArgs(U("97"), U("98"));

      // Pending queue inspection
      const pendingIds = await vault.getPendingQuarantineIds();
      expect(pendingIds).to.deep.equal([0n]);

      // Owner approves quarantined payment -> transfers tUSD8 and emits both QuarantineApproved & PaymentExecuted
      await expect(vault.connect(owner).approveQuarantined(0n))
        .to.emit(vault, "QuarantineApproved")
        .withArgs(0n, untrustedMerchant.address, amount, taskId)
        .and.to.emit(vault, "PaymentExecuted")
        .withArgs(agentKey.address, untrustedMerchant.address, amount, taskId, intentHash, 25);

      expect(await token.balanceOf(untrustedMerchant.address)).to.equal(amount);
      expect(await vault.reservedForQuarantine()).to.equal(0n);
      expect(await vault.getPendingQuarantineIds()).to.deep.equal([]);

      // Double resolution blocked
      await expect(vault.connect(owner).approveQuarantined(0n))
        .to.be.revertedWithCustomError(vault, "QuarantineAlreadyResolved")
        .withArgs(0n);
    });

    it("routes unregistered counterparty (score 0) to Quarantine and frees liquidity on rejectQuarantined", async function () {
      const amount = U("4");
      const { taskId, intentHash } = await approveTaskIntent("task-unreg", unregisteredMerchant.address, amount);

      await expect(vault.connect(agentKey).executeAgentPayment(unregisteredMerchant.address, amount, taskId))
        .to.emit(vault, "PaymentQuarantined")
        .withArgs(0n, agentKey.address, unregisteredMerchant.address, amount, taskId, intentHash, 0, 70);

      expect(await vault.availableBalance()).to.equal(U("96"));

      await expect(vault.connect(owner).rejectQuarantined(0n))
        .to.emit(vault, "QuarantineRejected")
        .withArgs(0n, unregisteredMerchant.address, amount, taskId);

      expect(await token.balanceOf(unregisteredMerchant.address)).to.equal(0n);
      expect(await vault.reservedForQuarantine()).to.equal(0n);
      expect(await vault.availableBalance()).to.equal(U("100"));
      expect(await vault.getPendingQuarantineIds()).to.deep.equal([]);
    });
  });

  describe("Layer 3: Scoped Session Bounds, Velocity Breaker, Rolling 24h Cap & Kill-Switch", function () {
    it("enforces maxPerTx ceiling", async function () {
      await configureDefaultSession();
      const tooLarge = U("5.000001");
      const { taskId } = await approveTaskIntent("task-over-pertx", trustedMerchant.address, tooLarge);

      await expect(vault.connect(agentKey).executeAgentPayment(trustedMerchant.address, tooLarge, taskId))
        .to.be.revertedWithCustomError(vault, "ExceedsPerTxCap")
        .withArgs(tooLarge, MAX_PER_TX);
    });

    it("enforces velocity cooldownSeconds between rapid payments", async function () {
      await configureDefaultSession({ cooldownSeconds: 45n });
      const { taskId: task1 } = await approveTaskIntent("vel-1", trustedMerchant.address, U("1"));
      const { taskId: task2 } = await approveTaskIntent("vel-2", trustedMerchant.address, U("1"));

      await vault.connect(agentKey).executeAgentPayment(trustedMerchant.address, U("1"), task1);

      // Immediate retry reverts with CooldownActive
      await expect(
        vault.connect(agentKey).executeAgentPayment(trustedMerchant.address, U("1"), task2)
      ).to.be.revertedWithCustomError(vault, "CooldownActive");

      // After cooldown elapses, execution succeeds
      await networkHelpers.time.increase(46);
      await expect(vault.connect(agentKey).executeAgentPayment(trustedMerchant.address, U("1"), task2))
        .to.emit(vault, "PaymentExecuted");
    });

    it("enforces rolling 24-hour dailyCap and auto-resets after 24 hours", async function () {
      await configureDefaultSession({
        cooldownSeconds: 5n,
        maxPerTx: U("5"),
        dailyCap: U("10"),
      });

      const { taskId: t1 } = await approveTaskIntent("day-1", trustedMerchant.address, U("5"));
      const { taskId: t2 } = await approveTaskIntent("day-2", trustedMerchant.address, U("5"));
      const { taskId: t3 } = await approveTaskIntent("day-3", trustedMerchant.address, U("1"));

      await vault.connect(agentKey).executeAgentPayment(trustedMerchant.address, U("5"), t1);
      await networkHelpers.time.increase(6);
      await vault.connect(agentKey).executeAgentPayment(trustedMerchant.address, U("5"), t2);
      await networkHelpers.time.increase(6);

      // Daily cap exhausted (10 / 10 spent)
      await expect(vault.connect(agentKey).executeAgentPayment(trustedMerchant.address, U("1"), t3))
        .to.be.revertedWithCustomError(vault, "ExceedsDailyCap")
        .withArgs(U("1"), 0n, U("10"));

      // Advance past 24 hours -> dailyCap resets automatically!
      await networkHelpers.time.increase(24 * 60 * 60 + 1);

      const status = await vault.getSessionStatus(agentKey.address);
      expect(status.effectiveSpentToday).to.equal(0n);
      expect(status.remainingToday).to.equal(U("10"));

      await expect(vault.connect(agentKey).executeAgentPayment(trustedMerchant.address, U("1"), t3))
        .to.emit(vault, "PaymentExecuted");
    });

    it("enforces session expiration and 1-tx emergencyRevoke kill-switch", async function () {
      const now = BigInt(await networkHelpers.time.latest());
      await configureDefaultSession({ expiresAt: now + 3600n });

      const { taskId: t1 } = await approveTaskIntent("kill-1", trustedMerchant.address, U("1"));
      await expect(vault.connect(owner).emergencyRevoke(agentKey.address)).to.emit(
        vault,
        "SessionRevoked"
      );

      await expect(
        vault.connect(agentKey).executeAgentPayment(trustedMerchant.address, U("1"), t1)
      ).to.be.revertedWithCustomError(vault, "SessionInactiveOrExpired");

      // Re-configure with short expiry, advance time past expiry -> reverts
      const now2 = BigInt(await networkHelpers.time.latest());
      await configureDefaultSession({ expiresAt: now2 + 120n });
      await networkHelpers.time.increase(121);

      await expect(
        vault.connect(agentKey).executeAgentPayment(trustedMerchant.address, U("1"), t1)
      ).to.be.revertedWithCustomError(vault, "SessionInactiveOrExpired");
    });

    it("validates policy configuration parameters strictly", async function () {
      const now = BigInt(await networkHelpers.time.latest());
      await expect(
        vault.connect(owner).configureSession(agentKey.address, now - 10n, 10n, 70, U("5"), U("10"))
      ).to.be.revertedWithCustomError(vault, "InvalidPolicy");

      await expect(
        vault.connect(owner).configureSession(agentKey.address, now + 1000n, 10n, 101, U("5"), U("10"))
      ).to.be.revertedWithCustomError(vault, "InvalidPolicy");

      await expect(
        vault.connect(owner).configureSession(agentKey.address, now + 1000n, 10n, 70, U("15"), U("10"))
      ).to.be.revertedWithCustomError(vault, "InvalidPolicy");
    });

    it("enforces zero-address, zero-amount, unknown session, insufficient vault balance, and invalid qId guards", async function () {
      await configureDefaultSession({ maxPerTx: U("150"), dailyCap: U("200") });

      await expect(
        vault.connect(agentKey).executeAgentPayment(ethers.ZeroAddress, U("1"), ethers.id("z1"))
      ).to.be.revertedWithCustomError(vault, "ZeroAddress");

      await expect(
        vault.connect(agentKey).executeAgentPayment(trustedMerchant.address, 0n, ethers.id("z2"))
      ).to.be.revertedWithCustomError(vault, "ZeroAmount");

      await expect(
        vault.connect(attacker).executeAgentPayment(trustedMerchant.address, U("1"), ethers.id("z3"))
      ).to.be.revertedWithCustomError(vault, "SessionInactiveOrExpired");

      const { taskId } = await approveTaskIntent("over-vault-bal", trustedMerchant.address, U("120"));
      await expect(
        vault.connect(agentKey).executeAgentPayment(trustedMerchant.address, U("120"), taskId)
      )
        .to.be.revertedWithCustomError(vault, "InsufficientVaultBalance")
        .withArgs(U("100"), U("120"));

      await expect(vault.connect(owner).approveQuarantined(99n))
        .to.be.revertedWithCustomError(vault, "QuarantineItemNotFound")
        .withArgs(99n);
      await expect(vault.connect(owner).rejectQuarantined(99n))
        .to.be.revertedWithCustomError(vault, "QuarantineItemNotFound")
        .withArgs(99n);
    });

    it("preserves mid-day spentToday when reconfiguring an active session and supports registry upgrades", async function () {
      await configureDefaultSession({ cooldownSeconds: 5n, maxPerTx: U("5"), dailyCap: U("10") });
      const { taskId: t1 } = await approveTaskIntent("reconf-1", trustedMerchant.address, U("4"));
      await vault.connect(agentKey).executeAgentPayment(trustedMerchant.address, U("4"), t1);

      // Reconfigure policy mid-day -> spentToday must remain 4 tUSD8
      await configureDefaultSession({ cooldownSeconds: 5n, maxPerTx: U("5"), dailyCap: U("6") });
      const status = await vault.getSessionStatus(agentKey.address);
      expect(status.effectiveSpentToday).to.equal(U("4"));
      expect(status.remainingToday).to.equal(U("2"));

      // Swap ERC-8004 Registry -> vault immediately reads scores from new registry
      const newRegistry = await ethers.deployContract("ERC8004Registry", [owner.address]);
      await newRegistry.waitForDeployment();
      await expect(vault.connect(owner).setReputationRegistry(await newRegistry.getAddress()))
        .to.emit(vault, "ReputationRegistryUpdated")
        .withArgs(await registry.getAddress(), await newRegistry.getAddress());

      // trustedMerchant is unregistered in newRegistry (score 0) -> routed to quarantine
      await networkHelpers.time.increase(6);
      const { taskId: t2 } = await approveTaskIntent("reconf-2", trustedMerchant.address, U("1"));
      await expect(vault.connect(agentKey).executeAgentPayment(trustedMerchant.address, U("1"), t2))
        .to.emit(vault, "PaymentQuarantined");
    });
  });
});
