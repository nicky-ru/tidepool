// SPDX-License-Identifier: MIT
pragma solidity 0.8.29;

import {IERC20} from '@openzeppelin/contracts/token/ERC20/IERC20.sol';
import {SafeERC20} from '@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol';
import {ReentrancyGuard} from '@openzeppelin/contracts/utils/ReentrancyGuard.sol';
import {
  Deposit,
  ExitClaim,
  Barrier,
  Allocation,
  DEPOSITS_PER_EPOCH,
  Unauthorized,
  InvalidState,
  InvalidTerms,
  InsufficientFree,
  LimitExceeded
} from './PoolProtocol.sol';

interface IVaultRegistry {
  function operator() external view returns (address);
  function token() external view returns (address);
  function deploymentId() external view returns (bytes32);
}

/// @notice One canonical-token custody account, dedicated to a single pool.
contract PoolVault is ReentrancyGuard {
  using SafeERC20 for IERC20;
  address public immutable router;
  bytes32 public immutable poolId;
  IERC20 public immutable token;
  uint256 public accountedCash;
  uint256 public pendingDeposits;
  uint256 public provisionalSource;
  uint256 public payoutReserved;
  uint256 public exitClaims;
  uint256 public operatorFeesPayable;
  uint256 public poolFeesEarned;
  uint256 public epoch;
  uint256 public appliedEpoch;
  uint256 public depositNonce;
  enum DepositState {
    NONE,
    QUEUED,
    SEALED,
    ADMITTED,
    RETURNED
  }
  mapping(bytes32 => DepositState) public depositState;
  mapping(bytes32 => Deposit) public deposits;
  struct QueueLink {
    bytes32 previous;
    bytes32 next;
  }
  mapping(bytes32 => QueueLink) private queue;
  bytes32 private firstDeposit;
  bytes32 private lastDeposit;
  mapping(bytes32 => ExitClaim) public claims;
  mapping(bytes32 => ExitClaim) public fees;
  Barrier private sealedBarrier;
  event DepositQueued(
    bytes32 indexed id,
    address indexed maker,
    uint256 amount,
    uint256 minimum,
    uint256 sequence
  );
  event DepositSealed(bytes32 indexed id, uint256 epoch);
  event DepositUnsealed(bytes32 indexed id, uint256 epoch);
  event DepositReturned(bytes32 indexed id, address recipient, uint256 amount);
  event FeeCollected(bytes32 indexed id, address recipient, uint256 amount);
  event ExitClaimPaid(bytes32 indexed id, address recipient, uint256 amount);
  constructor(address router_, bytes32 poolId_) {
    if (poolId_ == 0 || router_ == address(0)) revert InvalidTerms();
    router = router_;
    poolId = poolId_;
    token = IERC20(IVaultRegistry(router_).token());
  }
  modifier onlyRouter() {
    if (msg.sender != router) revert Unauthorized();
    _;
  }
  function cash() public view returns (uint256) {
    return token.balanceOf(address(this));
  }
  function unsolicitedCash() external view returns (uint256) {
    uint256 actual = cash();
    return actual > accountedCash ? actual - accountedCash : 0;
  }
  function freeBalance() public view returns (uint256) {
    if (cash() < accountedCash) return 0;
    return
      accountedCash -
      pendingDeposits -
      provisionalSource -
      payoutReserved -
      exitClaims -
      operatorFeesPayable;
  }
  function queueDeposit(
    uint256 amount,
    uint256 minimum
  ) external nonReentrant returns (bytes32 id) {
    if (amount == 0) revert LimitExceeded();
    uint256 seq = ++depositNonce;
    id = keccak256(
      abi.encode(
        IVaultRegistry(router).deploymentId(),
        poolId,
        block.chainid,
        address(this),
        seq
      )
    );
    uint256 before_ = cash();
    token.safeTransferFrom(msg.sender, address(this), amount);
    if (cash() != before_ + amount) revert InvalidTerms();
    accountedCash += amount;
    pendingDeposits += amount;
    // Each chain's local receipt order is strict. The register breaks same-time cross-chain ties.
    deposits[id] = Deposit(id, msg.sender, amount, minimum, block.timestamp);
    depositState[id] = DepositState.QUEUED;
    _append(id);
    emit DepositQueued(id, msg.sender, amount, minimum, seq);
  }
  function returnDeposit(bytes32 id) external nonReentrant {
    Deposit memory d = deposits[id];
    if (msg.sender != d.maker) revert Unauthorized();
    if (depositState[id] != DepositState.QUEUED) revert InvalidState();
    depositState[id] = DepositState.RETURNED;
    pendingDeposits -= d.amount;
    _remove(id);
    _pay(d.maker, d.amount);
    emit DepositReturned(id, d.maker, d.amount);
  }
  function reserve(uint256 amount, uint256 floor) external onlyRouter {
    if (epoch != appliedEpoch || freeBalance() < amount + floor)
      revert InsufficientFree();
    payoutReserved += amount;
  }
  function release(uint256 amount) external onlyRouter {
    payoutReserved -= amount;
  }
  function payPayout(
    address recipient,
    uint256 amount
  ) external onlyRouter nonReentrant {
    payoutReserved -= amount;
    _pay(recipient, amount);
  }
  function creditSource(uint256 amount) external onlyRouter {
    if (cash() < accountedCash + amount) revert InsufficientFree();
    accountedCash += amount;
    provisionalSource += amount;
  }
  function allocate(
    bytes32 id,
    address recipient,
    uint256 gross,
    uint256 fee,
    uint256 gain
  ) external onlyRouter {
    provisionalSource -= gross;
    operatorFeesPayable += fee;
    poolFeesEarned += gain;
    fees[id] = ExitClaim(id, recipient, fee);
  }
  function collectFee(bytes32 id) external nonReentrant {
    ExitClaim memory c = fees[id];
    if (c.id == 0) revert InvalidState();
    if (
      msg.sender != c.maker && msg.sender != IVaultRegistry(router).operator()
    ) revert Unauthorized();
    delete fees[id];
    operatorFeesPayable -= c.amount;
    _pay(c.maker, c.amount);
    emit FeeCollected(id, c.maker, c.amount);
  }
  function claimExit(bytes32 id) external nonReentrant {
    ExitClaim memory c = claims[id];
    if (c.id == 0) revert InvalidState();
    if (
      msg.sender != c.maker && msg.sender != IVaultRegistry(router).operator()
    ) revert Unauthorized();
    delete claims[id];
    exitClaims -= c.amount;
    _pay(c.maker, c.amount);
    emit ExitClaimPaid(id, c.maker, c.amount);
  }
  function seal(uint256 next) external onlyRouter returns (Barrier memory) {
    if (next == epoch && next != 0) return sealedBarrier;
    if (cash() < accountedCash) revert InsufficientFree();
    if (
      next != epoch + 1 ||
      epoch != appliedEpoch ||
      payoutReserved != 0 ||
      provisionalSource != 0
    ) revert InvalidState();
    epoch = next;
    delete sealedBarrier;
    Barrier storage b = sealedBarrier;
    b.epoch = next;
    b.cash = cash();
    b.free = freeBalance();
    b.priorClaims = exitClaims;
    b.fees = operatorFeesPayable;
    b.poolFeesEarned = poolFeesEarned;
    b.deficit = b.cash < accountedCash;
    for (uint256 i; i < DEPOSITS_PER_EPOCH && firstDeposit != 0; ++i) {
      bytes32 id = firstDeposit;
      _remove(id);
      depositState[id] = DepositState.SEALED;
      b.deposits.push(deposits[id]);
      emit DepositSealed(id, next);
    }
    return b;
  }
  function applyAllocation(Allocation calldata a) external onlyRouter {
    if (a.epoch != epoch || epoch == 0) revert InvalidState();
    if (appliedEpoch == epoch) return;
    for (uint256 i; i < a.claims.length; ++i) {
      ExitClaim calldata c = a.claims[i];
      if (c.amount > freeBalance() || c.id == 0 || claims[c.id].id != 0)
        revert InvalidState();
      claims[c.id] = c;
      exitClaims += c.amount;
    }
    for (uint256 i; i < a.accepted.length; ++i) {
      bytes32 id = a.accepted[i];
      if (depositState[id] != DepositState.SEALED) revert InvalidState();
      depositState[id] = DepositState.ADMITTED;
      pendingDeposits -= deposits[id].amount;
    }
    for (uint256 i; i < sealedBarrier.deposits.length; ++i) {
      bytes32 id = sealedBarrier.deposits[i].id;
      if (depositState[id] == DepositState.SEALED) {
        depositState[id] = DepositState.QUEUED;
        _append(id);
        emit DepositUnsealed(id, epoch);
      }
    }
    appliedEpoch = epoch;
  }
  function _append(bytes32 id) private {
    if (lastDeposit == 0) firstDeposit = id;
    else queue[lastDeposit].next = id;
    queue[id].previous = lastDeposit;
    lastDeposit = id;
  }
  function _remove(bytes32 id) private {
    QueueLink memory link = queue[id];
    if (link.previous == 0) firstDeposit = link.next;
    else queue[link.previous].next = link.next;
    if (link.next == 0) lastDeposit = link.previous;
    else queue[link.next].previous = link.previous;
    delete queue[id];
  }
  function _pay(address who, uint256 amount) private {
    accountedCash -= amount;
    if (amount != 0) token.safeTransfer(who, amount);
  }
}
