// SPDX-License-Identifier: MIT
pragma solidity 0.8.29;
import {Accounting} from '../Accounting.sol';
contract AccountingHarness {
  using Accounting for Accounting.Account;
  Accounting.Account private book;
  function incoming(
    bytes32 id,
    uint256 blockNumber,
    uint256 logIndex,
    uint256 amount,
    bool managed
  ) external {
    book.incoming(
      id,
      Accounting.Position(blockNumber, logIndex),
      amount,
      managed
    );
  }
  function snapshot(
    bytes32 id,
    uint256 blockNumber,
    uint256 logIndex,
    uint256 balance
  ) external {
    book.snapshot(id, Accounting.Position(blockNumber, logIndex), balance);
  }
  function observed() external view returns (uint256) {
    return book.observed();
  }
  function ready() external view returns (bool) {
    return book.ready();
  }
  function journalLength() external view returns (uint256) {
    return book.journal.length;
  }
}
