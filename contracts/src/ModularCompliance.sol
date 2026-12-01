// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IComplianceModule} from "./interfaces/IComplianceModule.sol";
import {IModularCompliance} from "./interfaces/IModularCompliance.sol";
import {IRoleRegistry} from "./interfaces/IRoleRegistry.sol";

/// @notice Ordered list of compliance modules; the first failing module's reason is returned.
contract ModularCompliance is IModularCompliance {
    uint256 public constant MAX_MODULES = 8;

    IRoleRegistry public immutable roles;
    address public immutable deployer;
    address public token;

    address[] private _modules;
    mapping(address => bool) private _isModule;

    constructor(IRoleRegistry roles_) {
        roles = roles_;
        deployer = msg.sender;
    }

    modifier onlyAdmin() {
        if (!roles.hasRole(bytes32(0), msg.sender)) revert NotAdmin();
        _;
    }

    function bindToken(address token_, address[] calldata initialModules) external {
        if (msg.sender != deployer) revert NotDeployer();
        if (token != address(0)) revert AlreadyBound();
        if (token_ == address(0)) revert ZeroAddress();
        token = token_;
        for (uint256 i = 0; i < initialModules.length; i++) {
            _add(initialModules[i]);
        }
        emit TokenBound(token_);
    }

    function addModule(address module) external onlyAdmin {
        _add(module);
    }

    function removeModule(address module) external onlyAdmin {
        if (!_isModule[module]) revert ModuleNotFound(module);
        _isModule[module] = false;
        uint256 n = _modules.length;
        for (uint256 i = 0; i < n; i++) {
            if (_modules[i] == module) {
                _modules[i] = _modules[n - 1];
                // Triage SL-08
                // slither-disable-next-line costly-loop
                _modules.pop();
                break;
            }
        }
        emit ModuleRemoved(module);
    }

    function getModules() external view returns (address[] memory) {
        return _modules;
    }

    function canTransfer(address from, address to, uint256 amount) external view returns (bool) {
        (bool ok,) = checkTransfer(from, to, amount);
        return ok;
    }

    function checkTransfer(address from, address to, uint256 amount) public view returns (bool ok, bytes32 reason) {
        uint256 n = _modules.length;
        for (uint256 i = 0; i < n; i++) {
            // Triage SL-05
            // slither-disable-next-line calls-loop
            (ok, reason) = IComplianceModule(_modules[i]).moduleCheck(from, to, amount);
            if (!ok) return (false, reason);
        }
        return (true, bytes32(0));
    }

    function _add(address module) private {
        if (module == address(0)) revert ZeroAddress();
        if (_isModule[module]) revert ModuleAlreadyAdded(module);
        if (_modules.length >= MAX_MODULES) revert TooManyModules();
        _isModule[module] = true;
        _modules.push(module);
        emit ModuleAdded(module);
    }
}
