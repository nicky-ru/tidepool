// SPDX-License-Identifier: MIT
pragma solidity 0.8.29;

/// @notice Minimal smart-contract recipient with no receive or fallback function.
contract NoFallbackRecipient {
  uint256 public immutable TAG = 1;
}
