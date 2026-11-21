// SPDX-License-Identifier: MIT
pragma solidity 0.8.29;
import {AccountingHarness} from '../contracts/coordinator-mocks/AccountingHarness.sol';
contract CoordinatorAccountingTest {
  function testFuzzNewerDepositSurvivesOlderSnapshot(
    uint64 baseline,
    uint64 deposit
  ) public {
    AccountingHarness book = new AccountingHarness();
    book.snapshot(bytes32(uint256(90)), 90, 0, baseline);
    book.incoming(bytes32(uint256(105)), 105, 0, deposit, false);
    book.snapshot(bytes32(uint256(100)), 100, 0, uint256(baseline) + 2);
    book.incoming(bytes32(uint256(105)), 105, 0, deposit, false);
    assert(book.observed() == uint256(baseline) + 2 + deposit);
    assert(book.ready());
  }
  function testFuzzManagedTransferCannotDoubleCredit(
    uint64 original,
    uint64 amount,
    bool reportFirst
  ) public {
    AccountingHarness book = new AccountingHarness();
    book.snapshot(bytes32(uint256(90)), 90, 0, original);
    if (reportFirst)
      book.snapshot(bytes32(uint256(101)), 101, 0, uint256(original) + amount);
    book.incoming(bytes32(uint256(100)), 100, 0, amount, true);
    if (!reportFirst)
      book.snapshot(bytes32(uint256(101)), 101, 0, uint256(original) + amount);
    assert(book.observed() == uint256(original) + amount);
    assert(book.ready());
  }
  function testUncertaintyNeverMovesBackwards() public {
    AccountingHarness book = new AccountingHarness();
    book.incoming(bytes32(uint256(150)), 150, 0, 1, false);
    book.incoming(bytes32(uint256(200)), 200, 0, 2, true);
    book.incoming(bytes32(uint256(151)), 150, 0, 3, false);
    book.snapshot(bytes32(uint256(175)), 175, 0, 10);
    assert(!book.ready());
    book.snapshot(bytes32(uint256(201)), 201, 0, 12);
    assert(book.ready());
    assert(book.observed() == 12);
  }
  function testJournalBoundRequiresCoveringSnapshot() public {
    AccountingHarness book = new AccountingHarness();
    for (uint256 i; i < 65; ++i)
      book.incoming(bytes32(i + 1), i + 1, 0, 1, false);
    assert(book.journalLength() == 64);
    book.snapshot(bytes32(uint256(1000)), 64, 1, 64);
    assert(!book.ready());
    book.snapshot(bytes32(uint256(1001)), 65, 1, 65);
    assert(book.ready());
    assert(book.observed() == 65);
  }
  function testWithdrawalBeforeDepositAndSelfTransfer() public {
    AccountingHarness book = new AccountingHarness();
    book.snapshot(bytes32(uint256(100)), 100, 5, 7);
    book.incoming(bytes32(uint256(98)), 98, 0, 5, false);
    book.incoming(bytes32(uint256(104)), 100, 4, 4, false);
    book.incoming(bytes32(uint256(106)), 100, 6, 2, false);
    assert(book.observed() == 9);
    book.incoming(bytes32(uint256(110)), 110, 0, 9, true);
    assert(!book.ready());
    book.snapshot(bytes32(uint256(111)), 110, 1, 9);
    assert(book.observed() == 9);
  }
}
