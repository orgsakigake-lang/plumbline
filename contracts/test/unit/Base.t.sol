// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {RoleRegistry} from "../../src/RoleRegistry.sol";
import {IdentityRegistry} from "../../src/IdentityRegistry.sol";
import {ModularCompliance} from "../../src/ModularCompliance.sol";
import {TreasuryToken} from "../../src/TreasuryToken.sol";
import {IRoleRegistry} from "../../src/interfaces/IRoleRegistry.sol";
import {IIdentityRegistry} from "../../src/interfaces/IIdentityRegistry.sol";
import {IModularCompliance} from "../../src/interfaces/IModularCompliance.sol";
import {JurisdictionModule} from "../../src/modules/JurisdictionModule.sol";
import {MaxHoldersModule} from "../../src/modules/MaxHoldersModule.sol";
import {MaxBalanceModule} from "../../src/modules/MaxBalanceModule.sol";

/// @notice Shared fixture: full stack, alice and bob verified in country 840, carol not verified.
abstract contract BaseTest is Test {
    RoleRegistry internal roles;
    IdentityRegistry internal ids;
    ModularCompliance internal comp;
    TreasuryToken internal token;
    JurisdictionModule internal jur;
    MaxHoldersModule internal holders;
    MaxBalanceModule internal maxBal;

    address internal timelock = makeAddr("timelock");
    address internal issuer = makeAddr("issuer");
    address internal agent = makeAddr("agent");
    address internal officer = makeAddr("officer");
    address internal alice;
    address internal bob;
    address internal carol;
    uint256 internal aliceKey;
    uint256 internal bobKey;
    uint256 internal carolKey;

    function setUp() public virtual {
        (alice, aliceKey) = makeAddrAndKey("alice");
        (bob, bobKey) = makeAddrAndKey("bob");
        (carol, carolKey) = makeAddrAndKey("carol");

        roles = new RoleRegistry(600, timelock, issuer, agent, officer);
        ids = new IdentityRegistry(IRoleRegistry(address(roles)));
        comp = new ModularCompliance(IRoleRegistry(address(roles)));
        token = new TreasuryToken(
            "Demo Treasury Bill Token (unbacked)",
            "tTBILL",
            IRoleRegistry(address(roles)),
            IIdentityRegistry(address(ids)),
            IModularCompliance(address(comp))
        );

        IModularCompliance c = IModularCompliance(address(comp));
        uint16[] memory allowed = new uint16[](1);
        allowed[0] = 840;
        jur = new JurisdictionModule(c, allowed);
        holders = new MaxHoldersModule(c, 100);
        maxBal = new MaxBalanceModule(c, 10_000_000e6);
        address[] memory mods = new address[](3);
        mods[0] = address(jur);
        mods[1] = address(holders);
        mods[2] = address(maxBal);
        comp.bindToken(address(token), mods);

        _register(alice);
        _register(bob);
    }

    function _register(address wallet) internal {
        vm.prank(officer);
        ids.registerIdentity(
            wallet, IIdentityRegistry.Identity({kycVerified: true, accreditedInvestor: true, country: 840})
        );
    }

    function _mint(address to, uint256 amount) internal {
        vm.prank(issuer);
        token.mint(to, amount);
    }
}
