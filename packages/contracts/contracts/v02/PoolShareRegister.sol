// SPDX-License-Identifier: MIT
pragma solidity 0.8.29;

import {Math} from '@openzeppelin/contracts/utils/math/Math.sol';
import {
  IPoolCoordinator,
  IPoolRouter,
  DEPOSITS_PER_EPOCH,
  Barrier,
  Deposit,
  Allocation,
  ExitClaim,
  InvalidState,
  InvalidTerms,
  Unauthorized,
  LimitExceeded
} from './PoolProtocol.sol';

/// @notice Authoritative, non-transferable register for one two-chain cash basket.
contract PoolShareRegister {
  address public immutable coordinator;
  bytes32 public immutable poolId;
  uint256[2] public chainIds;
  uint256[2] public caps;
  uint256[2] public targets;
  uint256 public maxMakerShares;
  enum Phase {
    OPEN,
    CLOSING,
    PRICED
  }
  Phase public phase;
  bool public impaired;
  uint256 public epoch;
  uint256 public supply;
  uint256 public preFlowSupply;
  uint256 public preFlowNav;
  uint256 public exitNonce;
  mapping(address => uint256) public shares;
  mapping(address => uint256) public locked;
  struct Exit {
    address maker;
    uint256 units;
    uint256[2] minima;
    uint256[2] claims;
    uint256 pricedEpoch;
  }
  mapping(bytes32 => Exit) private exits;
  bytes32[] private pending;
  uint256 private candidates;
  Barrier[2] private barriers;
  Allocation[2] private allocations;
  bool[2] public acknowledgments;
  event ExitQueued(
    bytes32 indexed id,
    address indexed maker,
    uint256 shares,
    uint256[2] minimum
  );
  event ExitUnlocked(bytes32 indexed id);
  event ExitAllocated(
    bytes32 indexed id,
    uint256 epoch,
    uint256 shares,
    uint256[2] claims
  );
  event DepositAdmitted(
    bytes32 indexed id,
    uint256 epoch,
    address indexed maker,
    uint256 units
  );
  event EpochClosed(
    uint256 indexed epoch,
    uint256 nav,
    uint256 supply,
    uint256[2] cash,
    uint256[2] free,
    uint256[2] fees,
    uint256[2] gains
  );
  uint256[2] private previousCash;
  uint256[2] private previousPoolFees;
  event EpochChainClosed(
    uint256 indexed epoch,
    uint256 indexed chainId,
    uint256 openingCash,
    uint256 closingCash,
    uint256 availableCash,
    uint256 operatorPayable,
    uint256 priorExitClaims,
    uint256 poolFeesEarned
  );
  event EpochApplied(uint256 indexed epoch, uint256 postFlowSupply);
  constructor(address coord, bytes32 pool, uint256[2] memory chains) {
    if (
      coord == address(0) ||
      pool == 0 ||
      chains[0] == 0 ||
      chains[1] == 0 ||
      chains[0] == chains[1]
    ) revert InvalidTerms();
    coordinator = coord;
    poolId = pool;
    chainIds = chains;
  }
  modifier admin() {
    if (msg.sender != IPoolCoordinator(coordinator).operator())
      revert Unauthorized();
    _;
  }
  modifier onlyCoordinator() {
    if (msg.sender != coordinator) revert Unauthorized();
    _;
  }
  function gated() external view returns (bool) {
    return phase != Phase.OPEN || impaired;
  }
  function configureLimits(
    uint256[2] calldata chainCaps,
    uint256[2] calldata target,
    uint256 makerCap
  ) external admin {
    if (phase != Phase.OPEN || makerCap == 0) revert InvalidState();
    for (uint256 i; i < 2; ++i)
      if (chainCaps[i] == 0 || target[i] > chainCaps[i]) revert InvalidTerms();
    caps = chainCaps;
    targets = target;
    maxMakerShares = makerCap;
  }
  function setImpaired(bool value) external admin {
    impaired = value;
  }
  function exitRecord(bytes32 id) external view returns (Exit memory) {
    return exits[id];
  }
  function queueExit(
    uint256 units,
    uint256[2] calldata minima
  ) external returns (bytes32 id) {
    if (
      units == 0 ||
      units > shares[msg.sender] - locked[msg.sender] ||
      pending.length >= 16
    ) revert LimitExceeded();
    id = keccak256(abi.encode(address(this), poolId, ++exitNonce));
    locked[msg.sender] += units;
    Exit storage x = exits[id];
    x.maker = msg.sender;
    x.units = units;
    x.minima = minima;
    pending.push(id);
    emit ExitQueued(id, msg.sender, units, minima);
  }
  function unlock(bytes32 id) external {
    Exit storage x = exits[id];
    if (x.maker != msg.sender || x.units == 0 || x.pricedEpoch != 0)
      revert Unauthorized();
    if (phase != Phase.OPEN) revert InvalidState();
    for (uint256 i; i < pending.length; ++i)
      if (pending[i] == id) {
        pending[i] = pending[pending.length - 1];
        pending.pop();
        locked[msg.sender] -= x.units;
        x.units = 0;
        emit ExitUnlocked(id);
        return;
      }
    revert InvalidState();
  }
  function closeEpoch() external admin {
    if (phase != Phase.OPEN || maxMakerShares == 0) revert InvalidState();
    ++epoch;
    phase = Phase.CLOSING;
    candidates = pending.length;
    for (uint256 i; i < 2; ++i) {
      delete barriers[i];
      delete allocations[i];
      acknowledgments[i] = false;
    }
    if (IPoolCoordinator(coordinator).activeMatch(poolId) == 0) _retry();
  }
  function retryEpoch() external admin {
    _retry();
  }
  function _retry() private {
    if (
      phase == Phase.OPEN ||
      IPoolCoordinator(coordinator).activeMatch(poolId) != 0
    ) revert InvalidState();
    for (uint256 i; i < 2; ++i) {
      if (phase == Phase.CLOSING && barriers[i].epoch != epoch)
        _message(
          i,
          abi.encodeCall(IPoolRouter.seal, (address(0), poolId, epoch))
        );
      if (phase == Phase.PRICED && !acknowledgments[i])
        _message(
          i,
          abi.encodeCall(
            IPoolRouter.applyEpoch,
            (address(0), poolId, allocations[i])
          )
        );
    }
  }
  function barrier(
    uint256 chainId,
    Barrier calldata b
  ) external onlyCoordinator {
    uint256 i = _side(chainId);
    if (
      phase != Phase.CLOSING ||
      b.epoch != epoch ||
      barriers[i].epoch == epoch ||
      b.deficit
    ) return;
    if (b.deposits.length > DEPOSITS_PER_EPOCH || b.free > b.cash)
      revert InvalidTerms();
    // Explicit copy permits the legacy compiler to lower nested calldata arrays.
    Barrier storage v = barriers[i];
    v.epoch = epoch;
    v.cash = b.cash;
    v.free = b.free;
    v.fees = b.fees;
    v.priorClaims = b.priorClaims;
    v.poolFeesEarned = b.poolFeesEarned;
    for (uint256 d; d < b.deposits.length; ++d) v.deposits.push(b.deposits[d]);
  }
  function priceEpoch() external {
    if (
      phase != Phase.CLOSING ||
      impaired ||
      barriers[0].epoch != epoch ||
      barriers[1].epoch != epoch
    ) revert InvalidState();
    preFlowSupply = supply;
    preFlowNav = barriers[0].free + barriers[1].free;
    uint256[2] memory free = [barriers[0].free, barriers[1].free];
    emit EpochClosed(
      epoch,
      preFlowNav,
      supply,
      [barriers[0].cash, barriers[1].cash],
      free,
      [barriers[0].fees, barriers[1].fees],
      [barriers[0].poolFeesEarned, barriers[1].poolFeesEarned]
    );
    for (uint256 i; i < 2; ++i) {
      Barrier storage b = barriers[i];
      emit EpochChainClosed(
        epoch,
        chainIds[i],
        previousCash[i],
        b.cash,
        b.free,
        b.fees,
        b.priorClaims,
        b.poolFeesEarned - previousPoolFees[i]
      );
      previousCash[i] = b.cash;
      previousPoolFees[i] = b.poolFeesEarned;
      allocations[i].epoch = epoch;
    }
    _priceExits(free);
    // A closing full exit has its own distribution. The next bootstrap waits
    // for independently delivered local claims to finish on both chains.
    if (
      (preFlowSupply == 0 &&
        preFlowNav == 0 &&
        barriers[0].priorClaims + barriers[1].priorClaims == 0) ||
      (preFlowNav != 0 && supply != 0)
    ) _priceDeposits(free);
    phase = Phase.PRICED;
    _retry();
  }
  function _priceExits(uint256[2] memory free) private {
    uint256 burned;
    for (uint256 n; n < candidates; ++n) {
      bytes32 id = pending[n];
      Exit storage x = exits[id];
      uint256[2] memory basket;
      for (uint256 i; i < 2; ++i)
        basket[i] = Math.mulDiv(free[i], x.units, preFlowSupply);
      locked[x.maker] -= x.units;
      if (basket[0] < x.minima[0] || basket[1] < x.minima[1]) {
        x.units = 0;
        emit ExitUnlocked(id);
        continue;
      }
      x.claims = basket;
      x.pricedEpoch = epoch;
      shares[x.maker] -= x.units;
      burned += x.units;
    }
    supply -= burned;
    if (burned != 0 && burned == preFlowSupply)
      for (uint256 i; i < 2; ++i) _dust(i, free[i]);
    for (uint256 n; n < candidates; ++n) {
      bytes32 id = pending[n];
      Exit storage x = exits[id];
      if (x.pricedEpoch != epoch) continue;
      for (uint256 i; i < 2; ++i) {
        if (x.claims[i] != 0)
          allocations[i].claims.push(ExitClaim(id, x.maker, x.claims[i]));
        free[i] -= x.claims[i];
      }
      emit ExitAllocated(id, epoch, x.units, x.claims);
    }
    uint256 later = pending.length - candidates;
    for (uint256 i; i < later; ++i) pending[i] = pending[i + candidates];
    while (pending.length > later) pending.pop();
  }
  function _dust(uint256 side, uint256 available) private {
    uint256 remaining = available;
    bool[] memory won = new bool[](candidates);
    for (uint256 n; n < candidates; ++n)
      remaining -= exits[pending[n]].claims[side];
    while (remaining != 0) {
      uint256 best = type(uint256).max;
      uint256 highest;
      for (uint256 n; n < candidates; ++n) {
        Exit storage x = exits[pending[n]];
        if (won[n] || x.pricedEpoch != epoch) continue;
        uint256 frac = mulmod(available, x.units, preFlowSupply);
        if (
          best == type(uint256).max ||
          frac > highest ||
          (frac == highest && pending[n] < pending[best])
        ) {
          highest = frac;
          best = n;
        }
      }
      won[best] = true;
      ++exits[pending[best]].claims[side];
      --remaining;
    }
  }
  function _priceDeposits(uint256[2] memory free) private {
    bool[DEPOSITS_PER_EPOCH][2] memory considered;
    for (uint256 pass; pass < 2; ++pass) {
      while (true) {
        uint256 bestSide = 2;
        uint256 bestIndex;
        uint256 first = type(uint256).max;
        for (uint256 i; i < 2; ++i)
          for (uint256 k; k < barriers[i].deposits.length; ++k) {
            Deposit storage d = barriers[i].deposits[k];
            if (
              considered[i][k] ||
              (pass == 0 &&
                (free[i] >= targets[i] || d.amount > targets[i] - free[i]))
            ) continue;
            // Iteration order breaks same timestamp ties by route and local receipt order.
            if (bestSide == 2 || d.sequence < first) {
              bestSide = i;
              bestIndex = k;
              first = d.sequence;
            }
          }
        if (bestSide == 2) break;
        considered[bestSide][bestIndex] = true;
        Deposit storage item = barriers[bestSide].deposits[bestIndex];
        uint256 units =
          preFlowSupply == 0
            ? item.amount
            : Math.mulDiv(item.amount, preFlowSupply, preFlowNav);
        if (
          units == 0 ||
          units < item.minimum ||
          shares[item.maker] + units > maxMakerShares ||
          free[bestSide] + item.amount > caps[bestSide]
        ) continue;
        free[bestSide] += item.amount;
        shares[item.maker] += units;
        supply += units;
        allocations[bestSide].accepted.push(item.id);
        emit DepositAdmitted(item.id, epoch, item.maker, units);
      }
    }
  }
  function applied(
    uint256 chainId,
    uint256 appliedEpoch
  ) external onlyCoordinator {
    if (appliedEpoch != epoch || phase != Phase.PRICED) return;
    acknowledgments[_side(chainId)] = true;
    if (acknowledgments[0] && acknowledgments[1]) {
      phase = Phase.OPEN;
      emit EpochApplied(epoch, supply);
    }
  }
  function _side(uint256 chain) private view returns (uint256) {
    if (chain == chainIds[0]) return 0;
    if (chain == chainIds[1]) return 1;
    revert InvalidTerms();
  }
  function _message(uint256 i, bytes memory payload) private {
    IPoolCoordinator(coordinator).epochMessage(poolId, chainIds[i], payload);
  }
}
