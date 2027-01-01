import type { Command } from 'commander';

/** The real CLI command table, loaded without executing command actions. */
export async function loadCommandTable() {
  const previous = process.env.TEAMAI_COMMAND_TABLE_ONLY;
  process.env.TEAMAI_COMMAND_TABLE_ONLY = '1';

  try {
    const { program } = await import('../src/index.js');

    return program;
  } finally {
    if (previous === undefined) delete process.env.TEAMAI_COMMAND_TABLE_ONLY;
    else process.env.TEAMAI_COMMAND_TABLE_ONLY = previous;
  }
}

/** Walk the command chain an invocation names, and return the command it lands on. */
export function resolveCommand(program: Command, tokens: string[]) {
  let command = program;
  let index = 0;

  while (index < tokens.length) {
    const token = tokens[index];
    const flag = token.split('=')[0];
    const globalOption = program.options.find((option) => option.long === flag || option.short === flag);

    if (globalOption) {
      index += 1;
      const value = tokens[index];

      if (!token.includes('=') && (globalOption.required || (globalOption.optional && value !== undefined && !value.startsWith('-')))) index += 1;
      continue;
    }

    const next = command.commands.find((c) => c.name() === token || c.aliases().includes(token));

    if (!next) break;
    command = next;
    index += 1;
  }

  return { command, rest: tokens.slice(index) };
}
