// SPDX-License-Identifier: MIT
pragma solidity 0.8.29;
import {IReactive} from '../../vendor/reactive-lib-omni/src/interfaces/IReactive.sol';
import {ISystemContract} from '../../vendor/reactive-lib-omni/src/interfaces/ISystemContract.sol';

/// @notice Deterministic transport recorder, installed at the system address in local tests only.
contract CoordinatorSystem {
  uint256 public subscriptions;
  uint256 public callbacks;
  uint256 public sequence;
  uint256 public lastSubscriptionSequence;
  uint256 public lastCallbackSequence;
  address public lastRequester;
  ISystemContract.CallbackConfiguration_V_1_0 private last;
  event Request(
    address indexed requester,
    uint256 chainId,
    address recipient,
    uint64 gasLimit,
    bytes payload
  );
  function subscribe(
    uint256,
    address,
    uint256,
    uint256,
    uint256,
    uint256
  ) external {
    ++subscriptions;
    lastSubscriptionSequence = ++sequence;
  }
  function requestCallbackV_1_0(
    ISystemContract.CallbackConfiguration_V_1_0 memory config
  ) external {
    ++callbacks;
    lastCallbackSequence = ++sequence;
    last = config;
    lastRequester = msg.sender;
    emit Request(
      msg.sender,
      config.chainId,
      config.recipient,
      config.gasLimit,
      config.payload
    );
  }
  function lastRequest()
    external
    view
    returns (ISystemContract.CallbackConfiguration_V_1_0 memory)
  {
    return last;
  }
  function relay(
    address reactive,
    IReactive.LogRecord calldata record
  ) external {
    IReactive(payable(reactive)).react(record);
  }
  mapping(address => uint256) private reserveBalances;
  function depositTo(address account) external payable {
    reserveBalances[account] += msg.value;
  }
  function reserves(address account) external view returns (uint256) {
    return reserveBalances[account];
  }
  function debt(address) external pure returns (uint256) {
    return 0;
  }
  receive() external payable {}
}
