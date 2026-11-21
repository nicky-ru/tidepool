// SPDX-License-Identifier: MIT
pragma solidity 0.8.29;
import {Router} from '../Router.sol';
import {Vault} from '../Vault.sol';
contract RouterActor {
  function create(Router router) external returns (address) {
    return router.createVault();
  }
  function withdraw(Vault vault, address to, uint256 amount) external {
    vault.withdraw(to, amount);
  }
  function claim(Router router, bytes32 id) external {
    router.claim(id);
  }
}
