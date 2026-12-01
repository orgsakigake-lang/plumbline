// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IComplianceModule} from "../interfaces/IComplianceModule.sol";
import {IModularCompliance} from "../interfaces/IModularCompliance.sol";
import {ITokenView} from "../interfaces/ITokenView.sol";

contract JurisdictionModule is IComplianceModule {
    bytes32 public constant REASON = "JURISDICTION";
    IModularCompliance public immutable compliance;
    mapping(uint16 => bool) public countryAllowed;

    event CountryAllowedSet(uint16 indexed country, bool allowed);

    constructor(IModularCompliance compliance_, uint16[] memory allowed) {
        compliance = compliance_;
        for (uint256 i = 0; i < allowed.length; i++) {
            countryAllowed[allowed[i]] = true;
            emit CountryAllowedSet(allowed[i], true);
        }
    }

    function setCountryAllowed(uint16 country, bool allowed) external {
        if (!compliance.roles().hasRole(bytes32(0), msg.sender)) revert NotAdmin();
        countryAllowed[country] = allowed;
        emit CountryAllowedSet(country, allowed);
    }

    function name() external pure returns (string memory) {
        return "JurisdictionModule";
    }

    function moduleCheck(address, address to, uint256) external view returns (bool, bytes32) {
        if (to == address(0)) return (true, bytes32(0));
        uint16 country = ITokenView(compliance.token()).identityRegistry().investorCountry(to);
        if (!countryAllowed[country]) return (false, REASON);
        return (true, bytes32(0));
    }
}
