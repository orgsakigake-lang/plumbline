// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {BaseTest} from "./Base.t.sol";
import {MockUSDC} from "../mocks/MockUSDC.sol";
import {AtomicDvPSettlement} from "../../src/AtomicDvPSettlement.sol";
import {IAtomicDvPSettlement} from "../../src/interfaces/IAtomicDvPSettlement.sol";
import {ITreasuryToken} from "../../src/interfaces/ITreasuryToken.sol";
import {IRoleRegistry} from "../../src/interfaces/IRoleRegistry.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";

/// @notice Test-only ERC-1271 wallet controlled by one EOA key.
contract Mock1271Wallet is IERC1271 {
    error NotOwner();

    address public immutable owner;

    constructor(address owner_) {
        owner = owner_;
    }

    function approve(IERC20 asset, address spender, uint256 amount) external {
        if (msg.sender != owner) revert NotOwner();
        asset.approve(spender, amount);
    }

    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4) {
        (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecover(hash, signature);
        if (err == ECDSA.RecoverError.NoError && signer == owner) return IERC1271.isValidSignature.selector;
        return 0xffffffff;
    }
}

/// @notice Test-only USDC that silently skims one base unit per transfer (breaks the delta assertion).
contract SkimmingUSDC is MockUSDC {
    address public constant SINK = address(0xdead);

    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != SINK && value > 0) {
            super._update(from, SINK, 1);
            value -= 1;
        }
        super._update(from, to, value);
    }
}

contract AtomicDvPSettlementTest is BaseTest {
    MockUSDC internal usdc;
    AtomicDvPSettlement internal dvp;
    address internal treasury = makeAddr("treasury");

    uint256 internal constant TOKEN_AMT = 1_000e6;
    uint256 internal constant USDC_AMT = 995e6;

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

    struct Snap {
        uint256 sellerToken;
        uint256 sellerUsdc;
        uint256 buyerToken;
        uint256 buyerUsdc;
        uint256 dvpToken;
        uint256 dvpUsdc;
    }

    function setUp() public override {
        super.setUp();
        usdc = new MockUSDC();
        dvp = new AtomicDvPSettlement(
            IRoleRegistry(address(roles)), ITreasuryToken(address(token)), IERC20(address(usdc))
        );

        _mint(alice, TOKEN_AMT);
        usdc.mint(bob, 10_000e6);

        vm.prank(alice);
        token.approve(address(dvp), type(uint256).max);
        vm.prank(bob);
        usdc.approve(address(dvp), type(uint256).max);
    }

    // ---- helpers

    function _trade(uint256 nonce) internal view returns (IAtomicDvPSettlement.Trade memory) {
        return IAtomicDvPSettlement.Trade({
            seller: alice,
            buyer: bob,
            tokenAmount: TOKEN_AMT,
            usdcAmount: USDC_AMT,
            nonce: nonce,
            deadline: uint64(block.timestamp + 600)
        });
    }

    function _sign(uint256 key, IAtomicDvPSettlement.Trade memory t) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, dvp.hashTrade(t));
        return abi.encodePacked(r, s, v);
    }

    function _settle(IAtomicDvPSettlement.Trade memory t) internal returns (bytes32) {
        bytes memory sSig = _sign(aliceKey, t);
        bytes memory bSig = _sign(bobKey, t);
        vm.prank(agent);
        return dvp.settle(t, sSig, bSig);
    }

    function _expectSettleRevert(IAtomicDvPSettlement.Trade memory t, bytes memory err) internal {
        bytes memory sSig = _sign(aliceKey, t);
        bytes memory bSig = _sign(bobKey, t);
        vm.prank(agent);
        vm.expectRevert(err);
        dvp.settle(t, sSig, bSig);
    }

    function _snap(IAtomicDvPSettlement.Trade memory t) internal view returns (Snap memory s) {
        s.sellerToken = token.balanceOf(t.seller);
        s.sellerUsdc = usdc.balanceOf(t.seller);
        s.buyerToken = token.balanceOf(t.buyer);
        s.buyerUsdc = usdc.balanceOf(t.buyer);
        s.dvpToken = token.balanceOf(address(dvp));
        s.dvpUsdc = usdc.balanceOf(address(dvp));
    }

    function _assertNothingMoved(IAtomicDvPSettlement.Trade memory t, Snap memory before) internal view {
        Snap memory a = _snap(t);
        assertEq(a.sellerToken, before.sellerToken, "seller token");
        assertEq(a.sellerUsdc, before.sellerUsdc, "seller usdc");
        assertEq(a.buyerToken, before.buyerToken, "buyer token");
        assertEq(a.buyerUsdc, before.buyerUsdc, "buyer usdc");
        assertEq(a.dvpToken, before.dvpToken, "dvp token");
        assertEq(a.dvpUsdc, before.dvpUsdc, "dvp usdc");
        bytes32 id = dvp.settlementIdOf(t.seller, t.buyer, t.nonce);
        assertEq(uint8(dvp.statusOf(id)), uint8(IAtomicDvPSettlement.Status.NONE), "status");
    }

    function _assertRevertsWhole(IAtomicDvPSettlement.Trade memory t, bytes memory err) internal {
        Snap memory before = _snap(t);
        _expectSettleRevert(t, err);
        _assertNothingMoved(t, before);
    }

    // ---- wiring and id

    function test_constructor_wiresDependencies() public view {
        assertEq(address(dvp.token()), address(token));
        assertEq(address(dvp.usdc()), address(usdc));
    }

    function test_settlementId_matchesFormula() public view {
        bytes32 expected = keccak256(abi.encode(block.chainid, address(dvp), uint256(7), alice, bob));
        assertEq(dvp.settlementIdOf(alice, bob, 7), expected);
    }

    function test_hashTrade_isEip712Digest() public view {
        IAtomicDvPSettlement.Trade memory t = _trade(1);
        bytes32 typeHash = keccak256(
            "Trade(address seller,address buyer,uint256 tokenAmount,uint256 usdcAmount,uint256 nonce,uint64 deadline)"
        );
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("ArcTreasuryDvP"),
                keccak256("1"),
                block.chainid,
                address(dvp)
            )
        );
        bytes32 structHash =
            keccak256(abi.encode(typeHash, t.seller, t.buyer, t.tokenAmount, t.usdcAmount, t.nonce, t.deadline));
        assertEq(dvp.hashTrade(t), keccak256(abi.encodePacked("\x19\x01", domain, structHash)));
    }

    // ---- happy path

    function test_settle_movesBothLegsAtomically() public {
        IAtomicDvPSettlement.Trade memory t = _trade(1);
        bytes32 id = dvp.settlementIdOf(alice, bob, 1);
        Snap memory before = _snap(t);

        vm.expectEmit(true, true, true, true, address(dvp));
        emit SettlementExecuted(id, alice, bob, TOKEN_AMT, USDC_AMT, 1);
        bytes32 returned = _settle(t);

        assertEq(returned, id);
        Snap memory a = _snap(t);
        assertEq(a.sellerToken, before.sellerToken - TOKEN_AMT);
        assertEq(a.sellerUsdc, before.sellerUsdc + USDC_AMT);
        assertEq(a.buyerToken, before.buyerToken + TOKEN_AMT);
        assertEq(a.buyerUsdc, before.buyerUsdc - USDC_AMT);
        assertEq(a.dvpToken, 0);
        assertEq(a.dvpUsdc, 0);
        assertEq(uint8(dvp.statusOf(id)), uint8(IAtomicDvPSettlement.Status.SETTLED));
    }

    function test_settle_succeedsAtExactDeadline() public {
        IAtomicDvPSettlement.Trade memory t = _trade(1);
        vm.warp(t.deadline);
        _settle(t);
        assertEq(token.balanceOf(bob), TOKEN_AMT);
    }

    // ---- check failures

    function test_settle_revertsIfNotAgent() public {
        IAtomicDvPSettlement.Trade memory t = _trade(1);
        bytes memory sSig = _sign(aliceKey, t);
        bytes memory bSig = _sign(bobKey, t);
        vm.prank(carol);
        vm.expectRevert(IAtomicDvPSettlement.NotTransferAgent.selector);
        dvp.settle(t, sSig, bSig);
    }

    function test_settle_revertsIfExpired() public {
        IAtomicDvPSettlement.Trade memory t = _trade(1);
        vm.warp(uint256(t.deadline) + 1);
        _assertRevertsWhole(t, abi.encodeWithSelector(IAtomicDvPSettlement.Expired.selector, t.deadline));
    }

    function test_settle_revertsIfSellerSigWrong() public {
        IAtomicDvPSettlement.Trade memory t = _trade(1);
        bytes memory sSig = _sign(carolKey, t);
        bytes memory bSig = _sign(bobKey, t);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(IAtomicDvPSettlement.InvalidSignature.selector, alice));
        dvp.settle(t, sSig, bSig);
    }

    function test_settle_revertsIfBuyerSigWrong() public {
        IAtomicDvPSettlement.Trade memory t = _trade(1);
        IAtomicDvPSettlement.Trade memory other = _trade(1);
        other.usdcAmount = 1e6; // buyer signed a different price
        bytes memory sSig = _sign(aliceKey, t);
        bytes memory bSig = _sign(bobKey, other);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(IAtomicDvPSettlement.InvalidSignature.selector, bob));
        dvp.settle(t, sSig, bSig);
    }

    function test_settle_revertsIfReplayed() public {
        IAtomicDvPSettlement.Trade memory t = _trade(1);
        bytes32 id = _settle(t);
        _expectSettleRevert(
            t,
            abi.encodeWithSelector(
                IAtomicDvPSettlement.SettlementNotOpen.selector, id, IAtomicDvPSettlement.Status.SETTLED
            )
        );
    }

    function test_settle_revertsIfCancelled() public {
        IAtomicDvPSettlement.Trade memory t = _trade(1);
        vm.prank(alice);
        dvp.cancel(t);
        bytes32 id = dvp.settlementIdOf(alice, bob, 1);
        Snap memory before = _snap(t);
        _expectSettleRevert(
            t,
            abi.encodeWithSelector(
                IAtomicDvPSettlement.SettlementNotOpen.selector, id, IAtomicDvPSettlement.Status.CANCELLED
            )
        );
        Snap memory a = _snap(t);
        assertEq(a.sellerToken, before.sellerToken);
        assertEq(a.buyerUsdc, before.buyerUsdc);
        assertEq(uint8(dvp.statusOf(id)), uint8(IAtomicDvPSettlement.Status.CANCELLED));
    }

    function test_settle_revertsIfPaused() public {
        vm.prank(officer);
        dvp.pause();
        _assertRevertsWhole(_trade(1), abi.encodeWithSelector(Pausable.EnforcedPause.selector));
    }

    function test_settle_revertsIfSellerEqualsBuyer() public {
        IAtomicDvPSettlement.Trade memory t = _trade(1);
        t.buyer = alice;
        _expectSettleRevert(t, abi.encodeWithSelector(IAtomicDvPSettlement.InvalidTrade.selector));
    }

    function test_settle_revertsIfZeroAmount() public {
        IAtomicDvPSettlement.Trade memory t = _trade(1);
        t.tokenAmount = 0;
        _assertRevertsWhole(t, abi.encodeWithSelector(IAtomicDvPSettlement.InvalidTrade.selector));
        t = _trade(1);
        t.usdcAmount = 0;
        _assertRevertsWhole(t, abi.encodeWithSelector(IAtomicDvPSettlement.InvalidTrade.selector));
    }

    function test_settle_revertsIfZeroParty() public {
        IAtomicDvPSettlement.Trade memory t = _trade(1);
        t.seller = address(0);
        _expectSettleRevert(t, abi.encodeWithSelector(IAtomicDvPSettlement.InvalidTrade.selector));
        t = _trade(1);
        t.buyer = address(0);
        _expectSettleRevert(t, abi.encodeWithSelector(IAtomicDvPSettlement.InvalidTrade.selector));
    }

    // ---- execution-time failures revert the whole transaction

    function test_settle_revertsWhole_whenBuyerFrozen() public {
        vm.prank(officer);
        token.setAddressFrozen(bob, true);
        _assertRevertsWhole(_trade(1), abi.encodeWithSelector(ITreasuryToken.AddressIsFrozen.selector, bob));
    }

    function test_settle_revertsWhole_whenSellerFrozen() public {
        vm.prank(officer);
        token.setAddressFrozen(alice, true);
        _assertRevertsWhole(_trade(1), abi.encodeWithSelector(ITreasuryToken.AddressIsFrozen.selector, alice));
    }

    function test_settle_revertsWhole_whenBuyerUnverified() public {
        vm.prank(officer);
        ids.removeIdentity(bob);
        _assertRevertsWhole(_trade(1), abi.encodeWithSelector(ITreasuryToken.NotVerified.selector, bob));
    }

    function test_settle_revertsWhole_whenTokenPaused() public {
        vm.prank(officer);
        token.pause();
        _assertRevertsWhole(_trade(1), abi.encodeWithSelector(Pausable.EnforcedPause.selector));
    }

    function test_settle_revertsWhole_whenModuleRejects() public {
        _mint(bob, 10_000_000e6); // buyer already at the MaxBalance cap
        _assertRevertsWhole(
            _trade(1), abi.encodeWithSelector(ITreasuryToken.ComplianceRejected.selector, maxBal.REASON())
        );
    }

    function test_settle_revertsWhole_whenUsdcBlocksBuyer() public {
        usdc.setBlocked(bob, true);
        _assertRevertsWhole(_trade(1), abi.encodeWithSelector(MockUSDC.Blocked.selector, bob));
        assertEq(token.balanceOf(alice), TOKEN_AMT, "seller keeps tTBILL");
        assertEq(token.balanceOf(bob), 0, "buyer got no tTBILL");
    }

    function test_settle_revertsWhole_whenBuyerLacksAllowance() public {
        vm.prank(bob);
        usdc.approve(address(dvp), 0);
        _assertRevertsWhole(
            _trade(1),
            abi.encodeWithSelector(IERC20Errors.ERC20InsufficientAllowance.selector, address(dvp), 0, USDC_AMT)
        );
        assertEq(token.balanceOf(alice), TOKEN_AMT, "seller keeps tTBILL");
        assertEq(token.balanceOf(bob), 0, "buyer got no tTBILL");
    }

    function test_settle_revertsDeltaMismatch_whenUsdcSkims() public {
        SkimmingUSDC skim = new SkimmingUSDC();
        AtomicDvPSettlement d2 = new AtomicDvPSettlement(
            IRoleRegistry(address(roles)), ITreasuryToken(address(token)), IERC20(address(skim))
        );
        skim.mint(bob, USDC_AMT + 1);
        vm.prank(bob);
        skim.approve(address(d2), type(uint256).max);
        vm.prank(alice);
        token.approve(address(d2), type(uint256).max);

        IAtomicDvPSettlement.Trade memory t = _trade(1);
        (uint8 v1, bytes32 r1, bytes32 s1) = vm.sign(aliceKey, d2.hashTrade(t));
        (uint8 v2, bytes32 r2, bytes32 s2) = vm.sign(bobKey, d2.hashTrade(t));
        vm.prank(agent);
        vm.expectRevert(IAtomicDvPSettlement.DeltaMismatch.selector);
        d2.settle(t, abi.encodePacked(r1, s1, v1), abi.encodePacked(r2, s2, v2));
        assertEq(token.balanceOf(alice), TOKEN_AMT);
    }

    // ---- signatures

    function test_settle_acceptsErc1271Signer() public {
        (address owner, uint256 ownerKey) = makeAddrAndKey("walletOwner");
        Mock1271Wallet wallet = new Mock1271Wallet(owner);
        _register(address(wallet));
        usdc.mint(address(wallet), USDC_AMT);
        vm.prank(owner);
        wallet.approve(IERC20(address(usdc)), address(dvp), USDC_AMT);

        IAtomicDvPSettlement.Trade memory t = _trade(1);
        t.buyer = address(wallet);
        bytes memory sSig = _sign(aliceKey, t);
        bytes memory bSig = _sign(ownerKey, t);
        vm.prank(agent);
        dvp.settle(t, sSig, bSig);

        assertEq(token.balanceOf(address(wallet)), TOKEN_AMT);
        assertEq(usdc.balanceOf(address(wallet)), 0);
        assertEq(usdc.balanceOf(alice), USDC_AMT);
    }

    function test_settle_rejectsErc1271WrongSigner() public {
        (address owner,) = makeAddrAndKey("walletOwner");
        Mock1271Wallet wallet = new Mock1271Wallet(owner);
        _register(address(wallet));
        IAtomicDvPSettlement.Trade memory t = _trade(1);
        t.buyer = address(wallet);
        bytes memory sSig = _sign(aliceKey, t);
        bytes memory bSig = _sign(carolKey, t);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(IAtomicDvPSettlement.InvalidSignature.selector, address(wallet)));
        dvp.settle(t, sSig, bSig);
    }

    function test_signatureFromOtherChainIdRejected() public {
        IAtomicDvPSettlement.Trade memory t = _trade(1);
        bytes memory sSig = _sign(aliceKey, t);
        bytes memory bSig = _sign(bobKey, t);
        vm.chainId(block.chainid + 1);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(IAtomicDvPSettlement.InvalidSignature.selector, alice));
        dvp.settle(t, sSig, bSig);
    }

    // ---- cancel

    function test_cancel_byEitherParty_blocksSettle_andEmitsParties() public {
        IAtomicDvPSettlement.Trade memory t1 = _trade(1);
        IAtomicDvPSettlement.Trade memory t2 = _trade(2);
        bytes32 id1 = dvp.settlementIdOf(alice, bob, 1);
        bytes32 id2 = dvp.settlementIdOf(alice, bob, 2);

        vm.expectEmit(true, true, true, true, address(dvp));
        emit SettlementCancelled(id1, alice, bob, 1, alice);
        vm.prank(alice);
        dvp.cancel(t1);

        vm.expectEmit(true, true, true, true, address(dvp));
        emit SettlementCancelled(id2, alice, bob, 2, bob);
        vm.prank(bob);
        dvp.cancel(t2);

        assertEq(uint8(dvp.statusOf(id1)), uint8(IAtomicDvPSettlement.Status.CANCELLED));
        assertEq(uint8(dvp.statusOf(id2)), uint8(IAtomicDvPSettlement.Status.CANCELLED));
        _expectSettleRevert(
            t1,
            abi.encodeWithSelector(
                IAtomicDvPSettlement.SettlementNotOpen.selector, id1, IAtomicDvPSettlement.Status.CANCELLED
            )
        );
        _expectSettleRevert(
            t2,
            abi.encodeWithSelector(
                IAtomicDvPSettlement.SettlementNotOpen.selector, id2, IAtomicDvPSettlement.Status.CANCELLED
            )
        );
    }

    function test_cancel_revertsForStranger() public {
        IAtomicDvPSettlement.Trade memory t = _trade(1);
        vm.prank(carol);
        vm.expectRevert(IAtomicDvPSettlement.NotParty.selector);
        dvp.cancel(t);
    }

    function test_cancel_revertsIfAlreadySettled() public {
        IAtomicDvPSettlement.Trade memory t = _trade(1);
        bytes32 id = _settle(t);
        vm.prank(bob);
        vm.expectRevert(
            abi.encodeWithSelector(
                IAtomicDvPSettlement.SettlementNotOpen.selector, id, IAtomicDvPSettlement.Status.SETTLED
            )
        );
        dvp.cancel(t);
    }

    function test_cancel_revertsIfAlreadyCancelled() public {
        IAtomicDvPSettlement.Trade memory t = _trade(1);
        bytes32 id = dvp.settlementIdOf(alice, bob, 1);
        vm.prank(alice);
        dvp.cancel(t);
        vm.prank(bob);
        vm.expectRevert(
            abi.encodeWithSelector(
                IAtomicDvPSettlement.SettlementNotOpen.selector, id, IAtomicDvPSettlement.Status.CANCELLED
            )
        );
        dvp.cancel(t);
    }

    // ---- pause roles

    function test_pause_onlyComplianceOfficer() public {
        vm.prank(issuer);
        vm.expectRevert(IAtomicDvPSettlement.NotComplianceOfficer.selector);
        dvp.pause();
    }

    function test_unpause_onlyIssuerAdmin_andReenablesSettle() public {
        vm.prank(officer);
        dvp.pause();
        vm.prank(officer);
        vm.expectRevert(IAtomicDvPSettlement.NotIssuerAdmin.selector);
        dvp.unpause();
        vm.prank(issuer);
        dvp.unpause();
        _settle(_trade(1));
        assertEq(token.balanceOf(bob), TOKEN_AMT);
    }

    // ---- donations and sweep

    function test_donation_doesNotBlockSettle_andSweepRemovesIt() public {
        usdc.mint(address(this), 1);
        assertTrue(usdc.transfer(address(dvp), 1));

        _settle(_trade(1));
        assertEq(token.balanceOf(bob), TOKEN_AMT);
        assertEq(usdc.balanceOf(address(dvp)), 1);

        vm.prank(carol);
        vm.expectRevert(IAtomicDvPSettlement.NotIssuerAdmin.selector);
        dvp.sweep(address(usdc), treasury);

        vm.expectEmit(true, true, true, true, address(dvp));
        emit Swept(address(usdc), treasury, 1);
        vm.prank(issuer);
        dvp.sweep(address(usdc), treasury);
        assertEq(usdc.balanceOf(address(dvp)), 0);
        assertEq(usdc.balanceOf(treasury), 1);
    }

    function test_sweep_native() public {
        vm.deal(address(dvp), 3);
        vm.expectEmit(true, true, true, true, address(dvp));
        emit Swept(address(0), treasury, 3);
        vm.prank(issuer);
        dvp.sweep(address(0), treasury);
        assertEq(address(dvp).balance, 0);
        assertEq(treasury.balance, 3);
    }

    function test_sweep_token_whenBothVerified() public {
        _register(address(dvp));
        _register(treasury);
        vm.prank(alice);
        assertTrue(token.transfer(address(dvp), 5));
        vm.expectEmit(true, true, true, true, address(dvp));
        emit Swept(address(token), treasury, 5);
        vm.prank(issuer);
        dvp.sweep(address(token), treasury);
        assertEq(token.balanceOf(address(dvp)), 0);
        assertEq(token.balanceOf(treasury), 5);
    }

    function test_sweep_revertsForUnsupportedAsset() public {
        address other = makeAddr("other");
        vm.prank(issuer);
        vm.expectRevert(abi.encodeWithSelector(IAtomicDvPSettlement.UnsupportedAsset.selector, other));
        dvp.sweep(other, treasury);
    }

    function test_sweep_revertsForZeroRecipient() public {
        vm.prank(issuer);
        vm.expectRevert(IAtomicDvPSettlement.ZeroRecipient.selector);
        dvp.sweep(address(usdc), address(0));
    }

    function test_noReceive_rejectsPlainEther() public {
        vm.deal(address(this), 1);
        (bool ok,) = address(dvp).call{value: 1}("");
        assertFalse(ok);
    }
}
