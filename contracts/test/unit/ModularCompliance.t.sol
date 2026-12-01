// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {ModularCompliance} from "../../src/ModularCompliance.sol";
import {IModularCompliance} from "../../src/interfaces/IModularCompliance.sol";
import {IRoleRegistry} from "../../src/interfaces/IRoleRegistry.sol";
import {RoleRegistry} from "../../src/RoleRegistry.sol";
import {MaxBalanceModule} from "../../src/modules/MaxBalanceModule.sol";
import {MockToken} from "../mocks/MockToken.sol";

contract ModularComplianceTest is Test {
    ModularCompliance internal comp;
    MockToken internal tok;
    address internal timelock = makeAddr("timelock");
    address internal stranger = makeAddr("stranger");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");

    event ModuleAdded(address indexed module);
    event ModuleRemoved(address indexed module);
    event TokenBound(address indexed token);

    function setUp() public {
        RoleRegistry roles = new RoleRegistry(1 days, timelock, makeAddr("i"), makeAddr("a"), makeAddr("c"));
        comp = new ModularCompliance(IRoleRegistry(address(roles)));
        tok = new MockToken();
    }

    function _mod(uint256 cap) internal returns (address) {
        return address(new MaxBalanceModule(IModularCompliance(address(comp)), cap));
    }

    function _bind(address[] memory mods) internal {
        comp.bindToken(address(tok), mods);
    }

    function test_bindToken_registersModulesAndEmits() public {
        address m1 = _mod(10);
        address m2 = _mod(20);
        address[] memory mods = new address[](2);
        mods[0] = m1;
        mods[1] = m2;
        vm.expectEmit(true, false, false, false, address(comp));
        emit ModuleAdded(m1);
        vm.expectEmit(true, false, false, false, address(comp));
        emit ModuleAdded(m2);
        vm.expectEmit(true, false, false, false, address(comp));
        emit TokenBound(address(tok));
        _bind(mods);
        assertEq(comp.token(), address(tok));
        address[] memory got = comp.getModules();
        assertEq(got.length, 2);
        assertEq(got[0], m1);
        assertEq(got[1], m2);
    }

    function test_bindToken_onlyDeployer() public {
        vm.prank(stranger);
        vm.expectRevert(IModularCompliance.NotDeployer.selector);
        comp.bindToken(address(tok), new address[](0));
    }

    function test_bindToken_onlyOnce() public {
        _bind(new address[](0));
        vm.expectRevert(IModularCompliance.AlreadyBound.selector);
        comp.bindToken(address(tok), new address[](0));
    }

    function test_bindToken_rejectsDuplicateInitialModule() public {
        address m = _mod(1);
        address[] memory mods = new address[](2);
        mods[0] = m;
        mods[1] = m;
        vm.expectRevert(abi.encodeWithSelector(IModularCompliance.ModuleAlreadyAdded.selector, m));
        comp.bindToken(address(tok), mods);
    }

    function test_bindToken_rejectsMoreThanMaxModules() public {
        address[] memory mods = new address[](9);
        for (uint256 i = 0; i < 9; i++) {
            mods[i] = _mod(i + 1);
        }
        vm.expectRevert(IModularCompliance.TooManyModules.selector);
        comp.bindToken(address(tok), mods);
    }

    function test_addModule_adminOnlyAndEmits() public {
        _bind(new address[](0));
        address m = _mod(5);
        vm.prank(stranger);
        vm.expectRevert(IModularCompliance.NotAdmin.selector);
        comp.addModule(m);

        vm.expectEmit(true, false, false, false, address(comp));
        emit ModuleAdded(m);
        vm.prank(timelock);
        comp.addModule(m);
        assertEq(comp.getModules().length, 1);
    }

    function test_addModule_duplicateAndZeroRevert() public {
        _bind(new address[](0));
        address m = _mod(5);
        vm.startPrank(timelock);
        comp.addModule(m);
        vm.expectRevert(abi.encodeWithSelector(IModularCompliance.ModuleAlreadyAdded.selector, m));
        comp.addModule(m);
        vm.expectRevert(IModularCompliance.ZeroAddress.selector);
        comp.addModule(address(0));
        vm.stopPrank();
    }

    function test_addModule_ninthReverts() public {
        _bind(new address[](0));
        vm.startPrank(timelock);
        for (uint256 i = 0; i < 8; i++) {
            comp.addModule(_mod(i + 1));
        }
        address ninth = _mod(99);
        vm.expectRevert(IModularCompliance.TooManyModules.selector);
        comp.addModule(ninth);
        vm.stopPrank();
    }

    function test_removeModule_adminOnlyAndEmits() public {
        address m1 = _mod(1);
        address m2 = _mod(2);
        address m3 = _mod(3);
        address[] memory mods = new address[](3);
        mods[0] = m1;
        mods[1] = m2;
        mods[2] = m3;
        _bind(mods);

        vm.prank(stranger);
        vm.expectRevert(IModularCompliance.NotAdmin.selector);
        comp.removeModule(m1);

        vm.expectEmit(true, false, false, false, address(comp));
        emit ModuleRemoved(m1);
        vm.prank(timelock);
        comp.removeModule(m1);
        address[] memory got = comp.getModules();
        assertEq(got.length, 2);
        assertEq(got[0], m3); // swap-and-pop
        assertEq(got[1], m2);

        vm.prank(timelock);
        vm.expectRevert(abi.encodeWithSelector(IModularCompliance.ModuleNotFound.selector, m1));
        comp.removeModule(m1);
    }

    function test_removedModuleCanBeReAdded() public {
        address m = _mod(1);
        address[] memory mods = new address[](1);
        mods[0] = m;
        _bind(mods);
        vm.startPrank(timelock);
        comp.removeModule(m);
        comp.addModule(m);
        vm.stopPrank();
        assertEq(comp.getModules().length, 1);
    }

    function test_checkTransfer_returnsFirstFailingReason() public {
        address[] memory mods = new address[](2);
        mods[0] = _mod(100);
        mods[1] = _mod(10);
        _bind(mods);
        (bool ok, bytes32 reason) = comp.checkTransfer(alice, bob, 50);
        assertFalse(ok);
        assertEq(reason, MaxBalanceModule(mods[1]).REASON());
        assertFalse(comp.canTransfer(alice, bob, 50));
        (ok, reason) = comp.checkTransfer(alice, bob, 10);
        assertTrue(ok);
        assertEq(reason, bytes32(0));
        assertTrue(comp.canTransfer(alice, bob, 10));
    }

    function test_checkTransfer_noModulesPasses() public {
        _bind(new address[](0));
        (bool ok, bytes32 reason) = comp.checkTransfer(alice, bob, 1);
        assertTrue(ok);
        assertEq(reason, bytes32(0));
    }
}
