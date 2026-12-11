// Starting fields for new records, per table. build() returns the body for a Table API POST.
const snake = (s) => String(s).trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'new_record';
const ident = (s) => {
  const id = String(s).trim().replace(/[^A-Za-z0-9_$]+(.)?/g, (_, c) => (c ? c.toUpperCase() : '')).replace(/^[^A-Za-z_$]+/, '');
  return id || 'NewScript';
};

const CLIENT_TYPES = ['onLoad', 'onChange', 'onSubmit', 'onCellEdit'];
const WHEN = ['before', 'after', 'async', 'display'];

function clientScript(type, field) {
  switch (type) {
    case 'onChange':
      return `function onChange(control, oldValue, newValue, isLoading, isTemplate) {\n\tif (isLoading || newValue === '') {\n\t\treturn;\n\t}\n\n\t// ${field || 'field'} changed\n}\n`;
    case 'onSubmit':
      return 'function onSubmit() {\n\t// Return false to stop the form from submitting.\n\treturn true;\n}\n';
    case 'onCellEdit':
      return 'function onCellEdit(sysIDs, table, oldValues, newValue, callback) {\n\tvar saveAndClose = true;\n\tcallback(saveAndClose);\n}\n';
    default:
      return 'function onLoad() {\n\t\n}\n';
  }
}

// Which extra inputs the New record dialog shows for each table.
const FORM = {
  sys_script_include: { clientCallable: true },
  sys_script: { targetTable: true, when: true },
  sys_script_client: { targetTable: true, clientType: true },
  sys_ui_action: { targetTable: true },
  sys_ui_policy: { targetTable: true },
  sys_ui_script: {},
  sys_script_fix: {},
  sysauto_script: {},
  sys_script_email: {},
  sys_ui_page: {},
  sp_widget: {},
  sys_ui_macro: {},
  sysevent_script_action: { eventName: true },
  sys_db_object: { nameLabel: 'Label' },
  sys_properties: { propType: true, value: true },
  sys_user_role: {},
  sys_security_acl: { targetTable: true, operation: true },
  sys_app_application: { nameLabel: 'Title' },
  sysevent_register: { targetTableOptional: true },
  sys_atf_test: {},
};
const OPERATIONS = ['read', 'write', 'create', 'delete'];
const PROP_TYPES = ['string', 'boolean', 'integer', 'choicelist', 'password2'];
// x_acme_hr -> "x_acme_hr_", global -> "u_" (tables and fields); dotted names use "x_acme_hr."
const prefix = (scope, sep) => (scope && scope !== 'global' ? scope + sep : sep === '_' ? 'u_' : '');

function build(table, o = {}) {
  const name = String(o.name || '').trim();
  if (!name) throw new Error('Give the record a name');
  const need = FORM[table];
  if (!need) throw new Error(`Creating ${table} records isn't supported here`);
  const target = String(o.targetTable || '').trim();
  if (need.targetTable && !/^[a-z0-9_]+(\.([a-z0-9_]+|\*))?$/i.test(target)) throw new Error('Enter the table it runs on, for example incident');
  if (need.targetTableOptional && target && !/^[a-z0-9_]+$/i.test(target)) throw new Error('The table name has only letters, digits and _');
  const scope = /^[a-z0-9_]+$/i.test(o.scope || '') ? o.scope : 'global';

  switch (table) {
    case 'sys_script_include': {
      const cls = ident(name);
      const script = o.clientCallable
        ? `var ${cls} = Class.create();\n${cls}.prototype = Object.extendsObject(global.AbstractAjaxProcessor, {\n\n\t// Call from the client with GlideAjax('${cls}') and sysparm_name.\n\texample: function() {\n\t\tvar value = this.getParameter('sysparm_value');\n\t\treturn value;\n\t},\n\n\ttype: '${cls}'\n});\n`
        : `var ${cls} = Class.create();\n${cls}.prototype = {\n\tinitialize: function() {\n\t},\n\n\ttype: '${cls}'\n};\n`;
      return { name: cls, api_name: cls, client_callable: !!o.clientCallable, active: true, script };
    }
    case 'sys_script': {
      const when = WHEN.includes(o.when) ? o.when : 'before';
      return {
        name, collection: target, when, order: 100, active: true, advanced: true, action_insert: true, action_update: true,
        script: `(function executeRule(current, previous /*null when async*/) {\n\n\t// Runs ${when} insert and update on ${target}.\n\n})(current, previous);\n`,
      };
    }
    case 'sys_script_client': {
      const type = CLIENT_TYPES.includes(o.clientType) ? o.clientType : 'onLoad';
      const field = String(o.fieldName || '').trim();
      if (type === 'onChange' && !/^[a-z0-9_]+$/i.test(field)) throw new Error('onChange scripts need the field name to watch');
      return { name, table: target, type, ...(type === 'onChange' ? { field_name: field } : {}), ui_type: '10', active: true, script: clientScript(type, field) };
    }
    case 'sys_ui_action':
      return {
        name, table: target, action_name: snake(name), form_button: true, active: true, order: 100,
        script: `// Runs on the server when someone clicks "${name}".\ncurrent.update();\naction.setRedirectURL(current);\n`,
      };
    case 'sys_ui_policy':
      return {
        short_description: name, name, table: target, active: true, run_scripts: true, conditions: '',
        script_true: 'function onCondition() {\n\t\n}\n', script_false: 'function onCondition() {\n\t\n}\n',
      };
    case 'sys_ui_script':
      return { name, global: false, active: true, script: `(function() {\n\t// ${name}\n})();\n` };
    case 'sys_script_fix':
      return { name, script: `// ${name}\n// Fix scripts run once. Test in a sub-production instance first.\n` };
    case 'sysauto_script':
      // Created inactive so nothing runs before you've finished it.
      return { name, active: false, run_type: 'daily', script: `// ${name}\n` };
    case 'sys_script_email':
      return { name, script: '(function runMailScript(current, template, email, email_action, event) {\n\n\ttemplate.print("");\n\n})(current, template, email, email_action, event);\n' };
    case 'sys_ui_page':
      return {
        name: snake(name),
        html: '<?xml version="1.0" encoding="utf-8" ?>\n<j:jelly trim="false" xmlns:j="jelly:core" xmlns:g="glide" xmlns:j2="null" xmlns:g2="null">\n\t<h1>' + name.replace(/[<&]/g, '') + '</h1>\n</j:jelly>\n',
        client_script: '', processing_script: '',
      };
    case 'sp_widget':
      return {
        name, id: snake(name),
        template: '<div class="panel panel-default">\n\t<div class="panel-body">{{c.data.message}}</div>\n</div>\n',
        css: '', client_script: 'api.controller = function() {\n\tvar c = this;\n};\n',
        script: '(function() {\n\tdata.message = "Hello";\n})();\n', link: '',
      };
    case 'sys_ui_macro':
      return {
        name: snake(name), active: true,
        xml: '<?xml version="1.0" encoding="utf-8" ?>\n<j:jelly trim="false" xmlns:j="jelly:core" xmlns:g="glide" xmlns:j2="null" xmlns:g2="null">\n\t\n</j:jelly>\n',
      };
    case 'sysevent_script_action': {
      const ev = String(o.eventName || '').trim();
      if (!/^[\w.]+$/.test(ev)) throw new Error('Enter the event name, for example incident.assigned');
      return { name, event_name: ev, active: true, order: 100, script: `// Runs when ${ev} fires. event.parm1 and event.parm2 hold the event parameters.\n` };
    }
    case 'sys_db_object': {
      const p = prefix(scope, '_');
      let tname = snake(name);
      if (!tname.startsWith(p)) tname = p + tname;
      if (tname.length > 80) throw new Error('That table name is too long');
      return { label: name, name: tname, create_access_controls: true, is_extendable: false };
    }
    case 'sys_properties': {
      const p = prefix(scope, '.');
      const pname = /\./.test(name) || !p ? name.replace(/\s+/g, '_').toLowerCase() : p + snake(name);
      const type = PROP_TYPES.includes(o.propType) ? o.propType : 'string';
      return { name: pname, type, value: String(o.value ?? ''), description: '' };
    }
    case 'sys_user_role': {
      const p = prefix(scope, '.');
      const rname = p && !name.startsWith(p) ? p + snake(name) : snake(name);
      return { name: rname, description: '' };
    }
    case 'sys_security_acl': {
      const op = OPERATIONS.includes(o.operation) ? o.operation : 'read';
      // Created inactive: an ACL with no roles or conditions would let everyone in.
      return { name: target, operation: op, type: 'record', active: false, admin_overrides: true, description: name, advanced: true, script: 'answer = false;\n' };
    }
    case 'sys_app_application':
      return { title: name, active: true, order: 100 };
    case 'sysevent_register': {
      const p = prefix(scope, '.');
      const ev = p && !name.startsWith(p) ? p + name.replace(/\s+/g, '_').toLowerCase() : name.replace(/\s+/g, '_').toLowerCase();
      return { event_name: ev, ...(target ? { table: target } : {}), queue: '', description: '' };
    }
    case 'sys_atf_test':
      return { name, active: true, description: '' };
  }
  throw new Error(`No template for ${table}`);
}

module.exports = { build, FORM, CLIENT_TYPES, WHEN, OPERATIONS, PROP_TYPES };
