# Onchain AI Agent & EVM MCP Starter Kit (Solidity Pilot)

A minimal **Onchain AI Agent Wallet & EVM MCP Server** pilot with Solidity smart contracts: a policy-enforced smart wallet (`AgentWallet`), a capped **ERC-20** test token (`AgentCreditToken`), a **Model Context Protocol (MCP)** server for EVM chains, an AI agent runner, and **crypto-agile signature verification** so your agent wallet can migrate to passkeys or post-quantum signatures without moving funds.

Built on **Hardhat 3**, **OpenZeppelin Contracts 5**, **viem**, and the official **MCP TypeScript SDK**. Use it to learn, prototype, or validate an autonomous onchain AI agent architecture. When you're ready to launch, [Blockchain App Factory](https://www.blockchainappfactory.com/) builds the production version.

[![CI](https://github.com/blockchainappfactory/onchain-ai-agent-starter/actions/workflows/ci.yml/badge.svg)](https://github.com/blockchainappfactory/onchain-ai-agent-starter/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

---

## What's in the pilot

```
contracts/
├── AgentWallet.sol                 # policy-enforced AI agent smart wallet (allowlist, tx cap, daily limit, pause)
├── AgentCreditToken.sol            # capped, burnable ERC-20 (`AUSD`) for agent treasury & testing
└── verifiers/
    ├── ISignatureVerifier.sol      # scheme-agnostic verifier interface
    └── ECDSAVerifier.sol           # default secp256k1 verifier
lib/
└── agentWallet.ts                  # AgentAction digest builder, viem signer, calldata & policy readers
mcp/
├── chains.ts                       # multi-chain EVM registry (hardhat, sepolia, base, arbitrum, optimism, polygon)
├── tools.ts                        # 8 MCP tools + evm://chains resource
└── server.ts                       # stdio MCP server for Claude Desktop, Cursor, Antigravity, or agent/run.ts
agent/
├── run.ts                          # MCP client + OpenAI-compatible tool-calling agent (offline fallback included)
└── demo.ts                         # self-contained E2E demo: local RPC + deploy + MCP agent + guardrail check
test/
├── AgentStarter.t.sol              # Solidity tests (token, wallet guardrails, replay, daily window, PQ verifier swap)
└── agent-mcp.test.ts               # TypeScript integration tests (MCP tools + live Hardhat EVM execution)
ignition/modules/
└── AgentStarter.ts                 # local deployment module
```

## Quick start

Requires Node.js 22+.

```bash
git clone https://github.com/blockchainappfactory/onchain-ai-agent-starter.git
cd onchain-ai-agent-starter
npm install

npm run build          # compile Solidity + type-check
npm test               # run Solidity & MCP integration tests
npm run demo           # run self-contained E2E demo (local node + deploy + MCP agent)
npm run deploy:local   # deploy via Hardhat Ignition to an in-memory Hardhat network
```

Copy `.env.example` to `.env` when targeting a live testnet/RPC or running `npm run mcp` / `npm run agent`:

```bash
npm run mcp                              # start the EVM Chains MCP server on stdio
npm run agent -- --prompt "Check wallet" # run the AI agent connected to the MCP server
```

---

## Guardrailed agent wallet & crypto agility

Giving an AI agent a raw EOA private key exposes the entire balance if a prompt injection or hallucination occurs. Instead, the human `owner` funds `AgentWallet` and enforces hard limits on-chain:

- **Target allowlist (`allowedTargets`)**: the agent can only interact with owner-approved contracts and recipients.
- **Per-tx & rolling 24h spend caps (`maxValuePerTx`, `dailySpendLimit`)**: bounds native ETH outflow even across valid signatures.
- **Sequential `nextNonce` + `deadline` + `paused`**: prevents replay, stale actions, and allows instant circuit-breaking.

`AgentWallet` never hardcodes signature verification. It delegates to a swappable verifier:

```solidity
interface ISignatureVerifier {
    function scheme() external view returns (string memory);
    function verify(bytes calldata signerKey, bytes32 digest, bytes calldata signature)
        external view returns (bool);
}
```

Swap the verifier and the wallet speaks a new signature scheme (e.g. WebAuthn/passkeys, TEE attestation, or post-quantum signatures) without migrating the wallet or moving funds:

```solidity
wallet.setVerifier(postQuantumVerifier, newPublicKey);
```

`test_SwapFromECDSAToPostQuantum` in [AgentStarter.t.sol](test/AgentStarter.t.sol) shows the swap end to end with a mock post-quantum verifier.

---

## EVM Chains MCP server

`mcp/server.ts` exposes **8 MCP tools** and the `evm://chains` resource over stdio:

| Tool | Purpose |
| --- | --- |
| `evm_get_chain_info` | Chain ID, latest block number, timestamp, and gas price |
| `evm_get_balance` | Native ETH balance + optional ERC-20 balance/symbol/decimals |
| `evm_read_contract` | Generic read-only `eth_call` from a human-readable Solidity signature |
| `evm_get_tx_status` | Transaction receipt status, block number, and gas used |
| `agent_wallet_status` | Read `AgentWallet` guardrails, verifier scheme, nonce, and target allowlist |
| `agent_wallet_prepare_tx` | Policy-check, sign `AgentAction`, simulate, and optionally broadcast |
| `agent_wallet_send_eth` | Send native ETH through `AgentWallet` with policy & simulation checks |
| `agent_wallet_send_erc20` | Encode and execute an ERC-20 `transfer` through `AgentWallet` |

### Connecting an MCP client (Claude Desktop / Cursor / Antigravity)

```json
{
  "mcpServers": {
    "evm-agent-wallet": {
      "command": "npx",
      "args": ["tsx", "/absolute/path/to/onchain-ai-agent-starter/mcp/server.ts"],
      "env": {
        "EVM_CHAIN": "sepolia",
        "EVM_RPC_URL": "https://rpc.sepolia.org",
        "AGENT_WALLET_ADDRESS": "0x...",
        "AGENT_PRIVATE_KEY": "0x..."
      }
    }
  }
}
```

---

## Pilot vs. production

This repo is intentionally minimal. A real launch needs much more:

| | Pilot (this repo) | Production build by BAF |
| --- | :---: | :---: |
| Policy-enforced `AgentWallet` (allowlist, tx cap, daily limit) | ✅ | ✅ |
| Crypto-agile `ISignatureVerifier` + ECDSA default | ✅ | ✅ |
| EVM Chains MCP server (`viem` + `@modelcontextprotocol/sdk`) | ✅ | ✅ |
| Per-token ERC-20 spend limits, selector allowlists & ERC-4337 / 7702 | | ✅ |
| Hardware-backed / MPC / TEE agent key custody & session keys | | ✅ |
| Multi-chain routing, DEX swap / DeFi protocol adapters & slippage guards | | ✅ |
| Post-quantum readiness review and migration plan | | ✅ |
| Third-party security audit coordination | | ✅ |

**Planning a launch?** [Talk to Blockchain App Factory](https://www.blockchainappfactory.com/). We've built Web3 products since 2013, including 800+ projects and 90+ token launches.

---

## Security

This is pilot code. It is **not audited** and **not intended for mainnet**.

## License

[MIT](LICENSE)
