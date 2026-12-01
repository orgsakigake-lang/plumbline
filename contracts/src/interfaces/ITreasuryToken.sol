// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {IIdentityRegistry} from "./IIdentityRegistry.sol";
import {IModularCompliance} from "./IModularCompliance.sol";
import {IRoleRegistry} from "./IRoleRegistry.sol";

/// @notice Permissioned ERC-20. Also satisfies ITokenView (balanceOf, holderCount, identityRegistry).
interface ITreasuryToken is IERC20, IERC20Metadata {
    event AddressFrozen(address indexed wallet, bool indexed isFrozen, address indexed by);
    event TokensFrozen(address indexed wallet, uint256 amount);
    event TokensUnfrozen(address indexed wallet, uint256 amount);
    /// Emitted immediately after the Transfer log it annotates.
    event ForcedTransfer(
        address indexed from, address indexed to, uint256 amount, bytes32 indexed reasonCode, address operator
    );
    /// Emitted immediately after the Transfer log it annotates.
    event RecoverySuccess(
        address indexed lostWallet,
        address indexed newWallet,
        uint256 amount,
        bytes32 indexed reasonCode,
        address operator
    );

    error NotIssuerAdmin();
    error NotComplianceOfficer();
    error NotTransferAgent();
    error AddressIsFrozen(address wallet);
    error NotVerified(address wallet);
    error InsufficientFreeBalance(address wallet, uint256 free, uint256 needed);
    error ComplianceRejected(bytes32 reason);
    error FreezeExceedsBalance();
    error UnfreezeExceedsFrozen();
    error NothingToRecover();
    error SameWallet();
    error ZeroAddress();
    error ZeroAmount();

    function mint(address to, uint256 amount) external; // ISSUER_ADMIN; to must be verified; not when paused
    function burn(address from, uint256 amount) external; // ISSUER_ADMIN; free balance only

    function pause() external; // COMPLIANCE_OFFICER
    function unpause() external; // ISSUER_ADMIN

    function setAddressFrozen(address wallet, bool frozen) external; // COMPLIANCE_OFFICER
    function freezePartialTokens(address wallet, uint256 amount) external; // COMPLIANCE_OFFICER
    function unfreezePartialTokens(address wallet, uint256 amount) external; // COMPLIANCE_OFFICER

    /// to must be verified. Ignores sender freeze and modules; unfreezes any shortfall first. Reverts on
    /// from == address(0) or amount == 0. A recipient that is address-frozen is allowed (see the implementation).
    function forcedTransfer(address from, address to, uint256 amount, bytes32 reasonCode) external; // TRANSFER_AGENT
    /// Moves the full balance, the frozen amount and the address-frozen flag to newWallet (must be verified).
    /// Reverts on lostWallet == address(0). A newWallet that is already address-frozen is allowed.
    function recoveryAddress(address lostWallet, address newWallet, bytes32 reasonCode) external; // TRANSFER_AGENT

    function isFrozen(address wallet) external view returns (bool);
    function getFrozenTokens(address wallet) external view returns (uint256);
    function freeBalanceOf(address wallet) external view returns (uint256);
    function holderCount() external view returns (uint256); // wallets with non-zero balance
    function identityRegistry() external view returns (IIdentityRegistry);
    function compliance() external view returns (IModularCompliance);
    function roles() external view returns (IRoleRegistry);
}
