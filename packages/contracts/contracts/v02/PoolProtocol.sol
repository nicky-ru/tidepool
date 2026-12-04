// SPDX-License-Identifier: MIT
pragma solidity 0.8.29;

import {MessageHashUtils} from '@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol';

struct MatchTerms {
  bytes32 deploymentId;
  uint256 coordinatorChainId;
  address coordinator;
  bytes32 poolId;
  bytes32 merchantId;
  bytes32 participantId;
  uint8 authorizationKind;
  bytes32 authorizationDigest;
  uint256 intentNonce;
  uint256 policyRevision;
  uint256 sourceChainId;
  address sourceRouter;
  address sourceToken;
  address sourceVault;
  address sourcePoolVault;
  uint256 sourceOperatingFloor;
  uint256 destinationChainId;
  address destinationRouter;
  address destinationToken;
  address destinationPoolVault;
  address destinationRecipient;
  address operatorRecipient;
  uint256 grossDebit;
  uint256 netCredit;
  uint256 operatorFee;
  uint256 poolFee;
  uint256 quoteExpiresAt;
  uint256 prepareDeadline;
}
struct TreasuryIntent {
  bytes32 deploymentId;
  uint256 coordinatorChainId;
  address coordinator;
  bytes32 merchantId;
  bytes32 poolId;
  bytes32 participantId;
  uint8 authorizationKind;
  uint256 sourceChainId;
  address sourceToken;
  address sourceVault;
  uint256 destinationChainId;
  address destinationToken;
  address destinationRecipient;
  uint256 grossDebitCap;
  uint256 minimumNetPayout;
  uint256 maximumTotalFee;
  uint256 expiresAt;
  uint256 intentNonce;
  bytes32 quoteTermsDigest;
}
struct IntentLimits {
  uint256 grossDebitCap;
  uint256 minimumNetPayout;
  uint256 maximumTotalFee;
  uint256 expiresAt;
}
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
struct Deposit {
  bytes32 id;
  address maker;
  uint256 amount;
  uint256 minimum;
  uint256 sequence;
}
struct ExitClaim {
  bytes32 id;
  address maker;
  uint256 amount;
}
struct Barrier {
  uint256 epoch;
  uint256 cash;
  uint256 free;
  uint256 priorClaims;
  uint256 fees;
  uint256 poolFeesEarned;
  bool deficit;
  Deposit[] deposits;
}
struct Allocation {
  uint256 epoch;
  bytes32[] accepted;
  ExitClaim[] claims;
}
struct LegReceipt {
  address vault;
  address recipient;
  uint256 amount;
  LegState state;
  bool allocated;
}
interface IPoolRouter {
  function prepareStanding(
    address sender,
    MatchTerms calldata terms,
    uint256 threshold
  ) external;
  function prepare(address sender, MatchTerms calldata terms) external;
  function decide(
    address sender,
    MatchTerms calldata terms,
    Decision d
  ) external;
  function allocateSource(address sender, MatchTerms calldata terms) external;
  function report(address sender, MatchTerms calldata terms) external;
  function snapshot(address sender, address vault, uint256 generation) external;
  function seal(address sender, bytes32 pool, uint256 epoch) external;
  function applyEpoch(
    address sender,
    bytes32 pool,
    Allocation calldata allocation
  ) external;
}
interface IPoolCoordinator {
  function operator() external view returns (address);
  function activeMatch(bytes32 pool) external view returns (bytes32);
  function epochMessage(
    bytes32 pool,
    uint256 chainId,
    bytes calldata payload
  ) external;
}
interface IShareRegister {
  function targets(uint256 index) external view returns (uint256);
  function coordinator() external view returns (address);
  function poolId() external view returns (bytes32);
  function chainIds(uint256 index) external view returns (uint256);
  function gated() external view returns (bool);
  function barrier(uint256 chainId, Barrier calldata b) external;
  function applied(uint256 chainId, uint256 epoch) external;
}
interface ISweepAutomator {
  function onPolicyUpdated(bytes32 merchantId) external;
  function onCoordinatorUpdate(uint256 chainId, address vault) external;
}
error Unauthorized();
error InvalidTerms();
error InvalidState();
error InsufficientFree();
error LimitExceeded();
// A full barrier must fit in one Reactive react() execution.
uint256 constant DEPOSITS_PER_EPOCH = 5;
library PoolProtocol {
  bytes32 internal constant INTENT_TYPEHASH = keccak256(
    'TreasuryIntent(bytes32 deploymentId,uint256 coordinatorChainId,address coordinator,bytes32 merchantId,bytes32 poolId,bytes32 participantId,uint8 authorizationKind,uint256 sourceChainId,address sourceToken,address sourceVault,uint256 destinationChainId,address destinationToken,address destinationRecipient,uint256 grossDebitCap,uint256 minimumNetPayout,uint256 maximumTotalFee,uint256 expiresAt,uint256 intentNonce,bytes32 quoteTermsDigest)'
  );
  function merchantId(
    bytes32 deploymentId,
    address owner
  ) internal pure returns (bytes32) {
    return keccak256(abi.encode(deploymentId, owner));
  }
  function hash(MatchTerms memory t) internal pure returns (bytes32) {
    return keccak256(abi.encode(keccak256('Reactive402.Match.v2'), t));
  }
  function standingDigest(MatchTerms memory t) internal pure returns (bytes32) {
    t.authorizationDigest = bytes32(0);
    bytes32 quote = keccak256(abi.encode(keccak256('Reactive402.Quote.v2'), t));
    return
      keccak256(abi.encode(keccak256('Reactive402.PolicyIntent.v2'), quote));
  }
  function digest(
    MatchTerms memory t,
    IntentLimits memory limits
  ) internal pure returns (bytes32) {
    TreasuryIntent memory i;
    i.deploymentId = t.deploymentId;
    i.coordinatorChainId = t.coordinatorChainId;
    i.coordinator = t.coordinator;
    i.merchantId = t.merchantId;
    i.poolId = t.poolId;
    i.participantId = t.participantId;
    i.authorizationKind = t.authorizationKind;
    i.sourceChainId = t.sourceChainId;
    i.sourceToken = t.sourceToken;
    i.sourceVault = t.sourceVault;
    i.destinationChainId = t.destinationChainId;
    i.destinationToken = t.destinationToken;
    i.destinationRecipient = t.destinationRecipient;
    i.grossDebitCap = limits.grossDebitCap;
    i.minimumNetPayout = limits.minimumNetPayout;
    i.maximumTotalFee = limits.maximumTotalFee;
    i.expiresAt = limits.expiresAt;
    i.intentNonce = t.intentNonce;
    t.authorizationDigest = bytes32(0);
    i.quoteTermsDigest = keccak256(
      abi.encode(keccak256('Reactive402.Quote.v2'), t)
    );
    bytes32 domain = keccak256(
      abi.encode(
        keccak256(
          'EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)'
        ),
        keccak256('Reactive402 Treasury Intent'),
        keccak256('2'),
        t.sourceChainId,
        t.sourceRouter
      )
    );
    return
      MessageHashUtils.toTypedDataHash(
        domain,
        keccak256(abi.encode(INTENT_TYPEHASH, i))
      );
  }
}
