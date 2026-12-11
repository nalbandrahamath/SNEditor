// Script-bearing tables the editor knows about.
// fields: the script fields that can be opened as editor tabs.
// sub: an extra column shown next to the record name (e.g. the table a rule runs on).
const TABLES = [
  { table: 'sys_script_include', label: 'Script Includes', fields: ['script'] },
  { table: 'sys_script', label: 'Business Rules', fields: ['script'], sub: 'collection' },
  { table: 'sys_script_client', label: 'Client Scripts', fields: ['script'], sub: 'table' },
  { table: 'sys_ui_action', label: 'UI Actions', fields: ['script'], sub: 'table' },
  { table: 'sys_ui_script', label: 'UI Scripts', fields: ['script'] },
  { table: 'sys_ui_policy', label: 'UI Policies', fields: ['script_true', 'script_false'], sub: 'table' },
  { table: 'sys_script_fix', label: 'Fix Scripts', fields: ['script'] },
  { table: 'sysauto_script', label: 'Scheduled Jobs', fields: ['script'] },
  { table: 'sys_ws_operation', label: 'Scripted REST Resources', fields: ['operation_script'], sub: 'web_service_definition' },
  { table: 'sys_script_email', label: 'Mail Scripts', fields: ['script'] },
  { table: 'sys_ui_page', label: 'UI Pages', fields: ['html', 'client_script', 'processing_script'] },
  { table: 'sp_widget', label: 'Service Portal Widgets', fields: ['template', 'css', 'client_script', 'script', 'link'] },
  { table: 'sys_ui_macro', label: 'UI Macros', fields: ['xml'] },
  { table: 'sysevent_script_action', label: 'Script Actions', fields: ['script'], sub: 'event_name' },
  { table: 'sys_security_acl', label: 'Access Controls', fields: ['script'], sub: 'operation' },
];

const FIELD_LANGUAGE = {
  html: 'xml', // UI page HTML is Jelly XML
  xml: 'xml', // UI macros
  template: 'html',
  css: 'scss',
};

function languageFor(field) {
  return FIELD_LANGUAGE[field] || 'javascript';
}

module.exports = { TABLES, languageFor };
