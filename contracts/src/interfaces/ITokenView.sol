// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IIdentityRegistry} from "./IIdentityRegistry.sol";

/// @notice The minimal token surface the compliance modules read.
interface ITokenView {
    function balanceOf(address account) external view returns (uint256);
    function holderCount() external view returns (uint256);
    function identityRegistry() external view returns (IIdentityRegistry);
}
