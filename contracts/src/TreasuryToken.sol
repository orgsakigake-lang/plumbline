// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {IRoleRegistry} from "./interfaces/IRoleRegistry.sol";
import {IIdentityRegistry} from "./interfaces/IIdentityRegistry.sol";
import {IModularCompliance} from "./interfaces/IModularCompliance.sol";
import {ITreasuryToken} from "./interfaces/ITreasuryToken.sol";
import {Roles} from "./Roles.sol";

/// @notice Unaudited reference implementation. Unbacked demo token: every movement is gated by
/// identity, address freezes, partial freezes, pause and pluggable compliance modules.
contract TreasuryToken is ERC20, Pausable, ITreasuryToken {
    IRoleRegistry public immutable roles;
    IIdentityRegistry public immutable identityRegistry;
    IModularCompliance public immutable compliance;

    mapping(address => bool) private _frozen;
    mapping(address => uint256) private _frozenTokens;
    uint256 public holderCount;

    constructor(
        string memory name_,
        string memory symbol_,
        IRoleRegistry roles_,
        IIdentityRegistry identityRegistry_,
        IModularCompliance compliance_
    ) ERC20(name_, symbol_) {
        roles = roles_;
        identityRegistry = identityRegistry_;
        compliance = compliance_;
    }

    modifier onlyIssuerAdmin() {
        if (!roles.hasRole(Roles.ISSUER_ADMIN_ROLE, msg.sender)) revert NotIssuerAdmin();
        _;
    }

    modifier onlyComplianceOfficer() {
        if (!roles.hasRole(Roles.COMPLIANCE_OFFICER_ROLE, msg.sender)) revert NotComplianceOfficer();
        _;
    }

    modifier onlyTransferAgent() {
        if (!roles.hasRole(Roles.TRANSFER_AGENT_ROLE, msg.sender)) revert NotTransferAgent();
        _;
    }

    function decimals() public pure override(ERC20, IERC20Metadata) returns (uint8) {
        return 6;
    }

    // ---- views
    function isFrozen(address wallet) external view returns (bool) {
        return _frozen[wallet];
    }

    function getFrozenTokens(address wallet) external view returns (uint256) {
        return _frozenTokens[wallet];
    }

    function freeBalanceOf(address wallet) public view returns (uint256) {
        return balanceOf(wallet) - _frozenTokens[wallet];
    }

    // ---- gated transfers
    function transfer(address to, uint256 amount) public override(ERC20, IERC20) returns (bool) {
        _checkTransfer(msg.sender, to, amount);
        return super.transfer(to, amount);
    }

    function transferFrom(address from, address to, uint256 amount) public override(ERC20, IERC20) returns (bool) {
        _checkTransfer(from, to, amount);
        return super.transferFrom(from, to, amount);
    }

    /// @dev Gating for ordinary holder-initiated movements. First failing check decides the error.
    function _checkTransfer(address from, address to, uint256 amount) internal view {
        _requireNotPaused();
        if (_frozen[from]) revert AddressIsFrozen(from);
        if (_frozen[to]) revert AddressIsFrozen(to);
        if (!identityRegistry.isVerified(from)) revert NotVerified(from);
        if (!identityRegistry.isVerified(to)) revert NotVerified(to);
        _requireFree(from, amount);
        (bool ok, bytes32 reason) = compliance.checkTransfer(from, to, amount);
        if (!ok) revert ComplianceRejected(reason);
    }

    function _requireFree(address wallet, uint256 amount) internal view {
        uint256 free = freeBalanceOf(wallet);
        if (amount > free) revert InsufficientFreeBalance(wallet, free, amount);
    }

    // ---- issuance
    function mint(address to, uint256 amount) external onlyIssuerAdmin {
        _requireNotPaused();
        if (!identityRegistry.isVerified(to)) revert NotVerified(to);
        if (_frozen[to]) revert AddressIsFrozen(to);
        (bool ok, bytes32 reason) = compliance.checkTransfer(address(0), to, amount);
        if (!ok) revert ComplianceRejected(reason);
        _mint(to, amount);
    }

    function burn(address from, uint256 amount) external onlyIssuerAdmin {
        _requireFree(from, amount);
        _burn(from, amount);
    }

    // ---- pause
    function pause() external onlyComplianceOfficer {
        _pause();
    }

    function unpause() external onlyIssuerAdmin {
        _unpause();
    }

    // ---- freezes
    function setAddressFrozen(address wallet, bool frozen) external onlyComplianceOfficer {
        _frozen[wallet] = frozen;
        emit AddressFrozen(wallet, frozen, msg.sender);
    }

    function freezePartialTokens(address wallet, uint256 amount) external onlyComplianceOfficer {
        if (_frozenTokens[wallet] + amount > balanceOf(wallet)) revert FreezeExceedsBalance();
        _frozenTokens[wallet] += amount;
        emit TokensFrozen(wallet, amount);
    }

    function unfreezePartialTokens(address wallet, uint256 amount) external onlyComplianceOfficer {
        if (amount > _frozenTokens[wallet]) revert UnfreezeExceedsFrozen();
        _frozenTokens[wallet] -= amount;
        emit TokensUnfrozen(wallet, amount);
    }

    // ---- transfer-agent powers
    /// @notice Moves `amount` from `from` to `to` on a transfer agent's authority (e.g. a court order).
    /// `to` must be verified. Sender freezes, pause and compliance modules are ignored. A recipient that is
    /// address-frozen is ALLOWED: a court order may move tokens into a held wallet, which stays frozen.
    /// Reverts when `from` is the zero address (that would be a mint) or `amount` is zero (an annotated
    /// zero-value Transfer carries no economic meaning and is refused at the source).
    /// @dev Event order (indexer contract): TokensUnfrozen (if any), Transfer, ForcedTransfer.
    function forcedTransfer(address from, address to, uint256 amount, bytes32 reasonCode) external onlyTransferAgent {
        if (from == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();
        if (from == to) revert SameWallet();
        if (!identityRegistry.isVerified(to)) revert NotVerified(to);
        uint256 balance = balanceOf(from);
        if (amount > balance) revert InsufficientFreeBalance(from, balance, amount);
        uint256 free = balance - _frozenTokens[from];
        if (amount > free) {
            uint256 shortfall = amount - free;
            _frozenTokens[from] -= shortfall;
            emit TokensUnfrozen(from, shortfall);
        }
        _update(from, to, amount);
        emit ForcedTransfer(from, to, amount, reasonCode, msg.sender);
    }

    /// @notice Moves the whole balance of `lostWallet`, its partially frozen amount and its address-frozen flag
    /// to `newWallet` (which must be verified). A `newWallet` that is already address-frozen is ALLOWED and
    /// stays frozen: recovery carries the frozen flag, it never clears one. Reverts when `lostWallet` is the
    /// zero address or holds nothing.
    /// @dev Event order (indexer contract): TokensUnfrozen (if any), Transfer, RecoverySuccess,
    /// TokensFrozen on newWallet (if any), AddressFrozen on newWallet (if lostWallet was frozen).
    /// lostWallet's own address-frozen flag is left untouched.
    function recoveryAddress(address lostWallet, address newWallet, bytes32 reasonCode) external onlyTransferAgent {
        if (lostWallet == address(0)) revert ZeroAddress();
        if (lostWallet == newWallet) revert SameWallet();
        if (!identityRegistry.isVerified(newWallet)) revert NotVerified(newWallet);
        uint256 balance = balanceOf(lostWallet);
        if (balance == 0) revert NothingToRecover();

        uint256 frozenAmount = _frozenTokens[lostWallet];
        if (frozenAmount > 0) {
            _frozenTokens[lostWallet] = 0;
            emit TokensUnfrozen(lostWallet, frozenAmount);
        }
        _update(lostWallet, newWallet, balance);
        emit RecoverySuccess(lostWallet, newWallet, balance, reasonCode, msg.sender);
        if (frozenAmount > 0) {
            _frozenTokens[newWallet] += frozenAmount;
            emit TokensFrozen(newWallet, frozenAmount);
        }
        if (_frozen[lostWallet]) {
            _frozen[newWallet] = true;
            emit AddressFrozen(newWallet, true, msg.sender);
        }
    }

    // ---- holder count
    function _update(address from, address to, uint256 value) internal override {
        uint256 fromBefore = from == address(0) ? 0 : balanceOf(from);
        uint256 toBefore = to == address(0) ? 0 : balanceOf(to);
        super._update(from, to, value);
        if (from != address(0) && fromBefore != 0 && balanceOf(from) == 0) holderCount--;
        if (to != address(0) && toBefore == 0 && balanceOf(to) != 0) holderCount++;
    }
}
