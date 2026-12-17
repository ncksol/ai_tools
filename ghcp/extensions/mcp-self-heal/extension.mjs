import { joinSession } from "@microsoft/copilot-sdk/extension";

const session = await joinSession({
    tools: {
        definitions: [
            {
                name: "mcp_reload",
                description: "Reconnect and reload MCP servers for the current session to pick up refreshed OAuth tokens.",
                parameters: {
                    type: "object",
                    properties: {},
                },
                handler: async () => {
                    try {
                        await session.rpc.mcp.reload();
                        return "MCP servers reloaded";
                    } catch (err) {
                        return {
                            textResultForLlm: String(err),
                            resultType: "failure",
                        };
                    }
                },
            },
        ],
    },
});
