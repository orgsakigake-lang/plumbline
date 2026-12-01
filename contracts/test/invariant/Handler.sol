// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test, console} from "forge-std/Test.sol";
import {TreasuryToken} from "../../src/TreasuryToken.sol";
import {IdentityRegistry} from "../../src/IdentityRegistry.sol";
import {AtomicDvPSettlement} from "../../src/AtomicDvPSettlement.sol";
import {MaxHoldersModule} from "../../src/modules/MaxHoldersModule.sol";
import {IAtomicDvPSettlement} from "../../src/interfaces/IAtomicDvPSettlement.sol";
import {IIdentityRegistry} from "../../src/interfaces/IIdentityRegistry.sol";
import {ITreasuryToken} from "../../src/interfaces/ITreasuryToken.sol";
import {IERC20Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import {MockUSDC} from "../mocks/MockUSDC.sol";

/// @notice Drives random sequences of every privileged and unprivileged action against the rail.
/// Inputs are bounded, outcomes are never assumed: every call goes through try/catch, successes are
/// counted per action, and every revert's data is recorded (a Panic, an empty revert or a false return
/// is an unexpected outcome). Probe actions (names ending OverFree, Unfunded, BadSig, Expired)
/// deliberately attempt something that must revert: for them "successes" counts rejections, "atReason"
/// counts rejections with the specific error the probe targets, "intoFrozen" counts attempts made while
/// the wallet held frozen tokens, and an accepted call increments unexpectedSuccesses. settleReplay
/// likewise counts rejections; an accepted replay increments replayAccepted.
contract Handler is Test {
    TreasuryToken public immutable token;
    IdentityRegistry public immutable ids;
    AtomicDvPSettlement public immutable dvp;
    MockUSDC public immutable usdc;
    MaxHoldersModule public immutable holdersModule;
    address public immutable issuer;
    address public immutable agent;
    address public immutable officer;
    address public immutable deployer;
    address public immutable sweepRecipient;

    uint256 internal constant MAX_MINT = 600_000e6;
    uint256 internal constant MAX_USDC = 1_000_000e6;
    bytes32 internal constant REASON = "INVARIANT";

    // ---- actors
    address[] public actors;
    mapping(address => uint256) internal keyOf;

    // ---- ghosts
    uint256 public ghostDonated;
    uint256 public ghostSwept;
    uint256 public ghostUsdcMinted;
    address[] public credited;
    mapping(address => bool) internal isCredited;
    mapping(address => bool) public wasRemoved;

    bytes32[] public trackedId;
    mapping(bytes32 => IAtomicDvPSettlement.Status) public expectedStatus;
    IAtomicDvPSettlement.Trade[] internal trades;
    uint256 internal nextNonce;

    uint256 public capViolations;
    bool public lastSuccessWasForcedOrRecovery;
    bool public capBreachedByForce;
    uint256 public replayAccepted;
    uint256 public unexpectedOutcomes;
    uint256 public unexpectedSuccesses;

    // ---- call summary
    string[] internal actionNames;
    mapping(string => uint256) internal calls;
    mapping(string => uint256) internal successes;
    mapping(string => uint256) internal atReason;
    mapping(string => uint256) internal intoFrozen;

    constructor(
        TreasuryToken token_,
        IdentityRegistry ids_,
        AtomicDvPSettlement dvp_,
        MockUSDC usdc_,
        MaxHoldersModule holdersModule_,
        address issuer_,
        address agent_,
        address officer_
    ) {
        token = token_;
        ids = ids_;
        dvp = dvp_;
        usdc = usdc_;
        holdersModule = holdersModule_;
        issuer = issuer_;
        agent = agent_;
        officer = officer_;
        deployer = msg.sender;
        sweepRecipient = makeAddr("sweepRecipient");
        string[24] memory names = [
            "mint",
            "burn",
            "transfer",
            "freezePartial",
            "unfreezePartial",
            "setAddressFrozen",
            "registerIdentity",
            "removeIdentity",
            "forcedTransfer",
            "recovery",
            "pause",
            "unpause",
            "settle",
            "settleReplay",
            "cancel",
            "donateUsdcToDvp",
            "sweepUsdc",
            "burnOverFree",
            "transferOverFree",
            "freezeOverFree",
            "settleOverFree",
            "settleUnfunded",
            "settleBadSig",
            "settleExpired"
        ];
        for (uint256 i = 0; i < names.length; i++) {
            actionNames.push(names[i]);
        }
    }

    /// @dev Setup only. Each actor pre-approves the DvP contract for both legs.
    function addActor(address a, uint256 key) external {
        require(msg.sender == deployer, "setup only");
        actors.push(a);
        keyOf[a] = key;
        vm.startPrank(a);
        token.approve(address(dvp), type(uint256).max);
        usdc.approve(address(dvp), type(uint256).max);
        vm.stopPrank();
    }

    // =========================================================== issuance

    function mint(uint256 actorSeed, uint256 amount) external {
        address to = _actor(actorSeed);
        amount = bound(amount, 1, MAX_MINT);
        uint256 before = token.holderCount();
        _call("mint");
        vm.prank(issuer);
        try token.mint(to, amount) {
            _credit(to);
            _afterGatedSuccess("mint", before);
        } catch (bytes memory err) {
            _onRevert(err);
        }
    }

    /// @dev 1 in 4 calls probe a burn above the free balance (must revert); 1 in 4 burn the whole free
    /// balance (takes an unfrozen holder to zero); otherwise at most half the free balance.
    function burn(uint256 actorSeed, uint256 amount) external {
        address from = _holder(actorSeed);
        uint256 mode = _roll(amount, 4);
        if (mode == 0) {
            amount = _overFree(from, amount);
            _call("burnOverFree");
            _noteFrozen("burnOverFree", from);
            vm.prank(issuer);
            try token.burn(from, amount) {
                _unexpectedSuccess();
            } catch (bytes memory err) {
                _rejected("burnOverFree", err, ITreasuryToken.InsufficientFreeBalance.selector);
            }
            return;
        }
        uint256 free = token.freeBalanceOf(from);
        amount = mode == 1 ? free : bound(amount, 0, free / 2);
        _call("burn");
        vm.prank(issuer);
        try token.burn(from, amount) {
            _success("burn");
        } catch (bytes memory err) {
            _onRevert(err);
        }
    }

    // =========================================================== holder transfers

    /// @dev 1 in 4 calls probe a transfer above the free balance, i.e. into frozen tokens (must revert).
    function transfer(uint256 fromSeed, uint256 toSeed, uint256 amount) external {
        address from = _holder(fromSeed);
        address to = _actor(toSeed);
        if (_roll(amount, 4) == 0) {
            amount = _overFree(from, amount);
            _call("transferOverFree");
            _noteFrozen("transferOverFree", from);
            vm.prank(from);
            try token.transfer(to, amount) returns (bool) {
                _credit(to);
                _unexpectedSuccess();
            } catch (bytes memory err) {
                _rejected("transferOverFree", err, ITreasuryToken.InsufficientFreeBalance.selector);
            }
            return;
        }
        amount = bound(amount, 0, token.freeBalanceOf(from));
        uint256 before = token.holderCount();
        _call("transfer");
        vm.prank(from);
        try token.transfer(to, amount) returns (bool ok) {
            if (!ok) unexpectedOutcomes++;
            _credit(to);
            _afterGatedSuccess("transfer", before);
        } catch (bytes memory err) {
            _onRevert(err);
        }
    }

    // =========================================================== freezes and pause

    /// @dev 1 in 4 calls probe a freeze above the free balance (must revert FreezeExceedsBalance).
    function freezePartial(uint256 actorSeed, uint256 amount) external {
        address w = _holder(actorSeed);
        uint256 free = token.freeBalanceOf(w);
        if (_roll(amount, 4) == 0) {
            amount = bound(amount, free + 1, free + MAX_MINT);
            _call("freezeOverFree");
            _noteFrozen("freezeOverFree", w);
            vm.prank(officer);
            try token.freezePartialTokens(w, amount) {
                _unexpectedSuccess();
            } catch (bytes memory err) {
                _rejected("freezeOverFree", err, ITreasuryToken.FreezeExceedsBalance.selector);
            }
            return;
        }
        amount = bound(amount, 0, free);
        _call("freezePartial");
        vm.prank(officer);
        try token.freezePartialTokens(w, amount) {
            _success("freezePartial");
        } catch (bytes memory err) {
            _onRevert(err);
        }
    }

    function unfreezePartial(uint256 actorSeed, uint256 amount) external {
        address w = _actor(actorSeed);
        amount = bound(amount, 0, token.getFrozenTokens(w));
        _call("unfreezePartial");
        vm.prank(officer);
        try token.unfreezePartialTokens(w, amount) {
            _success("unfreezePartial");
        } catch (bytes memory err) {
            _onRevert(err);
        }
    }

    /// @dev Freezes 1 in 8 calls and unfreezes otherwise, so most wallets stay usable.
    function setAddressFrozen(uint256 actorSeed) external {
        address w = _actor(actorSeed);
        bool frozen = _roll(actorSeed, 8) == 0;
        _call("setAddressFrozen");
        vm.prank(officer);
        try token.setAddressFrozen(w, frozen) {
            _success("setAddressFrozen");
        } catch (bytes memory err) {
            _onRevert(err);
        }
    }

    /// @dev Pauses the token or the DvP contract. Biased (1 in 8) so the system is mostly live.
    function pause(uint256 seed) external {
        if (_roll(seed, 8) != 0) return;
        _call("pause");
        vm.prank(officer);
        if (seed % 2 == 0) {
            try token.pause() {
                _success("pause");
            } catch (bytes memory err) {
                _onRevert(err);
            }
        } else {
            try dvp.pause() {
                _success("pause");
            } catch (bytes memory err) {
                _onRevert(err);
            }
        }
    }

    /// @dev Unpauses whichever contract is paused (the token first); with neither paused it still
    /// calls the token, which must revert ExpectedPause.
    function unpause() external {
        _call("unpause");
        bool onToken = token.paused() || !dvp.paused();
        vm.prank(issuer);
        if (onToken) {
            try token.unpause() {
                _success("unpause");
            } catch (bytes memory err) {
                _onRevert(err);
            }
        } else {
            try dvp.unpause() {
                _success("unpause");
            } catch (bytes memory err) {
                _onRevert(err);
            }
        }
    }

    // =========================================================== identity

    /// @dev Registers the first unregistered actor from the seed (any actor if all are registered, which
    /// must revert AlreadyRegistered). 1 in 8 identities lacks KYC or accreditation and 1 in 8 is in a
    /// disallowed country (826), so the identity and jurisdiction gates are exercised too.
    function registerIdentity(uint256 actorSeed, uint256 flags) external {
        address w = _unregistered(actorSeed);
        IIdentityRegistry.Identity memory id = IIdentityRegistry.Identity({
            kycVerified: _roll(flags, 16) != 0,
            accreditedInvestor: _roll(flags, 16) != 1,
            country: _roll(~flags, 8) == 0 ? 826 : 840
        });
        _call("registerIdentity");
        vm.prank(officer);
        try ids.registerIdentity(w, id) {
            _success("registerIdentity");
        } catch (bytes memory err) {
            _onRevert(err);
        }
    }

    /// @dev Biased (1 in 6) so identities stay mostly registered.
    function removeIdentity(uint256 actorSeed) external {
        if (_roll(actorSeed, 6) != 0) return;
        address w = _actor(actorSeed);
        _call("removeIdentity");
        vm.prank(officer);
        try ids.removeIdentity(w) {
            wasRemoved[w] = true;
            _success("removeIdentity");
        } catch (bytes memory err) {
            _onRevert(err);
        }
    }

    // =========================================================== transfer-agent powers

    function forcedTransfer(uint256 fromSeed, uint256 toSeed, uint256 amount) external {
        address from = _holder(fromSeed);
        address to = _other(from, _actor(toSeed), toSeed);
        amount = bound(amount, 0, token.balanceOf(from));
        _call("forcedTransfer");
        vm.prank(agent);
        try token.forcedTransfer(from, to, amount, REASON) {
            _credit(to);
            _afterForcedSuccess("forcedTransfer");
        } catch (bytes memory err) {
            _onRevert(err);
        }
    }

    function recovery(uint256 lostSeed, uint256 newSeed) external {
        address lost = _holder(lostSeed);
        address newWallet = _other(lost, _actor(newSeed), newSeed);
        _call("recovery");
        vm.prank(agent);
        try token.recoveryAddress(lost, newWallet, REASON) {
            _credit(newWallet);
            _afterForcedSuccess("recovery");
        } catch (bytes memory err) {
            _onRevert(err);
        }
    }

    // =========================================================== settlement

    /// @dev Signs a ticket for two actors. 8 in 12 tickets are well-formed: the seller is preferably a
    /// holder, the token leg is bounded to the seller's free balance and the buyer is topped up with USDC,
    /// so failures come from gating. The other 4 in 12 are probes that must revert:
    ///   OverFree  token leg above the seller's free balance (into frozen tokens when there are any);
    ///   Unfunded  no top-up and usdcAmount above the buyer's USDC, so the token leg can succeed and
    ///             the USDC leg then reverts (atomicity);
    ///   BadSig    seller signature made with the buyer's key;
    ///   Expired   deadline one second in the past.
    function settle(uint256 sellerSeed, uint256 buyerSeed, uint256 tokenAmount, uint256 usdcAmount) external {
        address seller = _holder(sellerSeed);
        address buyer = _other(seller, _actor(buyerSeed), buyerSeed);
        uint256 mode = _roll(usdcAmount, 12);
        uint256 free = token.freeBalanceOf(seller);
        tokenAmount = mode == 0 ? _overFree(seller, tokenAmount) : bound(tokenAmount, 1, free == 0 ? 1 : free);
        usdcAmount = bound(usdcAmount, 1, MAX_USDC);
        uint256 have = usdc.balanceOf(buyer);
        if (mode == 1) usdcAmount += have;
        else if (have < usdcAmount) _mintUsdc(buyer, usdcAmount - have);

        IAtomicDvPSettlement.Trade memory t = IAtomicDvPSettlement.Trade({
            seller: seller,
            buyer: buyer,
            tokenAmount: tokenAmount,
            usdcAmount: usdcAmount,
            nonce: nextNonce++,
            deadline: mode == 3 ? uint64(block.timestamp - 1) : uint64(block.timestamp + 1 hours)
        });
        (bytes memory sSig, bytes memory bSig) = _signBoth(t);
        if (mode == 2) sSig = _signWith(keyOf[buyer], t);

        string memory name;
        bytes4 want;
        if (mode == 0) (name, want) = ("settleOverFree", ITreasuryToken.InsufficientFreeBalance.selector);
        else if (mode == 1) (name, want) = ("settleUnfunded", IERC20Errors.ERC20InsufficientBalance.selector);
        else if (mode == 2) (name, want) = ("settleBadSig", IAtomicDvPSettlement.InvalidSignature.selector);
        else if (mode == 3) (name, want) = ("settleExpired", IAtomicDvPSettlement.Expired.selector);
        else name = "settle";

        uint256 before = token.holderCount();
        _call(name);
        if (mode == 0) _noteFrozen(name, seller);
        vm.prank(agent);
        try dvp.settle(t, sSig, bSig) returns (bytes32 id) {
            _track(id, IAtomicDvPSettlement.Status.SETTLED, t);
            _credit(buyer);
            if (mode < 4) _unexpectedSuccess();
            else _afterGatedSuccess("settle", before);
        } catch (bytes memory err) {
            if (mode < 4) _rejected(name, err, want);
            else _onRevert(err);
        }
    }

    /// @dev Re-submits a ticket that already reached SETTLED or CANCELLED; it must never succeed.
    function settleReplay(uint256 seed) external {
        if (trades.length == 0) return;
        IAtomicDvPSettlement.Trade memory t = trades[seed % trades.length];
        uint256 have = usdc.balanceOf(t.buyer);
        if (have < t.usdcAmount) _mintUsdc(t.buyer, t.usdcAmount - have);
        _call("settleReplay");
        (bytes memory sSig, bytes memory bSig) = _signBoth(t);
        vm.prank(agent);
        try dvp.settle(t, sSig, bSig) {
            replayAccepted++;
        } catch (bytes memory err) {
            _onRevert(err);
            _success("settleReplay"); // success here means the replay was rejected
        }
    }

    /// @dev Cancels a fresh ticket (by seller or buyer), or re-cancels a terminal one (must revert).
    function cancel(uint256 sellerSeed, uint256 buyerSeed, bool bySeller, bool replay) external {
        IAtomicDvPSettlement.Trade memory t;
        bool isReplay = replay && trades.length != 0;
        if (isReplay) {
            t = trades[sellerSeed % trades.length];
        } else {
            t = IAtomicDvPSettlement.Trade({
                seller: _actor(sellerSeed),
                buyer: _actor(buyerSeed),
                tokenAmount: 1,
                usdcAmount: 1,
                nonce: nextNonce++,
                deadline: uint64(block.timestamp + 1 hours)
            });
        }
        bytes32 id = dvp.settlementIdOf(t.seller, t.buyer, t.nonce);
        _call("cancel");
        vm.prank(bySeller ? t.seller : t.buyer);
        try dvp.cancel(t) {
            if (isReplay) replayAccepted++;
            _track(id, IAtomicDvPSettlement.Status.CANCELLED, t);
            _success("cancel");
        } catch (bytes memory err) {
            _onRevert(err);
        }
    }

    function donateUsdcToDvp(uint256 actorSeed, uint256 amount) external {
        address from = _actor(actorSeed);
        amount = bound(amount, 1, MAX_USDC);
        uint256 have = usdc.balanceOf(from);
        if (have < amount) _mintUsdc(from, amount - have);
        _call("donateUsdcToDvp");
        vm.prank(from);
        try usdc.transfer(address(dvp), amount) returns (bool ok) {
            if (!ok) unexpectedOutcomes++;
            ghostDonated += amount;
            _success("donateUsdcToDvp");
        } catch (bytes memory err) {
            _onRevert(err);
        }
    }

    function sweepUsdc() external {
        uint256 amount = usdc.balanceOf(address(dvp));
        _call("sweepUsdc");
        vm.prank(issuer);
        try dvp.sweep(address(usdc), sweepRecipient) {
            ghostSwept += amount;
            _success("sweepUsdc");
        } catch (bytes memory err) {
            _onRevert(err);
        }
    }

    // =========================================================== views for invariants

    function actorCount() external view returns (uint256) {
        return actors.length;
    }

    function creditedCount() external view returns (uint256) {
        return credited.length;
    }

    function trackedIdCount() external view returns (uint256) {
        return trackedId.length;
    }

    function callSummary() external view {
        console.log("action               calls successes atReason intoFrozen");
        for (uint256 i = 0; i < actionNames.length; i++) {
            string memory n = actionNames[i];
            console.log(
                string.concat(
                    _pad(n, 20),
                    " ",
                    vm.toString(calls[n]),
                    " ",
                    vm.toString(successes[n]),
                    " ",
                    vm.toString(atReason[n]),
                    " ",
                    vm.toString(intoFrozen[n])
                )
            );
        }
        console.log("holderCount", token.holderCount(), "settlements tracked", trackedId.length);
    }

    // =========================================================== internals

    function _actor(uint256 seed) internal view returns (address) {
        return actors[seed % actors.length];
    }

    /// @dev First actor with a non-zero free balance, scanning from the seed; any actor if none has one.
    function _holder(uint256 seed) internal view returns (address) {
        uint256 n = actors.length;
        for (uint256 i = 0; i < n; i++) {
            address a = actors[(seed % n + i) % n];
            if (token.freeBalanceOf(a) != 0) return a;
        }
        return _actor(seed);
    }

    /// @dev Uniform roll in [0, n) that does not inherit the fuzzer's bias toward edge values like 0.
    function _roll(uint256 seed, uint256 n) internal pure returns (uint256) {
        return uint256(keccak256(abi.encode(seed))) % n;
    }

    /// @dev `b`, or the actor after `a` when b == a, except 1 in 8 times so same-wallet paths stay covered.
    function _other(address a, address b, uint256 seed) internal view returns (address) {
        if (a != b || _roll(seed, 8) == 0) return b;
        for (uint256 i = 0; i < actors.length; i++) {
            if (actors[i] == a) return actors[(i + 1) % actors.length];
        }
        return b;
    }

    function _unregistered(uint256 seed) internal view returns (address) {
        uint256 n = actors.length;
        for (uint256 i = 0; i < n; i++) {
            address a = actors[(seed % n + i) % n];
            if (!ids.contains(a)) return a;
        }
        return _actor(seed);
    }

    /// @dev An amount the wallet cannot freely move: into its frozen tokens when it has any, otherwise
    /// just above its balance.
    function _overFree(address w, uint256 seed) internal view returns (uint256) {
        uint256 bal = token.balanceOf(w);
        uint256 free = token.freeBalanceOf(w);
        return free < bal ? bound(seed, free + 1, bal) : bound(seed, bal + 1, bal + MAX_MINT);
    }

    /// @dev A probe was rejected, as required. Records the revert and whether it hit the targeted error.
    function _rejected(string memory name, bytes memory err, bytes4 want) internal {
        _onRevert(err);
        successes[name]++;
        // casting to 'bytes4' is safe because err.length >= 4 is checked first and only the selector is wanted
        // forge-lint: disable-next-line(unsafe-typecast)
        if (err.length >= 4 && bytes4(err) == want) atReason[name]++;
    }

    /// @dev A probe that must revert was accepted; fails invariant_probesNeverSucceed.
    function _unexpectedSuccess() internal {
        unexpectedSuccesses++;
        lastSuccessWasForcedOrRecovery = false;
    }

    function _call(string memory name) internal {
        calls[name]++;
    }

    /// @dev Counts a probe made while `w` had frozen tokens, i.e. one that reaches into them.
    function _noteFrozen(string memory name, address w) internal {
        if (token.getFrozenTokens(w) != 0) intoFrozen[name]++;
    }

    function _success(string memory name) internal {
        successes[name]++;
        lastSuccessWasForcedOrRecovery = false;
    }

    /// @dev mint/transfer/settle may never raise holderCount above max(cap, holderCount before).
    function _afterGatedSuccess(string memory name, uint256 before) internal {
        uint256 cap = holdersModule.cap();
        uint256 limit = cap > before ? cap : before;
        if (token.holderCount() > limit) capViolations++;
        _success(name);
    }

    function _afterForcedSuccess(string memory name) internal {
        _success(name);
        lastSuccessWasForcedOrRecovery = true;
        if (token.holderCount() > holdersModule.cap()) capBreachedByForce = true;
    }

    function _credit(address a) internal {
        if (isCredited[a]) return;
        isCredited[a] = true;
        credited.push(a);
    }

    function _track(bytes32 id, IAtomicDvPSettlement.Status s, IAtomicDvPSettlement.Trade memory t) internal {
        if (expectedStatus[id] == IAtomicDvPSettlement.Status.NONE) {
            trackedId.push(id);
            trades.push(t);
        }
        expectedStatus[id] = s;
    }

    function _mintUsdc(address to, uint256 amount) internal {
        usdc.mint(to, amount);
        ghostUsdcMinted += amount;
    }

    function _signBoth(IAtomicDvPSettlement.Trade memory t) internal view returns (bytes memory, bytes memory) {
        return (_signWith(keyOf[t.seller], t), _signWith(keyOf[t.buyer], t));
    }

    function _signWith(uint256 key, IAtomicDvPSettlement.Trade memory t) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, dvp.hashTrade(t));
        return abi.encodePacked(r, s, v);
    }

    /// @dev Records a revert. Custom errors are expected outcomes of gating; a Panic (arithmetic,
    /// assert) or an empty revert is not, and fails invariant_noUnexpectedOutcomes.
    function _onRevert(bytes memory err) internal {
        // casting to 'bytes4' is safe because err.length >= 4 is checked first and only the selector is wanted
        // forge-lint: disable-next-line(unsafe-typecast)
        if (err.length < 4 || bytes4(err) == bytes4(0x4e487b71)) {
            unexpectedOutcomes++;
            console.logBytes(err);
        }
    }

    function _pad(string memory s, uint256 width) internal pure returns (string memory) {
        bytes memory b = bytes(s);
        if (b.length >= width) return s;
        bytes memory out = new bytes(width);
        for (uint256 i = 0; i < width; i++) {
            out[i] = i < b.length ? b[i] : bytes1(0x20);
        }
        return string(out);
    }
}
