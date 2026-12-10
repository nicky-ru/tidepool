// SPDX-License-Identifier: MIT
pragma solidity 0.8.29;

import {IOmniFunding} from '../Router.sol';
import {AbstractReactive} from '../../vendor/reactive-lib-omni/src/base/AbstractReactive.sol';
import {ISystemContract} from '../../vendor/reactive-lib-omni/src/interfaces/ISystemContract.sol';
import {PooledCoordinator} from './PooledCoordinator.sol';
import {TreasuryMandates} from './TreasuryMandates.sol';
import {
  PoolProtocol,
  MatchTerms,
  IntentLimits,
  IShareRegister,
  ISweepAutomator,
  InvalidState,
  InvalidTerms,
  Unauthorized
} from './PoolProtocol.sol';

contract SweepAutomator is AbstractReactive, ISweepAutomator {
  uint256 private constant TRANSFER = uint256(
    keccak256('Transfer(address,address,uint256)')
  );
  uint256 private constant MERCHANT_VAULT_CREATED = uint256(
    keccak256('MerchantVaultCreated(bytes32,address,address)')
  );
  uint256 private constant RECONCILE_COOLDOWN = 3 seconds;
  uint256 private constant INFLIGHT_RECONCILE_TIMEOUT = 30 seconds;

  uint64 private constant CONTINUATION_GAS = 1_700_000;

  enum Direction {
    SCARCE,
    NEUTRAL,
    EXCESS
  }

  struct PricingConfig {
    uint256 entryLow;
    uint256 exitLow;
    uint256 target;
    uint256 exitHigh;
    uint256 entryHigh;
    uint256 minimumTotalBps;
    uint256 maximumTotalBps;
    uint256 automationBps;
    uint256 basePoolBps;
    uint256 scarcityBps;
    uint256 freshnessSeconds;
    uint256 quoteSeconds;
    uint256 prepareSeconds;
  }

  struct VaultTracker {
    bytes32 merchantId;
    address owner;
    bool subscribed;
    uint256 pendingIncoming;
    uint256 lastReconcileAt;
  }

  struct QueuedVault {
    uint256 chainId;
    address vault;
  }

  struct SweepQuote {
    bool ok;
    uint256 operatorFee;
    uint256 poolFee;
    uint256 netCredit;
    uint256 totalBps;
  }

  PooledCoordinator public immutable coordinator;
  TreasuryMandates public immutable mandates;
  IShareRegister public immutable shareRegister;
  bytes32 public immutable deploymentId;
  bytes32 public immutable poolId;
  address public immutable operator;
  uint256[2] public chainIds;

  PricingConfig public pricing;
  mapping(uint256 => uint256) public destinationFloors;
  mapping(uint256 => Direction) public poolDirection;
  mapping(uint256 => uint256) public poolObservedAt;
  mapping(bytes32 => address) public discoveredOwner;
  mapping(bytes32 => mapping(uint256 => address)) public discoveredVault;
  mapping(uint256 => mapping(address => VaultTracker)) public trackers;

  uint256 public autoIntentNonce;
  uint256 public queueHead;
  uint256 public queueTail;
  mapping(uint256 => QueuedVault) private queue;
  mapping(bytes32 => bool) private inQueue;
  mapping(uint256 => uint256) private poolReconcileRequestedAt;
  mapping(uint256 => mapping(address => uint256))
    private vaultReconcileRequestedAt;
  mapping(uint256 => mapping(address => uint256)) private latestIncomingBlock;

  uint256 private continuationNonce;
  uint256 private continuationRequestedAt;

  event RouteSubscribed(uint256 indexed chainId, address router);
  event RouteUnsubscribed(uint256 indexed chainId, address router);
  event MerchantTracked(
    bytes32 indexed merchantId,
    uint256 indexed chainId,
    address vault
  );
  event MerchantUnsubscribed(
    bytes32 indexed merchantId,
    uint256 indexed chainId,
    address vault
  );
  event PricingConfigured(
    uint256 entryLow,
    uint256 exitLow,
    uint256 target,
    uint256 exitHigh,
    uint256 entryHigh,
    uint256 minimumTotalBps,
    uint256 maximumTotalBps,
    uint256 automationBps,
    uint256 basePoolBps,
    uint256 scarcityBps
  );
  event AutoSweepOpened(
    bytes32 indexed matchId,
    bytes32 indexed merchantId,
    uint256 indexed sourceChainId,
    address sourceVault,
    uint256 grossDebit,
    uint256 netCredit,
    uint256 totalBps
  );

  modifier admin() {
    if (msg.sender != operator) revert Unauthorized();
    _;
  }

  modifier onlyCoordinator() {
    if (msg.sender != address(coordinator)) revert Unauthorized();
    _;
  }

  constructor(address coordinator_, bytes32 poolId_) {
    if (coordinator_ == address(0) || poolId_ == 0) revert InvalidTerms();
    PooledCoordinator coord = PooledCoordinator(payable(coordinator_));
    address reg = coord.registers(poolId_);
    if (reg == address(0)) revert InvalidTerms();
    coordinator = coord;
    mandates = coord.mandates();
    shareRegister = IShareRegister(reg);
    deploymentId = coord.deploymentId();
    poolId = poolId_;
    operator = coord.operator();
    chainIds[0] = shareRegister.chainIds(0);
    chainIds[1] = shareRegister.chainIds(1);
    poolDirection[chainIds[0]] = Direction.NEUTRAL;
    poolDirection[chainIds[1]] = Direction.NEUTRAL;
    pricing = PricingConfig({
      entryLow: 75_000_000,
      exitLow: 90_000_000,
      target: 100_000_000,
      exitHigh: 110_000_000,
      entryHigh: 125_000_000,
      minimumTotalBps: 12,
      maximumTotalBps: 65,
      automationBps: 10,
      basePoolBps: 20,
      scarcityBps: 15,
      freshnessSeconds: 120,
      quoteSeconds: 45,
      prepareSeconds: 60
    });
  }

  function fundingStatus()
    external
    view
    returns (uint256 nativeBalance, uint256 reserve, uint256 debt)
  {
    return (
      address(this).balance,
      IOmniFunding(address(_SERVICE_PROVIDER)).reserves(address(this)),
      _SERVICE_PROVIDER.debt(address(this))
    );
  }

  function fundReserve() external payable {
    IOmniFunding(address(_SERVICE_PROVIDER)).depositTo{value: msg.value}(
      address(this)
    );
  }

  function coverDebt() external admin {
    _coverDebt();
  }

  function configurePricing(PricingConfig calldata next) external admin {
    if (
      next.entryLow > next.exitLow ||
      next.exitLow > next.target ||
      next.target > next.exitHigh ||
      next.exitHigh > next.entryHigh ||
      next.minimumTotalBps > next.maximumTotalBps ||
      next.automationBps > next.minimumTotalBps ||
      next.maximumTotalBps >= 10_000 ||
      next.quoteSeconds == 0 ||
      next.quoteSeconds > next.prepareSeconds
    ) revert InvalidTerms();
    pricing = next;
    emit PricingConfigured(
      next.entryLow,
      next.exitLow,
      next.target,
      next.exitHigh,
      next.entryHigh,
      next.minimumTotalBps,
      next.maximumTotalBps,
      next.automationBps,
      next.basePoolBps,
      next.scarcityBps
    );
  }

  function setDestinationFloor(uint256 chainId, uint256 floor) external admin {
    if (!_isPoolChain(chainId)) revert InvalidTerms();
    destinationFloors[chainId] = floor;
  }

  function registerRouteSubscription(uint256 chainId) external admin {
    if (!_isPoolChain(chainId)) revert InvalidTerms();
    (address router, ) = coordinator.routes(chainId);
    if (router == address(0)) revert InvalidTerms();
    SYSTEM.subscribe(
      chainId,
      router,
      MERCHANT_VAULT_CREATED,
      REACTIVE_IGNORE,
      REACTIVE_IGNORE,
      REACTIVE_IGNORE
    );
    emit RouteSubscribed(chainId, router);
  }

  function unregisterRouteSubscription(uint256 chainId) external admin {
    if (!_isPoolChain(chainId)) revert InvalidTerms();
    (address router, ) = coordinator.routes(chainId);
    if (router == address(0)) revert InvalidTerms();
    SYSTEM.unsubscribe(
      chainId,
      router,
      MERCHANT_VAULT_CREATED,
      REACTIVE_IGNORE,
      REACTIVE_IGNORE,
      REACTIVE_IGNORE
    );
    emit RouteUnsubscribed(chainId, router);
  }

  function registerSeededMerchant(
    bytes32 merchantId,
    address owner,
    uint256 sourceChainId,
    address vault
  ) external admin {
    if (
      merchantId == 0 ||
      owner == address(0) ||
      vault == address(0) ||
      !_isPoolChain(sourceChainId)
    ) revert InvalidTerms();
    if (coordinator.merchantVaults(merchantId, sourceChainId) != vault)
      revert InvalidTerms();
    discoveredOwner[merchantId] = owner;
    discoveredVault[merchantId][sourceChainId] = vault;
    _subscribeVault(merchantId, owner, sourceChainId, vault);
  }

  function unsubscribeMerchant(uint256 sourceChainId) external {
    bytes32 merchantId = PoolProtocol.merchantId(deploymentId, msg.sender);
    address vault = coordinator.merchantVaults(merchantId, sourceChainId);
    if (vault == address(0)) vault = discoveredVault[merchantId][sourceChainId];
    VaultTracker storage tr = trackers[sourceChainId][vault];
    if (vault == address(0) || tr.owner != msg.sender) revert Unauthorized();
    _unsubscribeVault(sourceChainId, vault, tr);
  }

  function unsubscribeVault(
    uint256 sourceChainId,
    address vault
  ) external admin {
    VaultTracker storage tr = trackers[sourceChainId][vault];
    if (vault == address(0) || tr.merchantId == 0) revert InvalidTerms();
    _unsubscribeVault(sourceChainId, vault, tr);
  }

  function resubscribeMerchant(uint256 sourceChainId) external {
    bytes32 merchantId = PoolProtocol.merchantId(deploymentId, msg.sender);
    address vault = coordinator.merchantVaults(merchantId, sourceChainId);
    if (vault == address(0)) vault = discoveredVault[merchantId][sourceChainId];
    if (vault == address(0)) revert Unauthorized();
    VaultTracker storage tr = trackers[sourceChainId][vault];
    if (tr.owner != address(0) && tr.owner != msg.sender) revert Unauthorized();
    _subscribeVault(merchantId, msg.sender, sourceChainId, vault);
  }

  function syncMerchant(bytes32 merchantId) external {
    _syncMerchant(merchantId, true);
  }

  function drainQueue() external {
    continuationRequestedAt = 0;
    _runQueue();
  }

  function continueSweep(address requester, uint256 nonce) external onlySystem {
    if (requester != address(this)) revert Unauthorized();
    if (nonce != continuationNonce || continuationRequestedAt == 0) return;
    continuationRequestedAt = 0;
    _runQueue();
  }

  function _runQueue() private {
    uint256 priorHead = queueHead;
    _drainQueue();
    if (queueHead > priorHead) _scheduleContinuation();
  }

  function subscribeVaultInternal(
    bytes32 merchantId,
    address owner,
    uint256 chainId,
    address vault
  ) external {
    if (msg.sender != address(this)) revert Unauthorized();
    _subscribeVault(merchantId, owner, chainId, vault);
  }

  function directionFor(
    uint256 free,
    Direction prev
  ) public view returns (Direction) {
    if (
      free <= pricing.entryLow ||
      (prev == Direction.SCARCE && free < pricing.exitLow)
    ) return Direction.SCARCE;
    if (
      free >= pricing.entryHigh ||
      (prev == Direction.EXCESS && free > pricing.exitHigh)
    ) return Direction.EXCESS;
    return Direction.NEUTRAL;
  }

  function feeAmounts(
    uint256 gross,
    Direction source,
    Direction destination
  )
    public
    view
    returns (
      uint256 operatorFee,
      uint256 poolFee,
      uint256 netCredit,
      uint256 totalBps
    )
  {
    int256 pSrc =
      source == Direction.SCARCE
        ? int256(1)
        : source == Direction.EXCESS
          ? int256(-1)
          : int256(0);
    int256 pDst =
      destination == Direction.SCARCE
        ? int256(1)
        : destination == Direction.EXCESS
          ? int256(-1)
          : int256(0);
    int256 raw =
      int256(pricing.automationBps + pricing.basePoolBps) +
        (pDst - pSrc) * int256(pricing.scarcityBps);
    uint256 bps =
      raw < int256(pricing.minimumTotalBps)
        ? pricing.minimumTotalBps
        : raw > int256(pricing.maximumTotalBps)
          ? pricing.maximumTotalBps
          : uint256(raw);
    uint256 total = (gross * bps + 9_999) / 10_000;
    operatorFee = (gross * pricing.automationBps + 9_999) / 10_000;
    poolFee = total - operatorFee;
    netCredit = gross - total;
    totalBps = bps;
  }

  function react(LogRecord calldata log_) external override onlySystem {
    if (!_isPoolChain(log_.chainId)) return;
    (address router, address token) = coordinator.routes(log_.chainId);
    if (router == address(0)) return;

    if (
      log_.topic0 == MERCHANT_VAULT_CREATED && log_.contractAddress == router
    ) {
      if (log_.topic2 > type(uint160).max || log_.data.length != 32) return;
      bytes32 merchantId = bytes32(log_.topic1);
      address owner = address(uint160(log_.topic2));
      address vault = abi.decode(log_.data, (address));
      if (
        vault == address(0) ||
        merchantId != PoolProtocol.merchantId(deploymentId, owner)
      ) return;
      discoveredOwner[merchantId] = owner;
      discoveredVault[merchantId][log_.chainId] = vault;
      if (_tryEnrollAndSubscribe(merchantId, owner, log_.chainId, vault)) {
        vaultReconcileRequestedAt[log_.chainId][vault] = block.timestamp;
        trackers[log_.chainId][vault].lastReconcileAt = block.timestamp;
      }
      return;
    }

    if (log_.topic0 == TRANSFER && log_.contractAddress == token) {
      if (log_.topic2 > type(uint160).max || log_.data.length != 32) return;
      address to = address(uint160(log_.topic2));
      VaultTracker storage tr = trackers[log_.chainId][to];
      if (!tr.subscribed || tr.merchantId == 0) return;
      uint256 value = abi.decode(log_.data, (uint256));
      if (value == 0) return;
      tr.pendingIncoming += value;
      if (log_.blockNumber > latestIncomingBlock[log_.chainId][to]) {
        latestIncomingBlock[log_.chainId][to] = log_.blockNumber;
      }
      _handleIncoming(log_.chainId, to, tr);
    }
  }

  function onPolicyUpdated(
    bytes32 merchantId
  ) external override onlyCoordinator {
    _syncMerchant(merchantId, false);
  }

  function _syncMerchant(bytes32 merchantId, bool allowReconcile) private {
    (, address registeredOwner) = coordinator.merchants(merchantId);
    address owner =
      registeredOwner != address(0)
        ? registeredOwner
        : discoveredOwner[merchantId];
    for (uint256 i; i < 2; ++i) {
      uint256 chainId = chainIds[i];
      address vault = coordinator.merchantVaults(merchantId, chainId);
      if (vault == address(0)) vault = discoveredVault[merchantId][chainId];
      if (vault == address(0) || owner == address(0)) continue;
      bool enrolledNow = _tryEnrollAndSubscribe(
        merchantId,
        owner,
        chainId,
        vault
      );
      VaultTracker storage tr = trackers[chainId][vault];
      if (enrolledNow) {
        vaultReconcileRequestedAt[chainId][vault] = block.timestamp;
        tr.lastReconcileAt = block.timestamp;
        continue;
      }
      if (!tr.subscribed) continue;
      (bool validRule, , ) = _validRule(tr.merchantId, chainId, vault);
      if (!validRule) continue;
      (bool srcReady, uint256 srcCash, uint256 srcFree, , , ) = coordinator
        .observation(chainId, vault);
      if (_shouldQueueSweep(chainId, vault, tr, srcReady, srcCash, srcFree)) {
        _enqueue(chainId, vault);
        continue;
      }
      if (allowReconcile) _maybeReconcileOrQueue(chainId, vault, tr);
    }
    _scheduleContinuation();
  }

  function onCoordinatorUpdate(
    uint256 chainId,
    address vault
  ) external override onlyCoordinator {
    if (!_isPoolChain(chainId) || vault == address(0)) return;
    if (vault == coordinator.poolVaults(poolId, chainId)) {
      (bool ready, , uint256 free, , , ) = coordinator.observation(
        chainId,
        vault
      );
      if (ready) {
        poolReconcileRequestedAt[chainId] = 0;
        poolDirection[chainId] = directionFor(free, poolDirection[chainId]);
        poolObservedAt[chainId] = block.timestamp;
      }
      _scheduleContinuation();
      return;
    }
    VaultTracker storage tr = trackers[chainId][vault];
    if (tr.merchantId != 0) {
      (
        bool srcReady,
        uint256 srcCash,
        uint256 srcFree,
        ,
        uint256 snapBlock,

      ) = coordinator.observation(chainId, vault);
      if (srcReady) {
        vaultReconcileRequestedAt[chainId][vault] = 0;
        if (snapBlock >= latestIncomingBlock[chainId][vault]) {
          tr.pendingIncoming = 0;
        }
      }
      if (_shouldQueueSweep(chainId, vault, tr, srcReady, srcCash, srcFree)) {
        _enqueue(chainId, vault);
      }
    }
    _scheduleContinuation();
  }

  function _tryEnrollAndSubscribe(
    bytes32 merchantId,
    address owner,
    uint256 chainId,
    address vault
  ) private returns (bool enrolledNow) {
    address bound = coordinator.merchantVaults(merchantId, chainId);
    if (bound == address(0)) {
      if (!mandates.authorizesEnrollment(merchantId, chainId, vault)) {
        return false;
      }
      try coordinator.enrollMerchant(owner, chainId, vault) {
        try
          this.subscribeVaultInternal(merchantId, owner, chainId, vault)
        {} catch {}
        return true;
      } catch {
        return false;
      }
    }
    if (bound == vault && !trackers[chainId][vault].subscribed) {
      if (mandates.authorizesEnrollment(merchantId, chainId, vault)) {
        try
          this.subscribeVaultInternal(merchantId, owner, chainId, vault)
        {} catch {}
      }
    }
    return false;
  }

  function _subscribeVault(
    bytes32 merchantId,
    address owner,
    uint256 chainId,
    address vault
  ) private {
    VaultTracker storage tr = trackers[chainId][vault];
    tr.merchantId = merchantId;
    tr.owner = owner;
    if (!tr.subscribed) {
      (, address token) = coordinator.routes(chainId);
      if (token == address(0)) revert InvalidTerms();
      SYSTEM.subscribe(
        chainId,
        token,
        TRANSFER,
        REACTIVE_IGNORE,
        uint256(uint160(vault)),
        REACTIVE_IGNORE
      );
      tr.subscribed = true;
      emit MerchantTracked(merchantId, chainId, vault);
    }
  }

  function _unsubscribeVault(
    uint256 chainId,
    address vault,
    VaultTracker storage tr
  ) private {
    if (!tr.subscribed) revert InvalidState();
    (, address token) = coordinator.routes(chainId);
    if (token != address(0)) {
      SYSTEM.unsubscribe(
        chainId,
        token,
        TRANSFER,
        REACTIVE_IGNORE,
        uint256(uint160(vault)),
        REACTIVE_IGNORE
      );
    }
    tr.subscribed = false;
    tr.pendingIncoming = 0;
    emit MerchantUnsubscribed(tr.merchantId, chainId, vault);
  }

  function _handleIncoming(
    uint256 chainId,
    address vault,
    VaultTracker storage tr
  ) private {
    (bool validRule, , TreasuryMandates.SourceRule memory rule) = _validRule(
      tr.merchantId,
      chainId,
      vault
    );
    if (!validRule) return;

    (, uint256 observedCash, , , , ) = coordinator.observation(chainId, vault);
    if (observedCash + tr.pendingIncoming < rule.accumulationThreshold) return;
    _maybeReconcileOrQueue(chainId, vault, tr);
  }

  function _maybeReconcileOrQueue(
    uint256 chainId,
    address vault,
    VaultTracker storage tr
  ) private {
    if (
      coordinator.activeMatch(poolId) != 0 ||
      coordinator.sourceLock(chainId, vault) != 0 ||
      shareRegister.gated() ||
      coordinator.paused(poolId)
    ) {
      _enqueue(chainId, vault);
      return;
    }
    _reconcileVault(chainId, vault, tr);
    _reconcileStalePools();
  }

  function _reconcileVault(
    uint256 chainId,
    address vault,
    VaultTracker storage tr
  ) private returns (bool) {
    (bool ready, , , , , ) = coordinator.observation(chainId, vault);
    if (!ready) {
      uint256 requestedAt = vaultReconcileRequestedAt[chainId][vault];
      if (
        requestedAt != 0 &&
        block.timestamp < requestedAt + INFLIGHT_RECONCILE_TIMEOUT
      ) return false;
    } else if (
      tr.pendingIncoming == 0 &&
      tr.lastReconcileAt != 0 &&
      block.timestamp < tr.lastReconcileAt + RECONCILE_COOLDOWN
    ) {
      return false;
    }
    vaultReconcileRequestedAt[chainId][vault] = block.timestamp;
    try coordinator.reconcile(chainId, vault) {
      tr.lastReconcileAt = block.timestamp;
      return true;
    } catch {
      vaultReconcileRequestedAt[chainId][vault] = 0;
      return false;
    }
  }

  function _reconcileStalePools() private {
    for (uint256 i; i < 2; ++i) {
      uint256 cid = chainIds[i];
      address pv = coordinator.poolVaults(poolId, cid);
      if (pv == address(0)) continue;
      (bool ready, , , , , ) = coordinator.observation(cid, pv);
      if (_isPoolFresh(cid, ready)) continue;
      uint256 requestedAt = poolReconcileRequestedAt[cid];
      if (
        requestedAt != 0 &&
        block.timestamp < requestedAt + INFLIGHT_RECONCILE_TIMEOUT
      ) continue;
      poolReconcileRequestedAt[cid] = block.timestamp;
      try coordinator.reconcile(cid, pv) {} catch {
        poolReconcileRequestedAt[cid] = 0;
      }
    }
  }

  function _tryOpenSweep(
    uint256 sourceChainId,
    address sourceVault
  ) private returns (bool) {
    if (
      coordinator.activeMatch(poolId) != 0 ||
      coordinator.sourceLock(sourceChainId, sourceVault) != 0 ||
      shareRegister.gated() ||
      coordinator.paused(poolId)
    ) return false;

    VaultTracker storage tr = trackers[sourceChainId][sourceVault];
    if (!tr.subscribed || tr.merchantId == 0) return false;

    (
      bool validRule,
      uint256 currentRev,
      TreasuryMandates.SourceRule memory rule
    ) = _validRule(tr.merchantId, sourceChainId, sourceVault);
    if (!validRule) return false;

    (bool srcReady, uint256 srcCash, uint256 srcFree, , , ) = coordinator
      .observation(sourceChainId, sourceVault);
    if (
      !srcReady ||
      srcCash < rule.accumulationThreshold ||
      srcFree < rule.grossLot + rule.operatingFloor
    ) return false;

    SweepQuote memory q = _priceSweep(sourceChainId, rule);
    if (!q.ok) return false;

    return
      _openMatch(
        tr.merchantId,
        currentRev,
        sourceChainId,
        sourceVault,
        rule,
        q
      );
  }

  function _priceSweep(
    uint256 sourceChainId,
    TreasuryMandates.SourceRule memory rule
  ) private returns (SweepQuote memory q) {
    address srcPool = coordinator.poolVaults(poolId, sourceChainId);
    address dstPool = coordinator.poolVaults(poolId, rule.destinationChainId);
    if (srcPool == address(0) || dstPool == address(0)) return q;

    (bool spReady, , uint256 spFree, , , ) = coordinator.observation(
      sourceChainId,
      srcPool
    );
    (bool dpReady, , uint256 dpFree, , , ) = coordinator.observation(
      rule.destinationChainId,
      dstPool
    );
    if (
      !_isPoolFresh(sourceChainId, spReady) ||
      !_isPoolFresh(rule.destinationChainId, dpReady)
    ) return q;
    if (poolObservedAt[sourceChainId] == 0) {
      poolObservedAt[sourceChainId] = block.timestamp;
    }
    if (poolObservedAt[rule.destinationChainId] == 0) {
      poolObservedAt[rule.destinationChainId] = block.timestamp;
    }

    Direction srcDir = directionFor(spFree, poolDirection[sourceChainId]);
    Direction dstDir = directionFor(
      dpFree,
      poolDirection[rule.destinationChainId]
    );
    poolDirection[sourceChainId] = srcDir;
    poolDirection[rule.destinationChainId] = dstDir;

    (q.operatorFee, q.poolFee, q.netCredit, q.totalBps) = feeAmounts(
      rule.grossLot,
      srcDir,
      dstDir
    );

    uint256 totalFee = q.operatorFee + q.poolFee;
    if (
      q.netCredit == 0 ||
      q.netCredit < rule.minimumNet ||
      totalFee > rule.maximumFee ||
      totalFee * 10_000 > rule.grossLot * pricing.maximumTotalBps ||
      dpFree < q.netCredit + destinationFloors[rule.destinationChainId]
    ) return q;

    q.ok = true;
  }

  function _openMatch(
    bytes32 merchantId,
    uint256 currentRev,
    uint256 sourceChainId,
    address sourceVault,
    TreasuryMandates.SourceRule memory rule,
    SweepQuote memory q
  ) private returns (bool) {
    uint256 quoteExpiresAt = block.timestamp + pricing.quoteSeconds;
    uint256 prepareDeadline = block.timestamp + pricing.prepareSeconds;
    if (prepareDeadline > rule.expiresAt) prepareDeadline = rule.expiresAt;
    if (quoteExpiresAt > prepareDeadline) quoteExpiresAt = prepareDeadline;
    if (quoteExpiresAt <= block.timestamp) return false;

    MatchTerms memory t;
    t.deploymentId = deploymentId;
    t.coordinatorChainId = block.chainid;
    t.coordinator = address(coordinator);
    t.poolId = poolId;
    t.merchantId = merchantId;
    (t.participantId, ) = coordinator.merchants(merchantId);
    t.authorizationKind = 1;
    t.intentNonce = uint256(
      keccak256(
        abi.encode('Reactive402.AutoNonce.v3', address(this), ++autoIntentNonce)
      )
    );
    t.policyRevision = currentRev;
    t.sourceChainId = sourceChainId;
    (t.sourceRouter, t.sourceToken) = coordinator.routes(sourceChainId);
    t.sourceVault = sourceVault;
    t.sourcePoolVault = coordinator.poolVaults(poolId, sourceChainId);
    t.sourceOperatingFloor = rule.operatingFloor;
    t.destinationChainId = rule.destinationChainId;
    (t.destinationRouter, t.destinationToken) = coordinator.routes(
      rule.destinationChainId
    );
    t.destinationPoolVault = coordinator.poolVaults(
      poolId,
      rule.destinationChainId
    );
    t.destinationRecipient = rule.destinationRecipient;
    t.operatorRecipient = rule.operatorRecipient;
    t.grossDebit = rule.grossLot;
    t.netCredit = q.netCredit;
    t.operatorFee = q.operatorFee;
    t.poolFee = q.poolFee;
    t.quoteExpiresAt = quoteExpiresAt;
    t.prepareDeadline = prepareDeadline;
    t.authorizationDigest = PoolProtocol.standingDigest(t);

    IntentLimits memory limits;
    bytes32 matchId = coordinator.openIntent(t, limits, '');
    emit AutoSweepOpened(
      matchId,
      merchantId,
      sourceChainId,
      sourceVault,
      rule.grossLot,
      q.netCredit,
      q.totalBps
    );
    return true;
  }

  function _enqueue(uint256 chainId, address vault) private {
    bytes32 key = keccak256(abi.encode(chainId, vault));
    if (inQueue[key]) return;
    inQueue[key] = true;
    queue[queueTail++] = QueuedVault(chainId, vault);
  }

  function _scheduleContinuation() private {
    if (
      queueHead == queueTail ||
      coordinator.activeMatch(poolId) != 0 ||
      shareRegister.gated() ||
      coordinator.paused(poolId)
    ) return;
    if (!_poolsReady()) {
      _reconcileStalePools();
      return;
    }
    if (
      continuationRequestedAt != 0 &&
      block.timestamp < continuationRequestedAt + INFLIGHT_RECONCILE_TIMEOUT
    ) return;

    // Match storage and prepare requests do not fit in a reactive transaction.
    uint256 nonce = ++continuationNonce;
    continuationRequestedAt = block.timestamp;
    try
      SYSTEM.requestCallbackV_1_0(
        ISystemContract.CallbackConfiguration_V_1_0(
          block.chainid,
          address(this),
          CONTINUATION_GAS,
          abi.encodeCall(this.continueSweep, (address(0), nonce))
        )
      )
    {} catch {
      continuationRequestedAt = 0;
    }
  }

  function _drainQueue() private {
    if (
      coordinator.activeMatch(poolId) != 0 ||
      shareRegister.gated() ||
      coordinator.paused(poolId)
    ) return;
    if (!_poolsReady()) {
      if (queueHead < queueTail) _reconcileStalePools();
      return;
    }
    uint256 attempts;
    uint256 initialTail = queueTail;
    while (queueHead < initialTail && attempts < 8) {
      QueuedVault memory item = queue[queueHead];
      delete queue[queueHead++];
      bytes32 key = keccak256(abi.encode(item.chainId, item.vault));
      inQueue[key] = false;
      ++attempts;
      if (coordinator.sourceLock(item.chainId, item.vault) != 0) {
        _enqueue(item.chainId, item.vault);
        continue;
      }
      if (_tryOpenSweep(item.chainId, item.vault)) return;
      VaultTracker storage tr = trackers[item.chainId][item.vault];
      if (tr.subscribed && tr.merchantId != 0) {
        (bool ready, uint256 cash, , , , ) = coordinator.observation(
          item.chainId,
          item.vault
        );
        (
          bool validRule,
          ,
          TreasuryMandates.SourceRule memory rule
        ) = _validRule(tr.merchantId, item.chainId, item.vault);
        if (
          validRule &&
          ((!ready && tr.pendingIncoming == 0 && cash == 0) ||
            ((!ready || tr.pendingIncoming > 0) &&
              cash + tr.pendingIncoming >= rule.accumulationThreshold))
        ) {
          _reconcileStalePools();
          if (_reconcileVault(item.chainId, item.vault, tr)) return;
        }
      }
    }
  }

  function _shouldQueueSweep(
    uint256 chainId,
    address vault,
    VaultTracker storage tr,
    bool srcReady,
    uint256 srcCash,
    uint256 srcFree
  ) private view returns (bool) {
    if (!tr.subscribed || tr.merchantId == 0) return false;
    (bool validRule, , TreasuryMandates.SourceRule memory rule) = _validRule(
      tr.merchantId,
      chainId,
      vault
    );
    if (!validRule) return false;
    return
      !srcReady ||
      (srcCash >= rule.accumulationThreshold &&
        srcFree >= rule.grossLot + rule.operatingFloor) ||
      (tr.pendingIncoming > 0 &&
        srcCash + tr.pendingIncoming >= rule.accumulationThreshold);
  }

  function _validRule(
    bytes32 merchantId,
    uint256 chainId,
    address vault
  )
    private
    view
    returns (
      bool ok,
      uint256 currentRev,
      TreasuryMandates.SourceRule memory rule
    )
  {
    if (merchantId == 0) return (false, 0, rule);
    uint256 cfgRev;
    (cfgRev, rule) = mandates.sourceRule(merchantId, chainId);
    currentRev = mandates.revision(merchantId);
    if (
      currentRev == 0 ||
      cfgRev != currentRev ||
      rule.poolId != poolId ||
      rule.sourceVault != vault ||
      rule.expiresAt <= block.timestamp
    ) return (false, 0, rule);
    ok = true;
  }

  function _poolsReady() private view returns (bool) {
    for (uint256 i; i < 2; ++i) {
      uint256 cid = chainIds[i];
      address pv = coordinator.poolVaults(poolId, cid);
      if (pv == address(0)) return false;
      (bool ready, , , , , ) = coordinator.observation(cid, pv);
      if (!_isPoolFresh(cid, ready)) return false;
    }
    return true;
  }

  function _isPoolFresh(uint256 cid, bool ready) private view returns (bool) {
    if (!ready) return false;
    if (
      pricing.freshnessSeconds > 0 &&
      poolObservedAt[cid] != 0 &&
      block.timestamp > poolObservedAt[cid] + pricing.freshnessSeconds
    ) return false;
    return true;
  }

  function _isPoolChain(uint256 chainId) private view returns (bool) {
    return chainId == chainIds[0] || chainId == chainIds[1];
  }
}
