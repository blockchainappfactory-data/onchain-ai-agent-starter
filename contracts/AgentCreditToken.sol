// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Burnable} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Burnable.sol";
import {ERC20Capped} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Capped.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/// @title AgentCreditToken (pilot)
/// @notice Minimal capped, burnable ERC-20 for funding and testing AI agent wallets.
/// @dev Pilot scope only — not audited for mainnet.
contract AgentCreditToken is ERC20, ERC20Capped, ERC20Burnable, Ownable {
    address public minter;
    bool public mintable = true;

    error UnauthorizedMinter(address caller);
    error MintingClosed();
    error InvalidAmount();
    error ZeroAddress();

    event MinterUpdated(address indexed previousMinter, address indexed newMinter);
    event MintingClosedEvent();

    constructor(
        string memory name_,
        string memory symbol_,
        uint256 cap_,
        uint256 initialSupply_,
        address owner_
    ) ERC20(name_, symbol_) ERC20Capped(cap_) Ownable(owner_) {
        minter = owner_;
        if (initialSupply_ > 0) _mint(owner_, initialSupply_);
    }

    function setMinter(address newMinter) external onlyOwner {
        if (newMinter == address(0)) revert ZeroAddress();
        address previous = minter;
        minter = newMinter;
        emit MinterUpdated(previous, newMinter);
    }

    function closeMinting() external onlyOwner {
        mintable = false;
        emit MintingClosedEvent();
    }

    function mint(address to, uint256 amount) external {
        if (msg.sender != owner() && msg.sender != minter) revert UnauthorizedMinter(msg.sender);
        if (!mintable) revert MintingClosed();
        if (amount == 0) revert InvalidAmount();
        _mint(to, amount);
    }

    function _update(address from, address to, uint256 value) internal override(ERC20, ERC20Capped) {
        super._update(from, to, value);
    }
}
