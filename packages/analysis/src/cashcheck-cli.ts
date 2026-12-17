#! /usr/bin/env node
import { runCliAsync } from './cli.js';

process.exitCode = await runCliAsync(process.argv.slice(2));
