import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import hre from 'hardhat';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Hex, parseEther, PublicClient, WalletClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { encodeECDSAAgentKey } from '../lib/agentWallet.js';
import { createEvmMcpServer } from '../mcp/tools.js';

const AGENT_PK: Hex =
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';

function parseToolJson(res: unknown): Record<string, unknown> {
  const typed = res as { content: Array<{ type: string; text: string }>; isError?: boolean };
  return JSON.parse(typed.content[0].text) as Record<string, unknown>;
}

describe('EVM MCP Server + AgentWallet integration', () => {
  it('lists MCP tools, inspects wallet policy, executes ETH/ERC20 transfers, and blocks unallowlisted targets', async () => {
    const conn = await hre.network.create();
    try {
      const publicClient = await conn.viem.getPublicClient();
      const [ownerClient, , recipientClient, blockedClient] = await conn.viem.getWalletClients();
      const agentAccount = privateKeyToAccount(AGENT_PK);

      const token = await conn.viem.deployContract('AgentCreditToken', [
        'Agent USD',
        'AUSD',
        parseEther('1000000'),
        parseEther('100000'),
        ownerClient.account.address,
      ]);

      const verifier = await conn.viem.deployContract('ECDSAVerifier');
      const wallet = await conn.viem.deployContract('AgentWallet', [
        ownerClient.account.address,
        verifier.address,
        encodeECDSAAgentKey(agentAccount.address),
        parseEther('1'),
        parseEther('3'),
      ]);

      await ownerClient.sendTransaction({
        to: wallet.address,
        value: parseEther('2'),
      });
      await token.write.transfer([wallet.address, parseEther('500')]);
      await wallet.write.setAllowedTarget([token.address, true]);
      await wallet.write.setAllowedTarget([recipientClient.account.address, true]);

      const server = createEvmMcpServer({
        walletAddress: wallet.address,
        agentPrivateKey: AGENT_PK,
        publicClient: publicClient as unknown as PublicClient,
        walletClient: ownerClient as unknown as WalletClient,
      });

      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: 'test-mcp-client', version: '1.0.0' });

      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

      try {
        const { tools } = await client.listTools();
        const names = tools.map((t) => t.name);
        assert.ok(names.includes('evm_get_chain_info'));
        assert.ok(names.includes('evm_get_balance'));
        assert.ok(names.includes('evm_read_contract'));
        assert.ok(names.includes('agent_wallet_status'));
        assert.ok(names.includes('agent_wallet_send_eth'));
        assert.ok(names.includes('agent_wallet_send_erc20'));

        const status = parseToolJson(
          await client.callTool({
            name: 'agent_wallet_status',
            arguments: { targetToCheck: token.address },
          }),
        );
        assert.equal(status.verifierScheme, 'ECDSA-secp256k1');
        assert.equal(status.targetAllowed, true);
        assert.equal(status.nextNonce, '0');

        // Send 25 AUSD via MCP
        const erc20Res = parseToolJson(
          await client.callTool({
            name: 'agent_wallet_send_erc20',
            arguments: {
              tokenAddress: token.address,
              to: recipientClient.account.address,
              amount: '25',
              broadcast: true,
            },
          }),
        );
        assert.equal(erc20Res.mode, 'broadcasted');
        assert.equal(erc20Res.status, 'success');

        // Verify recipient AUSD balance via evm_get_balance
        const balRes = parseToolJson(
          await client.callTool({
            name: 'evm_get_balance',
            arguments: {
              address: recipientClient.account.address,
              tokenAddress: token.address,
            },
          }),
        );
        assert.equal((balRes.token as { balanceFormatted: string }).balanceFormatted, '25');

        // Send 0.25 ETH via MCP
        const ethRes = parseToolJson(
          await client.callTool({
            name: 'agent_wallet_send_eth',
            arguments: {
              to: recipientClient.account.address,
              amountEth: '0.25',
              broadcast: true,
            },
          }),
        );
        assert.equal(ethRes.mode, 'broadcasted');
        assert.equal(ethRes.nonce, '1');

        // Attempt unallowlisted target -> MCP returns structured guardrail error
        const blockedRes = (await client.callTool({
          name: 'agent_wallet_send_eth',
          arguments: {
            to: blockedClient.account.address,
            amountEth: '0.1',
            broadcast: true,
          },
        })) as { isError?: boolean; content: Array<{ text: string }> };
        assert.equal(blockedRes.isError, true);
        assert.match(blockedRes.content[0].text, /not in AgentWallet\.allowedTargets/);
      } finally {
        await client.close();
        await server.close();
      }
    } finally {
      await conn.close();
    }
  });
});
