#!/usr/bin/env node
import { createMcpServer, parseMcpArgs } from '../lib/mcp-server.js'

const options = parseMcpArgs(process.argv.slice(2))
const server = createMcpServer(options)
server.attachStdio(process.stdin, process.stdout)
