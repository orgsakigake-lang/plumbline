// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {Address} from "@openzeppelin/contracts/utils/Address.sol";
import {IAtomicDvPSettlement} from "./interfaces/IAtomicDvPSettlement.sol";
import {ITreasuryToken} from "./interfaces/ITreasuryToken.sol";
import {IRoleRegistry} from "./interfaces/IRoleRegistry.sol";
import {Roles} from "./Roles.sol";

/// @notice Unaudited reference implementation. Swaps tTBILL seller->buyer and USDC buyer->seller in one
/// transaction from a trade ticket signed by both parties (EOA or ERC-1271). There is no escrow state:
/// if either leg fails, the whole transaction reverts and nothing moves.
contract AtomicDvPSettlement is IAtomicDvPSettlement, EIP712, ReentrancyGuard, Pausable {
    using SafeERC20 for IERC20;

    bytes32 public constant TRADE_TYPEHASH = keccak256(
        "Trade(address seller,address buyer,uint256 tokenAmount,uint256 usdcAmount,uint256 nonce,uint64 deadline)"
    );

    IRoleRegistry public immutable roles;
    ITreasuryToken public immutable token;
    IERC20 public immutable usdc;

    mapping(bytes32 => Status) private _status;

    constructor(IRoleRegistry roles_, ITreasuryToken token_, IERC20 usdc_) EIP712("ArcTreasuryDvP", "1") {
        roles = roles_;
        token = token_;
        usdc = usdc_;
    }

    modifier onlyTransferAgent() {
        if (!roles.hasRole(Roles.TRANSFER_AGENT_ROLE, msg.sender)) revert NotTransferAgent();
        _;
    }

    modifier onlyComplianceOfficer() {
        if (!roles.hasRole(Roles.COMPLIANCE_OFFICER_ROLE, msg.sender)) revert NotComplianceOfficer();
        _;
    }

    modifier onlyIssuerAdmin() {
        if (!roles.hasRole(Roles.ISSUER_ADMIN_ROLE, msg.sender)) revert NotIssuerAdmin();
        _;
    }

    // ---- views

    function settlementIdOf(address seller, address buyer, uint256 nonce) public view returns (bytes32) {
        return keccak256(abi.encode(block.chainid, address(this), nonce, seller, buyer));
    }

    function statusOf(bytes32 settlementId) external view returns (Status) {
        return _status[settlementId];
    }

    function hashTrade(Trade calldata t) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(abi.encode(TRADE_TYPEHASH, t.seller, t.buyer, t.tokenAmount, t.usdcAmount, t.nonce, t.deadline))
        );
    }

    // ---- settlement

    /// @notice Settles a doubly-signed ticket. The settlement id is derived from (chainId, this contract, nonce,
    /// seller, buyer) only, not from the amounts or deadline: a re-quote between the same parties MUST use a
    /// fresh nonce, otherwise the old and new tickets share one id, only the first to arrive can settle, and a
    /// `cancel` of either kills both.
    function settle(Trade calldata t, bytes calldata sellerSig, bytes calldata buyerSig)
        external
        nonReentrant
        onlyTransferAgent
        whenNotPaused
        returns (bytes32 settlementId)
    {
        if (t.seller == address(0) || t.buyer == address(0) || t.seller == t.buyer) revert InvalidTrade();
        if (t.tokenAmount == 0 || t.usdcAmount == 0) revert InvalidTrade();
        // Validity window only, never ordering (ADR-002).
        // Triage SL-06
        // slither-disable-next-line timestamp
        if (block.timestamp > t.deadline) revert Expired(t.deadline); // forge-lint: disable-line(block-timestamp)

        settlementId = settlementIdOf(t.seller, t.buyer, t.nonce);
        Status s = _status[settlementId];
        if (s != Status.NONE) revert SettlementNotOpen(settlementId, s);

        bytes32 digest = hashTrade(t);
        if (!SignatureChecker.isValidSignatureNow(t.seller, digest, sellerSig)) revert InvalidSignature(t.seller);
        if (!SignatureChecker.isValidSignatureNow(t.buyer, digest, buyerSig)) revert InvalidSignature(t.buyer);

        _status[settlementId] = Status.SETTLED;
        _swap(t);

        emit SettlementExecuted(settlementId, t.seller, t.buyer, t.tokenAmount, t.usdcAmount, t.nonce);
    }

    /// @dev Both legs, then exact balance-delta assertions. Any failure reverts the whole settlement.
    // Triage SL-01, SL-02 in docs/slither-triage.md
    // slither-disable-start reentrancy-balance,arbitrary-send-erc20
    function _swap(Trade calldata t) private {
        uint256 sellerUsdc = usdc.balanceOf(t.seller);
        uint256 buyerToken = token.balanceOf(t.buyer);
        uint256 ownToken = token.balanceOf(address(this));
        uint256 ownUsdc = usdc.balanceOf(address(this));

        // The token reverts on any gating failure; a false return is treated as a mismatch too.
        if (!token.transferFrom(t.seller, t.buyer, t.tokenAmount)) revert DeltaMismatch();
        usdc.safeTransferFrom(t.buyer, t.seller, t.usdcAmount);

        if (
            usdc.balanceOf(t.seller) != sellerUsdc + t.usdcAmount
                || token.balanceOf(t.buyer) != buyerToken + t.tokenAmount || token.balanceOf(address(this)) != ownToken
                || usdc.balanceOf(address(this)) != ownUsdc
        ) revert DeltaMismatch();
    }
    // slither-disable-end reentrancy-balance,arbitrary-send-erc20

    function cancel(Trade calldata t) external {
        if (msg.sender != t.seller && msg.sender != t.buyer) revert NotParty();
        bytes32 id = settlementIdOf(t.seller, t.buyer, t.nonce);
        Status s = _status[id];
        if (s != Status.NONE) revert SettlementNotOpen(id, s);
        _status[id] = Status.CANCELLED;
        emit SettlementCancelled(id, t.seller, t.buyer, t.nonce, msg.sender);
    }

    // ---- operations

    function pause() external onlyComplianceOfficer {
        _pause();
    }

    function unpause() external onlyIssuerAdmin {
        _unpause();
    }

    // Triage SL-07
    // slither-disable-start reentrancy-events
    /// @notice Removes donated balances. The contract never holds funds in normal operation.
    /// On Arc, native USDC (18 decimals, `asset == address(0)`) and the USDC ERC-20 interface (6 decimals,
    /// `asset == usdc`) are two views of the SAME underlying balance: sweeping one also empties the other.
    /// The ERC-20 sweep moves whole 10^-6 units only and can leave sub-10^12-wei dust that only the native
    /// sweep removes. `Swept.amount` is in the units of the swept interface (wei for native, 6-decimal base
    /// units for the ERC-20).
    function sweep(address asset, address to) external onlyIssuerAdmin {
        if (to == address(0)) revert ZeroRecipient();
        uint256 amount = 0;
        if (asset == address(0)) {
            amount = address(this).balance;
            Address.sendValue(payable(to), amount);
        } else if (asset == address(usdc)) {
            amount = usdc.balanceOf(address(this));
            usdc.safeTransfer(to, amount);
        } else if (asset == address(token)) {
            amount = token.balanceOf(address(this));
            if (!token.transfer(to, amount)) revert DeltaMismatch();
        } else {
            revert UnsupportedAsset(asset);
        }
        emit Swept(asset, to, amount);
    }
    // slither-disable-end reentrancy-events
}
