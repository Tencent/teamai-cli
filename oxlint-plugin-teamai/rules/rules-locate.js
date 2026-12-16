import { defineRule } from '@oxlint/plugins';

import { namesExport } from '../imports.js';
import { isOneOf, scopedFiles, stringLiteralValue } from '../utils.js';

const SCOPE = scopedFiles(['src/resources/rules.ts']);
const LOCATE_MODULES = new Set(['../locate', '../locate.js']);

export default defineRule({
  meta: { type: 'problem', docs: { description: 'Keep rules activation independent of MCP paths.' } },
  create(context) {
    if (!isOneOf(context, SCOPE)) return {};
    const { sourceCode } = context;

    return {
      CallExpression(node) {
        const resource = node.arguments[1];

        const resourceName = stringLiteralValue(resource)
          ?? (resource?.type === 'TemplateLiteral' && resource.expressions.length === 0 ? resource.quasis[0]?.value.cooked : undefined);

        const located = namesExport(sourceCode, node.callee, { modules: LOCATE_MODULES, name: 'locate' });

        if ((located === true || (located === undefined && node.callee.type === 'Identifier' && node.callee.name === 'locate')) && resourceName === 'mcp') {
          context.report({ node, message: 'Rules activation must locate rules, not MCP paths. Use locate(tool, \'rules\', install, host).' });
        }
      },
    };
  },
});
