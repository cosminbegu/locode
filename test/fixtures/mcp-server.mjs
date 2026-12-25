import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const server = new Server({ name: "fixture", version: "1" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    { name: "add", description: "Adds two numbers", inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] } },
    { name: "fail", inputSchema: { type: "object" } },
    { name: "env", inputSchema: { type: "object" } },
  ],
}));
server.setRequestHandler(CallToolRequestSchema, async ({ params: { name, arguments: a } }) => {
  if (name === "add") return { content: [{ type: "text", text: String(a.a + a.b) }] };
  if (name === "env") return { content: [{ type: "text", text: `${process.env.TOKEN} ${process.env.SECRET_OF_THE_APP}` }] };
  return { isError: true, content: [{ type: "text", text: "it broke" }] };
});
await server.connect(new StdioServerTransport());
