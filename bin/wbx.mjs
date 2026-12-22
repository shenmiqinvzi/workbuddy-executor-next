#!/usr/bin/env node
import { runCli } from '../src/cli.mjs';
import { asWbxError } from '../src/util.mjs';

runCli().then((code) => {
  if (typeof code === 'number') process.exitCode = code;
}).catch((error) => {
  const wbx = asWbxError(error);
  process.stderr.write(`Error [${wbx.code}]: ${wbx.message}\n`);
  if (wbx.details) process.stderr.write(`${JSON.stringify(wbx.details, null, 2)}\n`);
  if (process.env.WBX_DEBUG && error?.stack) process.stderr.write(`${error.stack}\n`);
  process.exitCode = wbx.status && wbx.status < 500 ? 2 : 1;
});
