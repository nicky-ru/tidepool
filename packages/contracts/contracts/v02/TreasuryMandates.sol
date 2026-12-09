// SPDX-License-Identifier: MIT
pragma solidity 0.8.29;
import {ECDSA} from '@openzeppelin/contracts/utils/cryptography/ECDSA.sol';
import {MessageHashUtils} from '@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol';
import {
  MatchTerms,
  PoolProtocol,
  IntentLimits,
  InvalidTerms,
  Unauthorized
} from './PoolProtocol.sol';

interface IMandateRegistry {
  function deploymentId() external view returns (bytes32);
  function merchants(
    bytes32 id
  ) external view returns (bytes32 participant, address owner);
  function merchantVaults(
    bytes32 id,
    uint256 chain
  ) external view returns (address);
  function poolVaults(
    bytes32 pool,
    uint256 chain
  ) external view returns (address);
  function notifyPolicyUpdated(bytes32 merchant) external;
}
/// @notice Owner-configured authority for new work in this deployment. Each source
/// chooses its own exact lot, destination, beneficiaries, reserve floor and ceiling.
contract TreasuryMandates {
  bytes32 private constant DOMAIN_TYPEHASH = keccak256(
    'EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)'
  );
  bytes32 private constant NAME_HASH = keccak256(
    'Reactive402 Treasury Mandates'
  );
  bytes32 private constant VERSION_HASH = keccak256('2');
  bytes32 public constant SOURCE_RULE_TYPEHASH = keccak256(
    'SourceRule(bytes32 poolId,uint256 sourceChainId,address sourceVault,uint256 destinationChainId,address destinationRecipient,address operatorRecipient,uint256 accumulationThreshold,uint256 operatingFloor,uint256 grossLot,uint256 minimumNet,uint256 maximumFee,uint256 expiresAt)'
  );
  bytes32 public constant SET_POLICY_TYPEHASH = keccak256(
    'SetPolicy(bytes32 deploymentId,bytes32 merchant,uint256 expectedRevision,SourceRule[] rules,uint256 deadline)SourceRule(bytes32 poolId,uint256 sourceChainId,address sourceVault,uint256 destinationChainId,address destinationRecipient,address operatorRecipient,uint256 accumulationThreshold,uint256 operatingFloor,uint256 grossLot,uint256 minimumNet,uint256 maximumFee,uint256 expiresAt)'
  );
  address public immutable coordinator;
  struct SourceRule {
    bytes32 poolId;
    uint256 sourceChainId;
    address sourceVault;
    uint256 destinationChainId;
    address destinationRecipient;
    address operatorRecipient;
    uint256 accumulationThreshold;
    uint256 operatingFloor;
    uint256 grossLot;
    uint256 minimumNet;
    uint256 maximumFee;
    uint256 expiresAt;
  }
  mapping(bytes32 => uint256) public revision;
  mapping(bytes32 => mapping(uint256 => SourceRule)) private rules;
  mapping(bytes32 => mapping(uint256 => uint256)) private ruleRevision;
  event PolicyUpdated(
    bytes32 indexed merchantId,
    uint256 indexed revision,
    SourceRule[] rules
  );
  constructor() {
    coordinator = msg.sender;
  }
  function domainSeparator() public view returns (bytes32) {
    return
      keccak256(
        abi.encode(
          DOMAIN_TYPEHASH,
          NAME_HASH,
          VERSION_HASH,
          block.chainid,
          address(this)
        )
      );
  }
  function policyDigest(
    bytes32 merchant,
    uint256 expectedRevision,
    SourceRule[] calldata update,
    uint256 deadline
  ) public view returns (bytes32) {
    bytes32[] memory ruleHashes = new bytes32[](update.length);
    for (uint256 i; i < update.length; ++i) {
      SourceRule calldata r = update[i];
      ruleHashes[i] = keccak256(
        abi.encode(
          SOURCE_RULE_TYPEHASH,
          r.poolId,
          r.sourceChainId,
          r.sourceVault,
          r.destinationChainId,
          r.destinationRecipient,
          r.operatorRecipient,
          r.accumulationThreshold,
          r.operatingFloor,
          r.grossLot,
          r.minimumNet,
          r.maximumFee,
          r.expiresAt
        )
      );
    }
    bytes32 structHash = keccak256(
      abi.encode(
        SET_POLICY_TYPEHASH,
        IMandateRegistry(coordinator).deploymentId(),
        merchant,
        expectedRevision,
        keccak256(abi.encodePacked(ruleHashes)),
        deadline
      )
    );
    return MessageHashUtils.toTypedDataHash(domainSeparator(), structHash);
  }
  function setPolicy(
    bytes32 merchant,
    uint256 expectedRevision,
    SourceRule[] calldata update
  ) external {
    _setPolicy(msg.sender, merchant, expectedRevision, update);
  }
  function setPolicyBySig(
    bytes32 merchant,
    uint256 expectedRevision,
    SourceRule[] calldata update,
    uint256 deadline,
    bytes calldata signature
  ) external {
    if (deadline <= block.timestamp) revert InvalidTerms();
    address signer = ECDSA.recover(
      policyDigest(merchant, expectedRevision, update, deadline),
      signature
    );
    _setPolicy(signer, merchant, expectedRevision, update);
  }
  function _setPolicy(
    address actor,
    bytes32 merchant,
    uint256 expectedRevision,
    SourceRule[] calldata update
  ) private {
    IMandateRegistry registry = IMandateRegistry(coordinator);
    (, address owner) = registry.merchants(merchant);
    bool derived =
      merchant == PoolProtocol.merchantId(registry.deploymentId(), actor);
    if (
      actor == address(0) ||
      (actor != owner && !(owner == address(0) && derived))
    ) revert Unauthorized();
    if (expectedRevision != revision[merchant] || update.length > 2)
      revert InvalidTerms();
    uint256 next = ++revision[merchant];
    for (uint256 i; i < update.length; ++i) {
      SourceRule calldata r = update[i];
      address bound = registry.merchantVaults(merchant, r.sourceChainId);
      if (
        r.sourceChainId == r.destinationChainId ||
        r.sourceVault == address(0) ||
        ((!derived || bound != address(0)) && bound != r.sourceVault) ||
        registry.poolVaults(r.poolId, r.sourceChainId) == address(0) ||
        registry.poolVaults(r.poolId, r.destinationChainId) == address(0) ||
        r.destinationRecipient == address(0) ||
        r.operatorRecipient == address(0) ||
        r.grossLot == 0 ||
        r.minimumNet == 0 ||
        r.minimumNet > r.grossLot ||
        r.expiresAt <= block.timestamp ||
        ruleRevision[merchant][r.sourceChainId] == next
      ) revert InvalidTerms();
      rules[merchant][r.sourceChainId] = r;
      ruleRevision[merchant][r.sourceChainId] = next;
    }
    emit PolicyUpdated(merchant, next, update);
    try registry.notifyPolicyUpdated(merchant) {} catch {}
  }
  function authorizesEnrollment(
    bytes32 merchant,
    uint256 chain,
    address vault
  ) external view returns (bool) {
    uint256 current = revision[merchant];
    SourceRule storage rule = rules[merchant][chain];
    return
      current != 0 &&
      ruleRevision[merchant][chain] == current &&
      rule.sourceVault == vault &&
      rule.expiresAt > block.timestamp;
  }
  function sourceRule(
    bytes32 merchant,
    uint256 chain
  ) external view returns (uint256 configuredRevision, SourceRule memory rule) {
    return (ruleRevision[merchant][chain], rules[merchant][chain]);
  }
  function verify(
    MatchTerms calldata t,
    IntentLimits calldata l,
    bytes calldata signature,
    address signer
  ) external view returns (uint256 threshold) {
    if (t.authorizationKind != 1) {
      if (
        t.policyRevision != 0 ||
        t.grossDebit > l.grossDebitCap ||
        t.netCredit < l.minimumNetPayout ||
        t.operatorFee + t.poolFee > l.maximumTotalFee ||
        t.prepareDeadline > l.expiresAt
      ) revert InvalidTerms();
      if (
        t.authorizationDigest != PoolProtocol.digest(t, l) ||
        ECDSA.recover(t.authorizationDigest, signature) != signer
      ) revert Unauthorized();
      return 0;
    }
    SourceRule storage r = rules[t.merchantId][t.sourceChainId];
    if (
      t.policyRevision == 0 ||
      t.policyRevision != revision[t.merchantId] ||
      t.policyRevision != ruleRevision[t.merchantId][t.sourceChainId] ||
      t.poolId != r.poolId ||
      t.sourceVault != r.sourceVault ||
      t.destinationChainId != r.destinationChainId ||
      t.destinationRecipient != r.destinationRecipient ||
      t.operatorRecipient != r.operatorRecipient ||
      t.sourceOperatingFloor != r.operatingFloor ||
      t.grossDebit != r.grossLot ||
      t.netCredit < r.minimumNet ||
      t.operatorFee + t.poolFee > r.maximumFee ||
      t.prepareDeadline > r.expiresAt ||
      signature.length != 0
    ) revert InvalidTerms();
    if (t.authorizationDigest != PoolProtocol.standingDigest(t))
      revert Unauthorized();
    return r.accumulationThreshold;
  }
}
