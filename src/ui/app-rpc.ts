import type { App } from '@modelcontextprotocol/ext-apps';

/**
 * Invoke a TavernInAGY MCP tool from the side-pane UI.
 * All internal `story_app_*` actions are routed through the unified
 * `story_app_call` dispatcher so the plugin keeps a minimal MCP tool surface.
 */
export function callAppTool(
  app: App,
  action: string,
  params?: Record<string, unknown>,
  options?: Parameters<App['callServerTool']>[1],
) {
  if (action.startsWith('story_app_')) {
    return app.callServerTool(
      { name: 'story_app_call', arguments: { action, params: params ?? {} } },
      options,
    );
  }
  return app.callServerTool({ name: action, arguments: params ?? {} }, options);
}
