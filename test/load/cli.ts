import { testConfig } from '../harness';
import { LoadOptionsError, parseLoadOptions, USAGE } from './options';
import { runLoad } from './run';

/** `bun run test:load [options]`: exit 0 when every invariant holds, 1 on a violation, 2 on bad options. */
async function main(): Promise<number> {
  let options;
  try {
    options = parseLoadOptions(process.argv.slice(2));
  } catch (error) {
    if (!(error instanceof LoadOptionsError)) throw error;
    console.error(error.message);
    console.error(USAGE);
    return 2;
  }
  const result = await runLoad(testConfig(), options);
  for (const c of result.checks) console.log(`${c.passed ? 'ok    ' : 'FAILED'} ${c.title}: ${c.detail}`);
  console.log(`report: ${result.reportPath}`);
  console.log(result.passed ? 'load test passed' : 'load test FAILED: at least one invariant does not hold');
  return result.passed ? 0 : 1;
}

process.exit(await main());
