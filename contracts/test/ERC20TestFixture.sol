// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @title ERC20TestFixture
/// @notice Minimal 6-decimal ERC-20 strictly for isolated local Hardhat unit tests (never deployed to QDay Aevum).
contract ERC20TestFixture is ERC20 {
    constructor() ERC20("tUSD8 Local Unit Fixture", "tUSD8") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}
