import {
  Chain,
  createPublicClient,
  createWalletClient,
  Hex,
  http,
  PublicClient,
  WalletClient,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  arbitrum,
  base,
  baseSepolia,
  hardhat,
  mainnet,
  optimism,
  polygon,
  sepolia,
} from 'viem/chains';

export interface ChainRegistryEntry {
  name: string;
  chain: Chain;
  defaultRpcUrl: string;
}

const CHAIN_REGISTRY: Record<string, ChainRegistryEntry> = {
  hardhat: {
    name: 'hardhat',
    chain: hardhat,
    defaultRpcUrl: 'http://127.0.0.1:8545',
  },
  localhost: {
    name: 'localhost',
    chain: hardhat,
    defaultRpcUrl: 'http://127.0.0.1:8545',
  },
  mainnet: {
    name: 'mainnet',
    chain: mainnet,
    defaultRpcUrl: mainnet.rpcUrls.default.http[0],
  },
  sepolia: {
    name: 'sepolia',
    chain: sepolia,
    defaultRpcUrl: sepolia.rpcUrls.default.http[0],
  },
  base: {
    name: 'base',
    chain: base,
    defaultRpcUrl: base.rpcUrls.default.http[0],
  },
  baseSepolia: {
    name: 'baseSepolia',
    chain: baseSepolia,
    defaultRpcUrl: baseSepolia.rpcUrls.default.http[0],
  },
  arbitrum: {
    name: 'arbitrum',
    chain: arbitrum,
    defaultRpcUrl: arbitrum.rpcUrls.default.http[0],
  },
  optimism: {
    name: 'optimism',
    chain: optimism,
    defaultRpcUrl: optimism.rpcUrls.default.http[0],
  },
  polygon: {
    name: 'polygon',
    chain: polygon,
    defaultRpcUrl: polygon.rpcUrls.default.http[0],
  },
};

export function resolveChainConfig(
  chainName?: string,
  rpcUrl?: string,
): { name: string; chain: Chain; rpcUrl: string } {
  const key = chainName || process.env.EVM_CHAIN || 'hardhat';
  const entry = CHAIN_REGISTRY[key];
  if (!entry) {
    throw new Error(
      `Unsupported chain "${key}". Available chains: ${Object.keys(CHAIN_REGISTRY).join(', ')}`,
    );
  }
  const resolvedRpc = rpcUrl || process.env.EVM_RPC_URL || entry.defaultRpcUrl;
  return {
    name: entry.name,
    chain: entry.chain,
    rpcUrl: resolvedRpc,
  };
}

export function createEvmPublicClient(chainName?: string, rpcUrl?: string): PublicClient {
  const { chain, rpcUrl: url } = resolveChainConfig(chainName, rpcUrl);
  return createPublicClient({
    chain,
    transport: http(url),
  });
}

export function createEvmWalletClient(
  privateKey: Hex,
  chainName?: string,
  rpcUrl?: string,
): WalletClient {
  const { chain, rpcUrl: url } = resolveChainConfig(chainName, rpcUrl);
  const account = privateKeyToAccount(privateKey);
  return createWalletClient({
    account,
    chain,
    transport: http(url),
  });
}

export function listSupportedChains(): Array<{
  name: string;
  chainId: number;
  nativeSymbol: string;
  defaultRpcUrl: string;
}> {
  return Object.values(CHAIN_REGISTRY).map((entry) => ({
    name: entry.name,
    chainId: entry.chain.id,
    nativeSymbol: entry.chain.nativeCurrency.symbol,
    defaultRpcUrl: entry.defaultRpcUrl,
  }));
}
