// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
import {Deploy} from "../../script/Deploy.s.sol";
import {Roles} from "../../src/Roles.sol";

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
}
