import path from 'node:path';
import { stat } from 'node:fs/promises';
import { z } from 'zod';

/** A launcher argument as a handler encodes it: one path, or a list of them. */
const LauncherPathsSchema = z.union([z.string().transform((value) => [value]), z.array(z.string())]);

/** Compare generated handlers without requiring the inspecting CLI's launcher. */
export async function hookSourceMatches(actual: string | null, expected: string): Promise<boolean> {
  if (actual === null) return false;

  if (actual === expected) return true;

  const normalize = (source: string): { body: string; paths: string[]; runtimes: string[] } | null => {
    const paths: string[] = [];
    const runtimes: string[] = [];
    let valid = true;

    const launcher = (encoded: string, runtime = true): void => {
      try {
        const values = LauncherPathsSchema.safeParse(JSON.parse(encoded)).data;

        if (!values || !values.every((value) => path.isAbsolute(value))) {
          valid = false;
        } else {
          paths.push(...values);

          if (runtime && values[0]) runtimes.push(values[0]);
        }
      } catch { valid = false; }
    };

    const jsonString = '"(?:[^"\\\\]|\\\\.)*"';

    let body = source.replace(new RegExp(`^const (NODE|ENTRY) = (${jsonString});$`, 'gm'), (_line, name: string, value: string) => {
      launcher(value, name === 'NODE');

      return `const ${name} = "<installed-launcher>";`;
    });

    body = body.replace(/^const launcher = (\[[^\n]+\]);$/gm, (_line, values: string) => {
      launcher(values);

      return 'const launcher = ["<installed-launcher>"];';
    });
    // The POSIX `teamai` wrapper (builtin-hooks.ts teamaiWrapperSource) names its Node and entry twice.
    body = body.replace(new RegExp(`(\\[ ! -x |^exec )(${jsonString})( \\] \\|\\| \\[ ! -f | )(${jsonString})`, 'gm'), (_line, before: string, node: string, between: string, entry: string) => {
      launcher(`[${node},${entry}]`);

      return `${before}"<installed-launcher>"${between}"<installed-launcher>"`;
    });
    body = body.replace(new RegExp(`^(\\s*exec )"\\$fallback_node" (${jsonString})( "\\$@")$`, 'gm'), (_line, before: string, entry: string) => {
      launcher(`[${entry}]`, false);

      return `${before}"$fallback_node" "<installed-launcher>" "$@"`;
    });
    body = body.replace(new RegExp(`\\[(${jsonString}),\\s*(${jsonString}), "hook-dispatch", "instructions", "--tool", "hermes"\\]`, 'g'), (_line, node: string, entry: string) => {
      launcher(`[${node},${entry}]`);

      return '["<installed-launcher>", "hook-dispatch", "instructions", "--tool", "hermes"]';
    });

    return valid ? { body, paths, runtimes } : null;
  };

  const installed = normalize(actual);
  const current = normalize(expected);

  return installed !== null && current !== null && installed.paths.length > 0
    && installed.paths.length === current.paths.length && installed.body === current.body
    && installed.runtimes.every(file => /^(node(js)?(-\d+)?|bun)(\.exe)?$/i.test(path.basename(file)))
    && (await Promise.all(installed.paths.map(file => stat(file).then(info => info.isFile(), () => false)))).every(Boolean);
}
