// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";

/// @title ERC20PermitTestFixture
/// @notice 6-decimal ERC-20 with EIP-2612 Permit mirroring live QDay Aevum tUSD8 strictly for local Hardhat unit tests.
contract ERC20PermitTestFixture is ERC20, ERC20Permit {
    constructor()
        ERC20("tUSD8 Permit Unit Fixture", "tUSD8")
        ERC20Permit("tUSD8 Permit Unit Fixture")
    {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}
