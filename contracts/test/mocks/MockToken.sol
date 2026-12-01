// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IIdentityRegistry} from "../../src/interfaces/IIdentityRegistry.sol";
import {ITokenView} from "../../src/interfaces/ITokenView.sol";

contract MockToken is ITokenView {
    mapping(address => uint256) public balanceOf;
    uint256 public holderCount;
    IIdentityRegistry public identityRegistry;

    function setBalance(address a, uint256 v) external {
        balanceOf[a] = v;
    }

    function setHolderCount(uint256 n) external {
        holderCount = n;
    }

    function setIdentityRegistry(IIdentityRegistry r) external {
        identityRegistry = r;
    }
}
