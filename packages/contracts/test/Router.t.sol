// SPDX-License-Identifier: MIT
pragma solidity 0.8.29;

import {Router} from '../contracts/Router.sol';
import {Vault} from '../contracts/Vault.sol';
import {
  MatchTerms,
  Protocol,
  Decision,
  LegState
} from '../contracts/interfaces/Protocol.sol';
import {RouterTestToken} from '../contracts/router-mocks/RouterTestToken.sol';
import {RouterTestProxy} from '../contracts/router-mocks/RouterTestProxy.sol';
import {RouterActor} from '../contracts/router-mocks/RouterActor.sol';

interface RouterVm {
  function warp(uint256 timestamp) external;
  function deal(address account, uint256 balance) external;
}

contract RouterTest {
  RouterVm private constant VM = RouterVm(
    address(uint160(uint256(keccak256('hevm cheat code'))))
  );
  struct Setup {
    Router router;
    RouterTestToken token;
    RouterTestProxy proxy;
    RouterActor maker;
    Vault merchantVault;
    Vault makerVault;
    MatchTerms terms;
  }

  function _setup(bool source) private returns (Setup memory s) {
    s.token = new RouterTestToken();
    s.proxy = new RouterTestProxy();
    s.maker = new RouterActor();
    s.router = new Router(
      address(s.proxy),
      address(this),
      5318007,
      address(s.token),
      address(this),
      address(s.maker),
      address(this)
    );
    s.merchantVault = Vault(s.router.createVault());
    s.makerVault = Vault(s.maker.create(s.router));
    s.proxy.deliver(
      address(s.router),
      abi.encodeCall(Router.requestReport, (address(0), 1, bytes32(0)))
    );
    s.terms = MatchTerms({
      coordinatorChainId: 5318007,
      coordinator: address(this),
      nonce: 1,
      revision: 1,
      sourceChainId: source ? block.chainid : block.chainid + 1,
      destinationChainId: source ? block.chainid + 1 : block.chainid,
      sourceRouter: source ? address(s.router) : address(100),
      destinationRouter: source ? address(101) : address(s.router),
      sourceToken: source ? address(s.token) : address(102),
      destinationToken: source ? address(103) : address(s.token),
      sourceMerchant: source ? address(s.merchantVault) : address(104),
      sourceMaker: source ? address(s.makerVault) : address(105),
      destinationMerchant: source ? address(106) : address(s.merchantVault),
      destinationMaker: source ? address(107) : address(s.makerVault),
      gross: 10_000_000,
      net: 9_950_000,
      spread: 50_000,
      deadline: block.timestamp + 300
    });
    s.token.mint(
      source ? address(s.merchantVault) : address(s.makerVault),
      10_000_000
    );
  }
  function _prepare(Setup memory s) private {
    s.proxy.deliver(
      address(s.router),
      abi.encodeCall(Router.prepare, (address(123), s.terms))
    );
  }
  function _decide(Setup memory s, Decision decision) private {
    s.proxy.deliver(
      address(s.router),
      abi.encodeCall(Router.decide, (address(123), s.terms, decision))
    );
  }
  function _expectRevert(address target, bytes memory payload) private {
    (bool success, ) = target.call(payload);
    assert(!success);
  }

  function testCancelBeforePrepareNeverResurrects() public {
    Setup memory s = _setup(true);
    bytes32 id = Protocol.hash(s.terms);
    _decide(s, Decision.CANCEL);
    _prepare(s);
    _prepare(s);
    assert(s.router.status(id) == LegState.CANCELLED);
    assert(s.merchantVault.reserved() == 0);
    _expectRevert(
      address(s.proxy),
      abi.encodeCall(
        RouterTestProxy.deliver,
        (
          address(s.router),
          abi.encodeCall(Router.decide, (address(0), s.terms, Decision.COMMIT))
        )
      )
    );
  }
  function testReservationCannotExpireOrWithdrawAndCommitWorksLate() public {
    Setup memory s = _setup(true);
    bytes32 id = Protocol.hash(s.terms);
    _prepare(s);
    assert(s.merchantVault.reserved() == 10_000_000);
    assert(s.merchantVault.freeBalance() == 0);
    _expectRevert(
      address(s.merchantVault),
      abi.encodeCall(Vault.withdraw, (address(123), 1))
    );
    VM.warp(s.terms.deadline + 10_000);
    _expectRevert(
      address(s.merchantVault),
      abi.encodeCall(Vault.withdraw, (address(123), 1))
    );
    _decide(s, Decision.COMMIT);
    assert(s.router.status(id) == LegState.PAID);
    assert(s.token.balanceOf(address(s.makerVault)) == 10_000_000);
    _expectRevert(
      address(s.proxy),
      abi.encodeCall(
        RouterTestProxy.deliver,
        (
          address(s.router),
          abi.encodeCall(Router.decide, (address(0), s.terms, Decision.CANCEL))
        )
      )
    );
  }
  function testPrepareDeadlineBoundaryRejectsWithoutReserving() public {
    Setup memory s = _setup(true);
    VM.warp(s.terms.deadline);
    _prepare(s);
    assert(s.router.status(Protocol.hash(s.terms)) == LegState.REJECTED);
    assert(s.merchantVault.reserved() == 0);
    _decide(s, Decision.CANCEL);
    assert(s.router.status(Protocol.hash(s.terms)) == LegState.CANCELLED);
  }
  function testTokenFailedAndMalformedTransfersPreserveEntitlement() public {
    for (uint8 mode = 1; mode <= 3; mode++) {
      Setup memory s = _setup(false);
      bytes32 id = Protocol.hash(s.terms);
      _prepare(s);
      s.token.setFailure(mode);
      _decide(s, Decision.COMMIT);
      assert(s.router.status(id) == LegState.COMMITTED_UNPAID);
      assert(s.makerVault.reserved() == 9_950_000);
      assert(s.token.balanceOf(address(s.merchantVault)) == 0);
      assert(s.makerVault.freeBalance() == 50_000);
      _expectRevert(
        address(s.proxy),
        abi.encodeCall(
          RouterTestProxy.deliver,
          (
            address(s.router),
            abi.encodeCall(
              Router.decide,
              (address(0), s.terms, Decision.CANCEL)
            )
          )
        )
      );
      s.token.setFailure(0);
      s.maker.claim(s.router, id);
      s.router.claim(id);
      _decide(s, Decision.COMMIT);
      assert(s.router.status(id) == LegState.PAID);
      assert(s.makerVault.reserved() == 0);
      assert(s.token.balanceOf(address(s.merchantVault)) == 9_950_000);
      assert(s.token.balanceOf(address(s.makerVault)) == 50_000);
    }
  }
  function testReentrantAuthorizedClaimCannotPayTwice() public {
    Setup memory s = _setup(false);
    bytes32 id = Protocol.hash(s.terms);
    _prepare(s);
    s.token.setReentry(
      address(s.maker),
      abi.encodeCall(RouterActor.claim, (s.router, id))
    );
    _decide(s, Decision.COMMIT);
    assert(!s.token.reentrySucceeded());
    assert(s.router.status(id) == LegState.PAID);
    assert(s.token.balanceOf(address(s.merchantVault)) == 9_950_000);
  }
  function testReentrantCrossVaultWithdrawalCannotEscapeReportBoundary()
    public
  {
    Setup memory s = _setup(true);
    s.token.mint(address(s.makerVault), 2_000_000);
    s.token.setReentry(
      address(s.maker),
      abi.encodeCall(RouterActor.withdraw, (s.makerVault, address(123), 1))
    );
    s.merchantVault.withdraw(address(s.makerVault), 2_000_000);
    assert(!s.token.reentrySucceeded());
    assert(s.token.balanceOf(address(s.merchantVault)) == 8_000_000);
    assert(s.token.balanceOf(address(s.makerVault)) == 4_000_000);
    assert(s.token.balanceOf(address(123)) == 0);
  }

  function testSelfAndPairedWithdrawalsPreserveActualBalances() public {
    Setup memory s = _setup(true);
    s.merchantVault.withdraw(address(s.merchantVault), 5_000_000);
    assert(s.token.balanceOf(address(s.merchantVault)) == 10_000_000);
    s.merchantVault.withdraw(address(s.makerVault), 2_000_000);
    assert(s.token.balanceOf(address(s.merchantVault)) == 8_000_000);
    assert(s.token.balanceOf(address(s.makerVault)) == 2_000_000);
    _prepare(s);
    assert(s.router.status(Protocol.hash(s.terms)) == LegState.REJECTED);
  }
  function testGenerationCannotGoBackAndFreshSnapshotsDoNotPay() public {
    Setup memory s = _setup(true);
    bytes32 id = Protocol.hash(s.terms);
    _prepare(s);
    _decide(s, Decision.COMMIT);
    s.token.mint(address(s.merchantVault), 3);
    s.proxy.deliver(
      address(s.router),
      abi.encodeCall(Router.requestReport, (address(0), 3, id))
    );
    s.proxy.deliver(
      address(s.router),
      abi.encodeCall(Router.requestReport, (address(0), 1, id))
    );
    assert(s.router.generation() == 3);
    assert(s.token.balanceOf(address(s.makerVault)) == 10_000_000);
    assert(s.token.balanceOf(address(s.merchantVault)) == 3);
  }
  function testNativeBalanceReserveAndDebtRemainDistinct() public {
    Setup memory s = _setup(true);
    VM.deal(address(s.router), 100);
    s.proxy.setDebt(address(s.router), 60);
    (uint256 balance, uint256 reserve, uint256 debt) = s.router.fundingStatus();
    assert(balance == 100 && reserve == 0 && debt == 60);
    s.router.coverDebt();
    (balance, reserve, debt) = s.router.fundingStatus();
    assert(balance == 40 && reserve == 0 && debt == 0);
    VM.deal(address(this), 25);
    s.router.fundReserve{value: 25}();
    (balance, reserve, debt) = s.router.fundingStatus();
    assert(balance == 40 && reserve == 25 && debt == 0);
  }
  function testFuzzReplayAndFreeWithdrawal(uint64 seed) public {
    Setup memory s = _setup(true);
    uint256 free = uint256(seed) % 20_000_000;
    s.token.mint(address(s.merchantVault), free);
    _prepare(s);
    s.merchantVault.withdraw(address(123), free);
    assert(s.merchantVault.reserved() == 10_000_000);
    assert(s.merchantVault.freeBalance() == 0);
    _decide(s, Decision.COMMIT);
    uint256 repeats = uint256(seed) % 16;
    for (uint256 i = 0; i < repeats; i++) {
      _decide(s, Decision.COMMIT);
      s.router.claim(Protocol.hash(s.terms));
    }
    assert(s.token.balanceOf(address(s.makerVault)) == 10_000_000);
    assert(s.merchantVault.reserved() == 0);
    assert(s.token.balanceOf(address(123)) == free);
  }
}
