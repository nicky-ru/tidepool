// SPDX-License-Identifier: MIT
pragma solidity 0.8.29;
contract Bootstrap {
  function net(uint256 gross) external pure returns (uint256) {
    require(gross >= 5000000, 'lot too small');
    return gross - 50000;
  }
}
