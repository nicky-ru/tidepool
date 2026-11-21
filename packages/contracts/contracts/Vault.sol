// SPDX-License-Identifier: MIT
pragma solidity 0.8.29;

import {IERC20} from '@openzeppelin/contracts/token/ERC20/IERC20.sol';
import {SafeERC20} from '@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol';
import {ReentrancyGuard} from '@openzeppelin/contracts/utils/ReentrancyGuard.sol';
import {IVault} from './interfaces/Protocol.sol';

interface IWithdrawalRouter {
  function withdrawFromVault(address recipient, uint256 amount) external;
}

/// @notice Fixed-token custody. Every outflow is executed under the router's lock
/// and followed by its paired actual-balance report in the same transaction.
contract Vault is IVault, ReentrancyGuard {
  using SafeERC20 for IERC20;

  enum ReservationState {
    NONE,
    RESERVED,
    RELEASED,
    PAID
  }
  struct Reservation {
    address recipient;
    uint256 amount;
    ReservationState state;
  }

  error InvalidReservation();
  error InvalidRecipient();

  address public immutable override owner;
  address public immutable override router;
  address public immutable override token;
  uint256 public override reserved;
  mapping(bytes32 => Reservation) public reservations;

  constructor(address owner_, address router_, address token_) {
    if (owner_ == address(0) || router_ == address(0) || token_ == address(0))
      revert InvalidRecipient();
    owner = owner_;
    router = router_;
    token = token_;
  }

  modifier onlyRouter() {
    if (msg.sender != router) revert Unauthorized();
    _;
  }

  function freeBalance() public view override returns (uint256) {
    uint256 balance = IERC20(token).balanceOf(address(this));
    // A noncanonical malicious token may report less than reserved. Fail closed.
    return balance > reserved ? balance - reserved : 0;
  }

  function withdraw(address recipient, uint256 amount) external override {
    if (msg.sender != owner) revert Unauthorized();
    IWithdrawalRouter(router).withdrawFromVault(recipient, amount);
  }

  /// @dev Only the router invokes this while holding its global outflow lock.
  function withdrawFree(
    address recipient,
    uint256 amount
  ) external onlyRouter nonReentrant {
    if (recipient == address(0)) revert InvalidRecipient();
    if (amount > freeBalance()) revert InsufficientFreeBalance();
    IERC20(token).safeTransfer(recipient, amount);
  }

  function reserve(
    bytes32 id,
    address recipient,
    uint256 amount
  ) external override onlyRouter nonReentrant {
    if (
      id == bytes32(0) ||
      amount == 0 ||
      reservations[id].state != ReservationState.NONE
    ) revert InvalidReservation();
    if (recipient == address(0)) revert InvalidRecipient();
    if (amount > freeBalance()) revert InsufficientFreeBalance();
    reservations[id] = Reservation(
      recipient,
      amount,
      ReservationState.RESERVED
    );
    reserved += amount;
  }

  function release(bytes32 id) external override onlyRouter nonReentrant {
    Reservation storage reservation = reservations[id];
    if (reservation.state != ReservationState.RESERVED)
      revert InvalidReservation();
    reservation.state = ReservationState.RELEASED;
    reserved -= reservation.amount;
  }

  /// @dev This external subcall can roll back independently of the router's
  /// already-recorded COMMITTED_UNPAID entitlement.
  function pay(bytes32 id) external override onlyRouter nonReentrant {
    Reservation storage reservation = reservations[id];
    if (reservation.state != ReservationState.RESERVED)
      revert InvalidReservation();
    reservation.state = ReservationState.PAID;
    reserved -= reservation.amount;
    IERC20(token).safeTransfer(reservation.recipient, reservation.amount);
  }
}
