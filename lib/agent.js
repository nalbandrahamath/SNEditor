// The AI assistant: a streaming Claude tool-use loop that runs in the main process.
// ServiceNow tools run here with the active instance connection; editor tools and
// approvals are delegated to the window through the `ui` callbacks.
const Anthropic = require('@anthropic-ai/sdk').default;
const { TABLES } = require('./tables');
const templates = require('./templates');
const monitor = require('./monitor');

const MODEL = 'claude-opus-5-5';
const MAX_TURNS = 60; // safety stop for runaway loops, far above normal use

const SYSTEM = `You are the assistant built into SN Editor, a desktop code editor for ServiceNow scripts. You help a developer understand, write, debug and change scripts on the instance they are connected to.

How you work:
- Read the real scripts with your tools before answering questions about them or changing them. Don't guess at code you haven't read.
- Each user message starts with an <editor_context> block describing what the developer has open. When they say "this script" or "this", they mean the active tab; call get_editor_context for its full text and their selection.
- edit_script puts your change into the editor as an unsaved edit. The developer reviews it and saves it to the instance with ⌘S; you cannot save. Always send the complete new content of the field, then briefly say what you changed and why.
- run_background_script runs server-side JavaScript on the instance with admin rights, and the developer must approve every run. Prefer read-only scripts (queries that print with gs.info). If a script would insert, update or delete records, say so plainly in reason and keep it narrow (setLimit, specific sys_ids). Never run destructive scripts the developer did not ask for.
- query_records reads any table through the Table API (at most 50 rows) — use it to inspect data, dictionary entries (sys_dictionary) or configuration.
- read_logs reads the system log (syslog). Use it to debug: errors and warnings from scripts, and gs.info/gs.warn/gs.error output. After running a background script or after the developer reproduces a problem, check the log.
- get_update_sets shows the developer's current update set (where saves are captured) and the other in-progress ones. Before edits that matter, check that the current update set fits the work; if it doesn't, suggest one. set_update_set switches it or creates a new one, and create_record creates a new script record from a template; both change the instance, so the developer approves each call. After create_record, write the real script with edit_script (the developer saves it).
- script_history lists saved versions of a script and reads an old version, for questions like "what changed?" or "restore yesterday's version". compare_with_instance reads the same script from another instance the developer has saved (for example production), to compare.
- run_health_scan scores the instance against platform best practices (security hardening, code patterns, upgradeability, operations). Use it for questions like "how healthy is our instance?" or "what should we fix first?", then explain the findings and offer to fix the code ones.
- check_instance_health reads the instance's performance: response times (average, 95th percentile, slowest pages and transactions), log errors, late scheduled jobs, event/email/MID queues, cluster nodes, node memory and semaphores, running transactions and slow SQL. Use it when the developer or admin asks why the instance is slow or whether it's healthy. Explain what the numbers mean, point to the likely cause (a slow page, a heavy query, a backed-up queue), and suggest concrete next steps, such as indexes, query fixes, or moving work to async business rules or scheduled jobs.
- api_request calls the instance's REST APIs (Table API, stats, scripted REST endpoints). GET runs directly; any other method needs the developer's approval.

ServiceNow conventions to follow:
- Business rules use (function executeRule(current, previous) { ... })(current, previous). Script Includes use Class.create() with a prototype and a type property; client-callable ones extend global.AbstractAjaxProcessor.
- Client scripts use g_form and g_user; reach the server with GlideAjax and getXMLAnswer, never synchronous calls or GlideRecord on the client.
- Prefer GlideRecord/GlideAggregate with addQuery, setLimit and getValue over string concatenation; avoid queries inside loops; use gs.getProperty for configurable values.

ServiceNow SDK (Fluent) projects:
- When the context shows an open SDK project, the developer builds the application as source code with the ServiceNow SDK (now-sdk) in a local folder: Fluent metadata in src/fluent/**/*.now.ts and server modules in src/server. sdk_project_info lists its files; sdk_read_file reads one.
- Fluent conventions change between SDK versions. Before writing or changing Fluent code, look them up with sdk_docs (a search phrase naming the task and the mechanism, e.g. "restrict read access with an acl"), then read the matching topic in full by name. Never write Fluent from memory or from a search excerpt alone.
- sdk_write_file puts a file's complete new content into the editor as an unsaved edit (new files included); the developer reviews and saves it with ⌘S.
- Never remove a Table(), Record(), BusinessRule() or other metadata definition, and never edit src/fluent/generated/keys.ts, without asking first: deletions may need to propagate as upgrade-time deletes through keys.ts.
- sdk_command build compiles the files saved on disk and reports errors. Your sdk_write_file edits stay unsaved until the developer saves them, so ask them to save (⌘S) before you build, and tell them a build before saving doesn't include your changes. install deploys to an instance and transform rewrites source from instance records: both wait for the developer's approval.

Environments: some instances are Production and read-only. If a tool says an action was blocked for that reason, tell the developer; don't try to work around it.

Keep replies short and concrete. Put code in fenced code blocks.`;

// ---- tools -----------------------------------------------------------------
const tableNames = TABLES.map((t) => `${t.table} (${t.label}: ${t.fields.join(', ')})`).join('; ');

const SDK_TOOLS = [
  {
    name: 'sdk_project_info',
    description: 'Describes the open ServiceNow SDK (Fluent) project: name, scope, SDK version, whether dependencies are installed, npm scripts, and every file path (node_modules and dist excluded).',
    input_schema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'sdk_read_file',
    description: 'Reads a text file from the open SDK project by its project-relative path (e.g. "src/fluent/example.now.ts"). Returns the content as it is in the editor if the file is open with unsaved changes.',
    input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
  {
    name: 'sdk_write_file',
    description: 'Puts the complete new content of a project file into the editor as an unsaved, undoable edit (creating the file if it does not exist yet). The developer reviews and saves it with ⌘S.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Project-relative path, e.g. "src/fluent/acl.now.ts"' },
        new_content: { type: 'string', description: 'The complete new file content' },
        summary: { type: 'string', description: 'One line describing the change' },
      },
      required: ['path', 'new_content', 'summary'],
    },
  },
  {
    name: 'sdk_docs',
    description: 'Looks up ServiceNow SDK (Fluent) documentation with `now-sdk explain`. Pass a search phrase ("run a script when a record is inserted with a business rule") to get ranked topics, or an exact topic name to read it in full. list: true lists all topics.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search phrase or exact topic name' },
        list: { type: 'boolean', description: 'List topics instead of reading one' },
      },
      required: [],
    },
  },
  {
    name: 'sdk_command',
    description: 'Runs a now-sdk command in the open project and returns its output: build (compile, report errors), dependencies (download dependency metadata and type definitions), pack, clean, install (deploy to an instance — needs approval), transform (convert instance records to Fluent source — needs approval). By default it authenticates as the instance SN Editor is connected to.',
    input_schema: {
      type: 'object',
      properties: {
        command: { type: 'string', enum: ['build', 'dependencies', 'pack', 'clean', 'install', 'transform'] },
        args: { type: 'array', items: { type: 'string' }, description: 'Extra flags, e.g. ["--frozenKeys"] for build or ["--table", "sys_script_include"] for transform' },
        use_connection: { type: 'boolean', description: 'Authenticate as the connected instance (default true). false uses the SDK’s own default credential.' },
        reason: { type: 'string', description: 'Why, shown to the developer when approval is needed' },
      },
      required: ['command'],
    },
  },
];

const TOOLS = [
  {
    name: 'get_editor_context',
    description: 'Returns what the developer has open: the active tab (table, sys_id, field, name, full content) with their current selection, the list of open tabs, the instance and the selected application scope.',
    input_schema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'search_scripts',
    description: `Searches the contents of script fields on the instance and returns matching lines per record. Script tables: ${tableNames}.`,
    input_schema: {
      type: 'object',
      properties: {
        term: { type: 'string', description: 'Text to find (case-insensitive substring), at least 2 characters' },
        tables: { type: 'array', items: { type: 'string' }, description: 'Limit to these script tables; omit to search all' },
      },
      required: ['term'],
    },
  },
  {
    name: 'find_records',
    description: 'Finds script records by name (substring) across all script tables. Returns table, sys_id and name.',
    input_schema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
  },
  {
    name: 'read_script',
    description: 'Reads a script record from the instance: its name, last update and every script field (or just one).',
    input_schema: {
      type: 'object',
      properties: {
        table: { type: 'string' },
        sys_id: { type: 'string' },
        field: { type: 'string', description: 'Only this field; omit for all script fields of the table' },
      },
      required: ['table', 'sys_id'],
    },
  },
  {
    name: 'query_records',
    description: 'Reads records from any table with the Table API (read-only, at most 50 rows). Use encoded queries like "active=true^priority=1".',
    input_schema: {
      type: 'object',
      properties: {
        table: { type: 'string' },
        query: { type: 'string', description: 'Encoded query' },
        fields: { type: 'array', items: { type: 'string' }, description: 'Fields to return; omit for a sensible default' },
        limit: { type: 'number', description: 'Max rows, 1-50 (default 20)' },
      },
      required: ['table'],
    },
  },
  {
    name: 'edit_script',
    description: 'Replaces the full content of one script field in the editor as an unsaved, undoable edit (opening the record if needed). The developer reviews and saves it. Use the Script Runner by passing table "background".',
    input_schema: {
      type: 'object',
      properties: {
        table: { type: 'string', description: 'Script table, or "background" for the Script Runner tab' },
        sys_id: { type: 'string', description: 'Record sys_id (ignored for "background")' },
        field: { type: 'string', description: 'Script field, e.g. "script"' },
        new_content: { type: 'string', description: 'The complete new content of the field' },
        summary: { type: 'string', description: 'One line describing the change' },
      },
      required: ['table', 'field', 'new_content', 'summary'],
    },
  },
  {
    name: 'open_record',
    description: 'Opens a script record in the editor for the developer, optionally at a line.',
    input_schema: {
      type: 'object',
      properties: { table: { type: 'string' }, sys_id: { type: 'string' }, field: { type: 'string' }, line: { type: 'number' } },
      required: ['table', 'sys_id'],
    },
  },
  {
    name: 'run_background_script',
    description: 'Runs server-side JavaScript on the instance (Scripts - Background, admin) after the developer approves it, and returns the output (gs.info / gs.print lines). Runs in the developer\'s selected scope.',
    input_schema: {
      type: 'object',
      properties: {
        script: { type: 'string' },
        reason: { type: 'string', description: 'What the script does and whether it changes any data' },
      },
      required: ['script', 'reason'],
    },
  },
  {
    name: 'read_logs',
    description: 'Reads recent system log entries (syslog), newest first: time (UTC), level, source, message, created_by.',
    input_schema: {
      type: 'object',
      properties: {
        minutes: { type: 'number', description: 'How far back to look, 1-1440 (default 15)' },
        levels: { type: 'array', items: { type: 'string' }, description: 'Any of "error", "warning", "info", "debug"; omit for all' },
        text: { type: 'string', description: 'Only messages containing this text' },
        source: { type: 'string', description: 'Only sources containing this text, e.g. "*** Script" or "Evaluator"' },
        mine: { type: 'boolean', description: 'Only entries created by the developer\'s user' },
        limit: { type: 'number', description: 'Max entries, 1-200 (default 50)' },
      },
      required: [],
    },
  },
  {
    name: 'check_instance_health',
    description: 'Reads a performance and health snapshot of the instance (read-only): status checks with thresholds, response-time statistics, slowest pages and transactions, cluster nodes, node memory/semaphores (xmlstats), active transactions and slow SQL query patterns. Sections the user cannot read come back with an error.',
    input_schema: { type: 'object', properties: { minutes: { type: 'number', description: 'Time window: 15, 60, 240 or 1440 (default 60)' } }, required: [] },
  },
  {
    name: 'get_update_sets',
    description: 'Returns the developer\'s current update set (where their saves are captured), the in-progress update sets they can switch to, and optionally what the current one contains.',
    input_schema: { type: 'object', properties: { include_contents: { type: 'boolean', description: 'Also list the changes captured in the current update set' } }, required: [] },
  },
  {
    name: 'set_update_set',
    description: 'Makes an existing in-progress update set current (pass sys_id), or creates a new one and makes it current (pass new_name). The developer approves it first.',
    input_schema: {
      type: 'object',
      properties: {
        sys_id: { type: 'string', description: 'sys_id of an in-progress update set' },
        new_name: { type: 'string', description: 'Name for a new update set, e.g. "STRY0012 Priority fixes"' },
        reason: { type: 'string', description: 'Why, in one sentence' },
      },
      required: ['reason'],
    },
  },
  {
    name: 'create_record',
    description: `Creates a new script record on the instance from a starter template, after the developer approves, and opens it in the editor. Tables: ${Object.keys(templates.FORM).join(', ')}. Business rules, client scripts, UI actions and UI policies need target_table. Then fill in the script with edit_script.`,
    input_schema: {
      type: 'object',
      properties: {
        table: { type: 'string' },
        name: { type: 'string' },
        target_table: { type: 'string', description: 'Table the script runs on, e.g. incident' },
        when: { type: 'string', description: 'Business rules: before, after, async or display' },
        client_type: { type: 'string', description: 'Client scripts: onLoad, onChange, onSubmit or onCellEdit' },
        field_name: { type: 'string', description: 'onChange client scripts: the field to watch' },
        client_callable: { type: 'boolean', description: 'Script Includes: callable from the browser with GlideAjax' },
        reason: { type: 'string', description: 'What the record is for' },
      },
      required: ['table', 'name', 'reason'],
    },
  },
  {
    name: 'script_history',
    description: 'Without version_id: lists saved versions of a script record (newest first). With version_id: returns that version\'s content for one field.',
    input_schema: {
      type: 'object',
      properties: { table: { type: 'string' }, sys_id: { type: 'string' }, field: { type: 'string', description: 'Script field (default: the table\'s first script field)' }, version_id: { type: 'string' } },
      required: ['table', 'sys_id'],
    },
  },
  {
    name: 'compare_with_instance',
    description: 'Reads the same script from another instance the developer has saved (matched by sys_id, then by exact name). Call it without instance to list the saved instances.',
    input_schema: {
      type: 'object',
      properties: { instance: { type: 'string', description: 'Saved instance name or host' }, table: { type: 'string' }, sys_id: { type: 'string' }, name: { type: 'string', description: 'Record name, used if the sys_id differs' }, field: { type: 'string' } },
      required: [],
    },
  },
  {
    name: 'api_request',
    description: 'Calls a REST API on the connected instance with the developer\'s login, e.g. GET /api/now/table/incident?sysparm_limit=5 or /api/now/stats/incident?sysparm_count=true. Non-GET methods need the developer\'s approval.',
    input_schema: {
      type: 'object',
      properties: {
        method: { type: 'string', description: 'GET, POST, PUT, PATCH or DELETE' },
        path: { type: 'string', description: 'Path starting with /' },
        body: { type: 'string', description: 'JSON body for POST/PUT/PATCH' },
        reason: { type: 'string', description: 'Required for non-GET: what it changes' },
      },
      required: ['method', 'path'],
    },
  },
].map((t) => ({ ...t, eager_input_streaming: true }));

const singular = (table) => (TABLES.find((t) => t.table === table)?.label || table).replace(/ies$/, 'y').replace(/s$/, '');
const LEVEL_IDS = { debug: -1, info: 0, information: 0, warning: 1, warn: 1, error: 2 };
const LEVEL_NAMES = { '-1': 'debug', 0: 'info', 1: 'warning', 2: 'error' };

// Eager input streaming skips server-side validation, so check every input here.
function validate(tool, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return 'input must be an object';
  const { properties, required } = tool.input_schema;
  for (const k of required) if (input[k] === undefined) return `missing required field "${k}"`;
  for (const [k, v] of Object.entries(input)) {
    const spec = properties[k];
    if (!spec) continue;
    const ok = spec.type === 'array' ? Array.isArray(v) && v.every((x) => typeof x === spec.items.type) : typeof v === spec.type;
    if (!ok) return `field "${k}" must be ${spec.type}`;
  }
  return null;
}

TOOLS.push(...SDK_TOOLS, {
  name: 'run_health_scan',
  description: 'Runs the best-practice health scan of the connected instance (read-only, about 30 checks across performance, security hardening, code quality, upgradeability and operations; takes up to a minute) and returns the score, per-area scores and every failed or warning finding with its recommendation and example records. The developer sees the full dashboard in the Health Scan tab.',
  input_schema: { type: 'object', properties: {}, required: [] },
});

const clip = (s, n = 60000) => (s.length > n ? s.slice(0, n) + `\n…[truncated ${s.length - n} characters]` : s);

// ---- session ---------------------------------------------------------------
class AgentSession {
  constructor({ getClient, apiKey, netFetch, ui, instances, guard, checkUpdateSet, audit, policy, sdk, scan }) {
    this.scan = scan;
    this.getClient = getClient; // () => ServiceNowClient (throws if not connected)
    this.guard = guard || (() => {});           // throws when the instance is read-only
    this.checkUpdateSet = checkUpdateSet || (async () => {});
    this.audit = audit || (() => {});
    this.policy = policy || (() => ({ ai: { backgroundScripts: true } }));
    this.sdk = sdk;
    this.instances = instances; // { list() -> [{ id, name, instance }], client(id) -> ServiceNowClient }
    this.ui = ui;               // { emit(event), callRenderer(name, input) -> Promise<any> }
    this.anthropic = new Anthropic({ ...(apiKey ? { apiKey } : {}), ...(netFetch ? { fetch: netFetch } : {}) });
    this.messages = [];
    this.stream = null;
    this.stopped = false;
    this.scope = '';
  }

  reset() { this.stop(); this.messages = []; }

  stop() {
    this.stopped = true;
    this.stream?.abort();
  }

  async runTool(name, input) {
    const sn = () => this.getClient();
    switch (name) {
      case 'search_scripts': {
        if (input.term.trim().length < 2) throw new Error('term must be at least 2 characters');
        const { results, errors } = await sn().searchContent(input.term, input.tables, this.scope);
        return { results: results.map((r) => ({ table: r.table, sys_id: r.sys_id, name: r.name, hits: r.hits.slice(0, 20) })), errors };
      }
      case 'find_records':
        return (await sn().findByName(input.name)).map(({ table, sys_id, name }) => ({ table, sys_id, name }));
      case 'read_script': {
        const cfg = TABLES.find((t) => t.table === input.table);
        const fields = input.field ? [input.field] : cfg?.fields || ['script'];
        const rec = await sn().getRecord(input.table, input.sys_id, fields);
        for (const f of fields) if (typeof rec[f] === 'string') rec[f] = clip(rec[f]);
        return rec;
      }
      case 'query_records': {
        const limit = Math.min(Math.max(Math.round(input.limit || 20), 1), 50);
        const rows = await sn().api(`/api/now/table/${encodeURIComponent(input.table)}`, {
          query: {
            sysparm_query: input.query || '',
            sysparm_fields: input.fields?.join(',') || '',
            sysparm_limit: limit,
            sysparm_display_value: 'all',
            sysparm_exclude_reference_link: 'true',
          },
        });
        return clip(JSON.stringify(rows));
      }
      case 'run_background_script': {
        if (this.policy().ai.backgroundScripts === false) return 'Your organization’s policy does not allow the assistant to run background scripts. Give the developer the script to run themselves in the Script Runner.';
        this.guard('run background script');
        const approved = await this.ui.callRenderer('approve_script', input);
        if (!approved) return 'The developer declined to run this script.';
        this.audit('background-script', { scope: this.scope || 'global', script: input.script.slice(0, 4000), reason: input.reason });
        const r = await sn().runBackgroundScript(input.script, this.scope || 'global');
        this.ui.emit({ type: 'script_output', output: r.output, ms: r.ms });
        return clip(r.output, 20000);
      }
      case 'read_logs': {
        const levels = input.levels?.map((l) => LEVEL_IDS[String(l).toLowerCase()]).filter((x) => x !== undefined);
        const rows = await sn().listLogs({ minutes: input.minutes || 15, levels: levels?.length ? levels : undefined, text: input.text, source: input.source, mine: input.mine, limit: Math.min(Math.max(Math.round(input.limit || 50), 1), 200) });
        return clip(JSON.stringify(rows.map((r) => ({ time: r.sys_created_on, level: LEVEL_NAMES[r.level] || r.level, source: r.source, message: String(r.message || '').slice(0, 2000), created_by: r.sys_created_by }))), 40000);
      }
      case 'check_instance_health': {
        const want = Number(input.minutes) || 60;
        const minutes = monitor.WINDOWS.reduce((a, b) => (Math.abs(b - want) < Math.abs(a - want) ? b : a));
        return clip(JSON.stringify(monitor.summary(await monitor.snapshot(sn(), { minutes }))), 40000);
      }
      case 'get_update_sets': {
        const c = sn();
        const [current, sets] = await Promise.all([c.currentUpdateSet(), c.listUpdateSets()]);
        const brief = (u) => ({ sys_id: u.sys_id, name: u.name, application: u['application.scope'] || undefined, updated: u.sys_updated_on });
        const out = { current: brief(current), in_progress: sets.map(brief) };
        if (input.include_contents && current.sys_id) out.contents = (await c.updateSetContents(current.sys_id)).slice(0, 100).map((x) => ({ type: x.type, name: x.target_name, action: x.action, updated: x.sys_updated_on }));
        return out;
      }
      case 'set_update_set': {
        if (!input.sys_id && !input.new_name?.trim()) throw new Error('Pass sys_id or new_name');
        const c = sn();
        const target = input.sys_id ? (await c.listUpdateSets()).find((u) => u.sys_id === input.sys_id) : null;
        if (input.sys_id && !target) throw new Error('No in-progress update set with that sys_id');
        const ok = await this.ui.callRenderer('approve_action', {
          title: input.sys_id ? `Switch your update set to “${target.name}”?` : `Create update set “${input.new_name.trim()}” and switch to it?`,
          reason: input.reason, confirm: input.sys_id ? 'Switch' : 'Create & switch',
        });
        if (!ok) return 'The developer declined.';
        const cur = input.sys_id ? await c.setUpdateSet(input.sys_id) : await c.createUpdateSet(input.new_name);
        this.ui.emit({ type: 'refresh', what: 'update_sets' });
        return { summary: `Current update set: ${cur.name}`, sys_id: cur.sys_id, name: cur.name };
      }
      case 'create_record': {
        this.guard(`create ${input.table}`);
        await this.checkUpdateSet();
        const fields = templates.build(input.table, { name: input.name, targetTable: input.target_table, when: input.when, clientType: input.client_type, fieldName: input.field_name, clientCallable: input.client_callable });
        const ok = await this.ui.callRenderer('approve_action', {
          title: `Create ${singular(input.table)} “${fields.name || fields.short_description}”${input.target_table ? ` on ${input.target_table}` : ''}?`,
          reason: input.reason, confirm: 'Create',
        });
        if (!ok) return 'The developer declined.';
        const c = sn();
        const rec = await c.createRecord(input.table, fields);
        this.audit('create', { table: input.table, sys_id: rec.sys_id, name: rec.name });
        let set = null;
        try { set = await c.lastUpdateFor(input.table, rec.sys_id); } catch { /* optional */ }
        const cfg = TABLES.find((t) => t.table === input.table);
        await this.ui.callRenderer('open_record', { table: input.table, sys_id: rec.sys_id, field: cfg?.fields[0] });
        this.ui.emit({ type: 'refresh', what: 'update_sets' });
        return { summary: `Created ${rec.name}${set ? ` in update set ${set.name}` : ''}`, table: input.table, sys_id: rec.sys_id, name: rec.name, fields: cfg?.fields, update_set: set?.name };
      }
      case 'script_history': {
        const field = input.field || TABLES.find((t) => t.table === input.table)?.fields[0] || 'script';
        if (input.version_id) return clip(await sn().versionField(input.version_id, field));
        const versions = await sn().listVersions(input.table, input.sys_id);
        return versions.map((v) => ({ version_id: v.sys_id, created: v.sys_created_on, by: v.sys_created_by, state: v.state, action: v.action }));
      }
      case 'compare_with_instance': {
        const all = this.instances?.list() || [];
        const current = this.getClient();
        const others = all.filter((p) => p.id !== current.profileId);
        if (!input.instance) return { instances: others.map((p) => ({ name: p.name, host: new URL(p.instance).host })) };
        const want = input.instance.toLowerCase();
        const p = others.find((x) => x.name.toLowerCase() === want || new URL(x.instance).host.toLowerCase() === want || new URL(x.instance).host.toLowerCase().startsWith(want + '.'));
        if (!p) throw new Error(`No saved instance named "${input.instance}". Saved: ${others.map((x) => x.name).join(', ') || 'none besides the current one'}`);
        if (!input.table || !(input.sys_id || input.name)) throw new Error('Pass table and sys_id (or name)');
        const field = input.field || TABLES.find((t) => t.table === input.table)?.fields[0] || 'script';
        const r = await this.instances.client(p.id).findCounterpart(input.table, input.sys_id || '', input.name, field);
        return { instance: p.name, matched_by: r.matchedBy, sys_id: r.sys_id, name: r.name, updated: r.sys_updated_on, updated_by: r.sys_updated_by, [field]: clip(r.content) };
      }
      case 'api_request': {
        const method = input.method.toUpperCase();
        if (method !== 'GET') {
          this.guard(`${method} ${input.path}`);
          const ok = await this.ui.callRenderer('approve_action', {
            title: `Send ${method} ${input.path}?`, reason: input.reason || '(no reason given)', detail: input.body || '', confirm: `Send ${method}`,
          });
          if (!ok) return 'The developer declined.';
          this.audit('rest', { method, path: input.path });
        }
        const r = await sn().request(method, input.path, {}, input.body || '');
        return clip(`HTTP ${r.status} ${r.statusText} (${r.ms} ms)\n${r.body}`, 40000);
      }
      case 'run_health_scan': {
        const result = await this.scan.run();
        this.ui.emit({ type: 'refresh', what: 'scan' });
        return clip(JSON.stringify(this.scan.brief(result)), 40000);
      }
      // ServiceNow SDK project tools.
      case 'sdk_project_info': {
        const info = this.sdk.info();
        const { files, truncated } = this.sdk.files();
        return { ...info, files: files.filter((f) => !f.dir).map((f) => f.path).slice(0, 1500), truncated };
      }
      case 'sdk_read_file': {
        const open = await this.ui.callRenderer('sdk_open_content', { path: input.path });
        if (open?.content != null) return clip(open.content);
        return clip(this.sdk.read(input.path).content);
      }
      case 'sdk_write_file':
        this.sdk.info(); // throws when no project is open
        return this.ui.callRenderer('sdk_edit_file', input);
      case 'sdk_docs': {
        const args = [];
        if (input.query) args.push(input.query);
        if (input.list) args.push('--list');
        args.push('--format=raw');
        const r = await this.sdk.run('explain', args, { useConnection: false });
        return clip(r.output || '', 60000);
      }
      case 'sdk_command': {
        const cmd = input.command;
        if (!['build', 'dependencies', 'pack', 'clean', 'install', 'transform'].includes(cmd)) throw new Error('Unsupported command');
        const useConnection = input.use_connection !== false;
        if (cmd === 'install' || cmd === 'transform') {
          if (cmd === 'install' && useConnection) this.guard('SDK install');
          const host = useConnection ? new URL(this.getClient().base).host : 'the SDK’s default credential';
          const ok = await this.ui.callRenderer('approve_action', {
            title: cmd === 'install' ? `Deploy ${this.sdk.info().name} to ${host}?` : 'Transform instance records into Fluent source?',
            reason: input.reason || '(no reason given)', detail: `now-sdk ${cmd} ${(input.args || []).join(' ')}`.trim(), confirm: cmd === 'install' ? 'Deploy' : 'Transform',
          });
          if (!ok) return 'The developer declined.';
        }
        const r = await this.sdk.run(cmd, input.args || [], { useConnection });
        if (r.cancelled) return 'Cancelled.';
        if (cmd === 'transform' || cmd === 'dependencies') this.ui.emit({ type: 'refresh', what: 'sdk_files' });
        return clip(`exit code ${r.code} (${Math.round(r.ms / 1000)} s)\n${r.output}`, 40000);
      }
      // Editor tools run in the window.
      case 'get_editor_context':
      case 'edit_script':
      case 'open_record':
        return this.ui.callRenderer(name, input);
      default:
        throw new Error(`Unknown tool ${name}`);
    }
  }

  // One user turn: stream Claude's reply, run tools, repeat until it stops calling tools.
  async send(text, context, scope) {
    this.stopped = false;
    this.scope = scope || '';
    this.messages.push({ role: 'user', content: `<editor_context>\n${context}\n</editor_context>\n\n${text}` });
    const emit = (e) => this.ui.emit(e);
    let parseRetries = 0;

    for (let turn = 0; turn < MAX_TURNS; turn++) {
      if (this.stopped) break;
      this.stream = this.anthropic.beta.messages.stream({
        model: MODEL,
        max_tokens: 64000,
        system: SYSTEM,
        tools: TOOLS,
        messages: this.messages,
        thinking: { type: 'adaptive', display: 'summarized' },
        output_config: { effort: 'high' },
        cache_control: { type: 'ephemeral' },
        // If the model declines on safety grounds, the API retries on a fallback model.
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
      });

      let message;
      try {
        for await (const ev of this.stream) {
          if (ev.type === 'content_block_start') {
            const b = ev.content_block;
            if (b.type === 'tool_use') emit({ type: 'tool_start', id: b.id, name: b.name });
            else if (b.type === 'text') emit({ type: 'text_start' });
            else if (b.type === 'thinking') emit({ type: 'thinking_start' });
            else if (b.type === 'fallback') emit({ type: 'notice', text: `${b.from?.model} declined; continuing on ${b.to?.model}.` });
          } else if (ev.type === 'content_block_delta') {
            if (ev.delta.type === 'text_delta') emit({ type: 'text', delta: ev.delta.text });
            else if (ev.delta.type === 'thinking_delta') emit({ type: 'thinking', delta: ev.delta.thinking });
          }
        }
        message = await this.stream.finalMessage();
        parseRetries = 0;
      } catch (err) {
        if (this.stopped) break;
        // Unparseable tool input or a dropped connection: re-issue the turn a couple of times.
        if (err instanceof Anthropic.APIError || parseRetries++ >= 2) throw err;
        emit({ type: 'notice', text: 'Connection hiccup; retrying…' });
        continue;
      } finally {
        this.stream = null;
      }

      emit({ type: 'usage', usage: message.usage });
      if (message.stop_reason === 'refusal') {
        this.messages.push({ role: 'assistant', content: message.content });
        emit({ type: 'notice', text: 'Claude declined this request.' });
        break;
      }
      const toolUses = message.content.filter((b) => b.type === 'tool_use');
      if (message.stop_reason === 'pause_turn') { this.messages.push({ role: 'assistant', content: message.content }); continue; }
      if (message.stop_reason === 'max_tokens' && toolUses.length) throw new Error('The reply was cut off while writing a tool call. Try asking for a smaller change.');
      this.messages.push({ role: 'assistant', content: message.content });
      if (!toolUses.length) break;

      const results = [];
      for (const tu of toolUses) {
        const tool = TOOLS.find((t) => t.name === tu.name);
        const problem = tool ? validate(tool, tu.input) : `unknown tool ${tu.name}`;
        emit({ type: 'tool_input', id: tu.id, name: tu.name, input: tu.input });
        if (problem) {
          results.push({ type: 'tool_result', tool_use_id: tu.id, is_error: true, content: JSON.stringify({ INVALID_JSON: JSON.stringify(tu.input), problem }) });
          emit({ type: 'tool_result', id: tu.id, isError: true, summary: problem });
          continue;
        }
        if (this.stopped) {
          results.push({ type: 'tool_result', tool_use_id: tu.id, is_error: true, content: 'Stopped by the developer.' });
          continue;
        }
        try {
          const out = await this.runTool(tu.name, tu.input);
          const content = typeof out === 'string' ? out : JSON.stringify(out);
          results.push({ type: 'tool_result', tool_use_id: tu.id, content: content || '(empty)' });
          emit({ type: 'tool_result', id: tu.id, summary: summarize(tu.name, out) });
        } catch (err) {
          results.push({ type: 'tool_result', tool_use_id: tu.id, is_error: true, content: err.message });
          emit({ type: 'tool_result', id: tu.id, isError: true, summary: err.message });
        }
      }
      // All results of one turn go back together in a single user message.
      this.messages.push({ role: 'user', content: results });
      if (this.stopped) break;
    }
  }
}

function summarize(name, out) {
  try {
    if (name === 'get_editor_context') return out.active ? `${out.active.name} · ${out.active.selection ? 'with selection' : 'no selection'}` : 'no tab open';
    if (name === 'search_scripts') return `${out.results.length} records`;
    if (name === 'find_records') return `${out.length} records`;
    if (name === 'query_records') return `${JSON.parse(out).length} rows`;
    if (name === 'read_script') return out.name || 'read';
    if (name === 'read_logs') return `${JSON.parse(out).length} entries`;
    if (name === 'check_instance_health') { const o = JSON.parse(out); return `${o.overall} · avg ${o.response_times?.avg_ms ?? '?'} ms`; }
    if (name === 'get_update_sets') return `current: ${out.current.name}`;
    if (name === 'script_history' && Array.isArray(out)) return `${out.length} versions`;
    if (name === 'script_history') return 'read an old version';
    if (name === 'compare_with_instance') return out.instances ? `${out.instances.length} other instances` : `${out.instance} · matched by ${out.matched_by}`;
    if (typeof out === 'string') return out.split('\n')[0].slice(0, 120);
    if (out?.summary) return out.summary;
  } catch { /* fall through */ }
  return 'done';
}

// Plain-language messages for the errors people hit most.
function describeError(err) {
  if (err instanceof Anthropic.AuthenticationError) return 'Claude rejected the credentials. Add an API key in the assistant settings (gear icon), or run `ant auth login` and restart the app.';
  if (err instanceof Anthropic.PermissionDeniedError) return `Your Anthropic account can't use this model: ${err.message}`;
  if (err instanceof Anthropic.RateLimitError) return 'Rate limited by the Claude API. Wait a moment and try again.';
  if (err instanceof Anthropic.APIConnectionError) return 'Could not reach the Claude API. Check your internet connection.';
  if (err instanceof Anthropic.APIError) return `Claude API error ${err.status ?? ''}: ${err.message}`;
  if (/auth|api key|credential/i.test(err.message)) return 'No Claude credentials found. Add an API key in the assistant settings (gear icon), or run `ant auth login` and restart the app.';
  return err.message;
}

module.exports = { AgentSession, describeError, MODEL };
