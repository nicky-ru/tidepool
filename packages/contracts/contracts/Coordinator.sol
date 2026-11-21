// SPDX-License-Identifier: MIT
pragma solidity 0.8.29;

import {AbstractReactive} from '../vendor/reactive-lib-omni/src/base/AbstractReactive.sol';
import {ISystemContract} from '../vendor/reactive-lib-omni/src/interfaces/ISystemContract.sol';
import {IReactive} from '../vendor/reactive-lib-omni/src/interfaces/IReactive.sol';
import {
  ICoordinator,
  IRouter,
  MatchTerms,
  Protocol,
  LegState,
  Decision,
  MatchState,
  Readiness,
  ChainView
} from './interfaces/Protocol.sol';
import {Accounting} from './Accounting.sol';

/// @notice One admitted merchant/maker deployment, fixed-lot Sweep, canonical origin logs.
interface ICoordinatorFundingProvider {
  function depositTo(address account) external payable;
  function reserves(address account) external view returns (uint256);
}
contract Coordinator is AbstractReactive, ICoordinator {
  using Accounting for Accounting.Account;

  uint256 private constant TRANSFER_TOPIC = uint256(
    keccak256('Transfer(address,address,uint256)')
  );
  uint256 private constant REGISTERED_TOPIC = uint256(
    keccak256('Registered(address,address)')
  );
  uint256 private constant REPORT_TOPIC = uint256(
    keccak256('Report(uint256,address,address,bytes32,uint8,uint256,uint256)')
  );
  uint256 private constant SPREAD = 50_000;
  uint256 private constant MAX_CHAINS = 8;
  uint64 private constant CALLBACK_GAS = 2_000_000;
  address private immutable MERCHANT;
  address private immutable MAKER;
  address private immutable OPERATOR;

  struct Chain {
    address router;
    address token;
    address merchantVault;
    address makerVault;
    uint256 generation;
    Readiness readiness;
    bool accepted;
    bool sweepEnabled;
    Accounting.Account merchantBook;
    Accounting.Account makerBook;
    uint256 merchantReserved;
    uint256 makerReserved;
    uint256 merchantVersion;
    uint256 makerVersion;
    bool sourceSuppressed;
    uint256 rejectedMerchantVersion;
    bool destinationSuppressed;
    uint256 rejectedMakerVersion;
  }
  struct Match {
    MatchTerms terms;
    MatchState state;
    Decision decision;
    LegState sourceState;
    LegState destinationState;
    uint256 lastDecisionRequest;
  }
  struct ReportData {
    uint256 generation;
    uint256 merchantWord;
    uint256 makerWord;
    bytes32 matchId;
    uint256 stateWord;
    uint256 merchantBalance;
    uint256 makerBalance;
  }
  mapping(uint256 => Chain) private chains;
  uint256[] private registeredIds;
  mapping(bytes32 => Match) private matches;
  bytes32 public override activeMatch;
  uint256 private revision;
  uint256 private preferredChainId;
  uint256 private gross = 10_000_000;
  uint256 private threshold = 10_000_000;
  uint256 private nonce;
  bool private paused = true;

  error RetryTooSoon();
  error NoActiveMatch();
  error InvalidExpiry();
  event ChainAdmitted(uint256 indexed chainId, address router, address token);
  event ChainReadiness(
    uint256 indexed chainId,
    Readiness readiness,
    uint256 generation
  );
  event PolicyUpdated(
    uint256 indexed revision,
    uint256 preferredChainId,
    uint256 gross,
    uint256 threshold
  );
  event PauseChanged(bool paused);

  constructor(address merchant_, address maker_, address operator_) payable {
    if (
      merchant_ == address(0) ||
      maker_ == address(0) ||
      operator_ == address(0) ||
      merchant_ == maker_
    ) revert InvalidConfiguration();
    MERCHANT = merchant_;
    MAKER = maker_;
    OPERATOR = operator_;
  }

  modifier onlyMerchant() {
    if (msg.sender != MERCHANT) revert Unauthorized();
    _;
  }
  modifier onlyParticipant() {
    if (msg.sender != MERCHANT && msg.sender != MAKER && msg.sender != OPERATOR)
      revert Unauthorized();
    _;
  }

  function configuration()
    external
    view
    override
    returns (uint256, bool, uint256, uint256, uint256)
  {
    return (revision, paused, preferredChainId, gross, threshold);
  }
  function participants()
    external
    view
    override
    returns (address, address, address)
  {
    return (MERCHANT, MAKER, OPERATOR);
  }
  function chainIds() external view override returns (uint256[] memory) {
    return registeredIds;
  }
  function chainView(
    uint256 chainId
  ) external view override returns (ChainView memory view_) {
    Chain storage c = chains[chainId];
    view_ = ChainView(
      chainId,
      c.router,
      c.token,
      c.merchantVault,
      c.makerVault,
      c.generation,
      c.readiness,
      c.accepted,
      c.sweepEnabled,
      c.merchantBook.observed(),
      c.makerBook.observed(),
      c.merchantReserved,
      c.makerReserved
    );
  }
  function getMatch(
    bytes32 id
  )
    external
    view
    override
    returns (MatchTerms memory, MatchState, Decision, LegState, LegState)
  {
    Match storage m = matches[id];
    return (m.terms, m.state, m.decision, m.sourceState, m.destinationState);
  }

  function registerChain(
    uint256 chainId,
    address router,
    address token
  ) external override {
    if (msg.sender != OPERATOR) revert Unauthorized();
    if (!paused || activeMatch != bytes32(0)) revert ActiveMatch();
    if (
      chainId == 0 ||
      router == address(0) ||
      token == address(0) ||
      chains[chainId].router != address(0) ||
      registeredIds.length == MAX_CHAINS
    ) revert InvalidConfiguration();
    Chain storage c = chains[chainId];
    c.router = router;
    c.token = token;
    c.readiness = Readiness.SUBSCRIBING;
    registeredIds.push(chainId);
    _subscribe(
      chainId,
      router,
      REGISTERED_TOPIC,
      REACTIVE_IGNORE,
      REACTIVE_IGNORE
    );
    _subscribe(chainId, router, REPORT_TOPIC, REACTIVE_IGNORE, REACTIVE_IGNORE);
    emit ChainAdmitted(chainId, router, token);
    _requestReport(chainId, bytes32(0));
  }

  function setPaused(bool paused_) external override onlyMerchant {
    if (!paused_) {
      if (revision == 0 || preferredChainId == 0) revert InvalidConfiguration();
      for (uint256 i; i < registeredIds.length; ++i) {
        Chain storage c = chains[registeredIds[i]];
        if (
          (c.accepted ||
            c.sweepEnabled ||
            registeredIds[i] == preferredChainId) &&
          c.readiness != Readiness.READY
        ) revert InvalidConfiguration();
      }
    }
    paused = paused_;
    emit PauseChanged(paused_);
    _schedule();
  }

  function configure(
    uint256 preferred_,
    uint256 gross_,
    uint256 threshold_,
    uint256[] calldata accepted,
    uint256[] calldata sweepEnabled
  ) external override onlyMerchant {
    if (!paused || activeMatch != bytes32(0)) revert ActiveMatch();
    if (
      chains[preferred_].router == address(0) ||
      gross_ < 5_000_000 ||
      threshold_ < gross_
    ) revert InvalidConfiguration();
    _validateIds(accepted);
    _validateIds(sweepEnabled);
    preferredChainId = preferred_;
    gross = gross_;
    threshold = threshold_;
    ++revision;
    for (uint256 i; i < registeredIds.length; ++i) {
      uint256 id = registeredIds[i];
      Chain storage c = chains[id];
      c.accepted = _includes(accepted, id);
      c.sweepEnabled = _includes(sweepEnabled, id);
      c.sourceSuppressed = false;
      c.destinationSuppressed = false;
      if (c.merchantVault != address(0)) _reconcile(id);
    }
    emit PolicyUpdated(revision, preferred_, gross_, threshold_);
  }

  function reconcile(uint256 chainId) external override onlyParticipant {
    if (chains[chainId].router == address(0)) revert InvalidConfiguration();
    Chain storage c = chains[chainId];
    c.sourceSuppressed = false;
    c.destinationSuppressed = false;
    if (c.merchantVault == address(0)) _requestReport(chainId, bytes32(0));
    else _reconcile(chainId);
  }

  function expire() external override onlyParticipant {
    Match storage m = matches[activeMatch];
    if (activeMatch == bytes32(0)) revert NoActiveMatch();
    if (m.decision != Decision.NONE || block.timestamp < m.terms.deadline)
      revert InvalidExpiry();
    _decide(Decision.CANCEL);
  }

  function retryDecision() external override onlyParticipant {
    if (activeMatch == bytes32(0)) revert NoActiveMatch();
    Match storage m = matches[activeMatch];
    if (m.decision == Decision.NONE) revert InvalidConfiguration();
    if (block.timestamp < m.lastDecisionRequest + 10) revert RetryTooSoon();
    _sendDecision(m);
  }

  function requestStatus() external override onlyParticipant {
    if (activeMatch == bytes32(0)) revert NoActiveMatch();
    Match storage m = matches[activeMatch];
    _requestReport(m.terms.sourceChainId, activeMatch);
    _requestReport(m.terms.destinationChainId, activeMatch);
  }
  function coverDebt() external override onlyParticipant {
    _coverDebt();
  }

  /// @notice Provider reserves pay fees; this is distinct from the contract native balance.
  function fundReserve() external payable {
    ICoordinatorFundingProvider(address(SYSTEM)).depositTo{value: msg.value}(
      address(this)
    );
  }
  function fundingStatus()
    external
    view
    returns (uint256 nativeBalance, uint256 reserve, uint256 debt)
  {
    return (
      address(this).balance,
      ICoordinatorFundingProvider(address(SYSTEM)).reserves(address(this)),
      SYSTEM.debt(address(this))
    );
  }

  /// @inheritdoc IReactive
  function react(LogRecord calldata log_) external override onlySystem {
    Chain storage c = chains[log_.chainId];
    if (c.router == address(0)) return;
    if (log_.contractAddress == c.router && log_.opCode == 1) {
      if (log_.topic0 == REGISTERED_TOPIC && log_.data.length == 64) {
        (uint256 merchantWord, uint256 makerWord) = abi.decode(
          log_.data,
          (uint256, uint256)
        );
        if (merchantWord <= type(uint160).max && makerWord <= type(uint160).max)
          _discover(
            log_.chainId,
            address(uint160(merchantWord)),
            address(uint160(makerWord))
          );
      } else if (log_.topic0 == REPORT_TOPIC && log_.data.length == 224) {
        ReportData memory report = abi.decode(log_.data, (ReportData));
        if (
          report.merchantWord <= type(uint160).max &&
          report.makerWord <= type(uint160).max &&
          report.stateWord <= uint256(LegState.PAID)
        ) _report(log_, report);
      }
    } else if (
      log_.contractAddress == c.token &&
      log_.topic0 == TRANSFER_TOPIC &&
      log_.opCode == 3 &&
      log_.topic3 == 0 &&
      log_.data.length == 32 &&
      log_.topic1 <= type(uint160).max &&
      log_.topic2 <= type(uint160).max
    ) {
      _transfer(log_);
    }
    _finish();
    _schedule();
  }

  function _discover(
    uint256 chainId,
    address merchantVault,
    address makerVault
  ) private {
    Chain storage c = chains[chainId];
    if (
      merchantVault == address(0) ||
      makerVault == address(0) ||
      merchantVault == makerVault
    ) return;
    if (c.merchantVault != address(0)) return; // Immutable once authenticated.
    c.merchantVault = merchantVault;
    c.makerVault = makerVault;
    _subscribe(
      chainId,
      c.token,
      TRANSFER_TOPIC,
      REACTIVE_IGNORE,
      uint256(uint160(merchantVault))
    );
    _subscribe(
      chainId,
      c.token,
      TRANSFER_TOPIC,
      REACTIVE_IGNORE,
      uint256(uint160(makerVault))
    );
    _reconcile(chainId);
  }

  function _report(LogRecord calldata log_, ReportData memory report) private {
    Chain storage c = chains[log_.chainId];
    address merchantVault = address(uint160(report.merchantWord));
    address makerVault = address(uint160(report.makerWord));
    if (c.merchantVault == address(0)) {
      _discover(log_.chainId, merchantVault, makerVault);
      return;
    }
    if (
      merchantVault != c.merchantVault ||
      makerVault != c.makerVault ||
      report.generation != c.generation
    ) return;
    uint256 oldMerchant = c.merchantBook.observed();
    uint256 oldMaker = c.makerBook.observed();
    Readiness oldReadiness = c.readiness;
    Accounting.Position memory position = Accounting.Position(
      log_.blockNumber,
      log_.logIndex
    );
    bytes32 identity = _identity(log_);
    c.merchantBook.snapshot(identity, position, report.merchantBalance);
    c.makerBook.snapshot(identity, position, report.makerBalance);
    _refresh(log_.chainId, oldMerchant, oldMaker, oldReadiness);
    _status(log_.chainId, report.matchId, LegState(report.stateWord));
  }

  function _transfer(LogRecord calldata log_) private {
    Chain storage c = chains[log_.chainId];
    if (c.merchantVault == address(0)) return;
    address to = address(uint160(log_.topic2));
    if (to != c.merchantVault && to != c.makerVault) return;
    uint256 oldMerchant = c.merchantBook.observed();
    uint256 oldMaker = c.makerBook.observed();
    Readiness oldReadiness = c.readiness;
    address from = address(uint160(log_.topic1));
    bool managed = from == c.merchantVault || from == c.makerVault;
    uint256 amount = abi.decode(log_.data, (uint256));
    Accounting.Position memory position = Accounting.Position(
      log_.blockNumber,
      log_.logIndex
    );
    if (to == c.merchantVault)
      c.merchantBook.incoming(_identity(log_), position, amount, managed);
    else c.makerBook.incoming(_identity(log_), position, amount, managed);
    // Only a current-generation report can leave INITIALIZING.
    if (c.readiness != Readiness.INITIALIZING)
      _refresh(log_.chainId, oldMerchant, oldMaker, oldReadiness);
    else {
      if (c.merchantBook.observed() != oldMerchant) ++c.merchantVersion;
      if (c.makerBook.observed() != oldMaker) ++c.makerVersion;
    }
  }

  function _refresh(
    uint256 id,
    uint256 oldMerchant,
    uint256 oldMaker,
    Readiness oldReadiness
  ) private {
    Chain storage c = chains[id];
    c.readiness =
      c.merchantBook.ready() && c.makerBook.ready()
        ? Readiness.READY
        : Readiness.NEEDS_RECONCILIATION;
    if (c.merchantBook.observed() != oldMerchant || c.readiness != oldReadiness)
      ++c.merchantVersion;
    if (c.makerBook.observed() != oldMaker || c.readiness != oldReadiness)
      ++c.makerVersion;
    if (c.readiness != oldReadiness)
      emit ChainReadiness(id, c.readiness, c.generation);
  }

  function _status(uint256 chainId, bytes32 id, LegState state) private {
    if (id == bytes32(0) || id != activeMatch) return;
    Match storage m = matches[id];
    bool source = chainId == m.terms.sourceChainId;
    if (!source && chainId != m.terms.destinationChainId) return;
    if (m.decision == Decision.NONE) {
      if (state == LegState.REJECTED) {
        if (source) m.sourceState = state;
        else m.destinationState = state;
        if (!source) {
          Chain storage d = chains[chainId];
          d.destinationSuppressed = true;
          d.rejectedMakerVersion = d.makerVersion;
        }
        _decide(Decision.CANCEL);
      } else if (
        block.timestamp >= m.terms.deadline || state == LegState.CANCELLED
      ) _decide(Decision.CANCEL);
      else if (state == LegState.PREPARED) {
        if (source) m.sourceState = state;
        else m.destinationState = state;
        if (
          m.sourceState == LegState.PREPARED &&
          m.destinationState == LegState.PREPARED
        ) _decide(Decision.COMMIT);
      }
    } else if (m.decision == Decision.COMMIT) {
      if (state == LegState.PAID || state == LegState.COMMITTED_UNPAID) {
        if (source && m.sourceState != LegState.PAID) m.sourceState = state;
        if (!source && m.destinationState != LegState.PAID)
          m.destinationState = state;
        if (state == LegState.PAID) {
          if (source) chains[chainId].merchantReserved = 0;
          else chains[chainId].makerReserved = 0;
        }
      }
    } else if (state == LegState.CANCELLED) {
      if (source) {
        m.sourceState = state;
        chains[chainId].merchantReserved = 0;
      } else {
        m.destinationState = state;
        chains[chainId].makerReserved = 0;
      }
    }
  }

  function _decide(Decision decision) private {
    Match storage m = matches[activeMatch];
    if (m.decision != Decision.NONE) return;
    m.decision = decision;
    m.state =
      decision == Decision.COMMIT
        ? MatchState.COMMITTED
        : MatchState.CANCELLING;
    if (decision == Decision.CANCEL) {
      Chain storage source = chains[m.terms.sourceChainId];
      source.sourceSuppressed = true;
      source.rejectedMerchantVersion = source.merchantVersion;
    }
    emit DecisionRecorded(activeMatch, decision);
    _sendDecision(m);
  }

  function _finish() private {
    if (activeMatch == bytes32(0)) return;
    Match storage m = matches[activeMatch];
    if (
      m.decision == Decision.COMMIT &&
      m.sourceState == LegState.PAID &&
      m.destinationState == LegState.PAID &&
      chains[m.terms.sourceChainId].readiness == Readiness.READY &&
      chains[m.terms.destinationChainId].readiness == Readiness.READY
    ) m.state = MatchState.COMPLETED;
    else if (
      m.decision == Decision.CANCEL &&
      m.sourceState == LegState.CANCELLED &&
      m.destinationState == LegState.CANCELLED
    ) m.state = MatchState.CANCELLED;
    else return;
    emit MatchFinished(activeMatch, m.state);
    activeMatch = bytes32(0);
  }

  function _schedule() private {
    if (paused || activeMatch != bytes32(0) || revision == 0) return;
    Chain storage destination = chains[preferredChainId];
    if (
      destination.readiness != Readiness.READY ||
      _free(destination.makerBook.observed(), destination.makerReserved) <
        gross - SPREAD ||
      (destination.destinationSuppressed &&
        destination.rejectedMakerVersion == destination.makerVersion)
    ) return;
    uint256 selected;
    uint256 largest;
    for (uint256 i; i < registeredIds.length; ++i) {
      uint256 id = registeredIds[i];
      Chain storage c = chains[id];
      if (
        id == preferredChainId ||
        !c.sweepEnabled ||
        c.readiness != Readiness.READY ||
        (c.sourceSuppressed && c.rejectedMerchantVersion == c.merchantVersion)
      ) continue;
      uint256 free = _free(c.merchantBook.observed(), c.merchantReserved);
      if (
        free >= threshold &&
        (selected == 0 || free > largest || (free == largest && id < selected))
      ) {
        selected = id;
        largest = free;
      }
    }
    if (selected == 0) return;
    Chain storage source = chains[selected];
    MatchTerms memory terms;
    terms.coordinatorChainId = block.chainid;
    terms.coordinator = address(this);
    terms.nonce = ++nonce;
    terms.revision = revision;
    terms.sourceChainId = selected;
    terms.destinationChainId = preferredChainId;
    terms.sourceRouter = source.router;
    terms.destinationRouter = destination.router;
    terms.sourceToken = source.token;
    terms.destinationToken = destination.token;
    terms.sourceMerchant = source.merchantVault;
    terms.sourceMaker = source.makerVault;
    terms.destinationMerchant = destination.merchantVault;
    terms.destinationMaker = destination.makerVault;
    terms.gross = gross;
    terms.net = gross - SPREAD;
    terms.spread = SPREAD;
    terms.deadline = block.timestamp + 300;
    activeMatch = Protocol.hash(terms);
    Match storage m = matches[activeMatch];
    m.terms = terms;
    m.state = MatchState.PREPARING;
    source.merchantReserved = gross;
    destination.makerReserved = gross - SPREAD;
    emit MatchOpened(activeMatch, terms);
    _callback(selected, abi.encodeCall(IRouter.prepare, (address(0), terms)));
    _callback(
      preferredChainId,
      abi.encodeCall(IRouter.prepare, (address(0), terms))
    );
  }

  function _reconcile(uint256 chainId) private {
    Chain storage c = chains[chainId];
    ++c.generation;
    c.readiness = Readiness.INITIALIZING;
    emit ChainReadiness(chainId, c.readiness, c.generation);
    _requestReport(chainId, bytes32(0));
  }
  function _sendDecision(Match storage m) private {
    m.lastDecisionRequest = block.timestamp;
    bytes memory payload = abi.encodeCall(
      IRouter.decide,
      (address(0), m.terms, m.decision)
    );
    _callback(m.terms.sourceChainId, payload);
    _callback(m.terms.destinationChainId, payload);
  }
  function _requestReport(uint256 chainId, bytes32 matchId) private {
    _callback(
      chainId,
      abi.encodeCall(
        IRouter.requestReport,
        (address(0), chains[chainId].generation, matchId)
      )
    );
  }
  function _callback(uint256 chainId, bytes memory payload) private {
    SYSTEM.requestCallbackV_1_0(
      ISystemContract.CallbackConfiguration_V_1_0(
        chainId,
        chains[chainId].router,
        CALLBACK_GAS,
        payload
      )
    );
  }
  function _subscribe(
    uint256 chainId,
    address emitter,
    uint256 topic0,
    uint256 topic1,
    uint256 topic2
  ) private {
    SYSTEM.subscribe(chainId, emitter, topic0, topic1, topic2, REACTIVE_IGNORE);
  }
  function _identity(LogRecord calldata log_) private pure returns (bytes32) {
    return
      keccak256(
        abi.encode(log_.chainId, log_.blockHash, log_.txHash, log_.logIndex)
      );
  }
  function _free(
    uint256 balance,
    uint256 reserved
  ) private pure returns (uint256) {
    return balance > reserved ? balance - reserved : 0;
  }

  function _validateIds(uint256[] calldata ids) private view {
    if (ids.length > MAX_CHAINS) revert InvalidConfiguration();
    for (uint256 i; i < ids.length; ++i) {
      if (chains[ids[i]].router == address(0)) revert InvalidConfiguration();
      for (uint256 j; j < i; ++j)
        if (ids[i] == ids[j]) revert InvalidConfiguration();
    }
  }
  function _includes(
    uint256[] calldata ids,
    uint256 id
  ) private pure returns (bool) {
    for (uint256 i; i < ids.length; ++i) if (ids[i] == id) return true;
    return false;
  }
}
