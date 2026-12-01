// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice Stateless (apart from its own parameters) transfer rule. from == 0 is a mint, to == 0 a burn.
interface IComplianceModule {
    error NotAdmin();

    function name() external pure returns (string memory);
    function moduleCheck(address from, address to, uint256 amount) external view returns (bool ok, bytes32 reason);
}
