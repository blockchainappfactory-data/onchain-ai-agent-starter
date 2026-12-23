// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title ISignatureVerifier
/// @notice Scheme-agnostic signature verification for AI agent wallet actions.
/// @dev The agent signer is identified by an opaque `signerKey` rather than an
///      Ethereum address. For ECDSA the key is `abi.encode(address)`; for a
///      passkey/WebAuthn or post-quantum scheme (ML-DSA, SLH-DSA, Falcon) it
///      is the raw public key. Contracts using this interface can upgrade
///      signature schemes without migrating the wallet or moving funds.
interface ISignatureVerifier {
    /// @notice Human-readable name of the signature scheme, e.g. "ECDSA-secp256k1".
    function scheme() external view returns (string memory);

    /// @notice Returns true if `signature` is a valid signature over `digest`
    ///         by the holder of `signerKey`.
    function verify(bytes calldata signerKey, bytes32 digest, bytes calldata signature)
        external
        view
        returns (bool);
}
