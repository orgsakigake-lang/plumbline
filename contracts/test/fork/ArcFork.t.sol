// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {Deploy} from "../../script/Deploy.s.sol";

/// @notice Runs against Arc testnet. Skipped unless ARC_TESTNET_RPC_URL is set.
contract ArcForkTest is Test {
    address internal constant USDC = 0x3600000000000000000000000000000000000000;
    address internal constant MULTICALL3 = 0xcA11bde05977b3631167028862bE2a173976CA11;
    address internal constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;

    function setUp() public {
        string memory url = vm.envOr("ARC_TESTNET_RPC_URL", string(""));
        if (bytes(url).length == 0) vm.skip(true);
        vm.createSelectFork(url);
    }

    function test_fork_chainAndBaseFee() public view {
        assertEq(block.chainid, 5042002);
        assertGe(block.basefee, 20 gwei);
    }

    function test_fork_systemContractsHaveCode() public view {
        assertGt(USDC.code.length, 0);
        assertGt(MULTICALL3.code.length, 0);
        assertGt(PERMIT2.code.length, 0);
    }

    function test_fork_usdcDecimalsAreSix() public view {
        assertEq(IERC20Metadata(USDC).decimals(), 6);
    }

    function test_fork_fullDeploySucceeds() public {
        Deploy script = new Deploy();
        Deploy.Params memory p;
        p.expectedChainId = 5042002;
        p.adminSafe = makeAddr("safe");
        p.issuerAdmin = makeAddr("issuerAdmin");
        p.transferAgent = makeAddr("transferAgent");
        p.complianceOfficer = makeAddr("officer");
        p.timelockDelay = 1 days;
        p.adminTransferDelay = 3 days;
        p.usdc = USDC;
        p.tokenName = "Demo Treasury Bill Token (unbacked)";
        p.tokenSymbol = "tTBILL";
        p.allowedCountries = new uint16[](1);
        p.allowedCountries[0] = 840;
        p.maxHolders = 100;
        p.maxBalance = 10_000_000e6;
        Deploy.Deployed memory d = script.deploy(p);
        assertEq(d.compliance.token(), address(d.token));
        assertEq(d.roles.defaultAdmin(), d.timelock);
    }
}
