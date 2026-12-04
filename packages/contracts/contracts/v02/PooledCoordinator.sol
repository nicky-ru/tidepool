// SPDX-License-Identifier: MIT
pragma solidity 0.8.29;
import {IOmniFunding} from '../Router.sol';

import {TreasuryMandates} from './TreasuryMandates.sol';
import {AbstractReactive} from '../../vendor/reactive-lib-omni/src/base/AbstractReactive.sol';
import {ISystemContract} from '../../vendor/reactive-lib-omni/src/interfaces/ISystemContract.sol';
import {Accounting} from '../Accounting.sol';
import {
  PoolProtocol,
  MatchTerms,
  IntentLimits,
  LegReceipt,
  LegState,
  Decision,
  IPoolRouter,
  IShareRegister,
  ISweepAutomator,
  Barrier,
  InvalidState,
  InvalidTerms,
  Unauthorized,
  LimitExceeded
} from './PoolProtocol.sol';

contract PooledCoordinator is AbstractReactive {
  using Accounting for Accounting.Account;
  uint256 private constant EVIDENCE = uint256(
    keccak256('Evidence(bytes32,address,address,bytes32,uint8,bytes)')
  );
  uint256 private constant TRANSFER = uint256(
    keccak256('Transfer(address,address,uint256)')
  );
  uint256 private constant MERCHANT_OBSERVATION_TTL = 120 seconds;
  TreasuryMandates public immutable mandates;
  bytes32 public immutable deploymentId;
  address public immutable operator;
  struct Route {
    address router;
    address token;
  }
  struct Merchant {
    bytes32 participant;
    address owner;
  }
  struct Book {
    Accounting.Account cash;
    uint256 generation;
    uint256 reportedFree;
    bytes32 canonicalMerchant;
    uint256 snapshotRequestedAt;
    bool bound;
    bool pending;
  }
  struct Match {
    MatchTerms terms;
    Decision decision;
    LegState source;
    LegState destination;
    bool allocated;
    bool terminal;
    bool allocationRequested;
  }
  mapping(uint256 => Route) public routes;
  mapping(bytes32 => address) public registers;
  mapping(bytes32 => mapping(uint256 => address)) public poolVaults;
  mapping(bytes32 => Merchant) public merchants;
  mapping(bytes32 => mapping(uint256 => address)) public merchantVaults;
  mapping(uint256 => mapping(address => Book)) private books;
  mapping(bytes32 => Match) private matches;
  mapping(bytes32 => bool) public consumed;
  mapping(uint256 => mapping(address => bytes32)) public sourceLock;
  mapping(bytes32 => bytes32) public activeMatch;
  mapping(bytes32 => bool) public paused;
  uint256 public merchantCount;
  mapping(bytes32 => address) public correctiveOwner;
  mapping(bytes32 => mapping(uint256 => address)) public correctiveVaults;
  address public automator;
  event AutomatorUpdated(address indexed automator);
  function bindCorrective(
    bytes32 participant,
    address owner,
    uint256 chain,
    address vault
  ) external admin {
    if (
      participant == 0 ||
      owner == address(0) ||
      correctiveVaults[participant][chain] != address(0)
    ) revert InvalidTerms();
    if (correctiveOwner[participant] == address(0)) {
      if (++merchantCount > 16) revert LimitExceeded();
      correctiveOwner[participant] = owner;
    } else if (correctiveOwner[participant] != owner) revert InvalidTerms();
    correctiveVaults[participant][chain] = vault;
    _bind(chain, vault);
  }

  event MatchOpened(bytes32 indexed matchId, MatchTerms terms);
  event DecisionRecorded(bytes32 indexed matchId, Decision decision);
  event MatchFinalized(bytes32 indexed matchId, Decision decision);
  event IntentOpened(
    bytes32 indexed intentId,
    bytes32 indexed matchId,
    bytes32 auth
  );
  event VaultSnapshot(
    uint256 indexed chainId,
    address indexed vault,
    uint256 cash,
    uint256 free,
    uint256 generation,
    uint256 blockNumber,
    uint256 logIndex
  );
  event MerchantEnrolled(
    bytes32 indexed merchantId,
    uint256 indexed chainId,
    address vault
  );
  event LegObserved(
    bytes32 indexed matchId,
    uint256 indexed chainId,
    LegState state,
    uint256 blockNumber,
    uint256 logIndex
  );
  constructor(bytes32 dep, address operator_) {
    if (dep == 0 || operator_ == address(0)) revert InvalidTerms();
    mandates = new TreasuryMandates();
    deploymentId = dep;
    operator = operator_;
  }
  modifier admin() {
    if (msg.sender != operator) revert Unauthorized();
    _;
  }
  modifier adminOrAutomator() {
    _checkAdminOrAutomator();
    _;
  }
  function _checkAdminOrAutomator() private view {
    if (msg.sender != operator && msg.sender != automator)
      revert Unauthorized();
  }
  function _notifyUpdate(uint256 chain, address vault) private {
    address a = automator;
    if (a != address(0))
      try ISweepAutomator(a).onCoordinatorUpdate(chain, vault) {} catch {}
  }
  function setAutomator(address automator_) external admin {
    automator = automator_;
    emit AutomatorUpdated(automator_);
  }
  function notifyPolicyUpdated(bytes32 merchant) external {
    if (msg.sender != address(mandates)) revert Unauthorized();
    address a = automator;
    if (a != address(0))
      try ISweepAutomator(a).onPolicyUpdated(merchant) {} catch {}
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
  function setPaused(bytes32 pool, bool value) external admin {
    paused[pool] = value;
  }
  function registerRoute(
    uint256 chain,
    address router,
    address token
  ) external admin {
    if (
      chain == 0 ||
      chain == block.chainid ||
      router == address(0) ||
      token == address(0) ||
      routes[chain].router != address(0)
    ) revert InvalidTerms();
    routes[chain] = Route(router, token);
    SYSTEM.subscribe(
      chain,
      router,
      EVIDENCE,
      REACTIVE_IGNORE,
      REACTIVE_IGNORE,
      REACTIVE_IGNORE
    );
  }
  function registerPool(bytes32 pool, address register) external admin {
    IShareRegister r = IShareRegister(register);
    if (
      pool == 0 ||
      registers[pool] != address(0) ||
      r.coordinator() != address(this) ||
      r.poolId() != pool
    ) revert InvalidTerms();
    registers[pool] = register;
  }
  function bindPoolVault(
    bytes32 pool,
    uint256 chain,
    address vault
  ) external admin {
    IShareRegister r = IShareRegister(registers[pool]);
    if (
      (r.chainIds(0) != chain && r.chainIds(1) != chain) ||
      poolVaults[pool][chain] != address(0)
    ) revert InvalidTerms();
    poolVaults[pool][chain] = vault;
    _bind(chain, vault);
  }
  function bindMerchant(
    bytes32 id,
    bytes32 participant,
    address owner,
    uint256 chain,
    address vault
  ) external admin {
    Merchant storage m = merchants[id];
    if (
      id == 0 ||
      id == PoolProtocol.merchantId(deploymentId, owner) ||
      participant == 0 ||
      owner == address(0) ||
      merchantVaults[id][chain] != address(0)
    ) revert InvalidTerms();
    if (m.owner == address(0)) {
      if (++merchantCount > 16) revert LimitExceeded();
      merchants[id] = Merchant(participant, owner);
    } else if (m.owner != owner || m.participant != participant)
      revert InvalidTerms();
    merchantVaults[id][chain] = vault;
    _bind(chain, vault);
  }
  function enrollMerchant(
    address owner,
    uint256 chain,
    address vault
  ) external adminOrAutomator {
    bytes32 id = PoolProtocol.merchantId(deploymentId, owner);
    if (
      owner == address(0) ||
      merchantVaults[id][chain] != address(0) ||
      !mandates.authorizesEnrollment(id, chain, vault)
    ) revert InvalidTerms();
    _requireFunded();
    merchants[id] = Merchant(id, owner);
    merchantVaults[id][chain] = vault;
    Book storage b = _bindBook(chain, vault);
    b.canonicalMerchant = id;
    _reconcile(chain, vault);
    emit MerchantEnrolled(id, chain, vault);
  }
  function _bindBook(
    uint256 chain,
    address vault
  ) private returns (Book storage b) {
    b = books[chain][vault];
    if (vault == address(0) || routes[chain].router == address(0) || b.bound)
      revert InvalidTerms();
    b.bound = true;
  }
  function _bind(uint256 chain, address vault) private {
    _bindBook(chain, vault);
    address token = routes[chain].token;
    uint256 v = uint256(uint160(vault));
    SYSTEM.subscribe(
      chain,
      token,
      TRANSFER,
      v,
      REACTIVE_IGNORE,
      REACTIVE_IGNORE
    );
    SYSTEM.subscribe(
      chain,
      token,
      TRANSFER,
      REACTIVE_IGNORE,
      v,
      REACTIVE_IGNORE
    );
    _reconcile(chain, vault);
  }
  function reconcile(uint256 chain, address vault) external adminOrAutomator {
    Book storage b = books[chain][vault];
    if (!b.bound) revert InvalidTerms();
    if (b.canonicalMerchant != 0) {
      if (!mandates.authorizesEnrollment(b.canonicalMerchant, chain, vault))
        revert InvalidTerms();
      _requireFunded();
    }
    _reconcile(chain, vault);
  }
  function _requireFunded() private view {
    if (
      IOmniFunding(address(_SERVICE_PROVIDER)).reserves(address(this)) == 0 ||
      _SERVICE_PROVIDER.debt(address(this)) != 0
    ) revert InvalidState();
  }
  function _reconcile(uint256 chain, address vault) private {
    Book storage b = books[chain][vault];
    ++b.generation;
    b.pending = true;
    if (b.canonicalMerchant != 0) b.snapshotRequestedAt = block.timestamp;
    _callback(
      chain,
      abi.encodeCall(IPoolRouter.snapshot, (address(0), vault, b.generation))
    );
  }
  function observation(
    uint256 chain,
    address vault
  )
    external
    view
    returns (
      bool ready,
      uint256 cash,
      uint256 reportedFree,
      uint256 generation,
      uint256 blockNumber,
      uint256 logIndex
    )
  {
    Book storage b = books[chain][vault];
    return (
      _ready(chain, vault),
      b.cash.observed(),
      b.reportedFree,
      b.generation,
      b.cash.watermark.blockNumber,
      b.cash.watermark.logIndex
    );
  }
  function openIntent(
    MatchTerms calldata t,
    IntentLimits calldata limits,
    bytes calldata signature
  ) external returns (bytes32 id) {
    uint256 threshold = _validate(t, limits, signature);
    if (
      activeMatch[t.poolId] != 0 ||
      sourceLock[t.sourceChainId][t.sourceVault] != 0 ||
      IShareRegister(registers[t.poolId]).gated() ||
      paused[t.poolId]
    ) revert InvalidState();
    bytes32 intent = keccak256(
      abi.encode(
        deploymentId,
        t.participantId,
        t.sourceChainId,
        t.sourceVault,
        t.intentNonce
      )
    );
    if (consumed[intent]) revert InvalidState();
    consumed[intent] = true;
    id = PoolProtocol.hash(t);
    matches[id].terms = t;
    activeMatch[t.poolId] = id;
    sourceLock[t.sourceChainId][t.sourceVault] = id;
    emit IntentOpened(intent, id, t.authorizationDigest);
    emit MatchOpened(id, t);
    if (t.authorizationKind == 1)
      _both(
        t,
        abi.encodeCall(IPoolRouter.prepareStanding, (address(0), t, threshold))
      );
    else _both(t, abi.encodeCall(IPoolRouter.prepare, (address(0), t)));
  }
  function _validate(
    MatchTerms calldata t,
    IntentLimits calldata l,
    bytes calldata sig
  ) private view returns (uint256 threshold) {
    if (
      t.deploymentId != deploymentId ||
      t.coordinatorChainId != block.chainid ||
      t.coordinator != address(this) ||
      t.sourceChainId == t.destinationChainId ||
      t.intentNonce == 0 ||
      t.authorizationKind > 2
    ) revert InvalidTerms();
    if (
      t.sourceRouter != routes[t.sourceChainId].router ||
      t.destinationRouter != routes[t.destinationChainId].router ||
      t.sourceToken != routes[t.sourceChainId].token ||
      t.destinationToken != routes[t.destinationChainId].token
    ) revert InvalidTerms();
    address signer;
    if (t.authorizationKind != 2) {
      Merchant storage m = merchants[t.merchantId];
      if (
        m.participant != t.participantId ||
        merchantVaults[t.merchantId][t.sourceChainId] != t.sourceVault
      ) revert InvalidTerms();
      signer = m.owner;
    } else {
      if (
        t.merchantId != 0 ||
        correctiveVaults[t.participantId][t.sourceChainId] != t.sourceVault
      ) revert InvalidTerms();
      signer = correctiveOwner[t.participantId];
      IShareRegister r = IShareRegister(registers[t.poolId]);
      uint256 side = r.chainIds(0) == t.sourceChainId ? 0 : 1;
      if (
        books[t.sourceChainId][t.sourcePoolVault].reportedFree +
          t.grossDebit -
          t.operatorFee >
          r.targets(side) ||
        books[t.destinationChainId][t.destinationPoolVault].reportedFree <
          r.targets(1 - side) + t.netCredit
      ) revert InvalidTerms();
    }
    if (
      signer == address(0) ||
      t.destinationRecipient == address(0) ||
      t.operatorRecipient == address(0)
    ) revert InvalidTerms();
    if (books[t.sourceChainId][t.sourceVault].canonicalMerchant != 0) {
      if (t.authorizationKind != 1) revert Unauthorized();
      _checkAdminOrAutomator();
      _requireFunded();
    }
    if (
      t.sourcePoolVault != poolVaults[t.poolId][t.sourceChainId] ||
      t.destinationPoolVault != poolVaults[t.poolId][t.destinationChainId] ||
      t.sourcePoolVault == address(0) ||
      t.destinationPoolVault == address(0)
    ) revert InvalidTerms();
    if (
      t.netCredit == 0 ||
      t.grossDebit != t.netCredit + t.operatorFee + t.poolFee ||
      t.quoteExpiresAt <= block.timestamp ||
      t.quoteExpiresAt > t.prepareDeadline
    ) revert InvalidTerms();
    threshold = mandates.verify(t, l, sig, signer);
    if (t.authorizationKind == 1) {
      _checkAdminOrAutomator();
      if (books[t.sourceChainId][t.sourceVault].cash.observed() < threshold)
        revert Unauthorized();
    }
    if (
      !_ready(t.sourceChainId, t.sourceVault) ||
      !_ready(t.sourceChainId, t.sourcePoolVault) ||
      !_ready(t.destinationChainId, t.destinationPoolVault)
    ) revert InvalidState();
  }
  function _ready(uint256 chain, address vault) private view returns (bool) {
    Book storage b = books[chain][vault];
    return
      b.cash.ready() &&
      !b.pending &&
      (b.canonicalMerchant == 0 ||
        block.timestamp <= b.snapshotRequestedAt + MERCHANT_OBSERVATION_TTL);
  }
  function matchStatus(
    bytes32 id
  )
    external
    view
    returns (
      Decision decision,
      LegState source,
      LegState destination,
      bool allocated,
      bool terminal
    )
  {
    Match storage m = matches[id];
    return (m.decision, m.source, m.destination, m.allocated, m.terminal);
  }
  function expire(bytes32 id) external {
    Match storage m = matches[id];
    if (
      m.terms.poolId == 0 ||
      m.decision != Decision.NONE ||
      block.timestamp < m.terms.prepareDeadline
    ) revert InvalidState();
    _decision(id, m, Decision.CANCEL);
  }
  function redeliver(bytes32 id) external admin {
    Match storage m = matches[id];
    if (m.decision == Decision.NONE || m.terminal) revert InvalidState();
    if (m.source == LegState.PAID && m.destination == LegState.PAID)
      _allocate(m);
    else
      _both(
        m.terms,
        abi.encodeCall(IPoolRouter.decide, (address(0), m.terms, m.decision))
      );
  }
  function requestStatus(bytes32 id) external admin {
    Match storage m = matches[id];
    if (m.terms.poolId == 0) revert InvalidState();
    _both(m.terms, abi.encodeCall(IPoolRouter.report, (address(0), m.terms)));
  }
  function epochMessage(
    bytes32 pool,
    uint256 chain,
    bytes calldata payload
  ) external {
    if (msg.sender != registers[pool] || poolVaults[pool][chain] == address(0))
      revert Unauthorized();
    _callback(chain, payload);
  }
  function react(LogRecord calldata log_) external override onlySystem {
    Route storage r = routes[log_.chainId];
    if (r.router == address(0)) return;
    if (log_.topic0 == TRANSFER && log_.contractAddress == r.token) {
      _transfer(log_);
      return;
    }
    if (log_.topic0 != EVIDENCE || log_.contractAddress != r.router) return;
    (
      bytes32 dep,
      address token,
      address vault,
      bytes32 subject,
      uint8 kind,
      bytes memory data
    ) = abi.decode(
        log_.data,
        (bytes32, address, address, bytes32, uint8, bytes)
      );
    if (
      dep != deploymentId ||
      token != r.token ||
      !books[log_.chainId][vault].bound
    ) return;
    if (kind == 0) {
      if (subject != books[log_.chainId][vault].canonicalMerchant) return;
      _snapshot(log_, vault, data);
      return;
    }
    if (kind == 1) {
      _leg(log_, subject, vault, abi.decode(data, (LegReceipt)));
      return;
    }
    if (poolVaults[subject][log_.chainId] != vault) return;
    if (kind == 2)
      IShareRegister(registers[subject]).barrier(
        log_.chainId,
        abi.decode(data, (Barrier))
      );
    if (kind == 3)
      IShareRegister(registers[subject]).applied(
        log_.chainId,
        abi.decode(data, (uint256))
      );
  }
  function _transfer(LogRecord calldata l) private {
    if (
      l.topic1 > type(uint160).max ||
      l.topic2 > type(uint160).max ||
      l.data.length != 32
    ) return;
    address from = address(uint160(l.topic1));
    address to = address(uint160(l.topic2));
    if (from == to) return;
    Accounting.Position memory p = Accounting.Position(
      l.blockNumber,
      l.logIndex
    );
    Book storage src = books[l.chainId][from];
    Book storage dest = books[l.chainId][to];
    if (
      src.bound &&
      src.canonicalMerchant == 0 &&
      (!src.cash.initialized || Accounting.afterPosition(p, src.cash.watermark))
    ) src.cash.markUncertain(p);
    if (dest.bound && dest.canonicalMerchant == 0)
      dest.cash.incoming(
        _origin(l),
        p,
        abi.decode(l.data, (uint256)),
        src.bound
      );
  }
  function _snapshot(
    LogRecord calldata l,
    address vault,
    bytes memory data
  ) private {
    (uint256 g, uint256 amount, uint256 free) = abi.decode(
      data,
      (uint256, uint256, uint256)
    );
    Book storage b = books[l.chainId][vault];
    if (
      ((g != 0 && g != b.generation) || (b.pending && g != b.generation)) ||
      free > amount
    ) return;
    Accounting.Position memory pos = Accounting.Position(
      l.blockNumber,
      l.logIndex
    );
    bool newer =
      !b.cash.initialized || Accounting.afterPosition(pos, b.cash.watermark);
    b.cash.snapshot(_origin(l), pos, amount);
    if (newer) {
      b.reportedFree = free;
      if (g == b.generation && b.cash.ready()) b.pending = false;
      emit VaultSnapshot(
        l.chainId,
        vault,
        amount,
        free,
        g,
        l.blockNumber,
        l.logIndex
      );
      if (g == b.generation && b.cash.ready()) _notifyUpdate(l.chainId, vault);
    }
  }
  function _leg(
    LogRecord calldata log_,
    bytes32 id,
    address vault,
    LegReceipt memory l
  ) private {
    Match storage m = matches[id];
    MatchTerms storage t = m.terms;
    if (t.poolId == 0 || m.terminal || l.vault != vault) return;
    bool src = log_.chainId == t.sourceChainId;
    if (!src && log_.chainId != t.destinationChainId) return;
    if (
      vault != (src ? t.sourceVault : t.destinationPoolVault) ||
      l.amount != (src ? t.grossDebit : t.netCredit) ||
      l.recipient != (src ? t.sourcePoolVault : t.destinationRecipient)
    ) return;
    if (
      l.state == LegState.UNKNOWN ||
      (l.allocated && (!src || l.state != LegState.PAID))
    ) return;
    if (m.decision == Decision.NONE) {
      if (l.state != LegState.PREPARED && l.state != LegState.REJECTED) return;
    } else if (m.decision == Decision.CANCEL) {
      if (l.state != LegState.CANCELLED) return;
    } else if (l.state != LegState.COMMITTED_UNPAID && l.state != LegState.PAID)
      return;
    if (l.state < (src ? m.source : m.destination)) return;
    if (src) {
      m.source = l.state;
      if (l.allocated) m.allocated = true;
    } else m.destination = l.state;
    emit LegObserved(
      id,
      log_.chainId,
      l.state,
      log_.blockNumber,
      log_.logIndex
    );
    if (m.decision == Decision.NONE) {
      if (l.state == LegState.REJECTED || block.timestamp >= t.prepareDeadline)
        _decision(id, m, Decision.CANCEL);
      else if (
        m.source == LegState.PREPARED && m.destination == LegState.PREPARED
      ) _decision(id, m, Decision.COMMIT);
    } else if (
      m.source == LegState.CANCELLED && m.destination == LegState.CANCELLED
    ) _finish(id, m);
    else if (m.source == LegState.PAID && m.destination == LegState.PAID) {
      if (m.allocated) _finish(id, m);
      else if (!m.allocationRequested) {
        m.allocationRequested = true;
        _allocate(m);
      }
    }
  }
  function _finish(bytes32 id, Match storage m) private {
    m.terminal = true;
    delete activeMatch[m.terms.poolId];
    delete sourceLock[m.terms.sourceChainId][m.terms.sourceVault];
    emit MatchFinalized(id, m.decision);
    _notifyUpdate(m.terms.sourceChainId, m.terms.sourceVault);
  }
  function _decision(bytes32 id, Match storage m, Decision d) private {
    m.decision = d;
    emit DecisionRecorded(id, d);
    _both(
      m.terms,
      abi.encodeCall(IPoolRouter.decide, (address(0), m.terms, d))
    );
  }
  function _allocate(Match storage m) private {
    _callback(
      m.terms.sourceChainId,
      abi.encodeCall(IPoolRouter.allocateSource, (address(0), m.terms))
    );
  }
  function _both(MatchTerms memory t, bytes memory payload) private {
    _callback(t.sourceChainId, payload);
    _callback(t.destinationChainId, payload);
  }
  function _callback(uint256 chain, bytes memory payload) private {
    SYSTEM.requestCallbackV_1_0(
      ISystemContract.CallbackConfiguration_V_1_0(
        chain,
        routes[chain].router,
        5_000_000,
        payload
      )
    );
  }
  function _origin(LogRecord calldata l) private pure returns (bytes32) {
    return keccak256(abi.encode(l.chainId, l.blockHash, l.txHash, l.logIndex));
  }
}
