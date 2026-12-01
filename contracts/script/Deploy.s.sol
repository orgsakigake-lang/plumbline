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
import {Roles} from "../src/Roles.sol";
import {IRoleRegistry} from "../src/interfaces/IRoleRegistry.sol";
import {IIdentityRegistry} from "../src/interfaces/IIdentityRegistry.sol";
import {IModularCompliance} from "../src/interfaces/IModularCompliance.sol";
import {ITreasuryToken} from "../src/interfaces/ITreasuryToken.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @notice Unaudited reference deployment. The deployer ends with no role anywhere.
/// The deployer is whoever creates the contracts: the broadcaster under `forge script --broadcast`,
/// or this script contract when `deploy` is called directly from a test.
///
/// Two steps, so a failed broadcast never leaves a trusted record:
///  1. `forge script script/Deploy.s.sol --broadcast ...` (`run()`) writes
///     `deployments/<chainId>.pending.json` (addresses, deployer, simulated block). This file is NOT a
///     deployment record: forge writes it before any transaction is confirmed.
///  2. After the broadcast has fully confirmed, run
///     `forge script script/Deploy.s.sol --sig "verify()" --rpc-url ...` (no broadcast). It checks the live
///     chain (code at all nine addresses, a non-zero recorded deployer holding no role, contract-to-contract
///     wiring, the settlement's USDC against the recorded one, admin wiring, bound compliance) and only
///     then writes `deployments/<chainId>.json`, the file indexers start from.
/// After a partial or failed broadcast: do not run `verify()`. Delete the pending file, check the broadcast
/// receipts (`forge script ... --resume` retries unsent transactions), or redeploy from a fresh nonce;
/// never hand-write the final file.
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
    error ZeroAddress();
    error AdminTransferDelayTooLarge(uint256 delay);
    error NoCode(address account);
    error DeployerHasRole(address deployer, address target);
    error WrongAdmin();
    error ComplianceNotBound();
    error WrongModules();
    error SettlementWrongToken();
    error SettlementWrongUsdc(address actual, address recorded);
    error WrongWiring(address target);
    error ZeroDeployer();

    struct Params {
        uint256 expectedChainId;
        address adminSafe;
        address issuerAdmin;
        address transferAgent;
        address complianceOfficer;
        uint256 timelockDelay;
        uint256 adminTransferDelay;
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
        address usdc;
        uint256 deploymentBlock;
    }

    /// @notice Reads env, deploys under the forge-provided signer (--account / --private-key / --ledger)
    /// and writes deployments/<chainId>.pending.json. No key is ever read from env here.
    function run() external returns (Deployed memory d) {
        Params memory p;
        p.expectedChainId = vm.envUint("EXPECTED_CHAIN_ID");
        p.adminSafe = vm.envAddress("ADMIN_SAFE");
        p.issuerAdmin = vm.envAddress("ISSUER_ADMIN");
        p.transferAgent = vm.envAddress("TRANSFER_AGENT");
        p.complianceOfficer = vm.envAddress("COMPLIANCE_OFFICER");
        p.timelockDelay = vm.envUint("TIMELOCK_DELAY");
        p.adminTransferDelay = vm.envUint("ADMIN_TRANSFER_DELAY");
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
        address deployer = _deployer();
        d = deploy(p);
        vm.stopBroadcast();

        // dry runs leave nothing behind; a broadcast leaves only the pending file (see header)
        if (vm.isContext(VmSafe.ForgeContext.ScriptBroadcast)) writePending(d, deployer);
    }

    /// @notice Run after the broadcast has confirmed, without --broadcast, against the live chain.
    /// Reads the pending file, verifies it and writes deployments/<chainId>.json.
    function verify() external {
        string memory pending = vm.readFile(_path(".pending.json"));
        Deployed memory d;
        d.timelock = vm.parseJsonAddress(pending, ".timelock");
        d.roles = RoleRegistry(vm.parseJsonAddress(pending, ".roleRegistry"));
        d.identityRegistry = IdentityRegistry(vm.parseJsonAddress(pending, ".identityRegistry"));
        d.compliance = ModularCompliance(vm.parseJsonAddress(pending, ".compliance"));
        d.token = TreasuryToken(vm.parseJsonAddress(pending, ".token"));
        d.jurisdictionModule = JurisdictionModule(vm.parseJsonAddress(pending, ".jurisdictionModule"));
        d.maxHoldersModule = MaxHoldersModule(vm.parseJsonAddress(pending, ".maxHoldersModule"));
        d.maxBalanceModule = MaxBalanceModule(vm.parseJsonAddress(pending, ".maxBalanceModule"));
        d.settlement = AtomicDvPSettlement(vm.parseJsonAddress(pending, ".settlement"));
        d.usdc = vm.parseJsonAddress(pending, ".usdc");
        d.deploymentBlock = vm.parseJsonUint(pending, ".deploymentBlock");
        verifyDeployed(d, vm.parseJsonAddress(pending, ".deployer"));
        _write(d, ".json", address(0));
    }

    /// @notice Checks the live chain state of a deployment; reverts with a custom error on any mismatch.
    function verifyDeployed(Deployed memory d, address deployer) public view {
        if (deployer == address(0)) revert ZeroDeployer();
        address[9] memory all = [
            d.timelock,
            address(d.roles),
            address(d.identityRegistry),
            address(d.compliance),
            address(d.token),
            address(d.jurisdictionModule),
            address(d.maxHoldersModule),
            address(d.maxBalanceModule),
            address(d.settlement)
        ];
        for (uint256 i = 0; i < all.length; i++) {
            if (all[i].code.length == 0) revert NoCode(all[i]);
        }

        // wiring: every contract points at the recorded siblings and the recorded USDC
        if (
            address(d.token.identityRegistry()) != address(d.identityRegistry)
                || address(d.token.compliance()) != address(d.compliance)
                || address(d.token.roles()) != address(d.roles)
        ) revert WrongWiring(address(d.token));
        if (address(d.identityRegistry.roles()) != address(d.roles)) revert WrongWiring(address(d.identityRegistry));
        if (address(d.settlement.roles()) != address(d.roles)) revert WrongWiring(address(d.settlement));
        if ((block.chainid == ARC_MAINNET || block.chainid == ARC_TESTNET) && d.usdc != ARC_USDC) {
            revert WrongUsdc(d.usdc);
        }
        if (address(d.settlement.usdc()) != d.usdc) revert SettlementWrongUsdc(address(d.settlement.usdc()), d.usdc);

        TimelockController tl = TimelockController(payable(d.timelock));
        bytes32[4] memory tlRoles =
            [tl.DEFAULT_ADMIN_ROLE(), tl.PROPOSER_ROLE(), tl.EXECUTOR_ROLE(), tl.CANCELLER_ROLE()];
        for (uint256 i = 0; i < tlRoles.length; i++) {
            if (tl.hasRole(tlRoles[i], deployer)) revert DeployerHasRole(deployer, d.timelock);
        }
        bytes32[4] memory regRoles =
            [bytes32(0), Roles.ISSUER_ADMIN_ROLE, Roles.TRANSFER_AGENT_ROLE, Roles.COMPLIANCE_OFFICER_ROLE];
        for (uint256 i = 0; i < regRoles.length; i++) {
            if (d.roles.hasRole(regRoles[i], deployer)) revert DeployerHasRole(deployer, address(d.roles));
        }

        if (d.roles.defaultAdmin() != d.timelock) revert WrongAdmin();
        if (d.compliance.token() != address(d.token)) revert ComplianceNotBound();
        address[] memory mods = d.compliance.getModules();
        if (
            mods.length != 3 || mods[0] != address(d.jurisdictionModule) || mods[1] != address(d.maxHoldersModule)
                || mods[2] != address(d.maxBalanceModule)
        ) revert WrongModules();
        if (address(d.settlement.token()) != address(d.token)) revert SettlementWrongToken();
    }

    function deploy(Params memory p) public returns (Deployed memory d) {
        _checkChain(p);
        if (
            p.adminSafe == address(0) || p.issuerAdmin == address(0) || p.transferAgent == address(0)
                || p.complianceOfficer == address(0) || p.usdc == address(0)
        ) revert ZeroAddress();
        if (p.adminTransferDelay > type(uint48).max) revert AdminTransferDelayTooLarge(p.adminTransferDelay);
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

        d.roles = new RoleRegistry(
            uint48(p.adminTransferDelay), d.timelock, p.issuerAdmin, p.transferAgent, p.complianceOfficer
        );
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
        d.usdc = p.usdc;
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

    function writePending(Deployed memory d, address deployer) public {
        _write(d, ".pending.json", deployer);
    }

    function _path(string memory suffix) internal view returns (string memory) {
        return string.concat("deployments/", vm.toString(block.chainid), suffix);
    }

    function _write(Deployed memory d, string memory suffix, address deployer) internal {
        string memory k = string.concat("deployment", suffix);
        vm.serializeAddress(k, "timelock", d.timelock);
        vm.serializeAddress(k, "roleRegistry", address(d.roles));
        vm.serializeAddress(k, "identityRegistry", address(d.identityRegistry));
        vm.serializeAddress(k, "compliance", address(d.compliance));
        vm.serializeAddress(k, "token", address(d.token));
        vm.serializeAddress(k, "jurisdictionModule", address(d.jurisdictionModule));
        vm.serializeAddress(k, "maxHoldersModule", address(d.maxHoldersModule));
        vm.serializeAddress(k, "maxBalanceModule", address(d.maxBalanceModule));
        vm.serializeAddress(k, "settlement", address(d.settlement));
        vm.serializeAddress(k, "usdc", d.usdc);
        if (deployer != address(0)) vm.serializeAddress(k, "deployer", deployer);
        string memory json = vm.serializeUint(k, "deploymentBlock", d.deploymentBlock);
        vm.writeJson(json, _path(suffix));
    }
}
