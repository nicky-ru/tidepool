// SPDX-License-Identifier: MIT
pragma solidity 0.8.29;
import {IOmniFunding} from '../Router.sol';

import {IERC20} from '@openzeppelin/contracts/token/ERC20/IERC20.sol';
import {ReentrancyGuard} from '@openzeppelin/contracts/utils/ReentrancyGuard.sol';
import {Vault} from '../Vault.sol';
import {AbstractPayer} from '../../vendor/reactive-lib-omni/src/base/AbstractPayer.sol';
import {IPayable} from '../../vendor/reactive-lib-omni/src/interfaces/IPayable.sol';
import {PoolVault} from './PoolVault.sol';
import {
  MatchTerms,
  PoolProtocol,
  Decision,
  LegState,
  Allocation,
  Barrier,
  LegReceipt,
  Unauthorized,
  InvalidTerms,
  InvalidState,
  LimitExceeded
} from './PoolProtocol.sol';

contract PooledRouter is AbstractPayer, ReentrancyGuard {
  bytes32 public immutable deploymentId;
  uint256 public immutable coordinatorChainId;
  address public immutable coordinator;
  address public immutable token;
  address public immutable operator;
  uint256 public merchants;
  mapping(bytes32 => address) public poolVault;
  mapping(bytes32 => uint256) public inventoryFloor;
  mapping(bytes32 => address) public merchantVault;
  mapping(address => bytes32) public canonicalMerchant;
  mapping(address => bytes32) public vaultParticipant;
  mapping(address => bool) public admittedVault;
  mapping(bytes32 => LegReceipt) public legs;
  mapping(bytes32 => bool) public paused;
  event Evidence(
    bytes32 deploymentId,
    address token,
    address vault,
    bytes32 subject,
    uint8 kind,
    bytes data
  );
  event VaultAdmitted(bytes32 indexed subject, address vault, bool pool);
  event MerchantVaultCreated(
    bytes32 indexed merchantId,
    address indexed owner,
    address vault
  );
  event SourceAllocated(
    bytes32 indexed matchId,
    bytes32 indexed poolId,
    address sourcePoolVault,
    uint256 gross,
    uint256 operatorFee,
    uint256 poolFee,
    address recipient
  );
  constructor(
    bytes32 dep,
    uint256 cc,
    address coord,
    address token_,
    address proxy,
    address operator_
  ) AbstractPayer(IPayable(payable(proxy))) {
    if (
      dep == 0 ||
      cc == 0 ||
      cc == block.chainid ||
      coord == address(0) ||
      token_ == address(0) ||
      proxy == address(0) ||
      operator_ == address(0)
    ) revert InvalidTerms();
    deploymentId = dep;
    coordinatorChainId = cc;
    coordinator = coord;
    token = token_;
    operator = operator_;
  }
  modifier callback(address sender) {
    if (msg.sender != address(_SERVICE_PROVIDER) || sender != coordinator)
      revert Unauthorized();
    _;
  }
  modifier admin() {
    if (msg.sender != operator) revert Unauthorized();
    _;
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
  function admitPool(bytes32 id, address vault, uint256 floor) external admin {
    PoolVault v = PoolVault(vault);
    if (
      poolVault[id] != address(0) ||
      admittedVault[vault] ||
      v.router() != address(this) ||
      v.poolId() != id ||
      address(v.token()) != token
    ) revert InvalidTerms();
    poolVault[id] = vault;
    inventoryFloor[id] = floor;
    admittedVault[vault] = true;
    emit VaultAdmitted(id, vault, true);
  }
  mapping(bytes32 => address) public correctiveVault;
  mapping(bytes32 => uint256) public correctiveTarget;
  function setCorrectiveTarget(bytes32 pool, uint256 target) external admin {
    if (poolVault[pool] == address(0)) revert InvalidTerms();
    correctiveTarget[pool] = target;
  }
  function admitCorrective(bytes32 participant, address vault) external admin {
    if (correctiveVault[participant] != address(0)) revert InvalidTerms();
    _admitSource(participant, vault);
    correctiveVault[participant] = vault;
    emit VaultAdmitted(participant, vault, false);
  }
  function admitMerchant(
    bytes32 id,
    bytes32 participant,
    address vault
  ) external admin {
    if (
      id == 0 ||
      id == PoolProtocol.merchantId(deploymentId, Vault(vault).owner()) ||
      merchantVault[id] != address(0)
    ) revert InvalidTerms();
    _admitSource(participant, vault);
    merchantVault[id] = vault;
    emit VaultAdmitted(id, vault, false);
  }
  function createMerchantVault() external returns (address vault) {
    return _createMerchantVault(msg.sender);
  }
  function createMerchantVaultFor(
    address owner
  ) external returns (address vault) {
    return _createMerchantVault(owner);
  }
  function predictMerchantVault(address owner) external view returns (address) {
    if (owner == address(0)) revert InvalidTerms();
    bytes32 salt = PoolProtocol.merchantId(deploymentId, owner);
    bytes32 initCodeHash = keccak256(
      abi.encodePacked(
        type(Vault).creationCode,
        abi.encode(owner, address(this), token)
      )
    );
    return
      address(
        uint160(
          uint256(
            keccak256(
              abi.encodePacked(bytes1(0xff), address(this), salt, initCodeHash)
            )
          )
        )
      );
  }
  function _createMerchantVault(address owner) private returns (address vault) {
    if (owner == address(0)) revert InvalidTerms();
    bytes32 id = PoolProtocol.merchantId(deploymentId, owner);
    if (merchantVault[id] != address(0)) revert InvalidState();
    vault = address(new Vault{salt: id}(owner, address(this), token));
    merchantVault[id] = vault;
    canonicalMerchant[vault] = id;
    vaultParticipant[vault] = id;
    admittedVault[vault] = true;
    emit MerchantVaultCreated(id, owner, vault);
  }
  function _admitSource(bytes32 participant, address vault) private {
    Vault v = Vault(vault);
    if (
      participant == 0 ||
      admittedVault[vault] ||
      v.router() != address(this) ||
      v.token() != token
    ) revert InvalidTerms();
    if (++merchants > 16) revert LimitExceeded();
    vaultParticipant[vault] = participant;
    admittedVault[vault] = true;
  }
  function withdrawFromVault(
    address recipient,
    uint256 amount
  ) external nonReentrant {
    if (vaultParticipant[msg.sender] == 0) revert Unauthorized();
    Vault(msg.sender).withdrawFree(recipient, amount);
    // Ordinary withdrawals from factory vaults never trigger a Reactive reaction.
    if (canonicalMerchant[msg.sender] == 0) _snapshot(msg.sender, 0);
  }
  function snapshot(
    address sender,
    address vault,
    uint256 generation
  ) external callback(sender) {
    if (!admittedVault[vault]) revert InvalidTerms();
    _snapshot(vault, generation);
  }
  function _snapshot(address vault, uint256 generation) private {
    uint256 free =
      vaultParticipant[vault] != 0
        ? Vault(vault).freeBalance()
        : PoolVault(vault).freeBalance();
    _emit(
      vault,
      canonicalMerchant[vault],
      0,
      abi.encode(generation, IERC20(token).balanceOf(vault), free)
    );
  }
  function _validate(MatchTerms calldata t) private view returns (bool source) {
    source = t.sourceChainId == block.chainid;
    if (
      t.deploymentId != deploymentId ||
      t.coordinator != coordinator ||
      t.coordinatorChainId != coordinatorChainId ||
      t.sourceChainId == t.destinationChainId ||
      t.grossDebit != t.netCredit + t.operatorFee + t.poolFee ||
      t.netCredit == 0 ||
      t.operatorRecipient == address(0) ||
      t.destinationRecipient == address(0)
    ) revert InvalidTerms();
    address pv = poolVault[t.poolId];
    if (pv == address(0)) revert InvalidTerms();
    if (source) {
      address payer =
        t.authorizationKind == 2
          ? correctiveVault[t.participantId]
          : merchantVault[t.merchantId];
      if (
        t.sourceRouter != address(this) ||
        t.sourceToken != token ||
        t.sourcePoolVault != pv ||
        payer != t.sourceVault ||
        vaultParticipant[t.sourceVault] != t.participantId
      ) revert InvalidTerms();
    } else if (
      t.destinationChainId != block.chainid ||
      t.destinationRouter != address(this) ||
      t.destinationToken != token ||
      t.destinationPoolVault != pv
    ) revert InvalidTerms();
  }
  function prepare(
    address sender,
    MatchTerms calldata t
  ) external callback(sender) nonReentrant {
    if (t.authorizationKind == 1) revert InvalidTerms();
    _prepare(t, 0);
  }
  function prepareStanding(
    address sender,
    MatchTerms calldata t,
    uint256 threshold
  ) external callback(sender) nonReentrant {
    if (t.authorizationKind != 1) revert InvalidTerms();
    _prepare(t, threshold);
  }
  function _prepare(MatchTerms calldata t, uint256 threshold) private {
    bool src = _validate(t);
    bytes32 id = PoolProtocol.hash(t);
    LegReceipt storage leg = legs[id];
    if (leg.state == LegState.UNKNOWN) {
      _bind(leg, t, src);
      leg.state = LegState.REJECTED;
      if (
        block.timestamp < t.prepareDeadline &&
        !paused[t.poolId] &&
        _improves(t, src)
      ) {
        if (src) {
          PoolVault p = PoolVault(t.sourcePoolVault);
          if (
            p.epoch() == p.appliedEpoch() &&
            p.cash() >= p.accountedCash() &&
            Vault(leg.vault).freeBalance() >= threshold &&
            Vault(leg.vault).freeBalance() >=
              t.grossDebit + t.sourceOperatingFloor
          ) {
            Vault(leg.vault).reserve(id, leg.recipient, leg.amount);
            leg.state = LegState.PREPARED;
          }
        } else {
          try
            PoolVault(leg.vault).reserve(leg.amount, inventoryFloor[t.poolId])
          {
            leg.state = LegState.PREPARED;
          } catch {}
        }
      }
    }
    _leg(id, leg);
    _snapshot(leg.vault, 0);
  }
  function _improves(
    MatchTerms calldata t,
    bool source
  ) private view returns (bool) {
    if (t.authorizationKind != 2) return true;
    uint256 target = correctiveTarget[t.poolId];
    uint256 free = PoolVault(poolVault[t.poolId]).freeBalance();
    return
      target != 0 &&
      (
        source
          ? free + t.grossDebit - t.operatorFee <= target
          : free >= target + t.netCredit
      );
  }
  function decide(
    address sender,
    MatchTerms calldata t,
    Decision d
  ) external callback(sender) nonReentrant {
    bool src = _validate(t);
    bytes32 id = PoolProtocol.hash(t);
    LegReceipt storage leg = legs[id];
    if (d == Decision.CANCEL) {
      if (leg.state == LegState.UNKNOWN) _bind(leg, t, src);
      if (leg.state == LegState.PREPARED) {
        if (src) Vault(leg.vault).release(id);
        else PoolVault(leg.vault).release(leg.amount);
      }
      if (leg.state == LegState.PAID || leg.state == LegState.COMMITTED_UNPAID)
        revert InvalidState();
      leg.state = LegState.CANCELLED;
    } else if (d == Decision.COMMIT) {
      if (leg.state == LegState.PREPARED) {
        leg.state = LegState.COMMITTED_UNPAID;
        _attempt(id, leg);
      } else if (
        leg.state != LegState.COMMITTED_UNPAID && leg.state != LegState.PAID
      ) revert InvalidState();
    } else revert InvalidTerms();
    _leg(id, leg);
    _snapshot(leg.vault, 0);
    if (src) _snapshot(t.sourcePoolVault, 0);
  }
  function claim(bytes32 id) external nonReentrant {
    LegReceipt storage l = legs[id];
    if (l.state != LegState.COMMITTED_UNPAID) revert InvalidState();
    if (msg.sender != operator && msg.sender != l.recipient)
      revert Unauthorized();
    _attempt(id, l);
    _leg(id, l);
    _snapshot(l.vault, 0);
    if (vaultParticipant[l.vault] != 0) _snapshot(l.recipient, 0);
  }
  function _attempt(bytes32 id, LegReceipt storage l) private {
    try this.payBound(id) {
      l.state = LegState.PAID;
    } catch {}
  }
  // Atomic subtransaction preserves the committed claim on any ERC-20 failure.
  function payBound(bytes32 id) external {
    if (msg.sender != address(this)) revert Unauthorized();
    LegReceipt storage l = legs[id];
    if (vaultParticipant[l.vault] != 0) {
      Vault(l.vault).pay(id);
      PoolVault(l.recipient).creditSource(l.amount);
    } else PoolVault(l.vault).payPayout(l.recipient, l.amount);
  }
  function allocateSource(
    address sender,
    MatchTerms calldata t
  ) external callback(sender) nonReentrant {
    if (!_validate(t)) revert InvalidTerms();
    bytes32 id = PoolProtocol.hash(t);
    LegReceipt storage l = legs[id];
    if (l.state != LegState.PAID) revert InvalidState();
    if (!l.allocated) {
      l.allocated = true;
      PoolVault(t.sourcePoolVault).allocate(
        id,
        t.operatorRecipient,
        t.grossDebit,
        t.operatorFee,
        t.poolFee
      );
      emit SourceAllocated(
        id,
        t.poolId,
        t.sourcePoolVault,
        t.grossDebit,
        t.operatorFee,
        t.poolFee,
        t.operatorRecipient
      );
    }
    _leg(id, l);
    _snapshot(t.sourcePoolVault, 0);
  }
  function report(
    address sender,
    MatchTerms calldata t
  ) external callback(sender) {
    bool src = _validate(t);
    bytes32 id = PoolProtocol.hash(t);
    LegReceipt memory l = legs[id];
    if (l.state != LegState.UNKNOWN) _leg(id, l);
    _snapshot(src ? t.sourceVault : t.destinationPoolVault, 0);
    if (src) _snapshot(t.sourcePoolVault, 0);
  }
  function seal(
    address sender,
    bytes32 pool,
    uint256 epoch
  ) external callback(sender) {
    address v = poolVault[pool];
    Barrier memory b = PoolVault(v).seal(epoch);
    _emit(v, pool, 2, abi.encode(b));
  }
  function applyEpoch(
    address sender,
    bytes32 pool,
    Allocation calldata allocation
  ) external callback(sender) {
    address v = poolVault[pool];
    PoolVault(v).applyAllocation(allocation);
    _emit(v, pool, 3, abi.encode(allocation.epoch));
    _snapshot(v, 0);
  }
  function _bind(
    LegReceipt storage l,
    MatchTerms calldata t,
    bool source
  ) private {
    l.vault = source ? t.sourceVault : t.destinationPoolVault;
    l.recipient = source ? t.sourcePoolVault : t.destinationRecipient;
    l.amount = source ? t.grossDebit : t.netCredit;
  }
  function _leg(bytes32 id, LegReceipt memory l) private {
    _emit(l.vault, id, 1, abi.encode(l));
  }
  function _emit(
    address vault,
    bytes32 subject,
    uint8 kind,
    bytes memory data
  ) private {
    emit Evidence(deploymentId, token, vault, subject, kind, data);
  }
}
