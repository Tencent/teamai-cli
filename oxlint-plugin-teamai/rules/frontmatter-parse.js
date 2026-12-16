/** @import { ESTree } from '@oxlint/plugins' */
import { defineRule } from '@oxlint/plugins';

import { namesExport } from '../imports.js';
import { inProductionSource, isOneOf, scopedFiles, stringLiteralValue, variableOf } from '../utils.js';

/** The one module that calls gray-matter, with its JavaScript engine disabled and its cache bypassed. */
const OWNER = scopedFiles(['src/utils/frontmatter.ts']);

const MESSAGE = 'Parse and stringify frontmatter through src/utils/frontmatter.ts (parseMatter, parseFrontmatter, splitFrontmatter, stringifyFrontmatter), not gray-matter directly: gray-matter enables a JavaScript eval() engine by default and caches mutable parse results globally.';

/** The modules `createRequire` comes from. */
const MODULE = new Set(['module', 'node:module']);

/**
 * Whether `node` is `createRequire`, as node:module's export or a name it was imported as.
 * @param {import('@oxlint/plugins').Context['sourceCode']} sourceCode
 * @param {ESTree.Node} node
 */
function isCreateRequire(sourceCode, node) {
  // A name no import binds is judged by its spelling.
  return namesExport(sourceCode, node, { modules: MODULE, name: 'createRequire' }) ?? (node.type === 'Identifier' && node.name === 'createRequire');
}

/**
 * Whether calling `callee` loads a module: `require`, a `createRequire(…)` call, or a name bound to either.
 * @param {import('@oxlint/plugins').Context['sourceCode']} sourceCode
 * @param {ESTree.Node} callee
 */
function isRequire(sourceCode, callee) {
  if (callee.type === 'CallExpression') return isCreateRequire(sourceCode, callee.callee);

  if (callee.type !== 'Identifier') return false;
  const def = variableOf(sourceCode, callee, callee.name)?.defs[0];

  if (def === undefined) return callee.name === 'require';

  if (def.type !== 'Variable' || def.node.type !== 'VariableDeclarator' || !def.node.init) return false;
  const { init } = def.node;

  return (init.type === 'Identifier' && init.name === 'require') || (init.type === 'CallExpression' && isCreateRequire(sourceCode, init.callee));
}

/** @param {ESTree.ImportDeclaration} node */
function importsAtRuntime(node) {
  if (node.importKind === 'type') return false;

  return node.specifiers.length === 0 || node.specifiers.some((specifier) => specifier.type !== 'ImportSpecifier' || specifier.importKind !== 'type');
}

/** @param {ESTree.ExportNamedDeclaration} node */
function exportsAtRuntime(node) {
  if (node.exportKind === 'type') return false;

  return node.specifiers.length === 0 || node.specifiers.some((specifier) => specifier.exportKind !== 'type');
}

export default defineRule({
  meta: {
    type: 'problem',
    docs: { description: 'Parse and stringify frontmatter through src/utils/frontmatter.ts so gray-matter JavaScript eval is disabled.' },
  },
  create(context) {
    if (!inProductionSource(context) || isOneOf(context, OWNER)) return {};

    return {
      ImportDeclaration(node) {
        if (node.source.value === 'gray-matter' && importsAtRuntime(node)) context.report({ node, message: MESSAGE });
      },
      ExportNamedDeclaration(node) {
        if (node.source?.value === 'gray-matter' && exportsAtRuntime(node)) context.report({ node, message: MESSAGE });
      },
      ExportAllDeclaration(node) {
        if (node.source.value === 'gray-matter' && node.exportKind !== 'type') context.report({ node, message: MESSAGE });
      },
      ImportExpression(node) {
        if (stringLiteralValue(node.source) === 'gray-matter') context.report({ node, message: MESSAGE });
      },
      CallExpression(node) {
        if (stringLiteralValue(node.arguments[0]) === 'gray-matter' && isRequire(context.sourceCode, node.callee)) context.report({ node, message: MESSAGE });
      },
    };
  },
});
