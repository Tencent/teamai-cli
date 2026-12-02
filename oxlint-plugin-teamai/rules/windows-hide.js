/** @import { ESTree } from '@oxlint/plugins' */
import { defineRule } from '@oxlint/plugins';
import { importedName } from '../imports.js';
import { inProductionSource, inTestSupport, stringLiteralValue, variableOf } from '../utils.js';

const MODULES = new Set(['node:child_process', 'child_process']);
const LAUNCHERS = new Set(['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork']);

/** @param {ESTree.Node} key @param {boolean} computed */
function keyName(key, computed) {
  return !computed && key.type === 'Identifier' ? key.name : stringLiteralValue(key);
}

/**
 * The imported module and export behind a scoped name, member, require/import or promisified function.
 * @param {import('@oxlint/plugins').Context['sourceCode']} sourceCode
 * @param {ESTree.Node | null | undefined} node
 * @param {Set<import('@oxlint/plugins').Variable>} [seen]
 * @returns {{ from: string; name: string } | undefined}
 */
function origin(sourceCode, node, seen = new Set()) {
  if (!node) return undefined;

  if (node.type === 'AwaitExpression') return origin(sourceCode, node.argument, seen);

  if (node.type === 'ImportExpression') {
    const from = stringLiteralValue(node.source);

    return from === undefined ? undefined : { from, name: '*' };
  }

  if (node.type === 'MemberExpression') {
    const object = origin(sourceCode, node.object, seen);
    const name = keyName(node.property, node.computed);

    return object && (object.name === '*' || object.name === 'default') && name !== undefined ? { from: object.from, name } : undefined;
  }

  if (node.type === 'CallExpression') {
    const callee = origin(sourceCode, node.callee, seen);

    if (!callee) return undefined;

    if (['node:util', 'util'].includes(callee.from) && callee.name === 'promisify') return origin(sourceCode, node.arguments[0], seen);

    if (!['node:module', 'module'].includes(callee.from)) return undefined;

    if (callee.name === 'createRequire') return { from: 'node:module', name: 'require' };

    const from = callee.name === 'require' ? stringLiteralValue(node.arguments[0]) : undefined;

    return from === undefined ? undefined : { from, name: '*' };
  }

  if (node.type !== 'Identifier') return undefined;
  const variable = variableOf(sourceCode, node, node.name);

  if (!variable) return node.name === 'require' ? { from: 'node:module', name: 'require' } : undefined;

  if (seen.has(variable)) return undefined;
  seen.add(variable);
  const def = variable.defs[0];

  if (def?.type === 'ImportBinding' && def.parent?.type === 'ImportDeclaration') {
    if (def.node.type !== 'ImportSpecifier' && def.node.type !== 'ImportDefaultSpecifier' && def.node.type !== 'ImportNamespaceSpecifier') return undefined;

    if (def.parent.importKind === 'type' || (def.node.type === 'ImportSpecifier' && def.node.importKind === 'type')) return undefined;

    return { from: String(def.parent.source.value), name: importedName(def.node) };
  }

  if (def?.type !== 'Variable' || def.node.type !== 'VariableDeclarator' || !def.node.init) return undefined;
  const value = origin(sourceCode, def.node.init, seen);

  if (def.node.id.type === 'Identifier') return value;

  if (def.node.id.type !== 'ObjectPattern' || !value || !['*', 'default'].includes(value.name)) return undefined;
  const property = def.node.id.properties.find((entry) => entry.type === 'Property' && entry.value === def.name);
  const name = property?.type === 'Property' ? keyName(property.key, property.computed) : undefined;

  return name === undefined ? undefined : { from: value.from, name };
}

/**
 * An explicit final windowsHide cannot be undone by a later spread or computed key.
 * @param {ESTree.Node | undefined} options
 */
function hidesWindow(options) {
  if (options?.type !== 'ObjectExpression') return false;

  const last = options.properties.findLast((property) => property.type === 'SpreadElement'
    || property.computed || keyName(property.key, false) === 'windowsHide');

  return last?.type === 'Property' && !last.computed && last.value.type === 'Literal' && last.value.value === true;
}

export default defineRule({
  meta: {
    type: 'problem',
    docs: { description: 'Require windowsHide: true on every child_process launch in production source.' },
  },
  create(context) {
    if (!inProductionSource(context) || inTestSupport(context)) return {};

    return {
      CallExpression(node) {
        const launcher = origin(context.sourceCode, node.callee);

        if (!launcher || !MODULES.has(launcher.from) || !LAUNCHERS.has(launcher.name)) return;
        // exec has no argv overload; the other APIs accept options as the second argument when argv is omitted.
        const index = launcher.name === 'exec' || launcher.name === 'execSync' || node.arguments[1]?.type === 'ObjectExpression' ? 1 : 2;

        if (hidesWindow(node.arguments[index])) return;
        context.report({
          node,
          message: 'Pass windowsHide: true in an object literal at this child_process call, so the process opens no console window on Windows. Options built elsewhere still need it written here, after any spread: { ...options, windowsHide: true }.',
        });
      },
    };
  },
});
