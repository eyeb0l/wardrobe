import { readUsageRecords } from './skill-storage.mjs';
import { readTelemetry, summarizeTelemetry } from './generation-telemetry.mjs';

try {
  const records = await readUsageRecords(process.argv.slice(2), readTelemetry);
  process.stdout.write(`${JSON.stringify(summarizeTelemetry(records), null, 2)}\n`);
} catch (error) {
  // Storage errors may contain database URLs. Do not print their raw messages.
  console.error('Could not read generation telemetry. Select --target local or --target cloud and check storage configuration and record integrity.');
  process.exitCode = 1;
}
