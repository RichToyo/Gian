/** Checks a Tool input schema against the subset that every model API used
 * by Gian Agents accepts. Each rule comes from a real rejection or from the
 * API's documented schema subset:
 *
 * - OpenAI function calling (and the OpenAI-compatible DeepSeek, Kimi, Grok
 *   and ZCode paths) rejects a function whose root is not `type: object` or
 *   carries oneOf/anyOf/allOf/enum/const/not.
 * - Gemini function declarations (an OpenAPI 3 subset) need `items` on every
 *   array, a single `type` per schema (no type arrays; null is an anyOf
 *   branch), string-only `enum`, and have no oneOf, allOf, not, const, $ref,
 *   $defs or exclusive bounds.
 * - Anthropic accepts any of the above.
 *
 * The keyword allow-list below is the intersection; extend it only after
 * checking the keyword against every one of those APIs. */

const ROOT_FORBIDDEN = ['oneOf', 'anyOf', 'allOf', 'enum', 'const', 'not'] as const;
const KEYWORDS = new Set([
  'type',
  'description',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'anyOf',
  'minimum',
  'maximum',
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'pattern',
]);
const TYPES = new Set(['object', 'array', 'string', 'integer', 'number', 'boolean', 'null']);
/** Gemini's function name rule; OpenAI and Anthropic clients map dots. */
const TOOL_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function checkNode(node: unknown, path: string, problems: string[], inAnyOf: boolean): void {
  if (!isRecord(node)) {
    problems.push(`${path}: schema must be an object`);
    return;
  }
  for (const key of Object.keys(node)) {
    if (!KEYWORDS.has(key)) problems.push(`${path}: keyword ${key} is not portable`);
  }
  const type = node['type'];
  const anyOf = node['anyOf'];
  if (type === undefined && anyOf === undefined) problems.push(`${path}: needs a type or anyOf`);
  if (type !== undefined && anyOf !== undefined) problems.push(`${path}: has both type and anyOf`);
  if (type !== undefined && (typeof type !== 'string' || !TYPES.has(type))) {
    problems.push(`${path}: type must be one string of ${[...TYPES].join(', ')}`);
  }
  if (type === 'null' && !inAnyOf) problems.push(`${path}: type null is allowed only as an anyOf branch`);
  if (anyOf !== undefined) {
    if (!Array.isArray(anyOf) || anyOf.length < 2) {
      problems.push(`${path}.anyOf: must list at least two schemas`);
    } else {
      anyOf.forEach((branch, index) => {
        checkNode(branch, `${path}.anyOf[${index}]`, problems, true);
        if (isRecord(branch) && branch['anyOf'] !== undefined) {
          problems.push(`${path}.anyOf[${index}]: nested anyOf is not portable`);
        }
      });
    }
  }
  if (node['enum'] !== undefined) {
    const values = node['enum'];
    if (type !== 'string') problems.push(`${path}: enum needs type string`);
    if (!Array.isArray(values) || values.length === 0 || values.some(value => typeof value !== 'string')) {
      problems.push(`${path}.enum: must be a non-empty list of strings`);
    }
  }
  if (type === 'array') {
    if (node['items'] === undefined) problems.push(`${path}: array needs items`);
    else checkNode(node['items'], `${path}.items`, problems, false);
  } else if (node['items'] !== undefined || node['minItems'] !== undefined || node['maxItems'] !== undefined) {
    problems.push(`${path}: items, minItems and maxItems need type array`);
  }
  const properties = node['properties'];
  if (type !== 'object' && (properties !== undefined || node['required'] !== undefined
    || node['additionalProperties'] !== undefined)) {
    problems.push(`${path}: properties, required and additionalProperties need type object`);
  }
  if (properties !== undefined) {
    if (!isRecord(properties)) {
      problems.push(`${path}.properties: must be an object`);
    } else {
      for (const [name, child] of Object.entries(properties)) {
        checkNode(child, `${path}.properties.${name}`, problems, false);
      }
    }
  }
  const required = node['required'];
  if (required !== undefined) {
    const known = isRecord(properties) ? properties : {};
    if (!Array.isArray(required) || required.some(name => typeof name !== 'string' || !Object.hasOwn(known, name))) {
      problems.push(`${path}.required: must name declared properties`);
    }
  }
  const additional = node['additionalProperties'];
  if (additional !== undefined && typeof additional !== 'boolean') {
    checkNode(additional, `${path}.additionalProperties`, problems, false);
  }
}

/** Return every portability problem of one Tool definition (empty when the
 * Tool is accepted by all supported model APIs). */
export function gianMcpPortabilityProblems(tool: {
  name: string;
  description?: string;
  inputSchema: unknown;
}): string[] {
  const problems: string[] = [];
  const path = tool.name;
  if (!TOOL_NAME.test(tool.name)) problems.push(`${path}: tool name is not portable`);
  const schema = tool.inputSchema;
  if (!isRecord(schema)) return [...problems, `${path}: inputSchema must be an object`];
  if (schema['type'] !== 'object') problems.push(`${path}: root type must be object`);
  if (!isRecord(schema['properties'])) problems.push(`${path}: root needs properties`);
  const rest = { ...schema };
  for (const key of ROOT_FORBIDDEN) {
    if (schema[key] !== undefined) problems.push(`${path}: root must not have ${key}`);
    delete rest[key];
  }
  checkNode(rest, path, problems, false);
  return problems;
}
