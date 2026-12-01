// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IComplianceModule} from "../interfaces/IComplianceModule.sol";
import {IModularCompliance} from "../interfaces/IModularCompliance.sol";
import {ITokenView} from "../interfaces/ITokenView.sol";

contract MaxBalanceModule is IComplianceModule {
    bytes32 public constant REASON = "MAX_BALANCE";
    IModularCompliance public immutable compliance;
    uint256 public cap;

    event CapSet(uint256 cap);

    constructor(IModularCompliance compliance_, uint256 cap_) {
        compliance = compliance_;
        cap = cap_;
        emit CapSet(cap_);
    }

    function setCap(uint256 cap_) external {
        if (!compliance.roles().hasRole(bytes32(0), msg.sender)) revert NotAdmin();
        cap = cap_;
        emit CapSet(cap_);
    }

    function name() external pure returns (string memory) {
        return "MaxBalanceModule";
    }

    function moduleCheck(address from, address to, uint256 amount) external view returns (bool, bytes32) {
        if (to == address(0) || to == from) return (true, bytes32(0));
        if (ITokenView(compliance.token()).balanceOf(to) + amount > cap) return (false, REASON);
        return (true, bytes32(0));
    }
}
