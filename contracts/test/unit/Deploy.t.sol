// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
import {Deploy} from "../../script/Deploy.s.sol";
import {Roles} from "../../src/Roles.sol";
import {AtomicDvPSettlement} from "../../src/AtomicDvPSettlement.sol";
import {IdentityRegistry} from "../../src/IdentityRegistry.sol";
import {ModularCompliance} from "../../src/ModularCompliance.sol";
import {RoleRegistry} from "../../src/RoleRegistry.sol";
import {TreasuryToken} from "../../src/TreasuryToken.sol";
import {IRoleRegistry} from "../../src/interfaces/IRoleRegistry.sol";
import {IIdentityRegistry} from "../../src/interfaces/IIdentityRegistry.sol";
import {ITreasuryToken} from "../../src/interfaces/ITreasuryToken.sol";
import {IModularCompliance} from "../../src/interfaces/IModularCompliance.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

contract DeployTest is Test {
    address internal constant ARC_USDC = 0x3600000000000000000000000000000000000000;

    Deploy internal script;
    address internal safe = makeAddr("safe");
    address internal issuerAdmin = makeAddr("issuerAdmin");
    address internal transferAgent = makeAddr("transferAgent");
    address internal officer = makeAddr("officer");

    function setUp() public {
        script = new Deploy();
    }

    function _params(uint256 chainId, string memory symbol, uint256 delay, address usdc)
        internal
        view
        returns (Deploy.Params memory p)
    {
        p.expectedChainId = chainId;
        p.adminSafe = safe;
        p.issuerAdmin = issuerAdmin;
        p.transferAgent = transferAgent;
        p.complianceOfficer = officer;
        p.timelockDelay = delay;
        p.adminTransferDelay = 3 days;
        p.usdc = usdc;
        p.tokenName = "Demo Treasury Bill Token (unbacked)";
        p.tokenSymbol = symbol;
        p.allowedCountries = new uint16[](2);
        p.allowedCountries[0] = 840;
        p.allowedCountries[1] = 826;
        p.maxHolders = 100;
        p.maxBalance = 10_000_000e6;
    }

    function test_deploy_leavesDeployerWithNoPower() public {
        Deploy.Deployed memory d = script.deploy(_params(block.chainid, "tTBILL", 1 days, makeAddr("usdc")));
        address deployer = address(script);
        TimelockController tl = TimelockController(payable(d.timelock));

        assertFalse(d.roles.hasRole(bytes32(0), deployer));
        assertFalse(d.roles.hasRole(Roles.ISSUER_ADMIN_ROLE, deployer));
        assertFalse(d.roles.hasRole(Roles.TRANSFER_AGENT_ROLE, deployer));
        assertFalse(d.roles.hasRole(Roles.COMPLIANCE_OFFICER_ROLE, deployer));
        assertFalse(tl.hasRole(tl.DEFAULT_ADMIN_ROLE(), deployer));
        assertFalse(tl.hasRole(tl.PROPOSER_ROLE(), deployer));
        assertFalse(tl.hasRole(tl.EXECUTOR_ROLE(), deployer));
        assertFalse(tl.hasRole(tl.CANCELLER_ROLE(), deployer));
    }

    function test_deploy_wiresRoles() public {
        Deploy.Deployed memory d = script.deploy(_params(block.chainid, "tTBILL", 1 days, makeAddr("usdc")));
        TimelockController tl = TimelockController(payable(d.timelock));

        assertEq(d.roles.defaultAdmin(), d.timelock);
        assertTrue(d.roles.hasRole(Roles.ISSUER_ADMIN_ROLE, issuerAdmin));
        assertTrue(d.roles.hasRole(Roles.TRANSFER_AGENT_ROLE, transferAgent));
        assertTrue(d.roles.hasRole(Roles.COMPLIANCE_OFFICER_ROLE, officer));
        assertEq(tl.getMinDelay(), 1 days);
        assertTrue(tl.hasRole(tl.PROPOSER_ROLE(), safe));
        assertTrue(tl.hasRole(tl.EXECUTOR_ROLE(), safe));
        assertTrue(tl.hasRole(tl.CANCELLER_ROLE(), safe));
        assertTrue(tl.hasRole(tl.CANCELLER_ROLE(), officer));
        assertFalse(tl.hasRole(tl.PROPOSER_ROLE(), officer));
        assertEq(d.deploymentBlock, block.number);
    }

    function test_deploy_bindsComplianceAndModules() public {
        Deploy.Deployed memory d = script.deploy(_params(block.chainid, "tTBILL", 1 days, makeAddr("usdc")));
        address[] memory mods = d.compliance.getModules();
        assertEq(mods.length, 3);
        assertEq(mods[0], address(d.jurisdictionModule));
        assertEq(mods[1], address(d.maxHoldersModule));
        assertEq(mods[2], address(d.maxBalanceModule));
        assertEq(d.compliance.token(), address(d.token));
        assertTrue(d.jurisdictionModule.countryAllowed(840));
        assertTrue(d.jurisdictionModule.countryAllowed(826));
        assertFalse(d.jurisdictionModule.countryAllowed(156));
        assertEq(d.maxHoldersModule.cap(), 100);
        assertEq(d.maxBalanceModule.cap(), 10_000_000e6);
        assertEq(address(d.settlement.token()), address(d.token));
        assertEq(d.token.symbol(), "tTBILL");
    }

    function test_deploy_revertsOnWrongChainId() public {
        Deploy.Params memory p = _params(block.chainid + 1, "tTBILL", 1 days, makeAddr("usdc"));
        vm.expectRevert(abi.encodeWithSelector(Deploy.WrongChainId.selector, block.chainid + 1, block.chainid));
        script.deploy(p);
    }

    function test_deploy_mainnetRejectsNonDemoSymbol() public {
        vm.chainId(5042);
        vm.fee(20 gwei);
        Deploy.Params memory p = _params(5042, "tTBILL", 2 days, ARC_USDC);
        vm.expectRevert(Deploy.BadSymbol.selector);
        script.deploy(p);
    }

    function test_deploy_mainnetRejectsShortDelay() public {
        vm.chainId(5042);
        vm.fee(20 gwei);
        Deploy.Params memory p = _params(5042, "tTBILL-DEMO", 2 days - 1, ARC_USDC);
        vm.expectRevert(Deploy.DelayTooShort.selector);
        script.deploy(p);
    }

    function test_deploy_mainnetHappyPath() public {
        vm.chainId(5042);
        vm.fee(20 gwei);
        Deploy.Deployed memory d = script.deploy(_params(5042, "tTBILL-DEMO", 2 days, ARC_USDC));
        assertEq(d.token.symbol(), "tTBILL-DEMO");
    }

    function test_deploy_arcRejectsLowBaseFee() public {
        vm.chainId(5042002);
        vm.fee(1 gwei);
        Deploy.Params memory p = _params(5042002, "tTBILL", 1 days, ARC_USDC);
        vm.expectRevert(abi.encodeWithSelector(Deploy.BaseFeeTooLow.selector, 1 gwei));
        script.deploy(p);
    }

    function test_deploy_arcRejectsWrongUsdc() public {
        vm.chainId(5042002);
        vm.fee(20 gwei);
        address wrong = makeAddr("usdc");
        Deploy.Params memory p = _params(5042002, "tTBILL", 1 days, wrong);
        vm.expectRevert(abi.encodeWithSelector(Deploy.WrongUsdc.selector, wrong));
        script.deploy(p);
    }

    function test_deploy_arcTestnetHappyPathAllowsShortDelayAndAnySymbol() public {
        vm.chainId(5042002);
        vm.fee(20 gwei);
        Deploy.Deployed memory d = script.deploy(_params(5042002, "tTBILL", 1 hours, ARC_USDC));
        assertEq(d.token.symbol(), "tTBILL");
    }

    function test_deploy_nonArcChainAcceptsAnyUsdcAndFee() public {
        vm.fee(0);
        Deploy.Deployed memory d = script.deploy(_params(block.chainid, "tTBILL", 1, makeAddr("whatever")));
        assertEq(address(d.settlement.usdc()), makeAddr("whatever"));
    }

    // ---- input validation

    function test_deploy_revertsOnZeroAddresses() public {
        Deploy.Params memory p = _params(block.chainid, "tTBILL", 1 days, makeAddr("usdc"));
        p.adminSafe = address(0);
        vm.expectRevert(Deploy.ZeroAddress.selector);
        script.deploy(p);

        p = _params(block.chainid, "tTBILL", 1 days, makeAddr("usdc"));
        p.issuerAdmin = address(0);
        vm.expectRevert(Deploy.ZeroAddress.selector);
        script.deploy(p);

        p = _params(block.chainid, "tTBILL", 1 days, makeAddr("usdc"));
        p.transferAgent = address(0);
        vm.expectRevert(Deploy.ZeroAddress.selector);
        script.deploy(p);

        p = _params(block.chainid, "tTBILL", 1 days, makeAddr("usdc"));
        p.complianceOfficer = address(0);
        vm.expectRevert(Deploy.ZeroAddress.selector);
        script.deploy(p);

        p = _params(block.chainid, "tTBILL", 1 days, address(0));
        vm.expectRevert(Deploy.ZeroAddress.selector);
        script.deploy(p);
    }

    function test_deploy_revertsWhenAdminTransferDelayExceedsUint48() public {
        Deploy.Params memory p = _params(block.chainid, "tTBILL", 1 days, makeAddr("usdc"));
        p.adminTransferDelay = uint256(type(uint48).max) + 1;
        vm.expectRevert(abi.encodeWithSelector(Deploy.AdminTransferDelayTooLarge.selector, p.adminTransferDelay));
        script.deploy(p);

        p.adminTransferDelay = type(uint48).max;
        script.deploy(p);
    }

    // ---- verify

    function _pendingPath() internal view returns (string memory) {
        return string.concat("deployments/", vm.toString(block.chainid), ".pending.json");
    }

    function _finalPath() internal view returns (string memory) {
        return string.concat("deployments/", vm.toString(block.chainid), ".json");
    }

    function _cleanup() internal {
        if (vm.exists(_pendingPath())) vm.removeFile(_pendingPath());
        if (vm.exists(_finalPath())) vm.removeFile(_finalPath());
    }

    function test_verify_passesAfterFullDeployAndWritesFinalRecord() public {
        _cleanup();
        Deploy.Deployed memory d = script.deploy(_params(block.chainid, "tTBILL", 1 days, makeAddr("usdc")));
        script.writePending(d, address(script));
        assertFalse(vm.exists(_finalPath()));

        script.verify();

        assertTrue(vm.exists(_finalPath()));
        string memory json = vm.readFile(_finalPath());
        assertEq(vm.parseJsonAddress(json, ".token"), address(d.token));
        assertEq(vm.parseJsonAddress(json, ".timelock"), d.timelock);
        assertEq(vm.parseJsonUint(json, ".deploymentBlock"), d.deploymentBlock);
        assertEq(vm.parseJsonAddress(json, ".usdc"), makeAddr("usdc"));
        _cleanup();
    }

    function test_verify_revertsWhenAnAddressHasNoCode() public {
        Deploy.Deployed memory d = script.deploy(_params(block.chainid, "tTBILL", 1 days, makeAddr("usdc")));
        address ghost = makeAddr("ghost");
        d.settlement = AtomicDvPSettlement(ghost);
        vm.expectRevert(abi.encodeWithSelector(Deploy.NoCode.selector, ghost));
        script.verifyDeployed(d, address(script));
    }

    function test_verify_revertsWhenDeployerStillHoldsTimelockAdmin() public {
        Deploy.Deployed memory d = script.deploy(_params(block.chainid, "tTBILL", 1 days, makeAddr("usdc")));
        // the Admin Safe holds PROPOSER on the timelock: pretending it is the deployer must fail
        vm.expectRevert(abi.encodeWithSelector(Deploy.DeployerHasRole.selector, safe, d.timelock));
        script.verifyDeployed(d, safe);
    }

    function test_verify_revertsWhenDeployerHoldsRoleRegistryRole() public {
        Deploy.Deployed memory d = script.deploy(_params(block.chainid, "tTBILL", 1 days, makeAddr("usdc")));
        vm.expectRevert(abi.encodeWithSelector(Deploy.DeployerHasRole.selector, issuerAdmin, address(d.roles)));
        script.verifyDeployed(d, issuerAdmin);
    }

    function test_verify_revertsWhenRecordedDeployerIsZero() public {
        Deploy.Deployed memory d = script.deploy(_params(block.chainid, "tTBILL", 1 days, makeAddr("usdc")));
        vm.expectRevert(Deploy.ZeroDeployer.selector);
        script.verifyDeployed(d, address(0));
    }

    function test_verify_revertsWhenSettlementUsdcDiffersFromRecord() public {
        Deploy.Deployed memory d = script.deploy(_params(block.chainid, "tTBILL", 1 days, makeAddr("usdc")));
        d.usdc = makeAddr("otherUsdc");
        vm.expectRevert(
            abi.encodeWithSelector(Deploy.SettlementWrongUsdc.selector, makeAddr("usdc"), makeAddr("otherUsdc"))
        );
        script.verifyDeployed(d, address(script));
    }

    function test_verify_arcRevertsWhenRecordedUsdcIsNotArcUsdc() public {
        vm.chainId(5042002);
        vm.fee(20 gwei);
        Deploy.Deployed memory d = script.deploy(_params(5042002, "tTBILL", 1 hours, ARC_USDC));
        d.usdc = makeAddr("usdc");
        vm.expectRevert(abi.encodeWithSelector(Deploy.WrongUsdc.selector, makeAddr("usdc")));
        script.verifyDeployed(d, address(script));
    }

    function test_verify_revertsWhenTokenWiredToAnotherIdentityRegistry() public {
        Deploy.Deployed memory d = script.deploy(_params(block.chainid, "tTBILL", 1 days, makeAddr("usdc")));
        Deploy.Deployed memory other = script.deploy(_params(block.chainid, "tTBILL", 1 days, makeAddr("usdc")));
        d.identityRegistry = IdentityRegistry(address(other.identityRegistry));
        vm.expectRevert(abi.encodeWithSelector(Deploy.WrongWiring.selector, address(d.token)));
        script.verifyDeployed(d, address(script));
    }

    function test_verify_revertsWhenTokenWiredToAnotherCompliance() public {
        Deploy.Deployed memory d = script.deploy(_params(block.chainid, "tTBILL", 1 days, makeAddr("usdc")));
        Deploy.Deployed memory other = script.deploy(_params(block.chainid, "tTBILL", 1 days, makeAddr("usdc")));
        d.compliance = ModularCompliance(address(other.compliance));
        vm.expectRevert(abi.encodeWithSelector(Deploy.WrongWiring.selector, address(d.token)));
        script.verifyDeployed(d, address(script));
    }

    function test_verify_revertsWhenTokenWiredToAnotherRoleRegistry() public {
        Deploy.Deployed memory d = script.deploy(_params(block.chainid, "tTBILL", 1 days, makeAddr("usdc")));
        Deploy.Deployed memory other = script.deploy(_params(block.chainid, "tTBILL", 1 days, makeAddr("usdc")));
        d.roles = RoleRegistry(address(other.roles));
        vm.expectRevert(abi.encodeWithSelector(Deploy.WrongWiring.selector, address(d.token)));
        script.verifyDeployed(d, address(script));
    }

    function test_verify_revertsWhenSettlementWiredToAnotherRoleRegistry() public {
        Deploy.Deployed memory d = script.deploy(_params(block.chainid, "tTBILL", 1 days, makeAddr("usdc")));
        Deploy.Deployed memory other = script.deploy(_params(block.chainid, "tTBILL", 1 days, makeAddr("usdc")));
        d.settlement = new AtomicDvPSettlement(
            IRoleRegistry(address(other.roles)), ITreasuryToken(address(d.token)), IERC20(makeAddr("usdc"))
        );
        vm.expectRevert(abi.encodeWithSelector(Deploy.WrongWiring.selector, address(d.settlement)));
        script.verifyDeployed(d, address(script));
    }

    function test_verify_revertsWhenIdentityRegistryWiredToAnotherRoleRegistry() public {
        Deploy.Deployed memory d = script.deploy(_params(block.chainid, "tTBILL", 1 days, makeAddr("usdc")));
        Deploy.Deployed memory other = script.deploy(_params(block.chainid, "tTBILL", 1 days, makeAddr("usdc")));
        // a token wired to the swapped registry, so only the registry's own role wiring is wrong
        d.identityRegistry = new IdentityRegistry(IRoleRegistry(address(other.roles)));
        d.token = new TreasuryToken(
            "x",
            "x",
            IRoleRegistry(address(d.roles)),
            IIdentityRegistry(address(d.identityRegistry)),
            IModularCompliance(address(d.compliance))
        );
        vm.expectRevert(abi.encodeWithSelector(Deploy.WrongWiring.selector, address(d.identityRegistry)));
        script.verifyDeployed(d, address(script));
    }
}
