// SPDX-License-Identifier: MIT
pragma solidity 0.8.29;
interface IFunding {
  function fundReserve() external payable;
  function fundingStatus()
    external
    view
    returns (uint256 nativeBalance, uint256 reserve, uint256 debt);
}
