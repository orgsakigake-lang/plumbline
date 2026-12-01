// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IIdentityRegistry} from "./interfaces/IIdentityRegistry.sol";
import {IRoleRegistry} from "./interfaces/IRoleRegistry.sol";
import {Roles} from "./Roles.sol";

/// @notice Per-wallet eligibility claims, written by the compliance officer and read by the token.
contract IdentityRegistry is IIdentityRegistry {
    // Triage SL-09
    // slither-disable-next-line naming-convention
    IRoleRegistry public immutable ROLES;

    mapping(address wallet => Identity) private _identities;
    mapping(address wallet => bool) private _registered;

    constructor(IRoleRegistry roles) {
        ROLES = roles;
    }

    modifier onlyComplianceOfficer() {
        if (!ROLES.hasRole(Roles.COMPLIANCE_OFFICER_ROLE, msg.sender)) revert NotComplianceOfficer();
        _;
    }

    /// @inheritdoc IIdentityRegistry
    function registerIdentity(address wallet, Identity calldata id) external onlyComplianceOfficer {
        if (wallet == address(0)) revert ZeroAddress();
        if (id.country == 0) revert InvalidCountry();
        if (_registered[wallet]) revert AlreadyRegistered(wallet);
        _registered[wallet] = true;
        _identities[wallet] = id;
        emit IdentityRegistered(wallet, id.country, id.kycVerified, id.accreditedInvestor);
    }

    /// @inheritdoc IIdentityRegistry
    function updateIdentity(address wallet, Identity calldata id) external onlyComplianceOfficer {
        if (!_registered[wallet]) revert NotRegistered(wallet);
        if (id.country == 0) revert InvalidCountry();
        _identities[wallet] = id;
        emit IdentityUpdated(wallet, id.country, id.kycVerified, id.accreditedInvestor);
    }

    /// @inheritdoc IIdentityRegistry
    function removeIdentity(address wallet) external onlyComplianceOfficer {
        if (!_registered[wallet]) revert NotRegistered(wallet);
        delete _registered[wallet];
        delete _identities[wallet];
        emit IdentityRemoved(wallet);
    }

    /// @inheritdoc IIdentityRegistry
    function isVerified(address wallet) external view returns (bool) {
        Identity storage id = _identities[wallet];
        return _registered[wallet] && id.kycVerified && id.accreditedInvestor;
    }

    /// @inheritdoc IIdentityRegistry
    function identityOf(address wallet) external view returns (Identity memory) {
        return _identities[wallet];
    }

    /// @inheritdoc IIdentityRegistry
    function investorCountry(address wallet) external view returns (uint16) {
        return _identities[wallet].country;
    }

    /// @inheritdoc IIdentityRegistry
    function contains(address wallet) external view returns (bool) {
        return _registered[wallet];
    }
}
