import * as fs   from 'node:fs';
import * as path from 'node:path';
import { parseYamlScenario } from './parser/yaml.js';
import { executeScenario }   from './runtime/executor.js';
import { startRepl }         from './repl.js';
import { scenarioToRepl }    from './tools/yaml-to-repl.js';
import { logger }            from './logger.js';

// ---------------------------------------------------------------------------
// CLI entry point
//
// Usage:
//   tsx src/index.ts                       # start interactive REPL
//   tsx src/index.ts <scenario.yaml>       # run a scenario file
//   tsx src/index.ts --to-repl <file.yaml> # convert YAML scenario to REPL text
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const args = process.argv.slice(2);

  if (args.length === 0) {
    await startRepl();
    process.exit(0);
  }

  // --to-repl: convert a YAML scenario to equivalent REPL text commands
  if (args[0] === '--to-repl') {
    const filePath = args[1];
    if (!filePath) {
      console.error('Usage: --to-repl <scenario.yaml>');
      process.exit(1);
    }
    const absPath = path.resolve(filePath);
    if (!fs.existsSync(absPath)) {
      console.error(`Error: file not found: ${absPath}`);
      process.exit(1);
    }
    let source: string;
    try {
      source = fs.readFileSync(absPath, 'utf-8');
    } catch (e) {
      console.error(`Error reading file: ${e instanceof Error ? e.message : String(e)}`);
      process.exit(1);
    }
    let scenario;
    try {
      scenario = parseYamlScenario(source, path.dirname(absPath));
    } catch (e) {
      console.error(`Parse error: ${e instanceof Error ? e.message : String(e)}`);
      process.exit(1);
    }
    process.stdout.write(scenarioToRepl(scenario) + '\n');
    process.exit(0);
  }

  const scenarioPath = path.resolve(args[0]);
  if (!fs.existsSync(scenarioPath)) {
    console.error(`Error: file not found: ${scenarioPath}`);
    process.exit(1);
  }

  let source: string;
  try {
    source = fs.readFileSync(scenarioPath, 'utf-8');
  } catch (e) {
    console.error(`Error reading file: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }

  let scenario;
  try {
    // Pass the scenario file's directory so that relative `import:` paths resolve correctly.
    scenario = parseYamlScenario(source, path.dirname(scenarioPath));
  } catch (e) {
    console.error(`Parse error: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }

  try {
    await executeScenario(scenario);
  } catch (e) {
    const msg   = e instanceof Error ? e.message : String(e);
    const stack = e instanceof Error ? e.stack   : undefined;
    logger.error(`scenario failed: ${msg}`, stack ? { stack } : undefined);
    process.exit(1);
  }
  process.exit(0);
}

main();
