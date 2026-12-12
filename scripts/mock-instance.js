// A tiny fake ServiceNow instance for trying the editor offline.
//   node scripts/mock-instance.js      -> http://localhost:8787  (user admin / password admin)
// Supports the Table API subset the editor uses, Scripts - Background, the system log,
// update sets (saves are captured into your current one) and version history.
const http = require('http');
const crypto = require('crypto');

const PORT = Number(process.env.PORT || 8787);
const AUTH = 'Basic ' + Buffer.from('admin:admin').toString('base64');
const now = (offsetSec = 0) => new Date(Date.now() + offsetSec * 1000).toISOString().replace('T', ' ').slice(0, 19);
const id = () => crypto.randomBytes(16).toString('hex');

const ADMIN = id();
const DEFAULT_SET = id();
const HR = id();
const scopes = [
  { sys_id: 'global', scope: 'global', name: 'Global', sys_class_name: 'sys_scope' },
  { sys_id: HR, scope: 'x_acme_hr', name: 'Acme HR', version: '1.2.0', vendor: 'Acme', sys_class_name: 'sys_app', short_description: 'Case management for HR' },
  { sys_id: id(), scope: 'x_acme_fleet', name: 'Fleet Tracker', version: '0.3.0', vendor: 'Acme', sys_class_name: 'sys_app' },
  { sys_id: id(), scope: 'sn_hr_core', name: 'Human Resources: Core', version: '27.1.4', vendor: 'ServiceNow', sys_class_name: 'sys_store_app' },
  { sys_id: id(), scope: 'sn_itsm_roles', name: 'ITSM Roles', version: '3.0.1', vendor: 'ServiceNow', sys_class_name: 'sys_store_app' },
];
const db = {
  sys_user: [{ sys_id: ADMIN, user_name: 'admin', name: 'System Administrator' }],
  sys_scope: scopes,
  sys_script_include: [
    { name: 'IncidentUtils', sys_scope: 'global', active: 'true', script: "var IncidentUtils = Class.create();\nIncidentUtils.prototype = {\n\tinitialize: function() {},\n\n\tgetOpenCount: function(callerId) {\n\t\tvar ga = new GlideAggregate('incident');\n\t\tga.addQuery('caller_id', callerId);\n\t\tga.addActiveQuery();\n\t\tga.addAggregate('COUNT');\n\t\tga.query();\n\t\treturn ga.next() ? parseInt(ga.getAggregate('COUNT'), 10) : 0;\n\t},\n\n\ttype: 'IncidentUtils'\n};\n" },
    { name: 'HRCaseHelper', sys_scope: HR, active: 'true', script: "var HRCaseHelper = Class.create();\nHRCaseHelper.prototype = {\n\tinitialize: function() {},\n\ttype: 'HRCaseHelper'\n};\n" },
  ],
  sys_script: [
    { name: 'Set priority from impact', collection: 'incident', sys_scope: 'global', active: 'true', script: "(function executeRule(current, previous /*null when async*/) {\n\tif (current.impact == 1 && current.urgency == 1) {\n\t\tcurrent.priority = 1;\n\t}\n})(current, previous);\n" },
    { name: 'Notify on reassignment', collection: 'incident', sys_scope: 'global', active: 'false', script: "(function executeRule(current, previous) {\n\tif (current.assigned_to.changes()) {\n\t\tgs.eventQueue('incident.reassigned', current, current.assigned_to, previous.assigned_to);\n\t}\n})(current, previous);\n" },
  ],
  sys_script_client: [
    { name: 'Show VIP banner', table: 'incident', sys_scope: 'global', active: 'true', script: "function onLoad() {\n\tg_form.getReference('caller_id', function(caller) {\n\t\tif (caller.vip == 'true') g_form.addInfoMessage('VIP caller');\n\t});\n}\n" },
  ],
  sys_ui_page: [
    { name: 'acme_welcome', sys_scope: 'global', html: '<?xml version="1.0" encoding="utf-8" ?>\n<j:jelly trim="false" xmlns:j="jelly:core" xmlns:g="glide">\n\t<h1>Welcome</h1>\n</j:jelly>\n', client_script: "function hello() {\n\talert('hi');\n}\n", processing_script: '' },
  ],
  sp_widget: [
    { name: 'Acme Card', sys_scope: 'global', template: '<div class="panel">{{data.title}}</div>\n', css: '.panel { padding: 8px; }\n', client_script: 'api.controller = function() {\n\tvar c = this;\n};\n', script: '(function() {\n\tdata.title = "Hello";\n})();\n', link: 'function link(scope, element) {}\n' },
  ],
  sys_update_set: [
    { sys_id: DEFAULT_SET, name: 'Default', state: 'in progress', application: 'global', description: 'Default update set' },
    { name: 'STRY0012 Priority fixes', state: 'in progress', application: 'global', description: '' },
    { name: 'HR onboarding', state: 'in progress', application: HR, description: '' },
    { name: 'Old release', state: 'complete', application: 'global', description: '' },
  ],
  sys_user_preference: [],
  sys_update_xml: [],
  sys_update_version: [],
  syslog: [],
};
// ---- Studio: application files of Acme HR, table definitions and the data dictionary ----
const MENU = id();
Object.assign(db, {
  sys_db_object: [],
  sys_dictionary: [],
  sys_choice: [],
  sys_user_role: [{ name: 'x_acme_hr.manager', description: 'Manages HR cases', elevated_privilege: 'false', sys_scope: HR }],
  sys_security_acl: [{ name: 'x_acme_hr_case', operation: 'read', type: 'record', active: 'true', admin_overrides: 'true', advanced: 'true', description: 'HR managers read cases', sys_scope: HR, script: "answer = gs.hasRole('x_acme_hr.manager');\n" }],
  sys_app_application: [{ sys_id: MENU, title: 'HR Cases', order: '100', active: 'true', sys_scope: HR }],
  sys_app_module: [{ title: 'All Cases', application: MENU, order: '100', link_type: 'LIST', name: 'x_acme_hr_case', active: 'true', sys_scope: HR }],
  sysevent_register: [{ event_name: 'x_acme_hr.case.created', table: 'x_acme_hr_case', fired_by: 'Business rule', sys_scope: HR }],
  sysevent_script_action: [{ name: 'Notify HR manager', event_name: 'x_acme_hr.case.created', order: '100', active: 'true', sys_scope: HR, script: "var mgr = event.parm1;\ngs.info('New HR case for ' + mgr);\n" }],
  sys_atf_test: [{ name: 'Create HR case', active: 'true', description: 'Opens the form and submits a case', sys_scope: HR }],
  sys_report: [{ title: 'Open HR cases by state', sys_scope: HR }],
});
db.sys_properties_seed = [{ name: 'x_acme_hr.max_open_cases', type: 'integer', value: '25', description: 'Most open cases per agent', sys_scope: HR }];
db.sys_script.push({ name: 'Set case defaults', collection: 'x_acme_hr_case', when: 'before', order: '100', action_insert: 'true', active: 'true', advanced: 'true', sys_scope: HR, script: "(function executeRule(current, previous /*null when async*/) {\n\tif (current.state.nil()) current.state = 'new';\n\tgs.eventQueue('x_acme_hr.case.created', current, current.assigned_to);\n})(current, previous);\n" });
db.sys_script_client.push({ name: 'Warn on reassign', table: 'x_acme_hr_case', type: 'onChange', field_name: 'assigned_to', ui_type: '10', active: 'true', sys_scope: HR, script: "function onChange(control, oldValue, newValue, isLoading) {\n\tif (isLoading || newValue === '') return;\n\tg_form.addInfoMessage('Case reassigned');\n}\n" });

// Field definitions: [element, label, type, extra]. Every file table extends sys_metadata.
const STR = (n, l, max = 100) => [n, l, 'string', { max_length: String(max) }];
const BOOL = (n, l) => [n, l, 'boolean'];
const CH = (n, l, choices) => [n, l, 'choice', { choice: '1', choices }];
const REFF = (n, l, ref, extra = {}) => [n, l, 'reference', { reference: ref, ...extra }];
const DICT = {
  sys_metadata: [REFF('sys_scope', 'Application', 'sys_scope', { read_only: 'true' }), ['sys_updated_on', 'Updated', 'glide_date_time', { read_only: 'true' }], STR('sys_updated_by', 'Updated by'),
    ['sys_created_on', 'Created', 'glide_date_time', { read_only: 'true' }], STR('sys_created_by', 'Created by'), STR('sys_name', 'Display name', 255), ['sys_class_name', 'Class', 'sys_class_name']],
  sys_script_include: [STR('name', 'Name'), STR('api_name', 'API Name'), BOOL('client_callable', 'Client callable'), BOOL('active', 'Active'),
    CH('access', 'Accessible from', [['public', 'All application scopes'], ['package_private', 'This application scope only']]), STR('description', 'Description', 4000), ['script', 'Script', 'script_plain']],
  sys_script: [STR('name', 'Name'), ['collection', 'Table', 'table_name', { mandatory: 'true' }], BOOL('active', 'Active'), BOOL('advanced', 'Advanced'),
    CH('when', 'When', [['before', 'before'], ['after', 'after'], ['async', 'async'], ['display', 'display']]), ['order', 'Order', 'integer'],
    BOOL('action_insert', 'Insert'), BOOL('action_update', 'Update'), BOOL('action_delete', 'Delete'), BOOL('action_query', 'Query'),
    ['filter_condition', 'Filter Conditions', 'conditions'], STR('condition', 'Condition', 254), STR('description', 'Description', 4000), ['script', 'Script', 'script']],
  sys_script_client: [STR('name', 'Name'), ['table', 'Table', 'table_name'], CH('ui_type', 'UI Type', [['0', 'Desktop'], ['1', 'Mobile / Service Portal'], ['10', 'All']]),
    CH('type', 'Type', [['onLoad', 'onLoad'], ['onChange', 'onChange'], ['onSubmit', 'onSubmit'], ['onCellEdit', 'onCellEdit']]), ['field_name', 'Field name', 'field_name'],
    BOOL('active', 'Active'), BOOL('global', 'Global'), BOOL('isolate_script', 'Isolate script'), STR('description', 'Description', 4000), ['script', 'Script', 'script_client']],
  sys_ui_page: [STR('name', 'Name'), CH('category', 'Category', [['general', 'General'], ['htmleditor', 'HTML Editor'], ['kb', 'Knowledge Base']]), STR('description', 'Description', 4000), BOOL('direct', 'Direct'),
    ['html', 'HTML', 'html_script'], ['client_script', 'Client script', 'script'], ['processing_script', 'Processing script', 'script']],
  sp_widget: [STR('name', 'Name'), STR('id', 'ID'), STR('description', 'Description', 4000), BOOL('public', 'Public'), STR('roles', 'Roles', 255), BOOL('has_preview', 'Has preview'),
    ['template', 'Body HTML template', 'html_template'], ['css', 'CSS', 'css'], ['client_script', 'Client controller', 'script'], ['script', 'Server script', 'script'], ['link', 'Link function', 'script']],
  sys_db_object: [STR('label', 'Label'), STR('name', 'Name', 80), REFF('super_class', 'Extends table', 'sys_db_object'), BOOL('is_extendable', 'Extensible'), BOOL('create_access_controls', 'Create access controls'),
    REFF('user_role', 'User role', 'sys_user_role'), CH('access', 'Accessible from', [['public', 'All application scopes'], ['package_private', 'This application scope only']])],
  sys_properties: [STR('name', 'Name', 100), STR('description', 'Description', 512), CH('type', 'Type', [['string', 'string'], ['integer', 'integer'], ['boolean', 'true | false'], ['choicelist', 'choice list'], ['password2', 'password2']]),
    STR('value', 'Value', 4000), STR('choices', 'Choices', 512), BOOL('is_private', 'Private'), STR('read_roles', 'Read roles', 255), STR('write_roles', 'Write roles', 255)],
  sys_user_role: [STR('name', 'Name'), STR('description', 'Description', 1000), BOOL('elevated_privilege', 'Elevated privilege'), REFF('assignable_by', 'Assignable by', 'sys_user_role')],
  sys_security_acl: [CH('type', 'Type', [['record', 'record'], ['ui_page', 'ui_page'], ['client_callable_script_include', 'client_callable_script_include']]),
    CH('operation', 'Operation', [['read', 'read'], ['write', 'write'], ['create', 'create'], ['delete', 'delete']]), STR('name', 'Name', 100), BOOL('active', 'Active'), BOOL('admin_overrides', 'Admin overrides'),
    BOOL('advanced', 'Advanced'), STR('description', 'Description', 1000), ['condition', 'Condition', 'conditions'], ['script', 'Script', 'script']],
  sys_app_application: [STR('title', 'Title'), ['order', 'Order', 'integer'], STR('roles', 'Roles', 255), BOOL('active', 'Active'), STR('hint', 'Hint', 255), STR('description', 'Description', 1000)],
  sys_app_module: [STR('title', 'Title'), REFF('application', 'Application menu', 'sys_app_application'), ['order', 'Order', 'integer'],
    CH('link_type', 'Link type', [['LIST', 'List of Records'], ['NEW', 'New Record'], ['DIRECT', 'URL (from Arguments:)'], ['SEPARATOR', 'Separator']]), ['name', 'Table', 'table_name'], ['filter', 'Filter', 'conditions'], STR('roles', 'Roles', 255), BOOL('active', 'Active'), STR('hint', 'Hint', 255)],
  sysevent_register: [STR('event_name', 'Event name'), ['table', 'Table', 'table_name'], STR('fired_by', 'Fired by'), STR('queue', 'Queue', 40), STR('description', 'Description', 1000)],
  sysevent_script_action: [STR('name', 'Name'), STR('event_name', 'Event name'), ['order', 'Order', 'integer'], BOOL('active', 'Active'), ['condition_script', 'Condition script', 'condition_string'], STR('description', 'Description', 1000), ['script', 'Script', 'script']],
  sys_atf_test: [STR('name', 'Name'), BOOL('active', 'Active'), STR('description', 'Description', 4000)],
  sys_report: [STR('title', 'Title'), ['table', 'Table', 'table_name'], CH('type', 'Type', [['bar', 'Bar'], ['pie', 'Pie'], ['list', 'List']])],
  x_acme_hr_case: [STR('number', 'Number', 40), STR('short_description', 'Short description', 160), CH('state', 'State', [['new', 'New'], ['work', 'Work in progress'], ['closed', 'Closed']]), REFF('assigned_to', 'Assigned to', 'sys_user')],
};
const LABELS = { sys_metadata: 'Application File', sys_script_include: 'Script Include', sys_script: 'Business Rule', sys_script_client: 'Client Script', sys_ui_page: 'UI Page', sp_widget: 'Widget',
  sys_db_object: 'Table', sys_properties: 'System Property', sys_user_role: 'Role', sys_security_acl: 'Access Control', sys_app_application: 'Application Menu', sys_app_module: 'Module',
  sysevent_register: 'Event Registration', sysevent_script_action: 'Script Action', sys_atf_test: 'Test', sys_report: 'Report', x_acme_hr_case: 'HR Case', sys_ui_action: 'UI Action', sys_ui_policy: 'UI Policy' };
const META_ID = id();
for (const [name, label] of Object.entries(LABELS)) {
  db.sys_db_object.push({ sys_id: name === 'sys_metadata' ? META_ID : id(), name, label, super_class: name === 'sys_metadata' || name === 'x_acme_hr_case' ? '' : META_ID, sys_scope: name === 'x_acme_hr_case' ? HR : 'global', is_extendable: 'true', create_access_controls: 'false' });
}
for (const [table, defs] of Object.entries(DICT)) for (const [element, column_label, internal_type, extra = {}] of defs) {
  const { choices, ...rest } = extra;
  db.sys_dictionary.push({ name: table, element, column_label, internal_type, active: 'true', read_only: 'false', mandatory: 'false', choice: '0', max_length: '40', reference: '', ...rest });
  (choices || []).forEach(([value, label], i) => db.sys_choice.push({ name: table, element, value, label, sequence: String(i), language: 'en', inactive: 'false' }));
}
const META_TABLES = [...new Set([...Object.keys(LABELS).filter((t) => !['sys_metadata', 'x_acme_hr_case'].includes(t)), 'sys_script_include', 'sys_script_client', 'sys_ui_action', 'sys_ui_script', 'sys_ui_policy',
  'sys_script_fix', 'sysauto_script', 'sys_ws_operation', 'sys_script_email', 'sp_widget', 'sys_ui_macro'])];
const displayOf = (r) => r.title || r.label || r.name || r.event_name || r.short_description || r.id || r.sys_id;
const currentApp = () => db.sys_user_preference.find((p) => p.user === ADMIN && p.name === 'apps.current_app')?.value || 'global';

const SCRIPT_TABLES = ['sys_script_include', 'sys_script', 'sys_script_client', 'sys_ui_action', 'sys_ui_script', 'sys_ui_policy', 'sys_script_fix',
  'sysauto_script', 'sys_ws_operation', 'sys_script_email', 'sys_ui_page', 'sp_widget'];
const REF = { application: 'sys_scope', update_set: 'sys_update_set', sys_scope: 'sys_scope', user: 'sys_user', super_class: 'sys_db_object' };

for (const rows of Object.values(db)) for (const r of rows) { r.sys_id ||= id(); r.sys_created_on ||= now(-3600); r.sys_updated_on ||= now(-3600); r.sys_updated_by ||= 'admin'; r.sys_created_by ||= 'admin'; }

// ---- update capture ----
const cdata = (v) => `<![CDATA[${String(v ?? '').replace(/]]>/g, ']]]]><![CDATA[>')}]]>`;
function payload(table, row) {
  const fields = Object.keys(row).filter((k) => !k.startsWith('sys_') || k === 'sys_id' || k === 'sys_scope');
  return `<?xml version="1.0" encoding="UTF-8"?><record_update table="${table}"><${table} action="INSERT_OR_UPDATE">${fields.map((f) => `<${f}>${cdata(row[f])}</${f}>`).join('')}</${table}></record_update>`;
}
function currentSet() {
  const pref = db.sys_user_preference.find((p) => p.user === ADMIN && p.name === 'sys_update_set');
  return db.sys_update_set.find((s) => s.sys_id === pref?.value) ? pref.value : DEFAULT_SET;
}
function capture(table, row, action, at = now()) {
  if (!SCRIPT_TABLES.includes(table) && !META_TABLES.includes(table)) return;
  const name = `${table}_${row.sys_id}`;
  for (const v of db.sys_update_version) if (v.name === name) v.state = 'previous';
  db.sys_update_version.push({ sys_id: id(), name, state: 'current', action, sys_recorded_at: at, sys_created_on: at, sys_created_by: 'admin', source: currentSet(), payload: payload(table, row) });
  const set = currentSet();
  let x = db.sys_update_xml.find((u) => u.name === name && u.update_set === set);
  if (!x) db.sys_update_xml.push((x = { sys_id: id(), name, update_set: set, type: table, sys_created_on: at, sys_created_by: 'admin' }));
  Object.assign(x, { target_name: row.name || row.short_description || row.sys_id, action, sys_updated_on: at, sys_updated_by: 'admin', payload: payload(table, row) });
}
// Seed: an older version of the business rule, then its current version.
for (const t of SCRIPT_TABLES) for (const r of db[t] || []) {
  if (r.name === 'Set priority from impact') capture(t, { ...r, script: r.script.replace('current.priority = 1;', 'current.priority = 2; // TODO') }, 'INSERT_OR_UPDATE', now(-7200));
  capture(t, r, 'INSERT_OR_UPDATE', now(-3600));
}
db.sys_update_xml = []; // seeded versions predate any update set work

function log(level, source, message, by = 'system') {
  db.syslog.push({ sys_id: id(), sys_created_on: now(), sys_created_by: by, level: String(level), source, message });
  if (db.syslog.length > 5000) db.syslog.splice(0, 1000);
}
log(0, 'SYSTEM', 'Mock instance started');
log(1, 'Evaluator', 'Slow business rule \'Set priority from impact\' on incident:INC0010001, time was: 0:00:01.212');
log(2, 'Evaluator', "org.mozilla.javascript.EcmaError: \"currnt\" is not defined.\n   Caused by error in sys_script_include.IncidentUtils at line 7", 'admin');
setInterval(() => log(0, 'Scheduler', `Job 'Event Management - process events' ran in ${(Math.random() * 90 + 10) | 0} ms`), 6000).unref();

// ---- performance data (Health dashboard) ----
const ago = (min) => now(-min * 60);
const PATHS = ['/incident.do', '/incident_list.do', '/api/now/table/incident', '/home.do', '/$sp.do', '/api/now/table/task', '/xmlhttp.do', '/change_request.do', '/sys_report_template.do', '/angular.do'];
const USERS = ['admin', 'beth.anglin', 'david.loo', 'abel.tuter', 'guest'];
const rnd = (a, b) => a + Math.random() * (b - a);
function addTransaction(minAgo) {
  const path = PATHS[(Math.random() * PATHS.length) | 0];
  let rt = Math.round(path.includes('report') ? rnd(2500, 9000) : path.includes('list') ? rnd(400, 2600) : rnd(60, 900));
  if (Math.random() < 0.012) rt = Math.round(rnd(12000, 35000)); // the odd very slow one
  const sql = Math.round(rt * rnd(0.2, 0.6)), br = Math.round(rt * rnd(0, 0.25));
  db.syslog_transaction.push({ sys_id: id(), sys_created_on: ago(minAgo), sys_created_by: USERS[(Math.random() * USERS.length) | 0],
    url: path + (path.endsWith('.do') ? `?sys_id=${id().slice(0, 12)}&sysparm_view=` : '?sysparm_limit=20'), type: path.startsWith('/api') ? 'rest' : 'form',
    response_time: String(rt), sql_time: String(sql), sql_count: String(Math.round(rnd(5, 400))), business_rule_time: String(br) });
}
db.syslog_transaction = [];
db.incident = [];
for (let i = 0; i < 1400; i++) addTransaction(Math.pow(Math.random(), 1.6) * 1440); // denser in the recent past
setInterval(() => { addTransaction(0); if (db.syslog_transaction.length > 6000) db.syslog_transaction.splice(0, 500); }, 2000).unref();
db.sys_properties = [{ name: 'glide.buildtag', value: 'glide-zurich-07-01-2025__patch2-11-20-2025', sys_scope: 'global' }, { name: 'instance_name', value: 'mockdev', sys_scope: 'global' },
  { name: 'glide.appcreator.company.code', value: 'acme', sys_scope: 'global' }, ...db.sys_properties_seed.map((r) => ({ sys_id: id(), sys_created_on: now(-3600), sys_updated_on: now(-3600), sys_updated_by: 'admin', ...r }))];
// Data for the best-practice health scan: a mix of passing, failing and missing hardening settings.
db.sys_properties.push(
  ...[['glide.security.use_csrf_token', 'true'], ['glide.script.use.sandbox', 'true'], ['glide.login.no_blank_password', 'true'], ['glide.sm.default_mode', 'allow'],
    ['glide.ui.escape_text', 'true'], ['glide.cookies.http_only', 'true'], ['glide.ui.session_timeout', '120']].map(([name, value]) => ({ sys_id: id(), name, value, sys_scope: 'global' })));
db.sys_script.push(
  { sys_id: id(), name: 'Recalculate risk score', collection: 'change_request', when: 'after', active: 'true', advanced: 'true', sys_scope: 'global', sys_created_on: now(-86400 * 3), script: "(function executeRule(current, previous) {\n\tvar gr = new GlideRecord('task_ci');\n\tgr.addQuery('task', current.sys_id);\n\tgr.query();\n\tcurrent.u_ci_count = gr.getRowCount();\n\tcurrent.update();\n})(current, previous);\n" },
  { sys_id: id(), name: 'Hide closed tasks', collection: 'task', when: 'before', action_query: 'true', active: 'true', advanced: 'true', sys_scope: 'global', script: "(function executeRule(current, previous) {\n\tif (!gs.hasRole('itil')) current.addQuery('active', true);\n})(current, previous);\n" });
db.sys_script_client.push({ sys_id: id(), name: 'Check VIP caller', table: 'incident', type: 'onChange', field_name: 'caller_id', ui_type: '0', active: 'true', sys_scope: 'global', script: "function onChange(control, oldValue, newValue, isLoading) {\n\tvar ga = new GlideAjax('VipUtils');\n\tga.addParam('sysparm_name', 'isVip');\n\tga.getXMLWait();\n\tif (ga.getAnswer() == 'true') gel('incident.caller_id').style.color = 'red';\n}\n" });
db.sys_user_has_role = Array.from({ length: 14 }, (_, i) => ({ sys_id: id(), user: `u${i}`, role: 'admin', state: 'active' }));
db.sys_update_set = [
  { sys_id: id(), name: 'Default', state: 'in progress', sys_updated_on: now(-86400 * 2) },
  ...Array.from({ length: 6 }, (_, i) => ({ sys_id: id(), name: `STRY00${41 + i} – old work`, state: 'in progress', sys_updated_by: 'dev' + i, sys_updated_on: now(-86400 * (40 + i)) })),
];
db.ecc_agent = [{ sys_id: id(), name: 'MID1', status: 'Up' }, { sys_id: id(), name: 'MID-DMZ', status: 'Down' }];
db.sys_flow_context = Array.from({ length: 3 }, (_, i) => ({ sys_id: id(), name: 'Onboard new hire', state: 'ERROR', sys_created_on: now(-3600 * (i + 1)) }));
db.sys_cluster_state = [
  { system_id: 'app128045.iad3.service-now.com:mockdev001', status: 'online', node_type: 'Application', schedulers: 'any', most_recent_message: '', sys_updated_on: ago(0.2) },
  { system_id: 'app128046.iad3.service-now.com:mockdev002', status: 'online', node_type: 'Application', schedulers: 'any', most_recent_message: 'Semaphore wait high', sys_updated_on: ago(0.5) },
];
setInterval(() => db.sys_cluster_state.forEach((n) => (n.sys_updated_on = now())), 15000).unref();
db.sys_trigger = [
  ...Array.from({ length: 34 }, (_, i) => ({ name: `ASYNC: Business Rule ${i}`, state: '0', next_action: ago(rnd(2, 40)) })),
  ...Array.from({ length: 120 }, (_, i) => ({ name: `Scheduled job ${i}`, state: '0', next_action: ago(-rnd(5, 600)) })),
  ...Array.from({ length: 6 }, (_, i) => ({ name: `Running job ${i}`, state: '1', next_action: ago(1) })),
];
db.sysevent = Array.from({ length: 420 }, (_, i) => ({ name: i % 3 ? 'incident.updated' : 'sn_hr.case.inserted', state: i < 380 ? 'ready' : 'processed' }));
db.sys_email = Array.from({ length: 12 }, (_, i) => ({ subject: `Notification ${i}`, type: i < 9 ? 'send-ready' : 'sent' }));
db.ecc_queue = Array.from({ length: 30 }, (_, i) => ({ agent: 'mid.server.MID1', topic: 'Discovery', queue: i % 2 ? 'output' : 'input', state: 'ready' }));
db.v_cluster_transaction = [
  { url: '/sys_report_template.do?jvar_report_id=abc', user: 'beth.anglin', age: '0:00:41', node: 'mockdev001', session: 'A1B2C3' },
  { url: '/api/now/table/incident?sysparm_limit=10000', user: 'integration.user', age: '0:00:12', node: 'mockdev002', session: 'D4E5F6' },
];
db.sys_query_pattern = [
  { example: 'SELECT task0.`sys_id` FROM task task0 WHERE task0.`short_description` LIKE \'%printer%\'', count: '812', total_execution_time: '1544000', average_execution_time: '1901', last_sighting: ago(3) },
  { example: 'SELECT sys_audit0.* FROM sys_audit sys_audit0 WHERE sys_audit0.`documentkey` = \'…\' ORDER BY sys_audit0.`sys_created_on`', count: '2310', total_execution_time: '990000', average_execution_time: '428', last_sighting: ago(1) },
  { example: 'SELECT cmdb_ci0.`name` FROM cmdb_ci cmdb_ci0 WHERE cmdb_ci0.`sys_class_name` IN (…)', count: '96', total_execution_time: '402000', average_execution_time: '4187', last_sighting: ago(40) },
];
for (const t of ['sys_properties', 'sys_cluster_state', 'sys_trigger', 'sysevent', 'sys_email', 'ecc_queue', 'v_cluster_transaction', 'sys_query_pattern']) for (const r of db[t]) { r.sys_id ||= id(); r.sys_created_on ||= ago(30); }
for (let i = 0; i < 40; i++) db.syslog.push({ sys_id: id(), sys_created_on: ago(rnd(0, 1400)), sys_created_by: 'system', level: '2', source: 'Evaluator', message: `org.mozilla.javascript.EvaluatorException: unexpected token (sys_script.${id().slice(0, 8)}; line ${(rnd(1, 40)) | 0})` });
db.syslog.sort((a, b) => a.sys_created_on.localeCompare(b.sys_created_on));

// ---- encoded queries ----
function fieldValue(row, f) {
  if (!f.includes('.')) return row[f];
  const [ref, sub] = f.split('.');
  const target = (db[REF[ref]] || []).find((r) => r.sys_id === row[ref]);
  return target?.[sub] ?? '';
}
function matches(row, query) {
  if (!query) return true;
  const test = (c) => {
    // gs.minutesAgoStart(N) is evaluated; other javascript: values match everything.
    c = c.replace(/javascript:gs\.minutesAgoStart\((\d+)\)/g, (_, n) => ago(Number(n)));
    if (/javascript:/.test(c)) return true;
    let m;
    if ((m = c.match(/^(\w+)LIKE(.*)$/))) return String(row[m[1]] ?? '').toLowerCase().includes(m[2].toLowerCase());
    if ((m = c.match(/^(\w+)IN(.*)$/))) return m[2].split(',').includes(String(row[m[1]]));
    if ((m = c.match(/^(\w+)!=(.*)$/))) return String(row[m[1]] ?? '') !== m[2];
    if ((m = c.match(/^(\w+)>=(.*)$/))) return String(row[m[1]] ?? '') >= m[2];
    if ((m = c.match(/^(\w+)<(.*)$/))) return String(row[m[1]] ?? '') < m[2];
    if ((m = c.match(/^(\w+)=(.*)$/))) return String(row[m[1]] ?? '') === m[2];
    return true;
  };
  // "^OR" joins alternatives, but "^ORDERBY…" is a sort clause.
  return query.split(/\^(?!OR(?!DERBY))/).filter((c) => c && !c.startsWith('ORDERBY')).every((cond) => cond.split(/\^OR(?!DERBY)/).some(test));
}
function sorter(query) {
  const m = /ORDERBY(DESC)?(\w+)/.exec(query || '');
  const f = m?.[2] || 'name', dir = m?.[1] ? -1 : 1;
  return (a, b) => dir * String(a[f] ?? '').localeCompare(String(b[f] ?? ''));
}
function pick(row, fields) {
  if (!fields) return row;
  return Object.fromEntries(fields.split(',').map((f) => [f, fieldValue(row, f) ?? '']));
}
function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

const sessions = new Map();

http.createServer((req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  if (req.headers.authorization !== AUTH) return send(res, 401, { error: { message: 'User Not Authenticated', detail: 'Required to provide Auth information' }, status: 'failure' });
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const m = url.pathname.match(/^\/api\/now\/table\/(\w+)(?:\/(\w+))?$/);
    if (m) {
      const [, table, sysId] = m;
      // sys_app extends sys_scope; sys_metadata is every application file.
      const rows = table === 'sys_app' ? db.sys_scope
        : table === 'sys_metadata' ? META_TABLES.flatMap((t) => (db[t] || []).filter((r) => r.sys_scope).map((r) => ({ sys_id: r.sys_id, sys_class_name: t, sys_name: displayOf(r), sys_updated_on: r.sys_updated_on, sys_scope: r.sys_scope })))
          : (db[table] ||= []);
      const allValues = url.searchParams.get('sysparm_display_value') === 'all';
      const out1 = (row) => {
        if (!allValues) return pick(row, fields);
        // Every dictionary field, as { value, display_value }.
        const chain = [table, ...(db.sys_db_object.find((o) => o.name === table)?.super_class ? ['sys_metadata'] : [])];
        const names = new Set([...Object.keys(row), ...db.sys_dictionary.filter((d) => chain.includes(d.name)).map((d) => d.element)]);
        return Object.fromEntries([...names].map((f) => {
          const v = row[f] ?? '';
          const ref = db.sys_dictionary.find((d) => chain.includes(d.name) && d.element === f && d.internal_type === 'reference')?.reference;
          const target = ref && (db[ref] || []).find((r) => r.sys_id === v);
          return [f, { value: v, display_value: target ? displayOf(target) : v }];
        }));
      };
      const fields = url.searchParams.get('sysparm_fields');
      let data;
      try { data = body ? JSON.parse(body) : {}; } catch { return send(res, 400, { error: { message: 'Invalid JSON body' } }); }
      if (sysId) {
        const i = rows.findIndex((r) => r.sys_id === sysId);
        if (i < 0) return send(res, 404, { error: { message: 'No Record found', detail: 'Record doesn\'t exist or ACL restricts the record retrieval' } });
        const row = rows[i];
        if (req.method === 'DELETE') { rows.splice(i, 1); capture(table, row, 'DELETE'); res.writeHead(204); return res.end(); }
        if (req.method === 'PATCH' || req.method === 'PUT') {
          Object.assign(row, data, { sys_updated_on: now(), sys_updated_by: 'admin' });
          capture(table, row, 'INSERT_OR_UPDATE');
        }
        return send(res, 200, { result: out1(row) });
      }
      if (req.method === 'POST') {
        if (table === 'sys_update_set' && !data.name) return send(res, 400, { error: { message: 'Name is mandatory' } });
        const row = Object.fromEntries(Object.entries(data).map(([k, v]) => [k, typeof v === 'boolean' ? String(v) : v]));
        Object.assign(row, { sys_id: id(), sys_created_on: now(), sys_updated_on: now(), sys_created_by: 'admin', sys_updated_by: 'admin' });
        if (SCRIPT_TABLES.includes(table) || META_TABLES.includes(table)) row.sys_scope ||= currentApp();
        if (table === 'sys_app') Object.assign(row, { sys_class_name: 'sys_app', vendor: 'Acme' });
        rows.push(row);
        capture(table, row, 'INSERT_OR_UPDATE');
        return send(res, 201, { result: pick(row, fields) });
      }
      const q = url.searchParams.get('sysparm_query') || '';
      const limit = Number(url.searchParams.get('sysparm_limit') || 10000);
      const out = rows.filter((r) => matches(r, q)).sort(sorter(q)).slice(0, limit);
      return send(res, 200, { result: out.map(out1) });
    }
    if (url.pathname === '/sys.scripts.do') {
      if (req.method === 'GET') {
        const sid = id(), ck = id();
        sessions.set(sid, ck);
        res.writeHead(200, { 'Content-Type': 'text/html', 'Set-Cookie': [`JSESSIONID=${sid}; Path=/; HttpOnly`, 'glide_user_route=x; Path=/'] });
        return res.end(`<html><body><form><input name="sysparm_ck" id="sysparm_ck" type="hidden" value="${ck}"/></form></body></html>`);
      }
      const sid = /JSESSIONID=(\w+)/.exec(req.headers.cookie || '')?.[1];
      const form = new URLSearchParams(body);
      if (!sid || sessions.get(sid) !== form.get('sysparm_ck')) { res.writeHead(403); return res.end('Invalid token'); }
      // "Run" the script: echo gs.info/print/warn/error string literals, and write them to the system log.
      const calls = [...form.get('script').matchAll(/gs\.(info|print|warn|error)\(\s*(['"])(.*?)\2/g)];
      for (const [, fn, , text] of calls) log({ warn: 1, error: 2 }[fn] ?? 0, '*** Script', text, 'admin');
      const lines = calls.map((x) => `*** Script: ${x[3]}`);
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end(`<html><body><HR/>[0:00:00.012] Script completed in scope ${form.get('sys_scope')}: script<HR/><PRE>${(lines.length ? lines : ['*** Script: (mock instance) ran ' + form.get('script').length + ' chars']).join('<BR/>')}<BR/></PRE></body></html>`);
    }
    const st = url.pathname.match(/^\/api\/now\/stats\/(\w+)$/);
    if (st) {
      if (!db[st[1]]) return send(res, 400, { error: { message: `Invalid table ${st[1]}` } });
      const rows = db[st[1]].filter((r) => matches(r, url.searchParams.get('sysparm_query') || ''));
      const stats = { count: String(st[1] === 'incident' && !db.incident.length ? 42 : rows.length) };
      const nums = (f) => rows.map((r) => Number(r[f])).filter((n) => !isNaN(n));
      for (const [param, key, fn] of [['sysparm_avg_fields', 'avg', (a) => a.reduce((x, y) => x + y, 0) / (a.length || 1)], ['sysparm_max_fields', 'max', (a) => Math.max(...a)]]) {
        const fs = (url.searchParams.get(param) || '').split(',').filter(Boolean);
        if (fs.length) stats[key] = Object.fromEntries(fs.map((f) => { const a = nums(f); return [f, a.length ? String(fn(a)) : '']; }));
      }
      return send(res, 200, { result: { stats } });
    }
    if (url.pathname === '/xmlstats.do') {
      const mb = (n) => Math.round(n);
      const used = mb(rnd(900, 1500));
      res.writeHead(200, { 'Content-Type': 'text/xml' });
      return res.end(`<?xml version="1.0" encoding="UTF-8"?><xmlstats><system.memory.max>2048</system.memory.max><system.memory.total>1890</system.memory.total><system.memory.in.use>${used}</system.memory.in.use><system.memory.pct.free>${Math.round(100 - (used / 2048) * 100)}</system.memory.pct.free><servlet.uptime>12 Days 4 Hours 31 Minutes</servlet.uptime><servlet.started>${ago(17551)}</servlet.started><servlet.active.sessions>${(rnd(20, 60)) | 0}</servlet.active.sessions><servlet.transactions>${db.syslog_transaction.length}</servlet.transactions><semaphores name="Default"><available>${(rnd(2, 16)) | 0}</available><max>16</max><queue_depth>${(rnd(0, 3)) | 0}</queue_depth></semaphores><scheduler.queue.length>${(rnd(0, 20)) | 0}</scheduler.queue.length><system.threads>${(rnd(180, 260)) | 0}</system.threads></xmlstats>`);
    }
    send(res, 404, { error: { message: 'Requested URI does not represent any resource', detail: url.pathname } });
  });
}).listen(PORT, () => console.log(`Mock ServiceNow instance on http://localhost:${PORT}  (admin / admin)`));
