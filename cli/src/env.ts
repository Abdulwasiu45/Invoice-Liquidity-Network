import { Command } from 'commander';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as readline from 'readline';
import { networkForPassphrase, rpcUrlTransportProblem } from './config';
import { redactRpcUrlField, redactUrl } from './redact';
import type { Environment, EnvironmentConfig } from './types';

/** User-scoped environments file, resolved on each use. */
function envConfigPath(): string {
  return path.join(os.homedir(), '.iln', 'environments.json');
}

/** Why an existing environments file could not be used. */
export type EnvironmentConfigErrorReason = 'unreadable' | 'malformed';

/**
 * Raised when an existing environments file cannot be read or parsed (#1661).
 * The file is left untouched; the message names it and a recovery path but
 * never echoes its contents, which may hold RPC credentials or keypair paths.
 */
export class EnvironmentConfigError extends Error {
  constructor(
    message: string,
    readonly reason: EnvironmentConfigErrorReason,
    readonly filePath: string
  ) {
    super(message);
    this.name = 'EnvironmentConfigError';
  }
}

function recoveryHint(filePath: string): string {
  return `It has not been modified. Fix it, or move it aside (e.g. \`mv "${filePath}" "${filePath}.bak"\`) to start with an empty environment list.`;
}

/**
 * Load environment configuration from file.
 *
 * Only a genuinely missing file yields the empty default. An unreadable or
 * malformed file throws {@link EnvironmentConfigError} so callers never treat
 * it as empty and overwrite the operator's saved environments.
 */
function loadEnvironmentConfig(): EnvironmentConfig {
  const filePath = envConfigPath();

  let data: string;
  try {
    data = fs.readFileSync(filePath, 'utf-8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') {
      return { current: null, environments: {} };
    }
    const detail =
      code === 'EACCES' || code === 'EPERM' ? 'permission denied' : code ?? 'read error';
    throw new EnvironmentConfigError(
      `Cannot read environments file ${filePath} (${detail}). ${recoveryHint(filePath)}`,
      'unreadable',
      filePath
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    throw new EnvironmentConfigError(
      `Environments file ${filePath} is not valid JSON. ${recoveryHint(filePath)}`,
      'malformed',
      filePath
    );
  }

  const candidate = parsed as Partial<EnvironmentConfig> | null;
  const validShape =
    candidate !== null &&
    typeof candidate === 'object' &&
    !Array.isArray(candidate) &&
    candidate.environments !== null &&
    typeof candidate.environments === 'object' &&
    !Array.isArray(candidate.environments) &&
    (candidate.current === null ||
      candidate.current === undefined ||
      typeof candidate.current === 'string');
  if (!validShape) {
    throw new EnvironmentConfigError(
      `Environments file ${filePath} does not contain a valid environment list. ${recoveryHint(
        filePath
      )}`,
      'malformed',
      filePath
    );
  }

  return { current: candidate.current ?? null, environments: candidate.environments! };
}

/**
 * Load environments for a command, reporting a corrupt file and exiting
 * instead of continuing (and later saving) with an empty configuration.
 */
function loadEnvironmentConfigOrExit(): EnvironmentConfig {
  try {
    return loadEnvironmentConfig();
  } catch (error) {
    if (error instanceof EnvironmentConfigError) {
      console.error(`Error: ${error.message}`);
      process.exit(1);
    }
    throw error;
  }
}

/**
 * Save environment configuration to file
 */
function saveEnvironmentConfig(config: EnvironmentConfig): void {
  const filePath = envConfigPath();
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(filePath, JSON.stringify(config, null, 2));
}

/**
 * Validate environment configuration
 */
function validateEnvironment(env: Environment): { valid: boolean; errors: string[] } {
  const errors: string[] = [];

  if (!env.name || typeof env.name !== 'string') {
    errors.push('Environment name is required');
  }

  if (!env.contractId || typeof env.contractId !== 'string') {
    errors.push('Contract ID is required');
  }

  if (!env.rpcUrl || typeof env.rpcUrl !== 'string') {
    errors.push('RPC URL is required');
  }

  if (!env.networkPassphrase || typeof env.networkPassphrase !== 'string') {
    errors.push('Network passphrase is required');
  }

  // Validate Stellar address format for contractId
  if (env.contractId && !/^G[A-Z0-9]{55}$/.test(env.contractId)) {
    errors.push('Contract ID must be a valid Stellar address (starts with G, 56 characters)');
  }

  // Validate the RPC transport with the same policy as the main CLI config.
  // Saved environments record a passphrase rather than a network name, so
  // the network (and with it the mainnet https requirement) is inferred.
  if (env.rpcUrl && typeof env.rpcUrl === 'string') {
    const network =
      typeof env.networkPassphrase === 'string'
        ? networkForPassphrase(env.networkPassphrase)
        : 'standalone';
    const problem = rpcUrlTransportProblem(network, env.rpcUrl, 'RPC URL (--rpc-url)');
    if (problem) {
      errors.push(problem);
    }
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Register environment management commands
 */
export function registerEnvCommands(program: Command): void {
  const envCommand = program.command('env').description('Manage ILN environments');

  envCommand
    .command('list')
    .description('List all configured environments')
    .option('--json', 'output machine-readable JSON')
    .action((options: { json?: boolean }) => {
      const config = loadEnvironmentConfigOrExit();

      if (Object.keys(config.environments).length === 0) {
        if (options.json) {
          console.log(
            JSON.stringify({ success: true, data: { environments: {}, current: null } }, null, 2)
          );
        } else {
          console.log("No environments configured. Use 'iln env create' to add one.");
        }
        return;
      }

      if (options.json) {
        const environments = Object.fromEntries(
          Object.entries(config.environments).map(([envName, env]) => [
            envName,
            redactRpcUrlField(env),
          ])
        );
        console.log(JSON.stringify({ success: true, data: { ...config, environments } }, null, 2));
        return;
      }

      console.log('\nConfigured Environments:');
      console.log('========================\n');

      for (const [name, env] of Object.entries(config.environments)) {
        const isActive = config.current === name;
        const marker = isActive ? '* ' : '  ';
        console.log(`${marker}${name} ${isActive ? '(active)' : ''}`);
        console.log(`    Contract ID: ${env.contractId}`);
        console.log(`    RPC URL: ${redactUrl(env.rpcUrl)}`);
        console.log(`    Network: ${env.networkPassphrase}`);
        if (env.keypairPath) {
          console.log(`    Keypair: ${env.keypairPath}`);
        }
        console.log();
      }
    });

  envCommand
    .command('use <name>')
    .description('Switch to a different environment')
    .action((name: string) => {
      const config = loadEnvironmentConfigOrExit();

      if (!config.environments[name]) {
        console.error(`Error: Environment '${name}' not found.`);
        console.error(`Available environments: ${Object.keys(config.environments).join(', ')}`);
        process.exit(1);
      }

      config.current = name;
      saveEnvironmentConfig(config);

      console.log(`Switched to environment: ${name}`);
      console.log(`Contract ID: ${config.environments[name].contractId}`);
      console.log(`RPC URL: ${redactUrl(config.environments[name].rpcUrl)}`);
    });

  envCommand
    .command('create <name>')
    .description('Create a new environment')
    .requiredOption('--contract-id <id>', 'Stellar contract ID')
    .requiredOption('--rpc-url <url>', 'RPC server URL')
    .requiredOption('--network-passphrase <phrase>', 'Stellar network passphrase')
    .option('--keypair-path <path>', 'Path to keypair file')
    .action(
      (
        name: string,
        options: {
          contractId: string;
          rpcUrl: string;
          networkPassphrase: string;
          keypairPath?: string;
        }
      ) => {
        const config = loadEnvironmentConfigOrExit();

        if (config.environments[name]) {
          console.error(`Error: Environment '${name}' already exists.`);
          console.error("Use 'iln env delete' to remove it first.");
          process.exit(1);
        }

        const newEnv: Environment = {
          name,
          contractId: options.contractId,
          rpcUrl: options.rpcUrl,
          networkPassphrase: options.networkPassphrase,
          keypairPath: options.keypairPath,
          isActive: false,
        };

        const validation = validateEnvironment(newEnv);
        if (!validation.valid) {
          console.error('Error: Invalid environment configuration:');
          validation.errors.forEach((err) => console.error(`  - ${err}`));
          process.exit(1);
        }

        config.environments[name] = newEnv;

        // Set as current if it's the first environment
        if (!config.current) {
          config.current = name;
        }

        saveEnvironmentConfig(config);

        console.log(`Created environment: ${name}`);
        if (config.current === name) {
          console.log(`Set as active environment.`);
        }
      }
    );

  envCommand
    .command('delete <name>')
    .description('Delete an environment')
    .action((name: string) => {
      const config = loadEnvironmentConfigOrExit();

      if (!config.environments[name]) {
        console.error(`Error: Environment '${name}' not found.`);
        process.exit(1);
      }

      if (config.current === name) {
        console.error(`Error: Cannot delete the active environment '${name}'.`);
        console.error("Switch to another environment first using 'iln env use'.");
        process.exit(1);
      }

      // Require confirmation
      const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
      });

      rl.question(
        `Are you sure you want to delete environment '${name}'? (yes/no): `,
        (answer: string) => {
          rl.close();

          if (answer.toLowerCase() !== 'yes') {
            console.log('Deletion cancelled.');
            process.exit(0);
          }

          delete config.environments[name];
          saveEnvironmentConfig(config);

          console.log(`Deleted environment: ${name}`);
        }
      );
    });

  envCommand
    .command('show <name>')
    .description('Show details of a specific environment')
    .option('--json', 'output machine-readable JSON')
    .action((name: string, options: { json?: boolean }) => {
      const config = loadEnvironmentConfigOrExit();

      if (!config.environments[name]) {
        if (options.json) {
          console.error(
            JSON.stringify({ success: false, error: `Environment '${name}' not found.` }, null, 2)
          );
        } else {
          console.error(`Error: Environment '${name}' not found.`);
        }
        process.exit(1);
      }

      const env = config.environments[name];
      const isActive = config.current === name;

      if (options.json) {
        console.log(
          JSON.stringify({ success: true, data: { ...redactRpcUrlField(env), isActive } }, null, 2)
        );
        return;
      }

      console.log(`\nEnvironment: ${name} ${isActive ? '(active)' : ''}`);
      console.log('========================================');
      console.log(`Contract ID: ${env.contractId}`);
      console.log(`RPC URL: ${redactUrl(env.rpcUrl)}`);
      console.log(`Network Passphrase: ${env.networkPassphrase}`);
      if (env.keypairPath) {
        console.log(`Keypair Path: ${env.keypairPath}`);
      }
      console.log();
    });
}

/**
 * Get current environment configuration.
 *
 * @throws {EnvironmentConfigError} if the environments file exists but is
 * unreadable or malformed.
 */
export function getCurrentEnvironment(): Environment | null {
  const config = loadEnvironmentConfig();
  if (!config.current || !config.environments[config.current]) {
    return null;
  }
  return config.environments[config.current];
}

/**
 * Get environment by name.
 *
 * @throws {EnvironmentConfigError} if the environments file exists but is
 * unreadable or malformed.
 */
export function getEnvironment(name: string): Environment | null {
  const config = loadEnvironmentConfig();
  return config.environments[name] || null;
}
