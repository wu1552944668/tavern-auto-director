import type { Client } from '@modelcontextprotocol/sdk/client/index.js';

/**
 * Route `story_app_*` calls in integration tests through the unified
 * `story_app_call` MCP tool so existing test assertions exercise the
 * exact same wire protocol as the side-pane UI.
 */
export function routeAppToolCalls(client: Client): void {
  const originalCallTool = client.callTool.bind(client);
  client.callTool = ((params, ...rest) => {
    if (params.name.startsWith('story_app_') && params.name !== 'story_app_call') {
      return originalCallTool(
        { name: 'story_app_call', arguments: { action: params.name, params: params.arguments ?? {} } },
        ...rest,
      );
    }
    return originalCallTool(params, ...rest);
  }) as Client['callTool'];
}
