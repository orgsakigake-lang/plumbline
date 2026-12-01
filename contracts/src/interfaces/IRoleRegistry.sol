// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";

interface IRoleRegistry is IAccessControl {
    event EmergencyRevoked(bytes32 indexed role, address indexed account, address indexed by);

    error NotComplianceOfficer();
    error RoleNotEmergencyRevocable(bytes32 role);

    /// @notice Compliance officer revokes a transfer agent or issuer admin immediately, bypassing the admin check.
    function emergencyRevoke(bytes32 role, address account) external;
}
