// SPDX-License-Identifier: MIT
pragma solidity 0.8.29;

/// @notice Bounded canonical-log accounting. No position is compared across chains.
library Accounting {
  uint256 internal constant JOURNAL_LIMIT = 64;
  struct Position {
    uint256 blockNumber;
    uint256 logIndex;
  }
  struct Credit {
    bytes32 identity;
    Position position;
    uint256 amount;
  }
  struct Account {
    bool initialized;
    uint256 baseline;
    Position watermark;
    bytes32 baselineIdentity;
    Credit[] journal;
    bool uncertain;
    Position uncertainty;
  }

  function afterPosition(
    Position memory a,
    Position memory b
  ) internal pure returns (bool) {
    return
      a.blockNumber > b.blockNumber ||
      (a.blockNumber == b.blockNumber && a.logIndex > b.logIndex);
  }

  function equalPosition(
    Position memory a,
    Position memory b
  ) internal pure returns (bool) {
    return a.blockNumber == b.blockNumber && a.logIndex == b.logIndex;
  }

  function markUncertain(
    Account storage account,
    Position memory position
  ) internal {
    if (!account.uncertain || afterPosition(position, account.uncertainty))
      account.uncertainty = position;
    account.uncertain = true;
  }

  function incoming(
    Account storage account,
    bytes32 identity,
    Position memory position,
    uint256 amount,
    bool managed
  ) internal {
    if (account.initialized && !afterPosition(position, account.watermark))
      return;
    for (uint256 i; i < account.journal.length; ++i) {
      Credit storage credit = account.journal[i];
      if (credit.identity == identity) {
        if (
          credit.amount != amount || !equalPosition(position, credit.position)
        ) markUncertain(account, position);
        return;
      }
      if (equalPosition(credit.position, position)) {
        markUncertain(account, position);
        return;
      }
    }
    if (managed || account.journal.length == JOURNAL_LIMIT) {
      markUncertain(account, position);
      return;
    }
    // A contradictory or unsupported token log cannot cause an arithmetic revert loop.
    if (amount > type(uint256).max - observed(account)) {
      markUncertain(account, position);
      return;
    }
    account.journal.push(Credit(identity, position, amount));
  }

  function snapshot(
    Account storage account,
    bytes32 identity,
    Position memory position,
    uint256 balance
  ) internal {
    if (account.initialized && !afterPosition(position, account.watermark)) {
      if (
        equalPosition(position, account.watermark) &&
        (account.baselineIdentity != identity || account.baseline != balance)
      ) markUncertain(account, position);
      return;
    }
    account.initialized = true;
    account.baseline = balance;
    account.watermark = position;
    account.baselineIdentity = identity;
    uint256 i;
    while (i < account.journal.length) {
      if (!afterPosition(account.journal[i].position, position)) {
        account.journal[i] = account.journal[account.journal.length - 1];
        account.journal.pop();
      } else ++i;
    }
    if (account.uncertain && !afterPosition(account.uncertainty, position))
      account.uncertain = false;
    uint256 total = balance;
    for (i = 0; i < account.journal.length; ++i) {
      if (account.journal[i].amount > type(uint256).max - total) {
        markUncertain(account, account.journal[i].position);
      } else total += account.journal[i].amount;
    }
  }

  function observed(
    Account storage account
  ) internal view returns (uint256 total) {
    total = account.baseline;
    for (uint256 i; i < account.journal.length; ++i) {
      uint256 amount = account.journal[i].amount;
      if (amount > type(uint256).max - total) return type(uint256).max;
      total += amount;
    }
  }

  function ready(Account storage account) internal view returns (bool) {
    return account.initialized && !account.uncertain;
  }
}
