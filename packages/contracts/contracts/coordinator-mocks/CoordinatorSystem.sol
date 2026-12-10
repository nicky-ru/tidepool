// SPDX-License-Identifier: MIT
pragma solidity 0.8.29;
import {IReactive} from '../../vendor/reactive-lib-omni/src/interfaces/IReactive.sol';
import {ISystemContract} from '../../vendor/reactive-lib-omni/src/interfaces/ISystemContract.sol';

/// @notice Deterministic transport recorder, installed at the system address in local tests only.
contract CoordinatorSystem {
  uint256 public subscriptions;
  uint256 public unsubscriptions;
  uint256 public callbacks;
  uint256 public sequence;
  uint256 public lastSubscriptionSequence;
  uint256 public lastCallbackSequence;
  address public lastRequester;
  ISystemContract.CallbackConfiguration_V_1_0 private last;
  bool private eventOnly;
  event Request(
    address indexed requester,
    uint256 chainId,
    address recipient,
    uint64 gasLimit,
    bytes payload
  );
  event Subscribed(
    address indexed subscriber,
    uint256 chainId,
    address contractAddress,
    uint256 topic0,
    uint256 topic1,
    uint256 topic2,
    uint256 topic3
  );
  event Unsubscribed(
    address indexed subscriber,
    uint256 chainId,
    address contractAddress,
    uint256 topic0,
    uint256 topic1,
    uint256 topic2,
    uint256 topic3
  );
  function subscribe(
    uint256 chainId,
    address contractAddress,
    uint256 topic0,
    uint256 topic1,
    uint256 topic2,
    uint256 topic3
  ) external {
    ++subscriptions;
    lastSubscriptionSequence = ++sequence;
    emit Subscribed(
      msg.sender,
      chainId,
      contractAddress,
      topic0,
      topic1,
      topic2,
      topic3
    );
  }
  function unsubscribe(
    uint256 chainId,
    address contractAddress,
    uint256 topic0,
    uint256 topic1,
    uint256 topic2,
    uint256 topic3
  ) external {
    ++unsubscriptions;
    lastSubscriptionSequence = ++sequence;
    emit Unsubscribed(
      msg.sender,
      chainId,
      contractAddress,
      topic0,
      topic1,
      topic2,
      topic3
    );
  }
  function requestCallbackV_1_0(
    ISystemContract.CallbackConfiguration_V_1_0 memory config
  ) external {
    ++callbacks;
    lastCallbackSequence = ++sequence;
    if (!eventOnly) {
      last = config;
      lastRequester = msg.sender;
    }
    emit Request(
      msg.sender,
      config.chainId,
      config.recipient,
      config.gasLimit,
      config.payload
    );
  }
  // The pooled relay consumes Request logs. Copying the full payload to
  // storage adds a mock-only gas charge to the measured caller.
  function setEventOnly(bool enabled) external {
    eventOnly = enabled;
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
  /// @notice Model a Lasna self-callback, including the proxy's sender injection.
  function deliver(
    address target,
    bytes calldata payload
  ) external returns (bytes memory) {
    require(payload.length >= 36, 'missing identity argument');
    bytes memory rewritten = bytes.concat(
      payload[:4],
      abi.encode(msg.sender),
      payload[36:]
    );
    (bool success, bytes memory result) = target.call(rewritten);
    if (!success) {
      assembly ('memory-safe') {
        revert(add(result, 32), mload(result))
      }
    }
    return result;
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
