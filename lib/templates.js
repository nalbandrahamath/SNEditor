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
};

function build(table, o = {}) {
  const name = String(o.name || '').trim();
  if (!name) throw new Error('Give the record a name');
  const need = FORM[table];
  if (!need) throw new Error(`Creating ${table} records isn't supported here`);
  const target = String(o.targetTable || '').trim();
  if (need.targetTable && !/^[a-z0-9_]+$/i.test(target)) throw new Error('Enter the table it runs on, for example incident');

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
  }
  throw new Error(`No template for ${table}`);
}

module.exports = { build, FORM, CLIENT_TYPES, WHEN };
