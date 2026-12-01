// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

interface IIdentityRegistry {
    struct Identity {
        bool kycVerified;
        bool accreditedInvestor;
        uint16 country; // ISO-3166-1 numeric; 0 is invalid
    }

    event IdentityRegistered(address indexed wallet, uint16 indexed country, bool kycVerified, bool accreditedInvestor);
    event IdentityUpdated(address indexed wallet, uint16 indexed country, bool kycVerified, bool accreditedInvestor);
    event IdentityRemoved(address indexed wallet);

    error NotComplianceOfficer();
    error AlreadyRegistered(address wallet);
    error NotRegistered(address wallet);
    error ZeroAddress();
    error InvalidCountry();

    function registerIdentity(address wallet, Identity calldata id) external; // COMPLIANCE_OFFICER
    function updateIdentity(address wallet, Identity calldata id) external; // COMPLIANCE_OFFICER
    function removeIdentity(address wallet) external; // COMPLIANCE_OFFICER
    function isVerified(address wallet) external view returns (bool); // registered && kyc && accredited
    function identityOf(address wallet) external view returns (Identity memory);
    function investorCountry(address wallet) external view returns (uint16);
    function contains(address wallet) external view returns (bool);
}
