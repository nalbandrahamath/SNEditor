// Application file types, grouped the way ServiceNow Studio's Application Explorer groups them.
// display: the field used as the file's name. create: the Create Application File dialog offers it.
// Types whose table is in tables.js open in the code editor; the rest open as a form.
const CATEGORIES = [
  {
    id: 'data', label: 'Data Model', icon: 'database', types: [
      { table: 'sys_db_object', label: 'Tables', display: 'label', sub: 'name', create: true, description: 'A new table in this application. Its name gets the application\'s prefix.' },
    ],
  },
  {
    id: 'forms', label: 'Forms & UI', icon: 'layout', types: [
      { table: 'sys_ui_action', label: 'UI Actions', create: true, description: 'A button, link or context menu item on forms and lists, with a script.' },
      { table: 'sys_ui_policy', label: 'UI Policies', display: 'short_description', create: true, description: 'Makes fields mandatory, read-only or hidden when a condition is met, with optional scripts.' },
      { table: 'sys_ui_page', label: 'UI Pages', create: true, description: 'A custom page built with Jelly HTML, a client script and a processing script.' },
      { table: 'sys_ui_macro', label: 'UI Macros', create: true, description: 'A reusable Jelly component for UI pages and forms.' },
    ],
  },
  {
    id: 'server', label: 'Server Development', icon: 'server-process', types: [
      { table: 'sys_script_include', label: 'Script Includes', create: true, description: 'A reusable server-side class or function. Can be callable from the browser with GlideAjax.' },
      { table: 'sys_script', label: 'Business Rules', create: true, description: 'Server script that runs when records are displayed, inserted, updated, deleted or queried.' },
      { table: 'sys_script_fix', label: 'Fix Scripts', create: true, description: 'A script that runs once, for example to fix data after an upgrade.' },
      { table: 'sysauto_script', label: 'Scheduled Script Executions', create: true, description: 'A server script that runs on a schedule. Created inactive.' },
      { table: 'sysevent_script_action', label: 'Script Actions', create: true, description: 'Server script that runs when an event is fired.' },
      { table: 'sys_ws_definition', label: 'Scripted REST APIs', description: 'A custom REST API. Its resources hold the scripts.' },
      { table: 'sys_ws_operation', label: 'Scripted REST Resources', description: 'One endpoint of a Scripted REST API.' },
    ],
  },
  {
    id: 'client', label: 'Client Development', icon: 'browser', types: [
      { table: 'sys_script_client', label: 'Client Scripts', create: true, description: 'Browser script that runs on a form: onLoad, onChange, onSubmit or onCellEdit.' },
      { table: 'sys_ui_script', label: 'UI Scripts', create: true, description: 'A browser script library you can load on any page.' },
    ],
  },
  {
    id: 'security', label: 'Access Control', icon: 'shield', types: [
      { table: 'sys_user_role', label: 'Roles', create: true, description: 'A role that grants access to the application\'s data and modules.' },
      { table: 'sys_security_acl', label: 'Access Controls', create: true, description: 'Who can read, write, create or delete a table or field. Needs the security_admin role to save.' },
    ],
  },
  {
    id: 'nav', label: 'Navigation', icon: 'list-tree', types: [
      { table: 'sys_app_application', label: 'Application Menus', display: 'title', create: true, description: 'A menu in the navigator that holds the application\'s modules.' },
      { table: 'sys_app_module', label: 'Modules', display: 'title', sub: 'application', description: 'A link in an application menu: a list, a form, a page or a separator.' },
    ],
  },
  {
    id: 'notify', label: 'Notifications', icon: 'mail', types: [
      { table: 'sysevent_email_action', label: 'Notifications', sub: 'collection', description: 'An email sent when a record changes or an event fires.' },
      { table: 'sys_script_email', label: 'Email Scripts', create: true, description: 'A mail script that a notification calls with ${mail_script:name}.' },
      { table: 'sysevent_register', label: 'Events', display: 'event_name', sub: 'table', create: true, description: 'Registers an event name that scripts can fire with gs.eventQueue().' },
    ],
  },
  {
    id: 'portal', label: 'Service Portal', icon: 'window', types: [
      { table: 'sp_widget', label: 'Widgets', create: true, description: 'A portal widget: HTML template, CSS, client controller and server script.' },
      { table: 'sp_page', label: 'Pages', display: 'id', sub: 'title', description: 'A portal page made of widgets.' },
    ],
  },
  {
    id: 'props', label: 'System Properties', icon: 'settings', types: [
      { table: 'sys_properties', label: 'System Properties', create: true, description: 'A setting read with gs.getProperty(). Its name gets the application\'s prefix.' },
    ],
  },
  {
    id: 'tests', label: 'Tests', icon: 'beaker', types: [
      { table: 'sys_atf_test', label: 'Tests', create: true, description: 'An Automated Test Framework test. Add steps in the browser.' },
    ],
  },
];

const FILE_TYPES = CATEGORIES.flatMap((c) => c.types.map((t) => ({ display: 'name', ...t, category: c.id })));
const typeOf = (table) => FILE_TYPES.find((t) => t.table === table);

module.exports = { CATEGORIES, FILE_TYPES, typeOf };
