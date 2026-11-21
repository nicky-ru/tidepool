// SPDX-License-Identifier: MIT
pragma solidity 0.8.29;

import {IERC20} from '@openzeppelin/contracts/token/ERC20/IERC20.sol';

/// @notice Controlled token faults only; never configured for public deployments.
contract RouterTestToken is IERC20 {
  string public constant name = 'USD Coin';
  string public constant symbol = 'USDC';
  uint8 public constant decimals = 6;
  uint256 public override totalSupply;
  mapping(address => uint256) public override balanceOf;
  mapping(address => mapping(address => uint256)) public override allowance;
  uint8 public failureMode;
  address public reentryTarget;
  bytes public reentryPayload;
  bool public reentrySucceeded;

  function mint(address to, uint256 amount) external {
    balanceOf[to] += amount;
    totalSupply += amount;
    emit Transfer(address(0), to, amount);
  }
  function setFailure(uint8 mode) external {
    failureMode = mode;
  }
  function setReentry(address target, bytes calldata payload) external {
    reentryTarget = target;
    reentryPayload = payload;
    reentrySucceeded = false;
  }
  function transfer(
    address to,
    uint256 amount
  ) external override returns (bool) {
    return _transfer(msg.sender, to, amount);
  }
  function approve(
    address spender,
    uint256 amount
  ) external override returns (bool) {
    allowance[msg.sender][spender] = amount;
    emit Approval(msg.sender, spender, amount);
    return true;
  }
  function transferFrom(
    address from,
    address to,
    uint256 amount
  ) external override returns (bool) {
    require(allowance[from][msg.sender] >= amount, 'allowance');
    allowance[from][msg.sender] -= amount;
    return _transfer(from, to, amount);
  }
  function _transfer(
    address from,
    address to,
    uint256 amount
  ) private returns (bool) {
    if (failureMode == 1) revert('controlled token revert');
    if (failureMode == 2) return false;
    if (failureMode == 3) {
      assembly ('memory-safe') {
        mstore(0, 2)
        return(0, 32)
      }
    }
    require(balanceOf[from] >= amount, 'balance');
    balanceOf[from] -= amount;
    balanceOf[to] += amount;
    emit Transfer(from, to, amount);
    if (reentryTarget != address(0)) {
      address target = reentryTarget;
      reentryTarget = address(0);
      (bool success, ) = target.call(reentryPayload);
      reentrySucceeded = success;
    }
    return true;
  }
}
