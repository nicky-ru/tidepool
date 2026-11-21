// SPDX-License-Identifier: MIT
pragma solidity 0.8.29;

enum LegState {
  UNKNOWN,
  PREPARED,
  REJECTED,
  CANCELLED,
  COMMITTED_UNPAID,
  PAID
}
enum Decision {
  NONE,
  COMMIT,
  CANCEL
}
enum MatchState {
  NONE,
  PREPARING,
  COMMITTED,
  CANCELLING,
  COMPLETED,
  CANCELLED
}
struct MatchTerms {
  uint256 coordinatorChainId;
  address coordinator;
  uint256 nonce;
  uint256 revision;
  uint256 sourceChainId;
  uint256 destinationChainId;
  address sourceRouter;
  address destinationRouter;
  address sourceToken;
  address destinationToken;
  address sourceMerchant;
  address sourceMaker;
  address destinationMerchant;
  address destinationMaker;
  uint256 gross;
  uint256 net;
  uint256 spread;
  uint256 deadline;
}
library Protocol {
  bytes32 internal constant DOMAIN = keccak256('Reactive402.Match.v1');
  function hash(MatchTerms memory terms) internal pure returns (bytes32) {
    return keccak256(abi.encode(DOMAIN, terms));
  }
}
interface IRouter {
  error Unauthorized();
  error InvalidTerms();
  error InvalidState();
  event Registered(address merchantVault, address makerVault);
  // Every report reads BOTH balances in this transaction. Never reuse cached values.
  event Report(
    uint256 generation,
    address merchantVault,
    address makerVault,
    bytes32 matchId,
    LegState state,
    uint256 merchantBalance,
    uint256 makerBalance
  );
  function createVault() external returns (address);
  function announce() external;
  function prepare(address coordinator, MatchTerms calldata terms) external;
  function decide(
    address coordinator,
    MatchTerms calldata terms,
    Decision decision
  ) external;
  function requestReport(
    address coordinator,
    uint256 generation,
    bytes32 matchId
  ) external;
  function claim(bytes32 matchId) external;
  function status(bytes32 matchId) external view returns (LegState);
  function coverDebt() external;
}
interface IVault {
  error Unauthorized();
  error InsufficientFreeBalance();
  function owner() external view returns (address);
  function router() external view returns (address);
  function token() external view returns (address);
  function reserved() external view returns (uint256);
  function freeBalance() external view returns (uint256);
  function withdraw(address recipient, uint256 amount) external;
  function reserve(bytes32 id, address recipient, uint256 amount) external;
  function release(bytes32 id) external;
  function pay(bytes32 id) external;
}
enum Readiness {
  UNREGISTERED,
  SUBSCRIBING,
  INITIALIZING,
  READY,
  NEEDS_RECONCILIATION
}
struct ChainView {
  uint256 chainId;
  address router;
  address token;
  address merchantVault;
  address makerVault;
  uint256 generation;
  Readiness readiness;
  bool accepted;
  bool sweepEnabled;
  uint256 merchantBalance;
  uint256 makerBalance;
  uint256 merchantReserved;
  uint256 makerReserved;
}
interface ICoordinator {
  function configuration()
    external
    view
    returns (
      uint256 revision,
      bool paused,
      uint256 preferredChainId,
      uint256 gross,
      uint256 threshold
    );
  function participants()
    external
    view
    returns (address merchant, address maker, address operator);
  function chainIds() external view returns (uint256[] memory);
  function chainView(uint256 chainId) external view returns (ChainView memory);
  function activeMatch() external view returns (bytes32);
  function getMatch(
    bytes32 id
  )
    external
    view
    returns (
      MatchTerms memory,
      MatchState,
      Decision,
      LegState sourceState,
      LegState destinationState
    );

  error Unauthorized();
  error InvalidConfiguration();
  error ActiveMatch();
  event MatchOpened(bytes32 indexed matchId, MatchTerms terms);
  event DecisionRecorded(bytes32 indexed matchId, Decision decision);
  event MatchFinished(bytes32 indexed matchId, MatchState state);
  function registerChain(
    uint256 chainId,
    address router,
    address token
  ) external;
  function setPaused(bool paused) external;
  function configure(
    uint256 preferredChainId,
    uint256 gross,
    uint256 threshold,
    uint256[] calldata accepted,
    uint256[] calldata sweepEnabled
  ) external;
  function reconcile(uint256 chainId) external;
  function expire() external;
  function retryDecision() external;
  function requestStatus() external;
  function coverDebt() external;
}
contract ProtocolCodec {
  function hashMatch(
    MatchTerms calldata terms
  ) external pure returns (bytes32) {
    return Protocol.hash(terms);
  }
}
