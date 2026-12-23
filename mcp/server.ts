import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createEvmMcpServer } from './tools.js';

async function main() {
  const server = createEvmMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('EVM Agent Wallet MCP server running on stdio');
}

main().catch((error) => {
  console.error('Fatal MCP server error:', error);
  process.exit(1);
});
