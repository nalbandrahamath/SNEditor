const { contextBridge, ipcRenderer } = require('electron');

// Each call resolves to the handler's data, or throws an Error with the handler's message.
const call = async (channel, ...args) => {
  const r = await ipcRenderer.invoke(channel, ...args);
  if (r && r.error) throw new Error(r.error);
  return r.data;
};

contextBridge.exposeInMainWorld('sn', {
  tables: () => call('meta:tables'),
  profiles: {
    list: () => call('profiles:list'),
    save: (p) => call('profiles:save', p),
    remove: (id) => call('profiles:remove', id),
  },
  connect: (id) => call('sn:connect', id),
  disconnect: () => call('sn:disconnect'),
  list: (table, opts) => call('sn:list', table, opts),
  get: (table, sysId, fields) => call('sn:get', table, sysId, fields),
  save: (table, sysId, field, content, expected, force) => call('sn:save', table, sysId, field, content, expected, force),
  find: (term) => call('sn:find', term),
  search: (term, tables, scope) => call('sn:search', term, tables, scope),
  run: (script, scope) => call('sn:run', script, scope),
  openInBrowser: (table, sysId) => call('sn:openInBrowser', table, sysId),
  openPath: (p) => call('sn:openPath', p),
  health: (minutes) => call('sn:health', minutes),
  create: (table, opts) => call('sn:create', table, opts),
  templates: () => call('sn:templates'),
  fileTypes: () => call('meta:filetypes'),
  studio: {
    apps: () => call('sn:apps'),
    setApp: (id) => call('sn:setApp', id),
    createApp: (o) => call('sn:createApp', o),
    files: (scope) => call('sn:appFiles', scope),
    schema: (table) => call('sn:schema', table),
    record: (table, sysId) => call('sn:record', table, sysId),
    saveFields: (table, sysId, values, expected, force) => call('sn:saveFields', table, sysId, values, expected, force),
  },
  logs: (opts) => call('sn:logs', opts),
  rest: (method, path, headers, body) => call('sn:rest', method, path, headers, body),
  updateSets: {
    current: () => call('us:current'),
    list: () => call('us:list'),
    set: (id) => call('us:set', id),
    create: (name, description, application) => call('us:create', name, description, application),
    contents: (id) => call('us:contents', id),
  },
  versions: (table, sysId) => call('sn:versions', table, sysId),
  versionField: (versionId, field) => call('sn:versionField', versionId, field),
  counterpart: (profileId, table, sysId, name, field) => call('sn:counterpart', profileId, table, sysId, name, field),
  sync: {
    info: () => call('sync:info'),
    choose: () => call('sync:choose'),
    pull: (scope, tables) => call('sync:pull', scope, tables),
    push: (force) => call('sync:push', force),
    read: (rel) => call('sync:read', rel),
    open: () => call('sync:open'),
  },
  confirm: (message, detail, buttons) => call('dialog:confirm', message, detail, buttons),
  agent: {
    send: (text, context, scope) => call('agent:send', text, context, scope),
    stop: () => call('agent:stop'),
    reset: () => call('agent:reset'),
    settings: () => call('agent:settings'),
    setApiKey: (key) => call('agent:setApiKey', key),
    onEvent: (fn) => ipcRenderer.on('agent:event', (_e, ev) => fn(ev)),
    // The assistant asks the window to run editor tools and approvals; the handler's return value goes back.
    onCall: (fn) => ipcRenderer.on('agent:call', async (_e, { callId, name, input }) => {
      try { ipcRenderer.invoke('agent:call-result', { callId, result: await fn(name, input) }); }
      catch (err) { ipcRenderer.invoke('agent:call-result', { callId, error: err.message || String(err) }); }
    }),
  },
  reviewScript: (payload) => call('advisor:review', payload),
  complete: (payload) => call('ai:complete', payload),
  scan: {
    run: () => call('scan:run'),
    last: () => call('scan:last'),
    summary: () => call('scan:summary'),
    export: (format) => call('scan:export', format),
    onProgress: (fn) => ipcRenderer.on('scan:progress', (_e, d) => fn(d)),
  },
  setInline: (on) => call('agent:setInline', on),
  env: {
    state: () => call('env:state'),
    unlock: () => call('env:unlock'),
  },
  policy: () => call('policy:get'),
  audit: {
    recent: (limit) => call('audit:recent', limit),
    reveal: () => call('audit:reveal'),
  },
  sdk: {
    state: () => call('sdk:state'),
    open: () => call('sdk:open'),
    use: (dir) => call('sdk:use', dir),
    close: () => call('sdk:close'),
    info: () => call('sdk:info'),
    files: () => call('sdk:files'),
    read: (rel) => call('sdk:read', rel),
    write: (rel, content, mtime, force) => call('sdk:write', rel, content, mtime, force),
    reveal: (rel) => call('sdk:reveal', rel),
    run: (command, args, opts) => call('sdk:run', command, args, opts),
    npmInstall: () => call('sdk:npmInstall'),
    init: (o) => call('sdk:init', o),
    stop: (id) => call('sdk:stop', id),
    onStarted: (fn) => ipcRenderer.on('sdk:started', (_e, d) => fn(d)),
    onOutput: (fn) => ipcRenderer.on('sdk:output', (_e, d) => fn(d)),
    onDone: (fn) => ipcRenderer.on('sdk:done', (_e, d) => fn(d)),
  },
  onMenu: (fn) => ipcRenderer.on('menu', (_e, id) => fn(id)),
  updates: {
    state: () => call('update:state'),
    check: () => call('update:check'),
    install: () => call('update:install'),
    open: () => call('update:open'),
    onState: (fn) => ipcRenderer.on('update:state', (_e, s) => fn(s)),
  },
  platform: process.platform,
});
