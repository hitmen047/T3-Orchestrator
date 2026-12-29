import { serveAcp } from './acp.ts';
import { submitStrictTurn } from './transport.ts';

// stdout belongs exclusively to the ACP connection, including on startup failure.
const stop = () => process.stdin.destroy();
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
serveAcp(process.stdin, process.stdout, submitStrictTurn).catch(() => {
  process.exitCode = 1;
});
