import {
  Address,
  encodeAbiParameters,
  encodeFunctionData,
  formatEther,
  Hex,
  keccak256,
  parseAbi,
  parseAbiParameters,
  PublicClient,
  toBytes,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

export const AGENT_ACTION_TYPEHASH = keccak256(
  toBytes(
    'AgentAction(uint256 chainId,address wallet,address target,uint256 value,bytes32 dataHash,uint64 nonce,uint32 deadline)',
  ),
);

export const AGENT_WALLET_ABI = parseAbi([
  'function owner() view returns (address)',
  'function verifier() view returns (address)',
  'function agentKey() view returns (bytes)',
  'function paused() view returns (bool)',
  'function nextNonce() view returns (uint64)',
  'function maxValuePerTx() view returns (uint256)',
  'function dailySpendLimit() view returns (uint256)',
  'function remainingDailyLimit() view returns (uint256)',
  'function allowedTargets(address target) view returns (bool)',
  'function computeActionDigest(address target, uint256 value, bytes32 dataHash, uint64 nonce, uint32 deadline) view returns (bytes32)',
  'function execute(address target, uint256 value, bytes data, uint64 nonce, uint32 deadline, bytes signature) returns (bytes)',
  'function setAllowedTarget(address target, bool allowed)',
  'function setPaused(bool paused_)',
  'function setPolicy(uint256 maxValuePerTx_, uint256 dailySpendLimit_)',
  'function setVerifier(address newVerifier, bytes newAgentKey)',
]);

export const VERIFIER_ABI = parseAbi([
  'function scheme() view returns (string)',
]);

export const ERC20_ABI = parseAbi([
  'function name() view returns (string)',
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function totalSupply() view returns (uint256)',
  'function balanceOf(address account) view returns (uint256)',
  'function transfer(address to, uint256 amount) returns (bool)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
]);

export interface AgentActionParams {
  chainId: bigint;
  walletAddress: Address;
  target: Address;
  value: bigint;
  data: Hex;
  nonce: bigint;
  deadline: number;
}

export interface AgentWalletState {
  walletAddress: Address;
  owner: Address;
  verifier: Address;
  verifierScheme: string;
  paused: boolean;
  nextNonce: string;
  maxValuePerTxWei: string;
  maxValuePerTxEth: string;
  dailySpendLimitWei: string;
  dailySpendLimitEth: string;
  remainingDailyLimitWei: string;
  remainingDailyLimitEth: string;
  nativeBalanceWei: string;
  nativeBalanceEth: string;
  targetAllowed?: boolean;
}

/**
 * Encodes an EVM signer address as `bytes` for `ECDSAVerifier` / `AgentWallet`.
 */
export function encodeECDSAAgentKey(signerAddress: Address): Hex {
  return encodeAbiParameters(parseAbiParameters('address'), [signerAddress]);
}

/**
 * Builds the canonical action digest matching `AgentWallet.computeActionDigest`.
 */
export function buildAgentActionDigest(params: AgentActionParams): Hex {
  const dataHash = keccak256(params.data);
  return keccak256(
    encodeAbiParameters(
      parseAbiParameters(
        'bytes32, uint256, address, address, uint256, bytes32, uint64, uint32',
      ),
      [
        AGENT_ACTION_TYPEHASH,
        params.chainId,
        params.walletAddress,
        params.target,
        params.value,
        dataHash,
        params.nonce,
        params.deadline,
      ],
    ),
  );
}

/**
 * Signs an `AgentAction` digest using a secp256k1 private key (raw ECDSA over digest).
 */
export async function signAgentAction(
  params: AgentActionParams,
  privateKey: Hex,
): Promise<Hex> {
  const account = privateKeyToAccount(privateKey);
  const digest = buildAgentActionDigest(params);
  return account.sign({ hash: digest });
}

/**
 * Encodes `AgentWallet.execute(...)` calldata ready for relayer/wallet submission.
 */
export function encodeExecuteCalldata(
  params: Omit<AgentActionParams, 'chainId' | 'walletAddress'>,
  signature: Hex,
): Hex {
  return encodeFunctionData({
    abi: AGENT_WALLET_ABI,
    functionName: 'execute',
    args: [
      params.target,
      params.value,
      params.data,
      params.nonce,
      params.deadline,
      signature,
    ],
  });
}

/**
 * Encodes ERC-20 `transfer(to, amount)` calldata for `AgentWallet.execute(...)`.
 */
export function encodeErc20TransferData(to: Address, amount: bigint): Hex {
  return encodeFunctionData({
    abi: ERC20_ABI,
    functionName: 'transfer',
    args: [to, amount],
  });
}

/**
 * Reads the live on-chain guardrails, verifier scheme, and balance of an `AgentWallet`.
 */
export async function readAgentWalletState(
  publicClient: PublicClient,
  walletAddress: Address,
  targetToCheck?: Address,
): Promise<AgentWalletState> {
  const [
    owner,
    verifier,
    paused,
    nextNonce,
    maxValuePerTx,
    dailySpendLimit,
    remainingDailyLimit,
    nativeBalance,
    targetAllowed,
  ] = await Promise.all([
    publicClient.readContract({
      address: walletAddress,
      abi: AGENT_WALLET_ABI,
      functionName: 'owner',
    }),
    publicClient.readContract({
      address: walletAddress,
      abi: AGENT_WALLET_ABI,
      functionName: 'verifier',
    }),
    publicClient.readContract({
      address: walletAddress,
      abi: AGENT_WALLET_ABI,
      functionName: 'paused',
    }),
    publicClient.readContract({
      address: walletAddress,
      abi: AGENT_WALLET_ABI,
      functionName: 'nextNonce',
    }),
    publicClient.readContract({
      address: walletAddress,
      abi: AGENT_WALLET_ABI,
      functionName: 'maxValuePerTx',
    }),
    publicClient.readContract({
      address: walletAddress,
      abi: AGENT_WALLET_ABI,
      functionName: 'dailySpendLimit',
    }),
    publicClient.readContract({
      address: walletAddress,
      abi: AGENT_WALLET_ABI,
      functionName: 'remainingDailyLimit',
    }),
    publicClient.getBalance({ address: walletAddress }),
    targetToCheck
      ? publicClient.readContract({
          address: walletAddress,
          abi: AGENT_WALLET_ABI,
          functionName: 'allowedTargets',
          args: [targetToCheck],
        })
      : Promise.resolve(undefined),
  ]);

  const verifierScheme = await publicClient.readContract({
    address: verifier,
    abi: VERIFIER_ABI,
    functionName: 'scheme',
  });

  return {
    walletAddress,
    owner,
    verifier,
    verifierScheme,
    paused,
    nextNonce: nextNonce.toString(),
    maxValuePerTxWei: maxValuePerTx.toString(),
    maxValuePerTxEth: formatEther(maxValuePerTx),
    dailySpendLimitWei: dailySpendLimit.toString(),
    dailySpendLimitEth: formatEther(dailySpendLimit),
    remainingDailyLimitWei: remainingDailyLimit.toString(),
    remainingDailyLimitEth: formatEther(remainingDailyLimit),
    nativeBalanceWei: nativeBalance.toString(),
    nativeBalanceEth: formatEther(nativeBalance),
    ...(targetAllowed !== undefined ? { targetAllowed } : {}),
  };
}
