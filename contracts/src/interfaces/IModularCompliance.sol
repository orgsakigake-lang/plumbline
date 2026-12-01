// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IRoleRegistry} from "./IRoleRegistry.sol";

interface IModularCompliance {
    event ModuleAdded(address indexed module);
    event ModuleRemoved(address indexed module);
    event TokenBound(address indexed token);

    error NotDeployer();
    error AlreadyBound();
    error NotAdmin();
    error TooManyModules();
    error ModuleAlreadyAdded(address module);
    error ModuleNotFound(address module);
    error ZeroAddress();

    function bindToken(address token_, address[] calldata initialModules) external; // deployer only, once
    function addModule(address module) external; // DEFAULT_ADMIN_ROLE; max 8
    function removeModule(address module) external; // DEFAULT_ADMIN_ROLE
    function token() external view returns (address);
    function roles() external view returns (IRoleRegistry);
    function getModules() external view returns (address[] memory);
    function canTransfer(address from, address to, uint256 amount) external view returns (bool);
    function checkTransfer(address from, address to, uint256 amount) external view returns (bool ok, bytes32 reason);
}
