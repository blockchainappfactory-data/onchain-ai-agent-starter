// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {ISignatureVerifier} from "./ISignatureVerifier.sol";

/// @title ECDSAVerifier
/// @notice Default verifier: classical ECDSA over secp256k1.
/// @dev `signerKey` must be `abi.encode(address signer)`. Replace this
///      contract with a passkey or post-quantum verifier via `setVerifier` on
///      `AgentWallet` once supported by your target chain.
contract ECDSAVerifier is ISignatureVerifier {
    error InvalidSignerKey();

    /// @inheritdoc ISignatureVerifier
    function scheme() external pure returns (string memory) {
        return "ECDSA-secp256k1";
    }

    /// @inheritdoc ISignatureVerifier
    function verify(bytes calldata signerKey, bytes32 digest, bytes calldata signature)
        external
        pure
        returns (bool)
    {
        if (signerKey.length != 32) revert InvalidSignerKey();
        address expected = abi.decode(signerKey, (address));
        (address recovered, ECDSA.RecoverError err,) = ECDSA.tryRecover(digest, signature);
        return err == ECDSA.RecoverError.NoError && recovered == expected && recovered != address(0);
    }
}
