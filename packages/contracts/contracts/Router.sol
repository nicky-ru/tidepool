// SPDX-License-Identifier: MIT
pragma solidity 0.8.29;

import {IERC20} from '@openzeppelin/contracts/token/ERC20/IERC20.sol';
import {ReentrancyGuard} from '@openzeppelin/contracts/utils/ReentrancyGuard.sol';
import {AbstractCallback} from '../vendor/reactive-lib-omni/src/base/AbstractCallback.sol';
import {IPayable} from '../vendor/reactive-lib-omni/src/interfaces/IPayable.sol';
import {
  IRouter,
  MatchTerms,
  LegState,
  Decision,
  Protocol
} from './interfaces/Protocol.sol';
import {Vault} from './Vault.sol';

/// @dev Additional provider interfaces documented in Reactive Omni Economy.
interface IOmniFunding {
  function reserves(address account) external view returns (uint256);
  function depositTo(address account) external payable;
}

contract Router is IRouter, AbstractCallback, ReentrancyGuard {
  struct Leg {
    LegState state;
    address payer;
    address recipient;
    uint256 amount;
  }

  address public immutable token;
  address public immutable merchant;
  address public immutable maker;
  address public immutable operator;
  uint256 public immutable coordinatorChainId;
  address public merchantVault;
  address public makerVault;
  uint256 public generation;
  mapping(bytes32 => Leg) private legs;

  constructor(
    address callbackProxy_,
    address coordinator_,
    uint256 coordinatorChainId_,
    address token_,
    address merchant_,
    address maker_,
    address operator_
  ) payable AbstractCallback(IPayable(payable(callbackProxy_)), coordinator_) {
    if (
      callbackProxy_ == address(0) ||
      coordinator_ == address(0) ||
      coordinatorChainId_ == 0 ||
      token_ == address(0) ||
      merchant_ == address(0) ||
      maker_ == address(0) ||
      merchant_ == maker_ ||
      operator_ == address(0)
    ) revert InvalidTerms();
    token = token_;
    merchant = merchant_;
    maker = maker_;
    operator = operator_;
    coordinatorChainId = coordinatorChainId_;
  }

  modifier onlyParticipant() {
    if (msg.sender != merchant && msg.sender != maker && msg.sender != operator)
      revert Unauthorized();
    _;
  }

  function createVault()
    external
    override
    nonReentrant
    returns (address vault)
  {
    if (msg.sender == merchant) {
      if (merchantVault != address(0)) revert InvalidState();
      merchantVault = address(new Vault(merchant, address(this), token));
      vault = merchantVault;
    } else if (msg.sender == maker) {
      if (makerVault != address(0)) revert InvalidState();
      makerVault = address(new Vault(maker, address(this), token));
      vault = makerVault;
    } else revert Unauthorized();
    emit Registered(merchantVault, makerVault);
  }

  function announce() external override onlyParticipant nonReentrant {
    emit Registered(merchantVault, makerVault);
  }

  function status(bytes32 id) external view override returns (LegState) {
    return legs[id].state;
  }
  function entitlement(bytes32 id) external view returns (Leg memory) {
    return legs[id];
  }

  function prepare(
    address coordinator_,
    MatchTerms calldata terms
  )
    external
    override
    onlyServiceProvider
    onlyCallbackSender(coordinator_)
    nonReentrant
  {
    (bytes32 id, address payer, address recipient, uint256 amount) = _validate(
      terms
    );
    Leg storage leg = legs[id];
    if (leg.state == LegState.UNKNOWN) {
      leg.payer = payer;
      leg.recipient = recipient;
      leg.amount = amount;
      if (
        generation == 0 ||
        block.timestamp >= terms.deadline ||
        Vault(payer).freeBalance() < amount
      ) {
        leg.state = LegState.REJECTED;
      } else {
        Vault(payer).reserve(id, recipient, amount);
        leg.state = LegState.PREPARED;
      }
    }
    _report(id);
  }

  function decide(
    address coordinator_,
    MatchTerms calldata terms,
    Decision decision
  )
    external
    override
    onlyServiceProvider
    onlyCallbackSender(coordinator_)
    nonReentrant
  {
    (bytes32 id, address payer, address recipient, uint256 amount) = _validate(
      terms
    );
    Leg storage leg = legs[id];
    if (decision == Decision.CANCEL) {
      if (leg.state == LegState.COMMITTED_UNPAID || leg.state == LegState.PAID)
        revert InvalidState();
      if (leg.state == LegState.PREPARED) Vault(leg.payer).release(id);
      // Preserve complete local entitlement terms even for a pre-prepare tombstone.
      leg.payer = payer;
      leg.recipient = recipient;
      leg.amount = amount;
      leg.state = LegState.CANCELLED;
    } else if (decision == Decision.COMMIT) {
      if (
        leg.state != LegState.PREPARED &&
        leg.state != LegState.COMMITTED_UNPAID &&
        leg.state != LegState.PAID
      ) revert InvalidState();
      if (leg.state != LegState.PAID) {
        leg.state = LegState.COMMITTED_UNPAID;
        _attemptPayout(id);
      }
    } else revert InvalidState();
    _report(id);
  }

  function requestReport(
    address coordinator_,
    uint256 requestedGeneration,
    bytes32 id
  )
    external
    override
    onlyServiceProvider
    onlyCallbackSender(coordinator_)
    nonReentrant
  {
    if (requestedGeneration > generation) generation = requestedGeneration;
    _report(id);
  }

  function claim(bytes32 id) external override onlyParticipant nonReentrant {
    if (
      legs[id].state != LegState.COMMITTED_UNPAID &&
      legs[id].state != LegState.PAID
    ) revert InvalidState();
    if (legs[id].state == LegState.COMMITTED_UNPAID) _attemptPayout(id);
    _report(id);
  }

  /// @notice Entry point from the owner-authenticated vault withdrawal wrapper.
  /// The router stays locked across transfer and fresh paired accounting report.
  function withdrawFromVault(
    address recipient,
    uint256 amount
  ) external nonReentrant {
    if (msg.sender != merchantVault && msg.sender != makerVault)
      revert Unauthorized();
    Vault(msg.sender).withdrawFree(recipient, amount);
    _report(bytes32(0));
  }

  function coverDebt() external override onlyParticipant nonReentrant {
    _coverDebt();
  }

  /// @notice Credits provider reserves, settling provider debt before adding reserve.
  function fundReserve() external payable nonReentrant {
    IOmniFunding(address(_SERVICE_PROVIDER)).depositTo{value: msg.value}(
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
      IOmniFunding(address(_SERVICE_PROVIDER)).reserves(address(this)),
      _SERVICE_PROVIDER.debt(address(this))
    );
  }

  function _attemptPayout(bytes32 id) private {
    Leg storage leg = legs[id];
    // The external Vault call creates a rollback boundary. Failure never erases
    // the router's durable committed entitlement, and does not release funds.
    try Vault(leg.payer).pay(id) {
      leg.state = LegState.PAID;
    } catch {}
  }

  function _report(bytes32 id) private {
    emit Report(
      generation,
      merchantVault,
      makerVault,
      id,
      legs[id].state,
      merchantVault == address(0) ? 0 : IERC20(token).balanceOf(merchantVault),
      makerVault == address(0) ? 0 : IERC20(token).balanceOf(makerVault)
    );
  }

  function _validate(
    MatchTerms calldata terms
  )
    private
    view
    returns (bytes32 id, address payer, address recipient, uint256 amount)
  {
    if (
      merchantVault == address(0) ||
      makerVault == address(0) ||
      terms.coordinator != _CALLBACK_SENDER ||
      terms.coordinatorChainId != coordinatorChainId ||
      terms.sourceChainId == 0 ||
      terms.destinationChainId == 0 ||
      terms.sourceChainId == terms.destinationChainId ||
      terms.sourceRouter == address(0) ||
      terms.destinationRouter == address(0) ||
      terms.sourceToken == address(0) ||
      terms.destinationToken == address(0) ||
      terms.sourceMerchant == address(0) ||
      terms.sourceMaker == address(0) ||
      terms.destinationMerchant == address(0) ||
      terms.destinationMaker == address(0) ||
      terms.sourceMerchant == terms.sourceMaker ||
      terms.destinationMerchant == terms.destinationMaker ||
      terms.gross < 5_000_000 ||
      terms.spread != 50_000 ||
      terms.net != terms.gross - terms.spread ||
      terms.nonce == 0 ||
      terms.revision == 0 ||
      terms.deadline == 0
    ) revert InvalidTerms();
    if (terms.sourceChainId == block.chainid) {
      if (
        terms.sourceRouter != address(this) ||
        terms.sourceToken != token ||
        terms.sourceMerchant != merchantVault ||
        terms.sourceMaker != makerVault
      ) revert InvalidTerms();
      payer = merchantVault;
      recipient = makerVault;
      amount = terms.gross;
    } else if (terms.destinationChainId == block.chainid) {
      if (
        terms.destinationRouter != address(this) ||
        terms.destinationToken != token ||
        terms.destinationMerchant != merchantVault ||
        terms.destinationMaker != makerVault
      ) revert InvalidTerms();
      payer = makerVault;
      recipient = merchantVault;
      amount = terms.net;
    } else revert InvalidTerms();
    id = Protocol.hash(terms);
  }
}
