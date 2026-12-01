// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ITreasuryToken} from "./ITreasuryToken.sol";

/// @notice Single-transaction delivery-versus-payment from a doubly-signed EIP-712 trade ticket.
interface IAtomicDvPSettlement {
    enum Status {
        NONE,
        SETTLED,
        CANCELLED
    }

    struct Trade {
        address seller;
        address buyer;
        uint256 tokenAmount; // tTBILL base units (6 dec)
        uint256 usdcAmount; // USDC base units (6 dec, ERC-20 interface)
        /// One nonce per (seller, buyer) per quote. settlementId = keccak(chainId, contract, nonce, seller, buyer)
        /// does NOT cover the amounts or the deadline: two tickets with the same (nonce, seller, buyer) share one
        /// id, so at most one of them can settle and `cancel` kills all of them. A re-quote MUST use a fresh nonce.
        uint256 nonce;
        uint64 deadline;
    }
    // EIP-712 domain: name "ArcTreasuryDvP", version "1", chainId, verifyingContract.
    // TRADE_TYPEHASH = keccak256("Trade(address seller,address buyer,uint256 tokenAmount,uint256 usdcAmount,uint256 nonce,uint64 deadline)")

    event SettlementExecuted(
        bytes32 indexed settlementId,
        address indexed seller,
        address indexed buyer,
        uint256 tokenAmount,
        uint256 usdcAmount,
        uint256 nonce
    );
    event SettlementCancelled(
        bytes32 indexed settlementId, address indexed seller, address indexed buyer, uint256 nonce, address by
    );
    event Swept(address indexed asset, address indexed to, uint256 amount);

    error NotTransferAgent();
    error NotComplianceOfficer();
    error NotIssuerAdmin();
    error Expired(uint64 deadline);
    error InvalidSignature(address signer);
    error SettlementNotOpen(bytes32 id, Status status);
    error InvalidTrade();
    error DeltaMismatch();
    error NotParty();
    error UnsupportedAsset(address asset);
    error ZeroRecipient();

    function settle(Trade calldata t, bytes calldata sellerSig, bytes calldata buyerSig)
        external
        returns (bytes32 settlementId); // TRANSFER_AGENT; nonReentrant; whenNotPaused
    function cancel(Trade calldata t) external; // msg.sender is seller or buyer
    function settlementIdOf(address seller, address buyer, uint256 nonce) external view returns (bytes32);
    function statusOf(bytes32 settlementId) external view returns (Status);
    function hashTrade(Trade calldata t) external view returns (bytes32);
    function pause() external; // COMPLIANCE_OFFICER
    function unpause() external; // ISSUER_ADMIN
    function sweep(address asset, address to) external; // ISSUER_ADMIN; asset is the token, USDC, or address(0) for native
    function token() external view returns (ITreasuryToken);
    function usdc() external view returns (IERC20);
}
