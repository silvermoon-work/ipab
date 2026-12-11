#!/usr/bin/env node
import { runHubCli } from "./cli.js";

process.exitCode = await runHubCli(process.argv.slice(2));
