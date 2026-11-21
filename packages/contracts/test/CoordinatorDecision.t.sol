// SPDX-License-Identifier: MIT
pragma solidity 0.8.29;
import {Coordinator} from '../contracts/Coordinator.sol';
import {CoordinatorSystem} from '../contracts/coordinator-mocks/CoordinatorSystem.sol';
import {IReactive} from '../vendor/reactive-lib-omni/src/interfaces/IReactive.sol';
import {Decision, MatchState} from '../contracts/interfaces/Protocol.sol';
interface CoordinatorVm {
  function etch(address target, bytes calldata code) external;
}
contract CoordinatorDecisionTest {
  CoordinatorVm private constant VM = CoordinatorVm(
    address(uint160(uint256(keccak256('hevm cheat code'))))
  );
  CoordinatorSystem private constant SYSTEM = CoordinatorSystem(
    payable(0x8888888888888888888888888888888888888888)
  );
  function _report(
    Coordinator c,
    uint256 chain,
    uint256 generation,
    bytes32 id,
    uint8 state,
    uint256 position
  ) private {
    IReactive.LogRecord memory log_;
    log_.chainId = chain;
    log_.contractAddress = address(uint160(100 + chain));
    log_.topic0 = uint256(
      keccak256('Report(uint256,address,address,bytes32,uint8,uint256,uint256)')
    );
    log_.data = abi.encode(
      generation,
      address(uint160(300 + chain)),
      address(uint160(400 + chain)),
      id,
      state,
      uint256(25_000_000),
      uint256(50_000_000)
    );
    log_.blockNumber = position;
    log_.blockHash = position + 100;
    log_.txHash = position + 200;
    log_.opCode = 1;
    SYSTEM.relay(address(c), log_);
  }
  function _setup() private returns (Coordinator c) {
    CoordinatorSystem template = new CoordinatorSystem();
    VM.etch(address(SYSTEM), address(template).code);
    c = new Coordinator(address(this), address(1), address(this));
    for (uint256 id = 1; id <= 2; ++id) {
      c.registerChain(
        id,
        address(uint160(100 + id)),
        address(uint160(200 + id))
      );
      _report(c, id, 0, bytes32(0), 0, 10);
      _report(c, id, 1, bytes32(0), 0, 11);
    }
    uint256[] memory ids = new uint256[](2);
    ids[0] = 1;
    ids[1] = 2;
    c.configure(2, 10_000_000, 10_000_000, ids, ids);
    _report(c, 1, 2, bytes32(0), 0, 12);
    _report(c, 2, 2, bytes32(0), 0, 12);
    c.setPaused(false);
  }
  function testFuzzDecisionWriteOnce(
    bool rejectFirst,
    uint8 repetitions
  ) public {
    Coordinator c = _setup();
    bytes32 id = c.activeMatch();
    _report(c, 1, 2, id, rejectFirst ? 2 : 1, 13);
    _report(c, 2, 2, id, 1, 14);
    (, , Decision initial, , ) = c.getMatch(id);
    assert(initial == (rejectFirst ? Decision.CANCEL : Decision.COMMIT));
    c.setPaused(true);
    for (uint256 i; i < uint256(repetitions % 16); ++i) {
      _report(c, 1, 2, id, uint8(i % 6), 20 + i * 2);
      _report(c, 2, 2, id, uint8((i + 3) % 6), 21 + i * 2);
      (, MatchState current, Decision decision, , ) = c.getMatch(id);
      assert(decision == initial);
      if (initial == Decision.COMMIT)
        assert(
          current != MatchState.CANCELLING && current != MatchState.CANCELLED
        );
      else
        assert(
          current != MatchState.COMMITTED && current != MatchState.COMPLETED
        );
      assert(c.activeMatch() == id || c.activeMatch() == bytes32(0));
    }
  }
  function testCommittedCancellationCannotReleaseObservedReservation() public {
    Coordinator c = _setup();
    bytes32 id = c.activeMatch();
    _report(c, 1, 2, id, 1, 13);
    _report(c, 2, 2, id, 1, 14);
    _report(c, 1, 2, id, 3, 15);
    _report(c, 2, 2, id, 3, 16);
    assert(c.chainView(1).merchantReserved == 10_000_000);
    assert(c.chainView(2).makerReserved == 9_950_000);
    assert(c.activeMatch() == id);
  }
}
