import path from 'node:path';
import { fileURLToPath } from 'node:url';
import hre from 'hardhat';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  Address,
  createPublicClient,
  createWalletClient,
  Hex,
  http,
  parseEther,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { hardhat } from 'viem/chains';
import { encodeECDSAAgentKey } from '../lib/agentWallet.js';

// Default deterministic Hardhat development keys (local demo ONLY)
const OWNER_RELAYER_PK: Hex =
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const AGENT_PK: Hex =
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const ALLOWED_RECIPIENT: Address = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
const BLOCKED_RECIPIENT: Address = '0x90F79bf6EB2c4f870365E785982E1f101E93b906';

function extractText(res: { content?: Array<{ type: string; text?: string }> }): string {
  if (!Array.isArray(res.content)) return JSON.stringify(res);
  return res.content
    .filter((c) => c.type === 'text' && c.text)
    .map((c) => c.text)
    .join('\n');
}

async function deployArtifact(
  walletClient: ReturnType<typeof createWalletClient>,
  publicClient: ReturnType<typeof createPublicClient>,
  contractName: string,
  args: unknown[],
): Promise<Address> {
  const artifact = await hre.artifacts.readArtifact(contractName);
  const hash = await walletClient.deployContract({
    account: walletClient.account!,
    chain: hardhat,
    abi: artifact.abi,
    bytecode: artifact.bytecode as Hex,
    args,
  });
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (!receipt.contractAddress) {
    throw new Error(`Deployment failed for ${contractName}`);
  }
  return receipt.contractAddress;
}

async function main() {
  console.log('1. Starting ephemeral local Hardhat JSON-RPC node...');
  const server = await hre.network.createServer(undefined, '127.0.0.1', 0);
  const { address: host, port } = await server.listen();
  const rpcUrl = `http://${host}:${port}`;
  console.log(`   RPC listening at ${rpcUrl}`);

  const ownerAccount = privateKeyToAccount(OWNER_RELAYER_PK);
  const agentAccount = privateKeyToAccount(AGENT_PK);
  const publicClient = createPublicClient({ chain: hardhat, transport: http(rpcUrl) });
  const ownerClient = createWalletClient({
    account: ownerAccount,
    chain: hardhat,
    transport: http(rpcUrl),
  });

  try {
    console.log('\n2. Deploying AgentCreditToken, ECDSAVerifier, and AgentWallet...');
    const tokenAddress = await deployArtifact(ownerClient, publicClient, 'AgentCreditToken', [
      'Agent USD',
      'AUSD',
      parseEther('1000000'),
      parseEther('100000'),
      ownerAccount.address,
    ]);
    const verifierAddress = await deployArtifact(ownerClient, publicClient, 'ECDSAVerifier', []);
    const walletAddress = await deployArtifact(ownerClient, publicClient, 'AgentWallet', [
      ownerAccount.address,
      verifierAddress,
      encodeECDSAAgentKey(agentAccount.address),
      parseEther('1'), // max 1 ETH per tx
      parseEther('3'), // max 3 ETH per 24h window
    ]);

    const tokenArtifact = await hre.artifacts.readArtifact('AgentCreditToken');
    const walletArtifact = await hre.artifacts.readArtifact('AgentWallet');

    // Fund AgentWallet with 2 ETH and 500 AUSD, and allowlist token + recipient
    await publicClient.waitForTransactionReceipt({
      hash: await ownerClient.sendTransaction({
        account: ownerAccount,
        chain: hardhat,
        to: walletAddress,
        value: parseEther('2'),
      }),
    });
    await publicClient.waitForTransactionReceipt({
      hash: await ownerClient.writeContract({
        account: ownerAccount,
        chain: hardhat,
        address: tokenAddress,
        abi: tokenArtifact.abi,
        functionName: 'transfer',
        args: [walletAddress, parseEther('500')],
      }),
    });
    await publicClient.waitForTransactionReceipt({
      hash: await ownerClient.writeContract({
        account: ownerAccount,
        chain: hardhat,
        address: walletAddress,
        abi: walletArtifact.abi,
        functionName: 'setAllowedTarget',
        args: [tokenAddress, true],
      }),
    });
    await publicClient.waitForTransactionReceipt({
      hash: await ownerClient.writeContract({
        account: ownerAccount,
        chain: hardhat,
        address: walletAddress,
        abi: walletArtifact.abi,
        functionName: 'setAllowedTarget',
        args: [ALLOWED_RECIPIENT, true],
      }),
    });

    console.log(`   AgentCreditToken (AUSD): ${tokenAddress}`);
    console.log(`   ECDSAVerifier:           ${verifierAddress}`);
    console.log(`   AgentWallet:             ${walletAddress}`);
    console.log(`   Agent Signer:            ${agentAccount.address}`);

    console.log('\n3. Connecting AI Agent client to EVM MCP Server over stdio...');
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    const rootDir = path.resolve(__dirname, '..');
    const tsxBin = path.join(rootDir, 'node_modules', '.bin', 'tsx');
    const mcpServerPath = path.join(rootDir, 'mcp', 'server.ts');

    const transport = new StdioClientTransport({
      command: tsxBin,
      args: [mcpServerPath],
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(
            (entry): entry is [string, string] => entry[1] !== undefined,
          ),
        ),
        EVM_CHAIN: 'hardhat',
        EVM_RPC_URL: rpcUrl,
        AGENT_WALLET_ADDRESS: walletAddress,
        AGENT_TOKEN_ADDRESS: tokenAddress,
        AGENT_PRIVATE_KEY: AGENT_PK,
        RELAYER_PRIVATE_KEY: OWNER_RELAYER_PK,
      },
    });

    const mcpClient = new Client({ name: 'agent-demo-client', version: '1.0.0' });
    await mcpClient.connect(transport);

    try {
      const { tools } = await mcpClient.listTools();
      console.log(`   Discovered ${tools.length} MCP tools: ${tools.map((t) => t.name).join(', ')}`);

      console.log('\n4. Agent inspects chain & AgentWallet policy via MCP...');
      const statusRes = await mcpClient.callTool({
        name: 'agent_wallet_status',
        arguments: { targetToCheck: tokenAddress },
      });
      console.log(extractText(statusRes as never));

      console.log('\n5. Agent sends 25 AUSD to allowlisted recipient via MCP...');
      const erc20Res = await mcpClient.callTool({
        name: 'agent_wallet_send_erc20',
        arguments: {
          tokenAddress,
          to: ALLOWED_RECIPIENT,
          amount: '25',
          broadcast: true,
        },
      });
      console.log(extractText(erc20Res as never));

      console.log('\n6. Agent sends 0.25 ETH to allowlisted recipient via MCP...');
      const ethRes = await mcpClient.callTool({
        name: 'agent_wallet_send_eth',
        arguments: {
          to: ALLOWED_RECIPIENT,
          amountEth: '0.25',
          broadcast: true,
        },
      });
      console.log(extractText(ethRes as never));

      console.log('\n7. Guardrail verification: Agent attempts transfer to UNALLOWLISTED address...');
      const blockedRes = await mcpClient.callTool({
        name: 'agent_wallet_send_eth',
        arguments: {
          to: BLOCKED_RECIPIENT,
          amountEth: '0.1',
          broadcast: true,
        },
      });
      console.log(extractText(blockedRes as never));

      console.log('\n8. Verifying final balances via evm_get_balance...');
      const balRes = await mcpClient.callTool({
        name: 'evm_get_balance',
        arguments: {
          address: ALLOWED_RECIPIENT,
          tokenAddress,
        },
      });
      console.log(extractText(balRes as never));
    } finally {
      await mcpClient.close();
    }
  } finally {
    await server.close();
  }
}

main().catch((err) => {
  console.error('Demo failed:', err);
  process.exit(1);
});
