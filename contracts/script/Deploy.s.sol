// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script} from "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
import {RoleRegistry} from "../src/RoleRegistry.sol";
import {IdentityRegistry} from "../src/IdentityRegistry.sol";
import {ModularCompliance} from "../src/ModularCompliance.sol";
import {TreasuryToken} from "../src/TreasuryToken.sol";
import {AtomicDvPSettlement} from "../src/AtomicDvPSettlement.sol";
import {JurisdictionModule} from "../src/modules/JurisdictionModule.sol";
import {MaxHoldersModule} from "../src/modules/MaxHoldersModule.sol";
import {MaxBalanceModule} from "../src/modules/MaxBalanceModule.sol";
import {IRoleRegistry} from "../src/interfaces/IRoleRegistry.sol";
import {IIdentityRegistry} from "../src/interfaces/IIdentityRegistry.sol";
import {IModularCompliance} from "../src/interfaces/IModularCompliance.sol";
import {ITreasuryToken} from "../src/interfaces/ITreasuryToken.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @notice Unaudited reference deployment. The deployer ends with no role anywhere.
/// The deployer is whoever creates the contracts: the broadcaster under `forge script --broadcast`,
/// or this script contract when `deploy` is called directly from a test.
contract Deploy is Script {
    uint256 internal constant ARC_MAINNET = 5042;
    uint256 internal constant ARC_TESTNET = 5042002;
    address internal constant ARC_USDC = 0x3600000000000000000000000000000000000000;
    uint256 internal constant MIN_ARC_BASE_FEE = 20 gwei;
    uint256 internal constant MIN_MAINNET_TIMELOCK_DELAY = 172800;
    bytes32 internal constant MAINNET_SYMBOL_HASH = keccak256("tTBILL-DEMO");

    error WrongChainId(uint256 expected, uint256 actual);
    error BaseFeeTooLow(uint256 baseFee);
    error WrongUsdc(address usdc);
    error BadSymbol();
    error DelayTooShort();
    error CountryOutOfRange(uint256 country);

    struct Params {
        uint256 expectedChainId;
        address adminSafe;
        address issuerAdmin;
        address transferAgent;
        address complianceOfficer;
        uint256 timelockDelay;
        uint48 adminTransferDelay;
        address usdc;
        string tokenName;
        string tokenSymbol;
        uint16[] allowedCountries;
        uint256 maxHolders;
        uint256 maxBalance;
    }

    struct Deployed {
        address timelock;
        RoleRegistry roles;
        IdentityRegistry identityRegistry;
        ModularCompliance compliance;
        TreasuryToken token;
        JurisdictionModule jurisdictionModule;
        MaxHoldersModule maxHoldersModule;
        MaxBalanceModule maxBalanceModule;
        AtomicDvPSettlement settlement;
        uint256 deploymentBlock;
    }

    /// @notice Reads env, deploys under the forge-provided signer (--account / --private-key / --ledger)
    /// and writes deployments/<chainId>.json. No key is ever read from env here.
    function run() external returns (Deployed memory d) {
        Params memory p;
        p.expectedChainId = vm.envUint("EXPECTED_CHAIN_ID");
        p.adminSafe = vm.envAddress("ADMIN_SAFE");
        p.issuerAdmin = vm.envAddress("ISSUER_ADMIN");
        p.transferAgent = vm.envAddress("TRANSFER_AGENT");
        p.complianceOfficer = vm.envAddress("COMPLIANCE_OFFICER");
        p.timelockDelay = vm.envUint("TIMELOCK_DELAY");
        p.adminTransferDelay = uint48(vm.envUint("ADMIN_TRANSFER_DELAY"));
        p.usdc = vm.envAddress("USDC_ADDRESS");
        p.tokenName = vm.envString("TOKEN_NAME");
        p.tokenSymbol = vm.envString("TOKEN_SYMBOL");
        uint256[] memory countries = vm.envUint("ALLOWED_COUNTRIES", ",");
        p.allowedCountries = new uint16[](countries.length);
        for (uint256 i = 0; i < countries.length; i++) {
            if (countries[i] > type(uint16).max) revert CountryOutOfRange(countries[i]);
            p.allowedCountries[i] = uint16(countries[i]);
        }
        p.maxHolders = vm.envUint("MAX_HOLDERS");
        p.maxBalance = vm.envUint("MAX_BALANCE");

        vm.startBroadcast();
        d = deploy(p);
        vm.stopBroadcast();

        // dry runs must not leave a deployment record behind
        if (vm.isContext(VmSafe.ForgeContext.ScriptBroadcast)) _write(d);
    }

    function deploy(Params memory p) public returns (Deployed memory d) {
        _checkChain(p);
        address deployer = _deployer();

        // Deployer is temporary timelock admin only so it can add the canceller, then renounces.
        address[] memory proposers = new address[](1);
        proposers[0] = p.adminSafe;
        address[] memory executors = new address[](1);
        executors[0] = p.adminSafe;
        TimelockController tl = new TimelockController(p.timelockDelay, proposers, executors, deployer);
        tl.grantRole(tl.CANCELLER_ROLE(), p.complianceOfficer);
        tl.renounceRole(tl.DEFAULT_ADMIN_ROLE(), deployer);
        d.timelock = address(tl);

        d.roles =
            new RoleRegistry(p.adminTransferDelay, d.timelock, p.issuerAdmin, p.transferAgent, p.complianceOfficer);
        IRoleRegistry r = IRoleRegistry(address(d.roles));
        d.identityRegistry = new IdentityRegistry(r);
        d.compliance = new ModularCompliance(r);
        d.token = new TreasuryToken(
            p.tokenName,
            p.tokenSymbol,
            r,
            IIdentityRegistry(address(d.identityRegistry)),
            IModularCompliance(address(d.compliance))
        );

        IModularCompliance c = IModularCompliance(address(d.compliance));
        d.jurisdictionModule = new JurisdictionModule(c, p.allowedCountries);
        d.maxHoldersModule = new MaxHoldersModule(c, p.maxHolders);
        d.maxBalanceModule = new MaxBalanceModule(c, p.maxBalance);
        address[] memory mods = new address[](3);
        mods[0] = address(d.jurisdictionModule);
        mods[1] = address(d.maxHoldersModule);
        mods[2] = address(d.maxBalanceModule);
        d.compliance.bindToken(address(d.token), mods);

        d.settlement = new AtomicDvPSettlement(r, ITreasuryToken(address(d.token)), IERC20(p.usdc));
        // lower bound: the block the script observed; indexers may start here safely
        d.deploymentBlock = block.number;
    }

    function _checkChain(Params memory p) internal view {
        if (block.chainid != p.expectedChainId) revert WrongChainId(p.expectedChainId, block.chainid);
        bool arc = block.chainid == ARC_MAINNET || block.chainid == ARC_TESTNET;
        if (arc) {
            if (block.basefee < MIN_ARC_BASE_FEE) revert BaseFeeTooLow(block.basefee);
            if (p.usdc != ARC_USDC) revert WrongUsdc(p.usdc);
        }
        if (block.chainid == ARC_MAINNET) {
            if (keccak256(bytes(p.tokenSymbol)) != MAINNET_SYMBOL_HASH) revert BadSymbol();
            if (p.timelockDelay < MIN_MAINNET_TIMELOCK_DELAY) revert DelayTooShort();
        }
    }

    /// @dev Under broadcast the creating account is the broadcaster; otherwise this contract creates.
    function _deployer() internal view returns (address) {
        (VmSafe.CallerMode mode, address caller,) = vm.readCallers();
        if (mode == VmSafe.CallerMode.Broadcast || mode == VmSafe.CallerMode.RecurrentBroadcast) {
            return caller;
        }
        return address(this);
    }

    function _write(Deployed memory d) internal {
        string memory k = "deployment";
        vm.serializeAddress(k, "timelock", d.timelock);
        vm.serializeAddress(k, "roleRegistry", address(d.roles));
        vm.serializeAddress(k, "identityRegistry", address(d.identityRegistry));
        vm.serializeAddress(k, "compliance", address(d.compliance));
        vm.serializeAddress(k, "token", address(d.token));
        vm.serializeAddress(k, "jurisdictionModule", address(d.jurisdictionModule));
        vm.serializeAddress(k, "maxHoldersModule", address(d.maxHoldersModule));
        vm.serializeAddress(k, "maxBalanceModule", address(d.maxBalanceModule));
        vm.serializeAddress(k, "settlement", address(d.settlement));
        string memory json = vm.serializeUint(k, "deploymentBlock", d.deploymentBlock);
        vm.writeJson(json, string.concat("deployments/", vm.toString(block.chainid), ".json"));
    }
}
