import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  Address,
  formatEther,
  formatGwei,
  formatUnits,
  getAddress,
  Hex,
  isAddress,
  parseAbi,
  parseEther,
  parseUnits,
  PublicClient,
  WalletClient,
} from 'viem';
import { z } from 'zod';
import {
  AGENT_WALLET_ABI,
  buildAgentActionDigest,
  encodeErc20TransferData,
  encodeExecuteCalldata,
  ERC20_ABI,
  readAgentWalletState,
  signAgentAction,
} from '../lib/agentWallet.js';
import {
  createEvmPublicClient,
  createEvmWalletClient,
  listSupportedChains,
  resolveChainConfig,
} from './chains.js';

export interface EvmToolDefaults {
  chain?: string;
  rpcUrl?: string;
  walletAddress?: Address;
  agentPrivateKey?: Hex;
  relayerPrivateKey?: Hex;
  publicClient?: PublicClient;
  walletClient?: WalletClient;
}

const AddressSchema = z
  .string()
  .refine((val) => isAddress(val), 'Invalid EVM address')
  .transform((val) => getAddress(val));

function jsonText(payload: unknown) {
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(
          payload,
          (_key, val) => (typeof val === 'bigint' ? val.toString() : val),
          2,
        ),
      },
    ],
  };
}

function errorText(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    isError: true,
    content: [{ type: 'text' as const, text: JSON.stringify({ error: message }, null, 2) }],
  };
}

function getClient(
  defaults: EvmToolDefaults,
  chain?: string,
  rpcUrl?: string,
): PublicClient {
  if (!chain && !rpcUrl && defaults.publicClient) {
    return defaults.publicClient;
  }
  return createEvmPublicClient(chain ?? defaults.chain, rpcUrl ?? defaults.rpcUrl);
}

function resolveWalletAddress(
  provided: string | undefined,
  defaults: EvmToolDefaults,
): Address {
  const raw = provided || defaults.walletAddress || process.env.AGENT_WALLET_ADDRESS;
  if (!raw || !isAddress(raw)) {
    throw new Error(
      'Missing valid AgentWallet address. Pass walletAddress or set AGENT_WALLET_ADDRESS.',
    );
  }
  return getAddress(raw);
}

function resolveAgentPrivateKey(defaults: EvmToolDefaults): Hex {
  const key = defaults.agentPrivateKey || (process.env.AGENT_PRIVATE_KEY as Hex | undefined);
  if (!key || !key.startsWith('0x')) {
    throw new Error('Missing AGENT_PRIVATE_KEY to sign AgentAction digest.');
  }
  return key;
}

function resolveRelayerWalletClient(
  defaults: EvmToolDefaults,
  chain?: string,
  rpcUrl?: string,
): WalletClient {
  if (!chain && !rpcUrl && defaults.walletClient) {
    return defaults.walletClient;
  }
  const key = defaults.relayerPrivateKey || (process.env.RELAYER_PRIVATE_KEY as Hex | undefined);
  if (!key || !key.startsWith('0x')) {
    throw new Error(
      'Missing RELAYER_PRIVATE_KEY for broadcasting. Omit broadcast=true to dry-run instead.',
    );
  }
  return createEvmWalletClient(key, chain ?? defaults.chain, rpcUrl ?? defaults.rpcUrl);
}

async function prepareAndMaybeExecuteAction(params: {
  defaults: EvmToolDefaults;
  walletAddress: Address;
  target: Address;
  valueWei: bigint;
  data: Hex;
  deadlineSeconds: number;
  broadcast: boolean;
  chain?: string;
  rpcUrl?: string;
}) {
  const client = getClient(params.defaults, params.chain, params.rpcUrl);
  const state = await readAgentWalletState(client, params.walletAddress, params.target);

  if (state.paused) {
    throw new Error(`AgentWallet ${params.walletAddress} is paused.`);
  }
  if (!state.targetAllowed) {
    throw new Error(
      `Target ${params.target} is not in AgentWallet.allowedTargets whitelist.`,
    );
  }
  if (params.valueWei > BigInt(state.maxValuePerTxWei)) {
    throw new Error(
      `Value ${formatEther(params.valueWei)} ETH exceeds maxValuePerTx (${state.maxValuePerTxEth} ETH).`,
    );
  }
  if (params.valueWei > BigInt(state.remainingDailyLimitWei)) {
    throw new Error(
      `Value ${formatEther(params.valueWei)} ETH exceeds remainingDailyLimit (${state.remainingDailyLimitEth} ETH).`,
    );
  }

  const chainId = BigInt(await client.getChainId());
  const block = await client.getBlock();
  const nonce = BigInt(state.nextNonce);
  const deadline = Number(block.timestamp) + params.deadlineSeconds;

  const actionParams = {
    chainId,
    walletAddress: params.walletAddress,
    target: params.target,
    value: params.valueWei,
    data: params.data,
    nonce,
    deadline,
  };

  const agentKey = resolveAgentPrivateKey(params.defaults);
  const digest = buildAgentActionDigest(actionParams);
  const signature = await signAgentAction(actionParams, agentKey);
  const calldata = encodeExecuteCalldata(actionParams, signature);

  await client.simulateContract({
    address: params.walletAddress,
    abi: AGENT_WALLET_ABI,
    functionName: 'execute',
    args: [params.target, params.valueWei, params.data, nonce, deadline, signature],
  });

  if (!params.broadcast) {
    return {
      mode: 'simulated_dry_run',
      chainId: chainId.toString(),
      walletAddress: params.walletAddress,
      target: params.target,
      valueEth: formatEther(params.valueWei),
      nonce: nonce.toString(),
      deadline,
      digest,
      signature,
      calldata,
    };
  }

  const walletClient = resolveRelayerWalletClient(
    params.defaults,
    params.chain,
    params.rpcUrl,
  );
  if (!walletClient.account) {
    throw new Error('Relayer WalletClient has no signing account.');
  }

  const txHash = await walletClient.writeContract({
    account: walletClient.account,
    chain: walletClient.chain,
    address: params.walletAddress,
    abi: AGENT_WALLET_ABI,
    functionName: 'execute',
    args: [params.target, params.valueWei, params.data, nonce, deadline, signature],
  });

  const receipt = await client.waitForTransactionReceipt({ hash: txHash });

  return {
    mode: 'broadcasted',
    chainId: chainId.toString(),
    walletAddress: params.walletAddress,
    target: params.target,
    valueEth: formatEther(params.valueWei),
    nonce: nonce.toString(),
    txHash,
    status: receipt.status,
    blockNumber: receipt.blockNumber.toString(),
    gasUsed: receipt.gasUsed.toString(),
  };
}

export function createEvmMcpServer(defaults: EvmToolDefaults = {}): McpServer {
  const server = new McpServer({
    name: 'evm-agent-wallet-mcp',
    version: '1.0.0',
  });

  server.registerResource(
    'supported-chains',
    'evm://chains',
    {
      title: 'Supported EVM Chains',
      description: 'Registry of preconfigured EVM chains and default RPC endpoints.',
      mimeType: 'application/json',
    },
    async () => ({
      contents: [
        {
          uri: 'evm://chains',
          text: JSON.stringify(listSupportedChains(), null, 2),
        },
      ],
    }),
  );

  server.registerTool(
    'evm_get_chain_info',
    {
      title: 'Get EVM Chain Info',
      description:
        'Fetch chain ID, latest block number, timestamp, and current gas price for an EVM network.',
      inputSchema: {
        chain: z.string().optional().describe('Chain name (hardhat, sepolia, base, etc.).'),
        rpcUrl: z.string().url().optional().describe('Custom JSON-RPC URL override.'),
      },
    },
    async ({ chain, rpcUrl }) => {
      try {
        const resolved = resolveChainConfig(chain ?? defaults.chain, rpcUrl ?? defaults.rpcUrl);
        const client = getClient(defaults, chain, rpcUrl);
        const [chainId, block, gasPrice] = await Promise.all([
          client.getChainId(),
          client.getBlock(),
          client.getGasPrice(),
        ]);

        return jsonText({
          chainName: resolved.name,
          chainId,
          blockNumber: block.number,
          blockTimestamp: block.timestamp,
          gasPriceWei: gasPrice,
          gasPriceGwei: formatGwei(gasPrice),
        });
      } catch (err) {
        return errorText(err);
      }
    },
  );

  server.registerTool(
    'evm_get_balance',
    {
      title: 'Get EVM Balance',
      description:
        'Query native ETH balance and optional ERC-20 token balance for an address.',
      inputSchema: {
        address: AddressSchema.describe('Account or AgentWallet address.'),
        tokenAddress: AddressSchema.optional().describe('Optional ERC-20 contract address.'),
        chain: z.string().optional(),
        rpcUrl: z.string().url().optional(),
      },
    },
    async ({ address, tokenAddress, chain, rpcUrl }) => {
      try {
        const client = getClient(defaults, chain, rpcUrl);
        const nativeBalance = await client.getBalance({ address });

        const result: Record<string, unknown> = {
          address,
          nativeBalanceWei: nativeBalance,
          nativeBalanceEth: formatEther(nativeBalance),
        };

        if (tokenAddress) {
          const [symbol, decimals, rawBalance] = await Promise.all([
            client.readContract({
              address: tokenAddress,
              abi: ERC20_ABI,
              functionName: 'symbol',
            }),
            client.readContract({
              address: tokenAddress,
              abi: ERC20_ABI,
              functionName: 'decimals',
            }),
            client.readContract({
              address: tokenAddress,
              abi: ERC20_ABI,
              functionName: 'balanceOf',
              args: [address],
            }),
          ]);

          result.token = {
            address: tokenAddress,
            symbol,
            decimals,
            balanceRaw: rawBalance,
            balanceFormatted: formatUnits(rawBalance, decimals),
          };
        }

        return jsonText(result);
      } catch (err) {
        return errorText(err);
      }
    },
  );

  server.registerTool(
    'evm_read_contract',
    {
      title: 'Read EVM Contract',
      description:
        'Execute a read-only contract call using a human-readable Solidity function signature.',
      inputSchema: {
        contractAddress: AddressSchema.describe('Target smart contract address.'),
        signature: z
          .string()
          .min(3)
          .describe('Solidity signature, e.g. "function balanceOf(address) view returns (uint256)".'),
        args: z
          .array(z.union([z.string(), z.number(), z.boolean()]))
          .optional()
          .describe('Arguments matching the function signature.'),
        chain: z.string().optional(),
        rpcUrl: z.string().url().optional(),
      },
    },
    async ({ contractAddress, signature, args, chain, rpcUrl }) => {
      try {
        const client = getClient(defaults, chain, rpcUrl);
        const normalized = signature.trim().startsWith('function ')
          ? signature.trim()
          : `function ${signature.trim()}`;
        const abi = parseAbi([normalized]) as readonly unknown[];
        const fnItem = abi[0] as { name?: string };
        if (!fnItem?.name) {
          throw new Error(`Could not parse function name from signature: ${signature}`);
        }

        const value = await client.readContract({
          address: contractAddress,
          abi: abi as never,
          functionName: fnItem.name as never,
          args: (args ?? []) as never,
        });

        return jsonText({
          contractAddress,
          functionName: fnItem.name,
          result: value,
        });
      } catch (err) {
        return errorText(err);
      }
    },
  );

  server.registerTool(
    'evm_get_tx_status',
    {
      title: 'Get EVM Transaction Status',
      description: 'Fetch transaction receipt status, block number, and gas used by tx hash.',
      inputSchema: {
        txHash: z
          .string()
          .regex(/^0x[a-fA-F0-9]{64}$/, 'Invalid 32-byte transaction hash')
          .transform((v) => v as Hex),
        chain: z.string().optional(),
        rpcUrl: z.string().url().optional(),
      },
    },
    async ({ txHash, chain, rpcUrl }) => {
      try {
        const client = getClient(defaults, chain, rpcUrl);
        const receipt = await client.getTransactionReceipt({ hash: txHash });
        return jsonText({
          txHash: receipt.transactionHash,
          status: receipt.status,
          blockNumber: receipt.blockNumber,
          gasUsed: receipt.gasUsed,
          from: receipt.from,
          to: receipt.to,
          contractAddress: receipt.contractAddress,
        });
      } catch (err) {
        return errorText(err);
      }
    },
  );

  server.registerTool(
    'agent_wallet_status',
    {
      title: 'Inspect AgentWallet Policy & Balance',
      description:
        'Read an AgentWallet on-chain guardrails (paused, nonce, per-tx cap, daily spend limit, verifier scheme, balance) and optionally check if a target is allowlisted.',
      inputSchema: {
        walletAddress: AddressSchema.optional().describe('Defaults to AGENT_WALLET_ADDRESS.'),
        targetToCheck: AddressSchema.optional().describe('Optional target address to check allowlist status.'),
        chain: z.string().optional(),
        rpcUrl: z.string().url().optional(),
      },
    },
    async ({ walletAddress, targetToCheck, chain, rpcUrl }) => {
      try {
        const resolvedWallet = resolveWalletAddress(walletAddress, defaults);
        const client = getClient(defaults, chain, rpcUrl);
        const state = await readAgentWalletState(client, resolvedWallet, targetToCheck);
        return jsonText(state);
      } catch (err) {
        return errorText(err);
      }
    },
  );

  server.registerTool(
    'agent_wallet_prepare_tx',
    {
      title: 'Prepare or Execute AgentWallet Transaction',
      description:
        'Validate AgentWallet guardrails, sign an AgentAction digest, simulate execution, and optionally broadcast via relayer.',
      inputSchema: {
        walletAddress: AddressSchema.optional(),
        target: AddressSchema.describe('Allowlisted destination address or contract.'),
        valueEth: z.string().default('0').describe('Native ETH value in ether units, e.g. "0.05".'),
        data: z
          .string()
          .regex(/^0x([a-fA-F0-9]{2})*$/, 'Invalid hex calldata')
          .default('0x')
          .transform((v) => v as Hex),
        deadlineSeconds: z.number().int().positive().max(86400).default(600),
        broadcast: z.boolean().default(false),
        chain: z.string().optional(),
        rpcUrl: z.string().url().optional(),
      },
    },
    async ({ walletAddress, target, valueEth, data, deadlineSeconds, broadcast, chain, rpcUrl }) => {
      try {
        const resolvedWallet = resolveWalletAddress(walletAddress, defaults);
        const valueWei = parseEther(valueEth);
        const result = await prepareAndMaybeExecuteAction({
          defaults,
          walletAddress: resolvedWallet,
          target,
          valueWei,
          data,
          deadlineSeconds,
          broadcast,
          chain,
          rpcUrl,
        });
        return jsonText(result);
      } catch (err) {
        return errorText(err);
      }
    },
  );

  server.registerTool(
    'agent_wallet_send_eth',
    {
      title: 'Send Native ETH via AgentWallet',
      description:
        'Policy-check, sign, simulate, and optionally broadcast a native ETH transfer from AgentWallet.',
      inputSchema: {
        walletAddress: AddressSchema.optional(),
        to: AddressSchema.describe('Allowlisted recipient address.'),
        amountEth: z.string().describe('Amount of ETH to send, e.g. "0.1".'),
        deadlineSeconds: z.number().int().positive().max(86400).default(600),
        broadcast: z.boolean().default(false),
        chain: z.string().optional(),
        rpcUrl: z.string().url().optional(),
      },
    },
    async ({ walletAddress, to, amountEth, deadlineSeconds, broadcast, chain, rpcUrl }) => {
      try {
        const resolvedWallet = resolveWalletAddress(walletAddress, defaults);
        const valueWei = parseEther(amountEth);
        const result = await prepareAndMaybeExecuteAction({
          defaults,
          walletAddress: resolvedWallet,
          target: to,
          valueWei,
          data: '0x',
          deadlineSeconds,
          broadcast,
          chain,
          rpcUrl,
        });
        return jsonText(result);
      } catch (err) {
        return errorText(err);
      }
    },
  );

  server.registerTool(
    'agent_wallet_send_erc20',
    {
      title: 'Send ERC-20 Tokens via AgentWallet',
      description:
        'Encode an ERC-20 transfer, policy-check, sign, simulate, and optionally broadcast from AgentWallet.',
      inputSchema: {
        walletAddress: AddressSchema.optional(),
        tokenAddress: AddressSchema.describe('Allowlisted ERC-20 token contract address.'),
        to: AddressSchema.describe('Token recipient address.'),
        amount: z.string().describe('Human-readable token amount, e.g. "25.5".'),
        deadlineSeconds: z.number().int().positive().max(86400).default(600),
        broadcast: z.boolean().default(false),
        chain: z.string().optional(),
        rpcUrl: z.string().url().optional(),
      },
    },
    async ({
      walletAddress,
      tokenAddress,
      to,
      amount,
      deadlineSeconds,
      broadcast,
      chain,
      rpcUrl,
    }) => {
      try {
        const resolvedWallet = resolveWalletAddress(walletAddress, defaults);
        const client = getClient(defaults, chain, rpcUrl);
        const [decimals, symbol] = await Promise.all([
          client.readContract({
            address: tokenAddress,
            abi: ERC20_ABI,
            functionName: 'decimals',
          }),
          client.readContract({
            address: tokenAddress,
            abi: ERC20_ABI,
            functionName: 'symbol',
          }),
        ]);

        const parsedAmount = parseUnits(amount, decimals);
        const data = encodeErc20TransferData(to, parsedAmount);

        const execResult = await prepareAndMaybeExecuteAction({
          defaults,
          walletAddress: resolvedWallet,
          target: tokenAddress,
          valueWei: 0n,
          data,
          deadlineSeconds,
          broadcast,
          chain,
          rpcUrl,
        });

        return jsonText({
          ...execResult,
          tokenAddress,
          tokenSymbol: symbol,
          recipient: to,
          amount,
          amountRaw: parsedAmount,
        });
      } catch (err) {
        return errorText(err);
      }
    },
  );

  return server;
}
