// SPDX-License-Identifier: MIT
pragma solidity 0.8.29;
import {Bootstrap} from '../contracts/Bootstrap.sol';
contract BootstrapTest {
  function testSpread() public {
    Bootstrap b = new Bootstrap();
    assert(b.net(10000000) == 9950000);
  }
  function testFuzzSpread(uint64 gross) public {
    if (gross < 5000000) return;
    Bootstrap b = new Bootstrap();
    assert(b.net(gross) + 50000 == gross);
  }
}
