import { defineRule } from '@oxlint/plugins';

import { inProductionSource, isOneOf, variableOf } from '../utils.js';

const PATH_MODULES = new Set(['path', 'node:path']);

/**
 * The property name of a member expression written with an identifier or a string.
 * @param {import('@oxlint/plugins').ESTree.MemberExpression} node
 * @returns {string | undefined}
 */
function memberName(node) {
  if (!node.computed && node.property.type === 'Identifier') return node.property.name;

  return node.property.type === 'Literal' && node.property.value === 'string' ? node.property.value : undefined;
}

/** @param {import('@oxlint/plugins').ESTree.ImportSpecifier} specifier */
function importedName(specifier) {
  return specifier.imported.type === 'Identifier' ? specifier.imported.name : specifier.imported.value;
}

export default defineRule({
  meta: {
    type: 'problem',
    docs: { description: 'Use one shared accessor for learnings root paths.' },
  },
  create(context) {
    if (!inProductionSource(context) || isOneOf(context, ['src/utils/learnings-roots.ts'])) return {};

    const { sourceCode } = context;
    const message = 'Use learningsRoots(localConfig) instead of rebuilding a learnings root.';

    /**
     * The import binding `node` names, when it is a value import from node:path.
     * @param {import('@oxlint/plugins').ESTree.Node} node
     * @param {string} name
     */
    const pathImport = (node, name) => {
      const definition = variableOf(sourceCode, node, name)?.defs[0];

      if (definition?.type !== 'ImportBinding' || definition.parent?.type !== 'ImportDeclaration') return undefined;

      if (!PATH_MODULES.has(definition.parent.source.value) || definition.parent.importKind === 'type') return undefined;

      if (definition.node.type === 'ImportSpecifier' && definition.node.importKind === 'type') return undefined;

      return definition.node;
    };

    /** @param {import('@oxlint/plugins').ESTree.Node} node */
    const isPathModule = (node) => {
      if (node.type !== 'Identifier') return false;
      const specifier = pathImport(node, node.name);

      return (specifier?.type === 'ImportDefaultSpecifier' || specifier?.type === 'ImportNamespaceSpecifier')
        || (specifier === undefined && node.name === 'path');
    };

    return {
      CallExpression(node) {
        const { callee } = node;
        const calleeSpecifier = callee.type === 'Identifier' ? pathImport(callee, callee.name) : undefined;

        const operation = callee.type === 'Identifier'
          ? (calleeSpecifier?.type === 'ImportSpecifier' ? importedName(calleeSpecifier) : undefined)
          : callee.type === 'MemberExpression' && isPathModule(callee.object) ? memberName(callee) : undefined;

        if ((operation !== 'join' && operation !== 'resolve')
          || !node.arguments.some((argument) => argument.type === 'Literal' && argument.value === 'learnings')) return;

        context.report({ node, message });
      },
      // A `/learnings` suffix however it is attached: joined, concatenated or templated.
      Literal(node) {
        if (node.value === '/learnings') context.report({ node, message });
      },
      TemplateLiteral(node) {
        if (node.quasis.at(-1)?.value.raw === '/learnings') context.report({ node, message });
      },
    };
  },
});
