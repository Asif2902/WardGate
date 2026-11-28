import { expect } from "chai";
import { network } from "hardhat";

const { ethers } = await network.create();

describe("ERC8004Registry", function () {
  let owner;
  let merchantA;
  let merchantB;
  let client1;
  let client2;
  let attestor;
  let registry;

  beforeEach(async function () {
    [owner, merchantA, merchantB, client1, client2, attestor] = await ethers.getSigners();
    registry = await ethers.deployContract("ERC8004Registry", [owner.address]);
    await registry.waitForDeployment();
  });

  describe("Identity Registration (ERC-721)", function () {
    it("allows self-registration and mints an ERC-721 identity NFT", async function () {
      const uri = "https://wardgate.app/agents/merchant-a.json";
      await expect(registry.connect(merchantA).register(uri))
        .to.emit(registry, "Registered")
        .withArgs(1n, merchantA.address, uri);

      expect(await registry.isRegistered(merchantA.address)).to.equal(true);
      expect(await registry.getAgentId(merchantA.address)).to.equal(1n);
      expect(await registry.ownerOf(1n)).to.equal(merchantA.address);
      expect(await registry.getAgentURI(1n)).to.equal(uri);
      expect(await registry.totalRegisteredAgents()).to.equal(1n);
    });

    it("allows owner to register a merchant via registerFor", async function () {
      const uri = "https://wardgate.app/agents/merchant-b.json";
      await expect(registry.connect(owner).registerFor(merchantB.address, uri))
        .to.emit(registry, "Registered")
        .withArgs(1n, merchantB.address, uri);

      expect(await registry.ownerOf(1n)).to.equal(merchantB.address);
      expect(await registry.getAgentId(merchantB.address)).to.equal(1n);
    });

    it("reverts on duplicate registration for the same entity", async function () {
      await registry.connect(merchantA).register("ipfs://one");
      await expect(registry.connect(merchantA).register("ipfs://two"))
        .to.be.revertedWithCustomError(registry, "AlreadyRegistered")
        .withArgs(merchantA.address, 1n);
    });

    it("updates agentURI only by token holder or registry owner", async function () {
      await registry.connect(merchantA).register("ipfs://v1");
      await expect(registry.connect(merchantA).setAgentURI(1n, "ipfs://v2"))
        .to.emit(registry, "AgentURIUpdated")
        .withArgs(1n, "ipfs://v2");
      expect(await registry.getAgentURI(1n)).to.equal("ipfs://v2");

      await expect(registry.connect(client1).setAgentURI(1n, "ipfs://hijack"))
        .to.be.revertedWithCustomError(registry, "UnauthorizedActor")
        .withArgs(client1.address);
    });

    it("synchronizes identity mapping cleanly when the ERC-721 identity NFT is transferred", async function () {
      await registry.connect(merchantA).register("ipfs://agent-a");
      await registry.connect(owner).setScore(merchantA.address, 88, "initial");

      await registry.connect(merchantA).transferFrom(merchantA.address, merchantB.address, 1n);

      expect(await registry.isRegistered(merchantA.address)).to.equal(false);
      expect(await registry.getReputationScore(merchantA.address)).to.equal(0n);
      expect(await registry.isRegistered(merchantB.address)).to.equal(true);
      expect(await registry.getAgentId(merchantB.address)).to.equal(1n);
      expect(await registry.getReputationScore(merchantB.address)).to.equal(88n);
    });

    it("prevents transferring an identity NFT to an already-registered entity", async function () {
      await registry.connect(merchantA).register("ipfs://agent-a");
      await registry.connect(merchantB).register("ipfs://agent-b");

      await expect(
        registry.connect(merchantA).transferFrom(merchantA.address, merchantB.address, 1n)
      )
        .to.be.revertedWithCustomError(registry, "AlreadyRegistered")
        .withArgs(merchantB.address, 2n);
    });
  });

  describe("Reputation Scoring & Feedback", function () {
    beforeEach(async function () {
      await registry.connect(owner).registerFor(merchantA.address, "ipfs://merchant-a");
    });

    it("returns 0 score for unregistered entities", async function () {
      expect(await registry.getReputationScore(merchantB.address)).to.equal(0n);
      const details = await registry.getReputationDetails(merchantB.address);
      expect(details.registered).to.equal(false);
      expect(details.score).to.equal(0n);
    });

    it("allows owner and authorized attestors to set scores in [0, 100]", async function () {
      await expect(registry.connect(owner).setScore(merchantA.address, 95, "audited_x402"))
        .to.emit(registry, "ReputationUpdated")
        .withArgs(1n, merchantA.address, 95, "audited_x402");
      expect(await registry.getReputationScore(merchantA.address)).to.equal(95n);

      await expect(registry.connect(attestor).setScore(merchantA.address, 80, "unauth"))
        .to.be.revertedWithCustomError(registry, "UnauthorizedActor")
        .withArgs(attestor.address);

      await registry.connect(owner).setAttestor(attestor.address, true);
      await registry.connect(attestor).setScore(merchantA.address, 85, "oracle_update");
      expect(await registry.getReputationScore(merchantA.address)).to.equal(85n);

      await expect(registry.connect(owner).setScore(merchantA.address, 101, "invalid"))
        .to.be.revertedWithCustomError(registry, "ScoreOutOfRange")
        .withArgs(101, 100);
    });

    it("aggregates and revokes on-chain ERC-8004 client feedback accurately", async function () {
      const hash1 = ethers.id("receipt-1");
      const hash2 = ethers.id("receipt-2");

      await expect(
        registry.connect(client1).giveFeedback(1n, 90, "x402", "latency", "ipfs://fb1", hash1)
      )
        .to.emit(registry, "FeedbackGiven")
        .withArgs(1n, client1.address, 0n, 90, "x402", "latency");
      expect(await registry.getReputationScore(merchantA.address)).to.equal(90n);

      await registry.connect(client2).giveFeedback(1n, 70, "x402", "uptime", "ipfs://fb2", hash2);
      expect(await registry.getReputationScore(merchantA.address)).to.equal(80n);

      // Prevent self-rating
      await expect(
        registry.connect(merchantA).giveFeedback(1n, 100, "self", "spam", "ipfs://self", hash1)
      )
        .to.be.revertedWithCustomError(registry, "SelfFeedbackNotAllowed")
        .withArgs(merchantA.address, 1n);

      // Revoke client2 feedback -> score returns to 90
      await expect(registry.connect(client2).revokeFeedback(1n, 1n))
        .to.emit(registry, "FeedbackRevoked")
        .withArgs(1n, client2.address, 1n);
      expect(await registry.getReputationScore(merchantA.address)).to.equal(90n);

      // Prevent double revoke
      await expect(registry.connect(client2).revokeFeedback(1n, 1n))
        .to.be.revertedWithCustomError(registry, "FeedbackAlreadyRevoked")
        .withArgs(1n, 1n);

      const details = await registry.getReputationDetails(merchantA.address);
      expect(details.activeFeedbackCount).to.equal(1n);
      expect(details.totalFeedbackCount).to.equal(2n);
      expect(details.score).to.equal(90n);
    });
  });
});
