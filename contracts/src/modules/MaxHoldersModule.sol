// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IComplianceModule} from "../interfaces/IComplianceModule.sol";
import {IModularCompliance} from "../interfaces/IModularCompliance.sol";
import {ITokenView} from "../interfaces/ITokenView.sol";

contract MaxHoldersModule is IComplianceModule {
    bytes32 public constant REASON = "MAX_HOLDERS";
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
        return "MaxHoldersModule";
    }

    function moduleCheck(address from, address to, uint256 amount) external view returns (bool, bytes32) {
        if (amount == 0 || to == address(0) || to == from) return (true, bytes32(0));
        ITokenView t = ITokenView(compliance.token());
        if (t.balanceOf(to) != 0) return (true, bytes32(0));
        // holderCount() + 1 >= 1, so the subtraction below cannot underflow.
        uint256 after_ = t.holderCount() + 1;
        // Triage SL-03
        // slither-disable-next-line incorrect-equality
        if (from != address(0) && t.balanceOf(from) == amount) after_ -= 1;
        if (after_ > cap) return (false, REASON);
        return (true, bytes32(0));
    }
}
