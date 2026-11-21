// SPDX-License-Identifier: MIT
pragma solidity 0.8.29;

/// @notice Local transport model: the caller is the authenticated reactive
/// identity, and the first ABI argument is rewritten irrespective of its input.
/// Signature/validator delivery and charging are intentionally external concerns.
contract RouterTestProxy {
  mapping(address => uint256) public debt;
  mapping(address => uint256) public reserves;
  receive() external payable {
    _credit(msg.sender, msg.value);
  }
  function setDebt(address target, uint256 amount) external {
    debt[target] = amount;
  }
  function depositTo(address target) external payable {
    _credit(target, msg.value);
  }
  function deliver(
    address target,
    bytes calldata payload
  ) external returns (bytes memory result) {
    require(debt[target] == 0, 'delivery blocked by debt');
    require(payload.length >= 36, 'missing identity argument');
    bytes memory rewritten = payload;
    address identity = msg.sender;
    assembly ('memory-safe') {
      mstore(add(rewritten, 36), identity)
    }
    (bool success, bytes memory returned) = target.call(rewritten);
    if (!success) {
      assembly ('memory-safe') {
        revert(add(returned, 32), mload(returned))
      }
    }
    return returned;
  }
  function _credit(address target, uint256 amount) private {
    uint256 owed = debt[target];
    if (amount >= owed) {
      debt[target] = 0;
      reserves[target] += amount - owed;
    } else debt[target] = owed - amount;
  }
}
