import { GIAN_TOOL_METHODS, type GianToolMethod } from '@gian/shared';

export type GianMcpToolName = GianToolMethod | 'gian_call';

/** A Tool input schema in the subset every model API used by Gian Agents
 * accepts: OpenAI function calling (Chat Completions and Responses, and the
 * OpenAI-compatible DeepSeek, Kimi, Grok and ZCode paths), Gemini function
 * declarations (an OpenAPI 3 subset) and Anthropic tool use. The root is a
 * plain object schema: no oneOf/anyOf/allOf/enum/const/not beside it, which
 * OpenAI rejects for every function. Nested schemas use one string `type`
 * (null is an anyOf branch), `enum` instead of `const`, `anyOf` instead of
 * `oneOf`, and every array has `items`, which Gemini requires. Rules that
 * span fields ("supply at least one of ...") live in the description and
 * in the Host validator, never in the schema. portable.ts checks the rules. */
export interface GianMcpInputSchema {
  type: 'object';
  properties: Record<string, Record<string, unknown>>;
  required?: string[];
  additionalProperties: false;
}

export interface GianMcpToolDefinition {
  name: GianMcpToolName;
  description: string;
  inputSchema: GianMcpInputSchema;
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
  };
}

const id = (description: string): Record<string, unknown> => ({
  type: 'string',
  minLength: 1,
  description,
});
const pluginId = (description: string): Record<string, unknown> => ({
  type: 'string',
  minLength: 1,
  maxLength: 128,
  pattern: '^(?:claude|codex|kimi|grok|[a-z0-9]+(?:[.-][a-z0-9]+)+)$',
  description,
});
/** `schema` or JSON null. A type array (`['string', 'null']`) is not part of
 * Gemini's schema subset; an anyOf with a null branch is accepted everywhere. */
const orNull = (schema: Record<string, unknown>, description: string): Record<string, unknown> => ({
  anyOf: [schema, { type: 'null' }],
  description,
});
const nullableString = (description: string): Record<string, unknown> =>
  orNull({ type: 'string' }, description);
const enumValue = (values: string[], description: string): Record<string, unknown> => ({
  type: 'string',
  enum: values,
  description,
});
const enumArray = (values: string[], description: string): Record<string, unknown> => ({
  type: 'array',
  minItems: 1,
  items: { type: 'string', enum: values },
  description,
});
const scalarValues: Record<string, unknown> = {
  type: 'object',
  additionalProperties: {
    anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }, { type: 'null' }],
  },
};
const config: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  properties: {
    model: nullableString('Provider model ID; null restores the Agent default.'),
    thinking_effort: nullableString('Provider thinking/reasoning option; null restores the default.'),
    approval_mode: orNull(
      { type: 'string', enum: ['plan', 'ask', 'auto', 'custom', 'full-access'] },
      'Approval mode; null restores the Agent default.',
    ),
    service_tier: orNull(
      { type: 'string', enum: ['fast'] },
      'Use fast or null. Legacy flex is read-only.',
    ),
    session: scalarValues,
    turn: scalarValues,
  },
};
const idempotency: Record<string, unknown> = {
  type: 'string',
  minLength: 1,
  maxLength: 256,
  description: 'Stable unique key for this intended write. Reuse it only to retry the exact same call.',
};
/** One object for the three trigger kinds. A oneOf of per-kind objects is
 * outside Gemini's schema subset; the Host validator enforces the exact
 * field set of each kind. */
const triggerParam: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['kind'],
  properties: {
    kind: enumValue(['once', 'cron', 'interval'], 'Trigger kind.'),
    at: { type: 'string', description: 'kind once only: RFC 3339 instant with Z or explicit offset.' },
    expression: { type: 'string', description: 'kind cron only: standard 5-field cron (minute hour day-of-month month day-of-week).' },
    every_ms: { type: 'integer', minimum: 300000, maximum: 31536000000, description: 'kind interval only: interval in ms (>= 5 minutes).' },
    anchor_at: { type: 'string', description: 'kind interval only: RFC 3339 instant anchoring the interval grid.' },
  },
  description: 'Trigger: {kind:"once", at} | {kind:"cron", expression} | {kind:"interval", every_ms, anchor_at}, with no other fields. Minimum pace is 5 minutes.',
};

/** session.send item shapes. Each is one object for all kinds (the Host
 * validator enforces the exact fields of each kind). */
const inputItem: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['type'],
  properties: {
    type: enumValue(['text', 'localImage', 'localFile', 'skill'], 'Item kind.'),
    text: { type: 'string', description: 'type text only: the text.' },
    path: { type: 'string', description: 'Absolute path for localImage, localFile and skill.' },
    name: { type: 'string', description: 'Display name; required for skill.' },
    mime: { type: 'string', description: 'MIME type for localImage and localFile.' },
    size: { type: 'integer', minimum: 0, description: 'Size in bytes for localImage and localFile.' },
  },
};
const contextItem: Record<string, unknown> = {
  type: 'object',
  required: ['type', 'id'],
  properties: {
    type: enumValue(['pastedText', 'folder', 'file', 'session', 'browserElement'], 'Context item kind.'),
    id: { type: 'string', description: 'Context item ID.' },
    text: { type: 'string', description: 'pastedText: the pasted text.' },
    lineCount: { type: 'integer', minimum: 0, description: 'pastedText: line count.' },
    byteSize: { type: 'integer', minimum: 0, description: 'pastedText: size in bytes.' },
    origin: enumValue(['selection'], 'pastedText: optional origin.'),
    path: { type: 'string', description: 'folder or file: absolute path.' },
    name: { type: 'string', description: 'folder or file: display name.' },
    sessionId: { type: 'string', description: 'session: referenced Session ID.' },
    title: { type: 'string', description: 'session: Session title.' },
    workspaceName: { type: 'string', description: 'session: optional Workspace name.' },
  },
};
const composerSegment: Record<string, unknown> = {
  type: 'object',
  required: ['type'],
  properties: {
    type: enumValue(['text', 'reference'], 'Segment kind.'),
    text: { type: 'string', description: 'text: the text.' },
    id: { type: 'string', description: 'reference: ID of an item in items or context_items.' },
    referenceType: enumValue(['attachment', 'context'], 'reference: attachment (items) or context (context_items).'),
    label: { type: 'string', description: 'reference: chip label.' },
    kind: enumValue(['file', 'session'], 'reference: optional chip kind.'),
  },
};

const paRoute = {
  difficulty: enumValue(['simple','standard','complex'], 'Required level for this subtask.'),
  agent_id: id('Exact configured Agent ID to lock.'),
  model: id('Exact advertised model to lock.'), effort: id('Exact advertised reasoning effort to lock.'),
  required_capabilities: { type:'array', items:{type:'string'}, description:'Required runtime capabilities.' },
  deadline_at: id('Optional ISO deadline with timezone.'),
  estimated_minutes: {type:'integer', minimum:1, description:'Estimated worker duration in minutes.'},
};

function input(
  properties: Record<string, Record<string, unknown>>,
  required: string[] = [],
): GianMcpInputSchema {
  return {
    type: 'object',
    properties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false,
  };
}

function read(
  name: GianToolMethod,
  description: string,
  inputSchema: GianMcpInputSchema,
  openWorldHint = false,
): GianMcpToolDefinition {
  return {
    name,
    description,
    inputSchema,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint,
    },
  };
}

function write(
  name: GianToolMethod,
  description: string,
  inputSchema: GianMcpInputSchema,
  destructiveHint = false,
  openWorldHint = false,
): GianMcpToolDefinition {
  return {
    name,
    description,
    inputSchema: { ...inputSchema, properties: { ...inputSchema.properties, idempotency_key: idempotency },
      required: [...(inputSchema.required ?? []), 'idempotency_key'] },
    annotations: {
      readOnlyHint: false,
      destructiveHint,
      idempotentHint: true,
      openWorldHint,
    },
  };
}

function computerWrite(
  name: GianToolMethod,
  description: string,
  inputSchema: GianMcpInputSchema,
): GianMcpToolDefinition {
  const tool = write(name, description, inputSchema, false, true);
  tool.inputSchema.properties['idempotency_key'] = { type: 'string', minLength: 1, maxLength: 256 };
  return tool;
}

function action(
  name: GianToolMethod,
  description: string,
  inputSchema: GianMcpInputSchema,
  openWorldHint = false,
): GianMcpToolDefinition {
  return {
    name,
    description,
    inputSchema,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint,
    },
  };
}

const mentionedBots = { type: 'array', maxItems: 100, items: { type: 'string', minLength: 1, maxLength: 128 },
  description: 'Structured member IDs addressed by this message' };
export const stagedChannelToolInputs = {
  'pa.channel.reply': input({
    text: { ...id('Reply to the bound thread'), maxLength: 262144 },
    root_id: {
      ...id('Optional existing top-level thread root ID in this bot\'s active DM (e.g. from pa.channel.read). In a background turn (connector or reminder), binds this turn and replies into that thread instead of creating a new post.'),
      maxLength: 128,
    },
    mentioned_bot_ids: mentionedBots,
    also_send: { type: 'boolean', description: 'Also show in the main timeline. Default false.' },
  }, ['text']),
  'pa.channel.post': input({ channel_id: { ...id('Authorized destination channel'), maxLength: 128 },
    mentioned_bot_ids: mentionedBots, text: { ...id('New top-level post'), maxLength: 262144 } }, ['channel_id', 'text']),
} as const;

const METHOD_TOOL_DEFINITIONS: GianMcpToolDefinition[] = [
  read('catalog.get_create_options', 'List Gian Workspaces and ready Agents, models, modes, and config options.',
    input({ refresh: { type: 'boolean', description: 'Refresh Provider catalogs before returning.' } })),
  read('workspace.list', 'List local workspaces available for PA bot binding.', input({})),
  read('task.list', 'List canonical Gian Tasks.', input({
    statuses: enumArray(['open', 'done', 'archived'], 'Task statuses to include.'),
    include_sessions: { type: 'boolean', description: 'Include Sessions attached to each Task.' },
  })),
  read('task.get', 'Get one canonical Task and its Sessions.', input({ task_id: id('Task ID.') }, ['task_id'])),
  write('task.create', 'Create one Gian Task.', input({
    name: id('Task name.'),
    description: nullableString('Optional Task description.'),
  }, ['name'])),
  write('task.update', 'Update one Gian Task. Besides task_id, supply at least one of name, description, status or pinned.', input({
    task_id: id('Task ID.'),
    name: id('New Task name.'),
    description: nullableString('New description; null clears it.'),
    status: enumValue(['open', 'done', 'archived'], 'New Task lifecycle state.'),
    pinned: { type: 'boolean', description: 'Whether the Task is pinned.' },
  }, ['task_id'])),
  read('session.list', 'List canonical Gian Sessions with optional filters.', input({
    task_id: nullableString('Task ID filter; null selects unassigned Sessions.'),
    workspace_id: nullableString('Workspace ID filter.'),
    agent_id: nullableString('Agent ID filter.'),
    proxy: pluginId('Underlying Proxy pluginId filter.'),
    status: enumArray(['new', 'running', 'pending', 'error', 'done'], 'Session statuses.'),
    archived: enumValue(['active', 'archived', 'all'], 'Archive filter.'),
    limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Maximum rows.' },
  })),
  read('session.get', 'Get one Gian Session with resolved Agent/config state.',
    input({ session_id: id('Session ID.') }, ['session_id'])),
  read('session.read', 'Read recent Session messages or raw projected events.', input({
    session_id: id('Session ID.'),
    before_turn: orNull({ type: 'integer', minimum: 1 }, 'Read Turns before this Turn number; null or omitted reads the latest.'),
    turns: { type: 'integer', minimum: 1, maximum: 10, description: 'Number of Turns.' },
    view: enumValue(['messages', 'events'], 'Projection to return.'),
  }, ['session_id'])),
  write('session.fork', 'Fork an authorized session at its head or at a specified turn.', input({
    session_id: { type: 'string', minLength: 1 },
    name: { type: 'string', maxLength: 120 },
    turn_id: { type: 'string', minLength: 1, description: 'Optional turn at which to fork; omit to fork at head' },
  }, ['session_id'])),
  write('session.create', 'Create a Session from explicit Workspace and saved Agent IDs.', input({
    workspace_id: id('Workspace ID from catalog.get_create_options.'),
    task_id: id('Optional Task ID.'),
    agent_id: id('Saved Agent ID from catalog.get_create_options.'),
    name: id('Optional Session name.'),
    config,
  }, ['workspace_id', 'agent_id'])),
  write('session.update', 'Update Session metadata or config for its next Turn. Besides session_id, supply name, config or both.', input({
    session_id: id('Session ID.'),
    name: id('New Session name.'),
    config,
    expected_session_revision: id('Optional Session revision for compare-and-write.'),
  }, ['session_id'])),
  write('session.assign_task', 'Assign an existing Session to an open Task.', input({
    session_id: id('Session ID.'),
    task_id: id('Task ID.'),
  }, ['session_id', 'task_id'])),
  write('session.set_subtask_state', 'Mark a Task Session completed or reopen it.', input({
    session_id: id('Session ID.'),
    state: enumValue(['completed', 'open'], 'Desired Subtask state.'),
  }, ['session_id', 'state'])),
  write('session.archive', 'Explicitly archive or restore one Session.', input({
    session_id: id('Session ID.'),
    archived: { type: 'boolean', description: 'Desired archive flag.' },
  }, ['session_id', 'archived']), true),
  write('session.send', 'Deliver a user message to a Session. Busy Sessions queue by default.', input({
    session_id: id('Session ID.'),
    text: id('User message.'),
    busy: enumValue(['queue', 'fail', 'steer'], 'Behavior when a Turn is active.'),
    items: {
      type: 'array',
      maxItems: 32,
      items: inputItem,
      description: 'Optional structured input items. Host ownership checks still apply.',
    },
    context_items: {
      type: 'array',
      maxItems: 16,
      items: contextItem,
      description: 'Optional message context items.',
    },
    composer_document: {
      type: 'object',
      properties: {
        version: { type: 'integer', minimum: 1, maximum: 1, description: 'Composer document version; always 1.' },
        segments: { type: 'array', items: composerSegment, description: 'Text and reference segments in order.' },
      },
      required: ['version', 'segments'],
      additionalProperties: false,
      description: 'Optional composer document compiled with the message text.',
    },
  }, ['session_id', 'text'])),
  write('session.cancel_delivery', 'Cancel a queued delivery before its Turn starts.', input({
    delivery_id: id('Delivery ID returned by session.send.'),
  }, ['delivery_id']), true),
  read('session.wait', 'Wait for a Session interaction or terminal Turn/delivery state.', input({
    session_id: id('Session ID.'),
    delivery_id: id('Optional delivery ID to follow.'),
    until: enumArray(['interaction', 'turn_terminal'], 'Events that may end the wait.'),
    timeout_ms: { type: 'integer', minimum: 0, maximum: 45000, description: 'Wait limit in milliseconds.' },
  }, ['session_id'])),
  write('session.stop', 'Stop the active Turn; succeeds as a no-op when already idle.',
    input({
      session_id: id('Session ID.'),
      expected_session_revision: id('Optional Session revision for compare-and-write.'),
    }, ['session_id']), true),
  write('queue.update', 'Edit one queued message text without changing attachments or position.', input({
    session_id: id('Session ID.'),
    queue_id: id('Queue entry ID.'),
    text: id('Replacement text.'),
    expected_queue_revision: id('Optional Queue revision for compare-and-write.'),
  }, ['session_id', 'queue_id', 'text'])),
  write('queue.remove', 'Remove one Queue entry and cancel its Tool delivery if present.', input({
    session_id: id('Session ID.'),
    queue_id: id('Queue entry ID.'),
    expected_queue_revision: id('Optional Queue revision for compare-and-write.'),
  }, ['session_id', 'queue_id'])),
  write('queue.clear', 'Clear the Session Queue and cancel Tool-created queued deliveries.',
    input({
      session_id: id('Session ID.'),
      expected_queue_revision: id('Optional Queue revision for compare-and-write.'),
    }, ['session_id']), true),
  write('queue.send_now', 'Start the Queue head or steer the whole Queue into the active Turn.',
    input({
      session_id: id('Session ID.'),
      expected_queue_revision: id('Optional Queue revision for compare-and-write.'),
    }, ['session_id']), true),
  read('browser.tabs', 'List the tabs in Gian Browser, including page generation, lifecycle, URL, title, and control state.', input({}), true),
  write('browser.open', 'Open a URL in Gian Browser. Omit tab_id to create a visible panel2 tab; provide tab_id to navigate an existing tab.', input({
    url: { type: 'string', minLength: 1, maxLength: 8192, description: 'HTTP(S), gian-browser, or allowed about URL.' },
    tab_id: id('Existing Browser tab ID. Omit to create a tab.'),
    activate: { type: 'boolean', description: 'Present a newly created tab in panel2. Defaults to true.' },
  }, ['url']), false, true),
  read('browser.snapshot', 'Read the page accessibility tree. Interactive nodes receive @e refs that can be used only with this snapshot_id and page generation.', input({
    tab_id: id('Browser tab ID.'),
    max_nodes: { type: 'integer', minimum: 20, maximum: 1000, description: 'Maximum AX nodes to inspect; defaults to 500.' },
    interactive_only: { type: 'boolean', description: 'Return interactive elements only.' },
    max_depth: { type: 'integer', minimum: 1, maximum: 100, description: 'Maximum accessibility tree depth.' },
    subtree: { type: 'string', minLength: 1, description: 'CSS selector selecting the snapshot subtree.' },
    diff: { type: 'boolean', description: 'Return only line changes from the previous snapshot.' },
  }, ['tab_id']), true),
  action('browser.scroll', 'Scroll a Gian Browser page or snapshot element by horizontal and vertical deltas.', input({
    tab_id: { type: 'string', minLength: 1 },
    delta_x: { type: 'integer', minimum: -100000, maximum: 100000 },
    delta_y: { type: 'integer', minimum: -100000, maximum: 100000 },
    ref: { type: 'string', minLength: 1, description: 'Optional element ref to scroll.' },
  }, ['tab_id']), true),
  action('browser.batch', 'Run up to 32 ordered Browser operations in one turn and return a structured result for each operation.', input({
    tab_id: { type: 'string', minLength: 1 },
    operations: {
      type: 'array', minItems: 1, maxItems: 32,
      items: {
        type: 'object',
        properties: {
          method: { type: 'string', enum: ['browser.snapshot', 'browser.click', 'browser.fill', 'browser.press', 'browser.wait', 'browser.evaluate', 'browser.screenshot', 'browser.scroll', 'browser.diagnostics'] },
          params: { type: 'object' },
        },
        required: ['method'],
        additionalProperties: false,
      },
    },
    stop_on_error: { type: 'boolean', description: 'Stop after the first failed operation.' },
  }, ['tab_id', 'operations']), true),
  read('browser.diagnostics', 'Read bounded console, network, or page-error diagnostics from a Gian Browser tab.', input({
    tab_id: { type: 'string', minLength: 1 },
    kind: { type: 'string', enum: ['console', 'network', 'errors'] },
    clear: { type: 'boolean' },
    limit: { type: 'integer', minimum: 1, maximum: 500 },
  }, ['tab_id']), true),
  write('browser.click', 'Click an element from the latest Browser accessibility snapshot using its @e ref.', input({
    tab_id: id('Browser tab ID.'),
    snapshot_id: id('Snapshot ID returned by browser.snapshot.'),
    ref: id('Interactive element ref such as @e3.'),
  }, ['tab_id', 'snapshot_id', 'ref']), false, true),
  write('browser.fill', 'Replace the value of an editable element from a Browser accessibility snapshot and dispatch input/change events.', input({
    tab_id: id('Browser tab ID.'),
    snapshot_id: id('Snapshot ID returned by browser.snapshot.'),
    ref: id('Editable element ref such as @e3.'),
    text: { type: 'string', maxLength: 100000, description: 'Replacement text.' },
  }, ['tab_id', 'snapshot_id', 'ref', 'text']), false, true),
  write('browser.press', 'Press a keyboard key or chord in the page. Supply snapshot_id and ref together to focus a snapshot element first.', input({
    tab_id: id('Browser tab ID.'),
    key: { type: 'string', minLength: 1, maxLength: 100, description: 'Key or chord, for example Enter, Tab, Escape, or Control+A.' },
    snapshot_id: id('Optional snapshot ID used with ref.'),
    ref: id('Optional element ref to focus before pressing.'),
  }, ['tab_id', 'key']), false, true),
  read('browser.wait', 'Wait until the page stops loading or visible body text appears.', input({
    tab_id: id('Browser tab ID.'),
    condition: enumValue(['load', 'text'], 'Condition; defaults to load.'),
    text: id('Required text when condition is text.'),
    timeout_ms: { type: 'integer', minimum: 100, maximum: 30000, description: 'Wait limit; defaults to 10000 ms.' },
  }, ['tab_id']), true),
  action('browser.evaluate', 'Evaluate JavaScript in the page main world as a non-idempotent escape hatch for complex operations. Prefer snapshot/click/fill/press first. Result must be serializable and at most 256 KiB and is never written to the Gian Tool ledger.', input({
    tab_id: id('Browser tab ID.'),
    expression: { type: 'string', minLength: 1, maxLength: 100000, description: 'JavaScript expression, optionally returning a Promise.' },
  }, ['tab_id', 'expression']), true),
  read('browser.screenshot', 'Capture the current Browser viewport as a PNG image.', input({
    tab_id: id('Browser tab ID.'),
    max_width: { type: 'integer', minimum: 320, maximum: 2000, description: 'Maximum image width; defaults to 1600.' },
  }, ['tab_id']), true),
  write('browser.go_back', 'Navigate one step back in a Gian Browser tab.', input({
    tab_id: id('Browser tab ID.'),
  }, ['tab_id']), false, true),
  write('browser.reload', 'Reload a Gian Browser tab and invalidate prior element refs.', input({
    tab_id: id('Browser tab ID.'),
    ignore_cache: { type: 'boolean', description: 'Reload without cached resources.' },
  }, ['tab_id']), false, true),
  write('browser.close', 'Close a Gian Browser tab.', input({
    tab_id: id('Browser tab ID.'),
  }, ['tab_id']), true, true),
  read('computer.status', 'Read Computer Use enablement, emergency-stop state, macOS permissions, and displays.', input({}), true),
  read('computer.screenshot', 'Capture a macOS display or display region to a managed PNG artifact path. Private DM sessions only.', input({
    display_id: { type: 'integer', description: 'Optional display ID from computer.status.' },
    region: {
      type: 'object',
      properties: {
        x: { type: 'number', minimum: 0 }, y: { type: 'number', minimum: 0 },
        width: { type: 'number', minimum: 0, description: 'Must be greater than zero.' },
        height: { type: 'number', minimum: 0, description: 'Must be greater than zero.' },
      },
      required: ['x', 'y', 'width', 'height'],
      additionalProperties: false,
    },
  }), true),
  computerWrite('computer.mouse', 'Move, click, drag, or scroll the macOS pointer at validated display coordinates. Private DM sessions only.', input({
    action: { type: 'string', enum: ['move', 'click', 'double_click', 'right_click', 'drag', 'scroll'] },
    x: { type: 'number' }, y: { type: 'number' }, to_x: { type: 'number' }, to_y: { type: 'number' },
    delta_x: { type: 'number' }, delta_y: { type: 'number' }, display_id: { type: 'integer' },
  }, ['action', 'x', 'y'])),
  computerWrite('computer.keyboard', 'Type Unicode text or press a key combination through native macOS events. Private DM sessions only.', input({
    action: { type: 'string', enum: ['type', 'key_combo'] },
    text: { type: 'string', maxLength: 100000 },
    keys: { type: 'array', minItems: 1, maxItems: 8, items: { type: 'string', minLength: 1 } },
  }, ['action'])),
  computerWrite('computer.windows', 'List visible macOS windows or focus a matching application window. Private DM sessions only.', input({
    action: { type: 'string', enum: ['list', 'focus'] },
    app_name: { type: 'string', minLength: 1, maxLength: 512 },
    window_title: { type: 'string', minLength: 1, maxLength: 512 },
  }, ['action'])),
  read('computer.wait', 'Wait between Computer Use actions, up to 10 seconds.', input({
    ms: { type: 'integer', minimum: 0, maximum: 10000 },
  }, ['ms']), true),
  read('interaction.list', 'List pending approvals, questions, and native choices.',
    input({ session_id: id('Optional Session ID filter.') })),
  write('interaction.respond', 'Resolve one pending interaction using only its advertised choices. Besides session_id and interaction_id, supply decision, answers or native_option_id.', input({
    session_id: id('Session ID.'),
    interaction_id: id('Interaction ID.'),
    decision: enumValue([
      'allow_once',
      'allow_session',
      'decline',
      'accept_with_auto',
      'accept_with_ask',
      'keep_planning',
    ], 'Advertised standard decision.'),
    answers: {
      type: 'object',
      additionalProperties: {
        anyOf: [
          { type: 'string' },
          { type: 'boolean' },
          { type: 'array', items: { type: 'string' } },
        ],
      },
      description: 'Answers keyed by advertised question ID.',
    },
    native_option_id: id('Advertised native Provider option ID.'),
    expected_interaction_revision: id('Optional Interaction revision for compare-and-write.'),
  }, ['session_id', 'interaction_id'])),
  read('pa.routes', 'Bot conversation only: rank ready Worker Agent/model/effort combinations using capabilities, quota and deadline.', input(paRoute, ['difficulty'])),
  read('pa.status', 'Read this bot: its work items, exact Worker Sessions with their last time-stamped progress, open questions to the owner, follow-ups and recent connector facts. Omit mode for full details or request a compact summary.', input({mode:enumValue(['summary','full','detail'], 'Status detail level'), detail_id:id('Required for detail: authorized Worker evidence locator'), cursor:id('Optional evidence page cursor in detail mode')})),
  write('pa.delegate', 'Bot conversation only: create a supervised real Worker Session in this workspace, send the spec and return immediately. Its result arrives in this conversation; do not wait or poll. In a background DM turn (connector or reminder), pass an existing DM root_id (from pa.channel.read) to bind this turn and Worker to that thread instead of creating a placeholder post.', input({...paRoute, title:id('Worker title'),spec:id('Deliverable, constraints, allowed edits and acceptance evidence'),reason:id('Why this route fits the work'),job_id:id('Optional work item of this bot the Worker belongs to'),root_id:{...id('Optional existing top-level thread root ID in this bot\'s active DM to bind a background turn and Worker to'),maxLength:128},step:{anyOf:[{type:'integer',minimum:0},{type:'string'}],description:'Optional plan step the Worker works on: its 0-based index or its title'}},['difficulty','title','spec','reason'])),
  write('pa.progress', 'Active PA Worker only: report concrete interim evidence to the owning bot without starting a new bot turn.', input({note:id('Brief timestamped progress; distinguish verified facts from plans')},['note'])),
  read('pa.connectors.list', 'List ingress connectors bound to this bot.', input({})),
  write('pa.connectors.create', 'Create a local ingress for your own integration. Pipe JSON events to the returned send command. Keep external authentication in your adapter.', input({
    name: id('Stable connector name'), description: id('Purpose of the integration'), wake: { type: 'boolean', description: 'Wake this bot on new facts. Default false.' },
  }, ['name'])),
  write('pa.connectors.rotate', 'Rotate this bot’s connector credential atomically. The old token stops working. Existing managed send commands continue working.', input({binding_id: id('Connector ID')}, ['binding_id'])),
  write('pa.connectors.revoke', 'Revoke a connector belonging to this bot.', input({binding_id: id('Connector ID')}, ['binding_id'])),
  write('pa.deadline', 'Bot conversation only: register a durable one-time follow-up. It becomes a one-time Automation in this conversation; tie it to an assignment so the Worker result cancels it.', input({due_at:id('ISO instant with timezone'),note:id('What to check when due'),assignment_id:id('Optional active assignment of this bot'),job_id:id('Optional work item of this bot')},['due_at','note'])),
  write('pa.finish', 'Bot conversation only: close a work item only when its acceptance conditions are met, citing evidence. Worker completion alone does not close it.', input({summary:id('Outcome and acceptance evidence'),job_id:id('Work item to close; optional when exactly one is open'),outcome:{type:'string',enum:['succeeded','failed'],description:'Whether the goal was met (default succeeded)'}},['summary'])),
  write('pa.work', 'Bot conversation only: open a work item (title and goal) to group Workers and follow-ups. It is a record in this conversation, not a new chat.', input({title:id('Short title'),goal:id('Goal and acceptance conditions')},['title'])),
  write('pa.ask', 'Bot conversation only: ask the owner with a Needs-you card. The answer arrives in this conversation as an owner message. For a Worker request you want the owner to decide, pass its session_id and interaction_id, then resolve it with interaction.respond.', input({question:id('The question, with what you need decided'),options:{type:'array',items:{type:'string'},description:'Optional suggested answers'},job_id:id('Optional work item'),session_id:id('Optional Worker Session the question is about'),interaction_id:id('Optional pending Worker interaction the question is about')},['question'])),
  read('pa.channel.read','Read your bot channel or a thread rooted at a channel entry. Browsing does not acknowledge owner reads.',
    input({channel_id:id('Authorized channel ID; requires epoch'),epoch:id('Current epoch; requires channel_id'),root_id:id('Thread root'),cursor:id('Continuation cursor'),around:id('Center on this entry'),limit:{type:'integer',minimum:1,maximum:100}},[])),
  write('pa.channel.react','Set or remove your bot’s reaction on one canonical message.',
    input({entry_id:id('Entry to react to'),emoji:id('Supported channel emoji'),present:{type:'boolean'}},['entry_id','emoji','present'])),
  write('pa.channel.reply', 'Reply to the current dispatch thread. In a background DM turn (connector or reminder), pass an existing DM root_id (from pa.channel.read) to bind this turn and reply into that thread instead of starting a new post. Also show in its timeline only when requested.', stagedChannelToolInputs['pa.channel.reply']),
  write('pa.channel.post', 'Start a new top-level post in an authorized channel.', stagedChannelToolInputs['pa.channel.post']),
  read('pa.search', 'Bot conversation only: search your own history, your conversation, your Workers\' transcripts and your earlier job chats, for a word or phrase. Set scope to memory to search private MEMORY.md, journals and notes by relative path and line range.', input({scope:enumValue(['memory'], 'Search private bot memory files'),query:id('Word or phrase (2-200 characters)'),limit:{type:'integer',minimum:1,maximum:50,description:'Results (default 10).'}},['query'])),
  write('pa.bot.update', 'Update bot settings in a verified private DM. Use workspace_id empty string for bot home. Set either structured look or a local avatar image path.', input({
    bot_id: { type: 'string', minLength: 1 },
    name: { type: 'string', minLength: 1, maxLength: 120 },
    instructions: { type: 'string', maxLength: 262144 },
    workspace_id: { type: 'string', maxLength: 256 },
    dm_visibility: { type: 'string', enum: ['private', 'public'] },
    allow_external_channels: { type: 'boolean' },
    paused: { type: 'boolean' },
    look: {
      type: 'object',
      properties: {
        kind: { type: 'string', maxLength: 32 }, letter: { type: 'string', maxLength: 16 },
        color: { type: 'string', maxLength: 64 }, image: { type: 'string', maxLength: 7340032 },
        dataUrl: { type: 'string', maxLength: 7340032 },
      },
      additionalProperties: false,
    },
    avatar_path: { type: 'string', minLength: 1, maxLength: 4096 },
  })),
  read('pa.bots.list', 'List visible local bots and known company bots for coordination and mentions.', input({})),
  write('pa.job.cancel', 'Cancel an open or waiting job owned by the calling bot and stop its active workers.', input({
    job_id: { type: 'string', minLength: 1 },
  }, ['job_id']), true),
  read('pa.memory.list', 'List Markdown files in the calling bot\'s jailed memory. Private DM dispatch only.', input({})),
  write('pa.memory.write', 'Overwrite or append a Markdown file in the calling bot\'s jailed memory. Private DM dispatch only.', input({
    path: { type: 'string', minLength: 1, maxLength: 1024 },
    content: { type: 'string', maxLength: 102400 },
    mode: { type: 'string', enum: ['overwrite', 'append'] },
  }, ['path', 'content'])),
  read('pa.memory.read', 'Read private bot memory from a pa.search memory locator. Use start_line as line, then follow next. DM dispatch only.', input({
    path: { ...id('Relative MEMORY.md, journal or notes Markdown path'), maxLength: 1024 },
    line: { type: 'integer', minimum: 1, description: 'One-based start line' },
    column: { type: 'integer', minimum: 0, description: 'UTF-16 column (default zero)' },
    max_chars: { type: 'integer', minimum: 1, maximum: 8192, description: 'Maximum returned characters (default 2048)' },
  }, ['path', 'line'])),
  read('schedule.preview', 'Preview future occurrences of a schedule trigger. Read-only.',
    input({
      trigger: triggerParam,
      timezone: id('IANA timezone name.'),
      after: id('RFC 3339 instant to preview after; defaults to now.'),
      limit: { type: 'integer', minimum: 3, maximum: 10, description: 'Occurrence count (3-10).' },
    }, ['trigger', 'timezone'])),
  write('schedule.create', 'Propose a schedule bound to this conversation. When the requested action and timing are known, call this tool to show the user a confirmation card. Results default to this conversation; destination and formatting are not required clarifications. Blocks until the user approves or rejects it in Gian; creation is host-enforced confirmation, never silent.', input({
    name: id('Schedule name.'),
    prompt: id('Durable prompt sent to the bound conversation on every occurrence.'),
    trigger: triggerParam,
    timezone: id('IANA timezone name.'),
    misfire_policy: enumValue(['skip', 'run_once'], 'Behavior for occurrences missed while the Host was down.'),
    confirmation_timeout_ms: {
      type: 'integer',
      minimum: 5000,
      maximum: 1800000,
      description: 'How long to wait for the user decision (5 minute default).',
    },
  }, ['name', 'prompt', 'trigger', 'timezone'])),
  read('schedule.list', 'List schedules bound to this conversation.', input({
    status: enumArray(['active', 'paused', 'completed', 'archived'], 'Schedule statuses to include.'),
    limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Maximum rows.' },
    cursor: id('Opaque pagination cursor from a previous page.'),
  })),
  read('schedule.get', 'Get one schedule of this conversation with optional recent runs.', input({
    schedule_id: id('Schedule ID.'),
    include_runs: { type: 'boolean', description: 'Include the latest runs.' },
  }, ['schedule_id'])),
  write('schedule.update', 'Update a schedule of this conversation. Revision CAS required. Besides schedule_id and expected_revision, supply at least one of name, prompt, trigger, timezone or misfire_policy.', input({
    schedule_id: id('Schedule ID.'),
    expected_revision: { type: 'integer', minimum: 1, description: 'Current schedule revision.' },
    name: id('New name.'),
    prompt: id('New durable prompt.'),
    trigger: triggerParam,
    timezone: id('New IANA timezone.'),
    misfire_policy: enumValue(['skip', 'run_once'], 'New misfire policy.'),
  }, ['schedule_id', 'expected_revision'])),
  write('schedule.pause', 'Pause a schedule of this conversation.', input({
    schedule_id: id('Schedule ID.'),
    expected_revision: { type: 'integer', minimum: 1, description: 'Optional revision CAS.' },
  }, ['schedule_id'])),
  write('schedule.resume', 'Resume a paused schedule of this conversation.', input({
    schedule_id: id('Schedule ID.'),
    expected_revision: { type: 'integer', minimum: 1, description: 'Optional revision CAS.' },
  }, ['schedule_id'])),
  write('schedule.run_now', 'Trigger one immediate run of a schedule of this conversation.', input({
    schedule_id: id('Schedule ID.'),
  }, ['schedule_id'])),
  write('schedule.archive', 'Irreversibly archive a schedule of this conversation.', input({
    schedule_id: id('Schedule ID.'),
    expected_revision: { type: 'integer', minimum: 1, description: 'Optional revision CAS.' },
  }, ['schedule_id']), true),
  write('im.messages.send', 'Send a top-level message or thread reply as this PA bot. DM and background turns default to the owner DM.', input({
    conversation_id: { type: 'string', maxLength: 128 },
    text: { type: 'string', minLength: 1, maxLength: 65536 },
    root_id: { type: 'string', minLength: 1, maxLength: 128 },
    also_send: { type: 'boolean' },
    mentioned_bot_ids: { type: 'array', items: { type: 'string' }, maxItems: 100 },
    attachment_paths: { type: 'array', items: { type: 'string', minLength: 1 }, maxItems: 20 },
  }, ['text'])),
  read('im.messages.read', 'Read messages from a conversation or thread available to this PA bot.', input({
    conversation_id: { type: 'string', maxLength: 128 }, root_id: { type: 'string', maxLength: 128 },
    cursor: { type: 'string', maxLength: 128 }, limit: { type: 'integer', minimum: 1, maximum: 100 },
  })),
  read('im.messages.search', 'Search message text in conversations available to this PA bot.', input({
    conversation_id: { type: 'string', maxLength: 128 },
    query: { type: 'string', minLength: 1, maxLength: 1000 },
    limit: { type: 'integer', minimum: 1, maximum: 100 },
  }, ['query'])),
  write('im.messages.manage', 'Edit, delete, react to, pin, save, complete, or forward a message with bot ownership and membership checks.', input({
    conversation_id: { type: 'string', maxLength: 128 },
    message_id: { type: 'string', minLength: 1, maxLength: 128 },
    action: { type: 'string', enum: ['edit', 'delete', 'react', 'pin', 'unpin', 'later', 'done', 'forward'] },
    text: { type: 'string', maxLength: 65536 }, emoji: { type: 'string', maxLength: 32 },
    present: { type: 'boolean' }, target_conversation_id: { type: 'string', maxLength: 128 },
  }, ['message_id', 'action'])),
  read('im.conversations.list', 'List conversations available to this PA bot, optionally including discoverable channels.', input({
    query: { type: 'string', maxLength: 1000 }, kind: { type: 'string', enum: ['all', 'dm', 'channel'] },
    include_discoverable: { type: 'boolean' },
  })),
  write('im.conversations.manage', 'Create, update, join, leave, or manage members of IM conversations as this PA bot.', input({
    action: { type: 'string', enum: ['create_channel', 'update_channel', 'join', 'leave', 'add_members', 'remove_member', 'open_dm'] },
    conversation_id: { type: 'string', maxLength: 128 }, name: { type: 'string', maxLength: 128 },
    topic: { type: 'string', maxLength: 1000 }, discoverable: { type: 'boolean' },
    member_ids: { type: 'array', items: { type: 'string' }, maxItems: 100 },
    target_bot_id: { type: 'string', maxLength: 128 }, target_member_id: { type: 'string', maxLength: 128 },
  }, ['action'])),
];

const SIGNATURE_DEPTH = 2;

function signatureType(schema: Record<string, unknown>, depth: number): string {
  if (Array.isArray(schema['anyOf'])) {
    return (schema['anyOf'] as Array<Record<string, unknown>>)
      .map(branch => signatureType(branch, depth)).join('|');
  }
  if (Array.isArray(schema['enum'])) return (schema['enum'] as unknown[]).join('|');
  if (schema['type'] === 'array') {
    const items = schema['items'] as Record<string, unknown> | undefined;
    // Item objects stay `object[]`: their fields are in the method's own tool.
    const item = items ? signatureType(items, SIGNATURE_DEPTH) : 'any';
    return item.includes('|') ? `array of ${item}` : `${item}[]`;
  }
  if (schema['type'] === 'object') {
    const properties = schema['properties'] as Record<string, Record<string, unknown>> | undefined;
    if (!properties || Object.keys(properties).length === 0 || depth >= SIGNATURE_DEPTH) return 'object';
    return `{${signatureFields(properties, schema['required'], depth + 1)}}`;
  }
  return typeof schema['type'] === 'string' ? schema['type'] : 'any';
}

function signatureFields(
  properties: Record<string, Record<string, unknown>>,
  required: unknown,
  depth: number,
): string {
  const requiredSet = new Set(Array.isArray(required) ? required as string[] : []);
  return Object.entries(properties)
    .filter(([name]) => name !== 'idempotency_key')
    .map(([name, schema]) => {
      const type = signatureType(schema, depth);
      const mark = requiredSet.has(name) ? '*' : '';
      if (type === 'string') return `${name}${mark}`;
      return `${name}${mark}${Array.isArray(schema['enum']) ? '=' : ':'}${type}`;
    })
    .join(', ');
}

/** Compact parameter list of one method, as the dispatcher and its errors
 * show it: `*` marks required, fields are strings unless typed, `=` lists the
 * allowed values. */
export function gianMcpParamsSignature(tool: GianMcpToolDefinition): string {
  const write = 'idempotency_key' in tool.inputSchema.properties;
  return `${tool.name}${write ? ' (write)' : ''} {${signatureFields(tool.inputSchema.properties, tool.inputSchema.required, 1)}}`;
}

/** The compatibility dispatcher for one catalog. Some clients hide or defer
 * the method-specific tools (agy drops every tool name with a dot), so its
 * own schema carries each granted method's exact parameters. */
function dispatcherDefinition(
  methods: readonly GianToolMethod[],
  tools: readonly GianMcpToolDefinition[],
): GianMcpToolDefinition {
  const signatures = tools.map(gianMcpParamsSignature).join('; ');
  return {
    name: 'gian_call',
    description: 'Call any canonical Gian Tool method with the same params as its method-specific tool. Use this compatibility dispatcher when a method-specific MCP tool is deferred or not visible; it adds no domain behavior. params lists each method\'s exact fields.',
    inputSchema: input({
      method: {
        type: 'string',
        enum: [...methods],
        description: 'Canonical Gian Tool method name.',
      },
      params: {
        type: 'object',
        additionalProperties: true,
        description: 'Exact params object of the selected method, with no other fields. For kind=native_choice, pass one advertised native_options[].optionId as native_option_id and omit decision. Fields per method (* required; strings unless typed; = lists the allowed values; (write) methods also need idempotency_key): '
          + signatures,
      },
      idempotency_key: {
        ...idempotency,
        description: 'Required for the (write) methods; omit for reads. Reuse only to retry the exact same call.',
      },
    }, ['method', 'params']),
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  };
}

export const GIAN_MCP_TOOL_DEFINITIONS: GianMcpToolDefinition[] = [
  ...METHOD_TOOL_DEFINITIONS,
  dispatcherDefinition(GIAN_TOOL_METHODS, METHOD_TOOL_DEFINITIONS),
];

/** Return a credential-scoped Tool catalog. The compatibility dispatcher is
 * retained for clients with delayed Tool discovery, but its method enum and
 * parameter list are narrowed to the same grants instead of leaking or
 * accepting hidden tools. */
export function gianMcpToolDefinitions(
  methods: readonly GianToolMethod[],
): GianMcpToolDefinition[] {
  const allowed = new Set(methods);
  const canonical = METHOD_TOOL_DEFINITIONS.filter(tool => allowed.has(tool.name as GianToolMethod));
  return [...canonical, dispatcherDefinition(methods, canonical)];
}
