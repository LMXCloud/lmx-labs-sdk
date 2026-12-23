#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { createServer } from "./server.js";

// stdio MCP server. Configure with LMX_LABS_ENDPOINT (default https://lmxlabs.app) and LMX_LABS_INSTALL_ID=off to send no install ID.
const server = createServer({
  endpoint: process.env.LMX_LABS_ENDPOINT || undefined,
  installId: process.env.LMX_LABS_INSTALL_ID === "off" ? false : undefined,
});

await server.connect(new StdioServerTransport());
