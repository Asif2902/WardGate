// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC1967Utils} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Utils.sol";
import {IERC1822Proxiable} from "@openzeppelin/contracts/interfaces/draft-IERC1822.sol";
import {WardGateVaultV2} from "../WardGateVaultV2.sol";

/// @title WardGateVaultV2UpgradeFixture
/// @notice Benign upgraded vault implementation used in unit tests to verify PQ-authenticated UUPS upgrades.
contract WardGateVaultV2UpgradeFixture is WardGateVaultV2 {
    string public upgradedVersionTag;

    function setUpgradeMarker(string calldata marker) external onlyOwner {
        upgradedVersionTag = marker;
    }

    function vaultVersion() external pure returns (string memory) {
        return "2.1.0-pq-upgraded";
    }
}

/// @title MaliciousDrainUpgradeFixture
/// @notice Adversarial UUPS implementation attempting to bypass PQ checks if an ECDSA-only attacker could upgrade.
contract MaliciousDrainUpgradeFixture is IERC1822Proxiable {
    address private immutable __self = address(this);
    IERC20 public token;

    function drainAll(address thief) external {
        token.transfer(thief, token.balanceOf(address(this)));
    }

    function proxiableUUID() external view override returns (bytes32) {
        require(address(this) == __self, "Only impl");
        return ERC1967Utils.IMPLEMENTATION_SLOT;
    }
}
