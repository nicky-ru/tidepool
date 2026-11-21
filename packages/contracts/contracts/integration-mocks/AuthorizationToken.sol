// SPDX-License-Identifier: MIT
pragma solidity 0.8.29;
import {ERC20} from '@openzeppelin/contracts/token/ERC20/ERC20.sol';
import {EIP712} from '@openzeppelin/contracts/utils/cryptography/EIP712.sol';
import {ECDSA} from '@openzeppelin/contracts/utils/cryptography/ECDSA.sol';
/// @notice LOCAL TEST ONLY. Unrestricted mint; never deploy as canonical USDC.
contract AuthorizationToken is ERC20, EIP712 {
  bytes32 private constant TRANSFER_TYPEHASH = keccak256(
    'TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)'
  );
  mapping(address => mapping(bytes32 => bool)) public authorizationState;
  error InvalidAuthorization();
  error TransferBlocked();
  address private blockedSender;
  function setBlockedSender(address sender) external {
    blockedSender = sender;
  }
  function _update(address from, address to, uint256 value) internal override {
    if (from != address(0) && from == blockedSender) revert TransferBlocked();
    super._update(from, to, value);
  }
  constructor() ERC20('USD Coin', 'USDC') EIP712('USD Coin', '2') {}
  function decimals() public pure override returns (uint8) {
    return 6;
  }
  function mint(address to, uint256 amount) external {
    _mint(to, amount);
  }
  function DOMAIN_SEPARATOR() external view returns (bytes32) {
    return _domainSeparatorV4();
  }
  function transferWithAuthorization(
    address from,
    address to,
    uint256 value,
    uint256 validAfter,
    uint256 validBefore,
    bytes32 nonce,
    uint8 v,
    bytes32 r,
    bytes32 s
  ) external {
    if (
      block.timestamp <= validAfter ||
      block.timestamp >= validBefore ||
      authorizationState[from][nonce]
    ) revert InvalidAuthorization();
    bytes32 digest = _hashTypedDataV4(
      keccak256(
        abi.encode(
          TRANSFER_TYPEHASH,
          from,
          to,
          value,
          validAfter,
          validBefore,
          nonce
        )
      )
    );
    if (ECDSA.recover(digest, v, r, s) != from) revert InvalidAuthorization();
    authorizationState[from][nonce] = true;
    _transfer(from, to, value);
  }
}
