// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice Role identifiers shared by every contract in the rail.
library Roles {
    bytes32 internal constant ISSUER_ADMIN_ROLE = keccak256("ISSUER_ADMIN_ROLE");
    bytes32 internal constant TRANSFER_AGENT_ROLE = keccak256("TRANSFER_AGENT_ROLE");
    bytes32 internal constant COMPLIANCE_OFFICER_ROLE = keccak256("COMPLIANCE_OFFICER_ROLE");
}
