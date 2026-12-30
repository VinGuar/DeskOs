// Stands in for terminal-main.ts: notes how it was called, in the folder above its own.
import { renameSync, writeFileSync } from "node:fs";
import path from "node:path";

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const text = Buffer.concat(chunks).toString("utf8");
const at = path.join(import.meta.dirname, "..", `call-${process.pid}`);
const call = { text, args: process.argv.slice(2), cwd: process.cwd() };
writeFileSync(`${at}.tmp`, JSON.stringify(call));
renameSync(`${at}.tmp`, `${at}.json`);
