import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

interface OpenAIChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
}

function getPromptArg(): string {
  const idx = process.argv.indexOf('--prompt');
  if (idx !== -1 && process.argv[idx + 1]) {
    return process.argv[idx + 1];
  }
  return (
    process.env.AGENT_PROMPT ||
    'Inspect the connected EVM chain and check the AgentWallet policy and balances.'
  );
}

function extractTextContent(result: { content?: Array<{ type: string; text?: string }> }): string {
  if (!Array.isArray(result.content)) return JSON.stringify(result);
  return result.content
    .filter((item) => item.type === 'text' && item.text)
    .map((item) => item.text)
    .join('\n');
}

async function runWithOpenAI(
  client: Client,
  tools: Awaited<ReturnType<Client['listTools']>>['tools'],
  prompt: string,
) {
  const apiKey = process.env.OPENAI_API_KEY!;
  const baseUrl = (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const model = process.env.OPENAI_MODEL || 'gpt-4o-mini';

  const openAiTools = tools.map((t) => ({
    type: 'function' as const,
    function: {
      name: t.name,
      description: t.description ?? '',
      parameters: t.inputSchema,
    },
  }));

  const messages: OpenAIChatMessage[] = [
    {
      role: 'system',
      content:
        'You are an onchain AI agent with a policy-enforced EVM AgentWallet. ' +
        'Always inspect chain state and AgentWallet policy before preparing or broadcasting transactions. ' +
        'Never invent addresses or amounts.',
    },
    { role: 'user', content: prompt },
  ];

  for (let step = 0; step < 8; step++) {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages,
        tools: openAiTools,
        tool_choice: 'auto',
      }),
    });

    if (!res.ok) {
      throw new Error(`LLM request failed (${res.status}): ${await res.text()}`);
    }

    const data = (await res.json()) as {
      choices: Array<{ message: OpenAIChatMessage }>;
    };
    const msg = data.choices[0]?.message;
    if (!msg) throw new Error('LLM returned an empty response');
    messages.push(msg);

    if (!msg.tool_calls || msg.tool_calls.length === 0) {
      console.log('\n[Agent Answer]\n' + (msg.content ?? ''));
      return;
    }

    for (const call of msg.tool_calls) {
      const args = call.function.arguments ? JSON.parse(call.function.arguments) : {};
      console.log(`[MCP Tool Call] ${call.function.name}(${JSON.stringify(args)})`);
      const toolResult = await client.callTool({
        name: call.function.name,
        arguments: args,
      });
      const text = extractTextContent(toolResult as never);
      console.log(`[MCP Tool Result]\n${text}\n`);
      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        content: text,
      });
    }
  }

  console.log('\n[Agent] Reached max tool-calling iterations.');
}

async function runOfflinePlanner(client: Client, prompt: string) {
  console.log('[Agent] OPENAI_API_KEY not set — running deterministic offline MCP planner.\n');
  console.log(`[Prompt] ${prompt}\n`);

  const chainInfo = await client.callTool({ name: 'evm_get_chain_info', arguments: {} });
  console.log('[Tool: evm_get_chain_info]\n' + extractTextContent(chainInfo as never) + '\n');

  if (process.env.AGENT_WALLET_ADDRESS) {
    const status = await client.callTool({ name: 'agent_wallet_status', arguments: {} });
    console.log('[Tool: agent_wallet_status]\n' + extractTextContent(status as never) + '\n');

    if (process.env.AGENT_TOKEN_ADDRESS) {
      const tokenBal = await client.callTool({
        name: 'evm_get_balance',
        arguments: {
          address: process.env.AGENT_WALLET_ADDRESS,
          tokenAddress: process.env.AGENT_TOKEN_ADDRESS,
        },
      });
      console.log('[Tool: evm_get_balance]\n' + extractTextContent(tokenBal as never) + '\n');
    }
  } else {
    console.log(
      '[Agent] Set AGENT_WALLET_ADDRESS in .env (or run `npm run demo`) to inspect a deployed AgentWallet.',
    );
  }
}

async function main() {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const rootDir = path.resolve(__dirname, '..');
  const tsxBin = path.join(rootDir, 'node_modules', '.bin', 'tsx');
  const serverPath = path.join(rootDir, 'mcp', 'server.ts');

  const transport = new StdioClientTransport({
    command: tsxBin,
    args: [serverPath],
    env: Object.fromEntries(
      Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
    ),
  });

  const client = new Client({
    name: 'onchain-ai-agent-cli',
    version: '1.0.0',
  });

  await client.connect(transport);
  try {
    const { tools } = await client.listTools();
    console.log(`Connected to EVM MCP Server (${tools.length} tools available):`);
    console.log(tools.map((t) => ` - ${t.name}`).join('\n') + '\n');

    const prompt = getPromptArg();
    if (process.env.OPENAI_API_KEY) {
      await runWithOpenAI(client, tools, prompt);
    } else {
      await runOfflinePlanner(client, prompt);
    }
  } finally {
    await client.close();
  }
}

main().catch((err) => {
  console.error('Agent runner failed:', err);
  process.exit(1);
});
