// ServiceNow REST client used by the main process (no CORS limits here).
const { TABLES } = require('./tables');
const { typeOf } = require('./filetypes');

function normalizeInstance(input) {
  let s = String(input || '').trim().replace(/\/+$/, '');
  if (!s) throw new Error('Instance URL is required');
  if (!/^https?:\/\//i.test(s)) {
    // "dev12345" -> https://dev12345.service-now.com
    s = /\./.test(s) || /^localhost(:\d+)?$/.test(s) ? `https://${s}` : `https://${s}.service-now.com`;
  }
  const u = new URL(s);
  if (u.protocol === 'http:' && !['localhost', '127.0.0.1'].includes(u.hostname)) {
    throw new Error('Use https:// for remote instances');
  }
  return u.origin;
}

const UPDATE_SET_FIELDS = 'sys_id,name,state,description,application,application.name,application.scope,sys_updated_on,sys_created_by';
const clean = (v) => String(v).replace(/\^/g, ' ').trim(); // keep user text from adding encoded-query terms
function checkTable(t) { if (!/^[a-z0-9_]+$/i.test(t || '')) throw new Error(`Bad table name: ${t}`); }

// Reads one field out of a sys_update_version payload (<record_update><table><field>…</field>).
// Tags are looked up with CDATA contents blanked out, so markup inside other fields can't match.
function fieldFromPayload(xml, field) {
  const f = field.replace(/[^\w]/g, '');
  const masked = xml.replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, (m) => '<![CDATA[' + ' '.repeat(m.length - 12) + ']]>');
  const m = new RegExp(`<${f}(?:\\s[^>]*)?>([\\s\\S]*?)</${f}>`).exec(masked);
  if (m) {
    const start = m.index + m[0].indexOf('>') + 1;
    const inner = xml.slice(start, start + m[1].length);
    return /<!\[CDATA\[/.test(inner) ? [...inner.matchAll(/<!\[CDATA\[([\s\S]*?)\]\]>/g)].map((x) => x[1]).join('') : decodeEntities(inner);
  }
  if (new RegExp(`<${f}(?:\\s[^>]*)?/>`).test(masked)) return '';
  return null;
}

// Flattens xmlstats.do into { 'semaphores.Default.available': '4', 'system.memory.in.use': '1200', … }.
// Leaf text and attributes both count; a name attribute becomes part of the path.
function parseStats(xml) {
  const out = {}, stack = [];
  const put = (k, v) => { if (k && v !== '' && Object.keys(out).length < 2000 && !(k in out)) out[k] = decodeEntities(String(v).trim()); };
  for (const m of xml.replace(/<\?[\s\S]*?\?>|<!--[\s\S]*?-->/g, '').matchAll(/<(\/?)([\w.\-:]+)([^>]*?)(\/?)>|([^<]+)/g)) {
    const [, close, tag, attrs, selfClose, text] = m;
    if (text != null) { if (text.trim() && stack.length) put(stack.map((x) => x.key).slice(1).join('.'), text); continue; }
    if (close) { stack.pop(); continue; }
    const at = Object.fromEntries([...(attrs || '').matchAll(/([\w.\-:]+)="([^"]*)"/g)].map((a) => [a[1], a[2]]));
    const key = at.name ? `${tag}.${at.name}` : tag;
    const path = [...stack.map((x) => x.key), key].slice(1).join('.');
    for (const [k, v] of Object.entries(at)) if (k !== 'name') put(`${path}.${k}`, v);
    if (!selfClose) stack.push({ key });
  }
  return out;
}
function decodeEntities(s) {
  return s
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
    .replace(/&amp;/g, '&');
}

// Turns Node/Chromium network failures ("fetch failed", net::ERR_…) into something a person can act on.
function networkError(err, base) {
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') return new Error(`${base} took too long to answer. The instance may be waking up from hibernation; try again in a minute.`);
  const raw = [err?.message, err?.cause?.code, err?.cause?.message].filter(Boolean).join(' ');
  const host = new URL(base).host;
  const known = [
    [/ENOTFOUND|NAME_NOT_RESOLVED|EAI_AGAIN/i, `Can't find ${host}. Check the instance name, and that you're online (and on VPN if the instance needs it).`],
    [/ECONNREFUSED|CONNECTION_REFUSED/i, `${host} refused the connection. Check the instance URL and port.`],
    [/ECONNRESET|CONNECTION_RESET|CONNECTION_CLOSED|EPIPE/i, `The connection to ${host} was dropped. A firewall or proxy may be blocking the app; try again, or check your proxy/VPN.`],
    [/ETIMEDOUT|TIMED_OUT|UND_ERR_CONNECT_TIMEOUT/i, `Timed out connecting to ${host}. Check your network, VPN or proxy.`],
    [/CERT|SSL|TLS|self.signed|issuer certificate/i, `Secure connection to ${host} failed (certificate problem). If your company inspects HTTPS traffic, its root certificate must be trusted by the system.`],
    [/PROXY|TUNNEL/i, `The proxy blocked the connection to ${host}. Check the proxy settings in your system network preferences.`],
    [/INTERNET_DISCONNECTED|NETWORK_CHANGED|ENETUNREACH|ADDRESS_UNREACHABLE/i, `No network route to ${host}. Check that you're online.`],
  ];
  const hit = known.find(([re]) => re.test(raw));
  return new Error(`${hit ? hit[1] : `Couldn't reach ${host}.`}\n(${raw || 'network error'})`);
}

class ServiceNowClient {
  // Electron's net.fetch is set by main.js: it uses the system proxy and trusted certificates like a browser.
  static fetchImpl = (url, init) => fetch(url, init);

  async send(url, init) {
    try { return await ServiceNowClient.fetchImpl(String(url), init); } catch (err) { throw networkError(err, this.base); }
  }

  constructor({ instance, username, password }) {
    this.base = normalizeInstance(instance);
    this.username = String(username || '').trim();
    this.auth = 'Basic ' + Buffer.from(`${this.username}:${password}`).toString('base64');
  }

  async api(path, { method = 'GET', query, body } = {}) {
    const url = new URL(this.base + path);
    if (query) for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== '') url.searchParams.set(k, v);
    const res = await this.send(url, {
      method,
      headers: {
        Authorization: this.auth,
        Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(60000),
    });
    const text = await res.text();
    let json;
    try { json = text ? JSON.parse(text) : {}; } catch { json = null; }
    if (!res.ok) {
      const msg = json?.error?.message || json?.error?.detail || `${res.status} ${res.statusText}`;
      if (res.status === 401) throw new Error(this.authHelp(msg));
      if (res.status === 403) throw new Error(`Access denied (403): ${msg}`);
      throw new Error(msg);
    }
    if (json === null) throw new Error('Instance returned a non-JSON response (is it hibernating or behind SSO?)');
    return json.result;
  }

  // ServiceNow answers every rejected login with the same 401, so list the usual causes.
  authHelp(msg) {
    const tips = [
      /@/.test(this.username)
        ? `"${this.username}" looks like an email. Use the instance's User ID instead (for example admin), not your ServiceNow ID or developer-portal email.`
        : 'Check the User ID and password by logging in to the instance in a browser with the same values.',
      'Personal Developer Instance: the user is admin, and the password is the one under "Manage instance password" on developer.servicenow.com.',
      'Accounts that sign in only through SSO, have multi-factor login, or are locked out can\'t use a password here.',
    ];
    return `ServiceNow rejected the login (401: ${msg}).\n• ${tips.join('\n• ')}`;
  }

  async testConnection() {
    const rows = await this.api('/api/now/table/sys_user', {
      query: { sysparm_query: `user_name=${this.username}`, sysparm_fields: 'sys_id,name,user_name', sysparm_limit: 1 },
    });
    this.userId = rows?.[0]?.sys_id || null;
    return { user: rows?.[0]?.name || this.username };
  }

  // Applications (sys_scope rows). sys_class_name tells custom apps (sys_app) from store apps (sys_store_app).
  listScopes() {
    return this.api('/api/now/table/sys_scope', {
      query: {
        sysparm_fields: 'sys_id,scope,name,version,vendor,sys_class_name,short_description,sys_updated_on',
        sysparm_query: 'ORDERBYname', sysparm_limit: 1000, sysparm_exclude_reference_link: 'true',
      },
    });
  }

  listRecords(table, { scope, filter, limit = 1000 } = {}) {
    checkTable(table);
    const cfg = TABLES.find((t) => t.table === table);
    const type = typeOf(table);
    const display = type?.display || 'name';
    const sub = type?.sub || cfg?.sub;
    const q = [];
    if (scope) q.push(`sys_scope=${scope}`);
    if (filter) q.push(`${display}LIKE${clean(filter)}`);
    q.push(`ORDERBY${display}`);
    const fields = [...new Set(['sys_id', display, 'sys_updated_on', 'active', sub].filter(Boolean))];
    return this.api(`/api/now/table/${table}`, {
      query: { sysparm_query: q.join('^'), sysparm_fields: fields.join(','), sysparm_limit: limit, sysparm_display_value: 'false', sysparm_exclude_reference_link: 'true' },
    }).then((rows) => rows.map((r) => ({ ...r, name: r[display] ?? r.name })));
  }

  // --- Studio ---------------------------------------------------------------------
  // Every file in an application: sys_metadata is the parent of all application file tables.
  async appFiles(scope, limit = 5000) {
    if (!/^[0-9a-z_]+$/i.test(scope || '')) throw new Error('Pick an application');
    const rows = await this.api('/api/now/table/sys_metadata', {
      query: {
        sysparm_query: `sys_scope=${scope}^ORDERBYsys_name`, sysparm_fields: 'sys_id,sys_class_name,sys_name,sys_updated_on',
        sysparm_limit: limit, sysparm_exclude_reference_link: 'true',
      },
    });
    // Labels for classes the editor doesn't know, so they still read well in the explorer.
    const unknown = [...new Set(rows.map((r) => r.sys_class_name))].filter((c) => c && !typeOf(c) && /^\w+$/.test(c));
    let labels = {};
    if (unknown.length) {
      try {
        const objs = await this.api('/api/now/table/sys_db_object', { query: { sysparm_query: `nameIN${unknown.join(',')}`, sysparm_fields: 'name,label', sysparm_limit: unknown.length } });
        labels = Object.fromEntries(objs.map((o) => [o.name, o.label]));
      } catch { /* labels are cosmetic */ }
    }
    return { rows, labels, truncated: rows.length >= limit };
  }

  // Fields of a table, its parents' included: label, type, choices, read-only, mandatory.
  async tableSchema(table) {
    checkTable(table);
    this.schemaCache ||= new Map();
    if (this.schemaCache.has(table)) return this.schemaCache.get(table);
    const chain = [];
    let label = table;
    for (let t = table, i = 0; t && i < 8 && !chain.includes(t); i++) {
      chain.push(t);
      const r = await this.api('/api/now/table/sys_db_object', {
        query: { sysparm_query: `name=${t}`, sysparm_fields: 'name,label,super_class.name', sysparm_limit: 1 },
      });
      if (!r[0]) break;
      if (i === 0) label = r[0].label || table;
      t = r[0]['super_class.name'];
    }
    const dict = await this.api('/api/now/table/sys_dictionary', {
      query: {
        sysparm_query: `nameIN${chain.join(',')}^elementISNOTEMPTY^active=true`,
        sysparm_fields: 'name,element,column_label,internal_type,max_length,read_only,mandatory,reference,choice,default_value',
        sysparm_limit: 2000, sysparm_exclude_reference_link: 'true',
      },
    });
    const val = (v) => (v && typeof v === 'object' ? v.value : v) ?? '';
    // The table's own definition wins over its parents'.
    const rank = (n) => { const i = chain.indexOf(n); return i < 0 ? 99 : i; };
    const fields = {};
    for (const d of dict.sort((a, b) => rank(b.name) - rank(a.name))) {
      fields[d.element] = {
        name: d.element, label: d.column_label || d.element, type: val(d.internal_type) || 'string',
        maxLength: Number(d.max_length) || 0, readOnly: d.read_only === 'true', mandatory: d.mandatory === 'true',
        reference: val(d.reference), choice: Number(d.choice) > 0, defaultValue: d.default_value || '',
      };
    }
    const choiceFields = Object.values(fields).filter((f) => f.choice).map((f) => f.name);
    if (choiceFields.length) {
      try {
        const ch = await this.api('/api/now/table/sys_choice', {
          query: {
            sysparm_query: `nameIN${chain.join(',')}^elementIN${choiceFields.join(',')}^inactive=false^language=en^ORDERBYsequence`,
            sysparm_fields: 'name,element,label,value,sequence', sysparm_limit: 2000,
          },
        });
        for (const c of ch.sort((a, b) => rank(a.name) - rank(b.name))) {
          const f = fields[c.element];
          if (!f) continue;
          f.choices ||= [];
          if (!f.choices.some((x) => x.value === c.value)) f.choices.push({ value: c.value, label: c.label });
        }
      } catch { /* falls back to a text box */ }
    }
    const schema = { table, label, chain, fields };
    this.schemaCache.set(table, schema);
    return schema;
  }

  // A whole record: { field: { value, display } } for every field.
  async getFullRecord(table, sysId) {
    checkTable(table);
    if (!/^[0-9a-f]{32}$/i.test(sysId)) throw new Error('Bad sys_id');
    const r = await this.api(`/api/now/table/${table}/${sysId}`, { query: { sysparm_display_value: 'all', sysparm_exclude_reference_link: 'true' } });
    const out = {};
    for (const [k, v] of Object.entries(r || {})) out[k] = v && typeof v === 'object' ? { value: v.value ?? '', display: v.display_value ?? '' } : { value: v ?? '', display: v ?? '' };
    return out;
  }

  // The application new files are created in: Studio keeps it in the apps.current_app preference.
  async currentAppPref() {
    if (!this.userId) await this.testConnection();
    const rows = await this.api('/api/now/table/sys_user_preference', {
      query: { sysparm_query: `user=${this.userId}^name=apps.current_app`, sysparm_fields: 'sys_id,value', sysparm_limit: 1 },
    });
    return rows[0] || null;
  }
  async setCurrentApp(scopeId) {
    if (!/^([0-9a-f]{32}|global)$/i.test(scopeId)) throw new Error('Pick an application');
    const pref = await this.currentAppPref();
    if (pref) await this.api(`/api/now/table/sys_user_preference/${pref.sys_id}`, { method: 'PATCH', body: { value: scopeId } });
    else await this.api('/api/now/table/sys_user_preference', { method: 'POST', body: { user: this.userId, name: 'apps.current_app', value: scopeId, type: 'string' } });
    return true;
  }
  async createApp({ name, scope, version = '1.0.0', description = '' }) {
    name = String(name || '').trim();
    scope = String(scope || '').trim().toLowerCase();
    if (!name) throw new Error('Name the application');
    if (!/^x_[a-z0-9]+_[a-z0-9_]+$/.test(scope) || scope.length > 18) throw new Error('The scope looks like x_<company code>_<name> and has at most 18 characters, for example x_acme_hr');
    const app = await this.api('/api/now/table/sys_app', {
      method: 'POST', body: { name, scope, version, short_description: description },
      query: { sysparm_fields: 'sys_id,scope,name,version,vendor,sys_class_name,short_description,sys_updated_on', sysparm_exclude_reference_link: 'true' },
    });
    await this.setCurrentApp(app.sys_id);
    return app;
  }
  async companyCode() {
    try {
      const r = await this.api('/api/now/table/sys_properties', { query: { sysparm_query: 'name=glide.appcreator.company.code', sysparm_fields: 'value', sysparm_limit: 1 } });
      return r[0]?.value || '';
    } catch { return ''; }
  }

  async getRecord(table, sysId, fields) {
    return this.api(`/api/now/table/${table}/${sysId}`, {
      query: { sysparm_fields: ['sys_id', 'name', 'sys_updated_on', 'sys_updated_by', 'sys_scope', ...fields].join(',') },
    });
  }

  // Saves one field. Refuses if the record changed on the server since it was opened, unless force.
  saveField(table, sysId, field, content, expectedUpdatedOn, force) {
    return this.saveFields(table, sysId, { [field]: content }, expectedUpdatedOn, force);
  }
  // Saves several fields at once (a form). Same conflict check as saveField.
  async saveFields(table, sysId, values, expectedUpdatedOn, force) {
    checkTable(table);
    if (!values || typeof values !== 'object' || !Object.keys(values).length) throw new Error('Nothing to save');
    for (const k of Object.keys(values)) if (!/^[a-z0-9_]+$/i.test(k) || /^sys_(id|created_on|created_by|updated_on|updated_by|mod_count|class_name)$/.test(k)) throw new Error(`Can't save the field ${k}`);
    if (!force && expectedUpdatedOn) {
      const cur = await this.api(`/api/now/table/${table}/${sysId}`, { query: { sysparm_fields: 'sys_updated_on,sys_updated_by' } });
      if (cur.sys_updated_on !== expectedUpdatedOn) {
        return { conflict: true, serverUpdatedOn: cur.sys_updated_on, serverUpdatedBy: cur.sys_updated_by };
      }
    }
    const rec = await this.api(`/api/now/table/${table}/${sysId}`, {
      method: 'PATCH',
      body: values,
      query: { sysparm_fields: 'sys_id,sys_updated_on,sys_updated_by' },
    });
    return { ok: true, sys_updated_on: rec.sys_updated_on };
  }

  // Quick open: name search across all script tables.
  async findByName(term) {
    const per = await Promise.allSettled(
      TABLES.map((t) =>
        this.api(`/api/now/table/${t.table}`, {
          query: { sysparm_query: `nameLIKE${term}^ORDERBYname`, sysparm_fields: 'sys_id,name', sysparm_limit: 15 },
        }).then((rows) => rows.map((r) => ({ ...r, table: t.table, label: t.label })))
      )
    );
    return per.flatMap((p) => (p.status === 'fulfilled' ? p.value : []));
  }

  // Content search across script fields; returns matching lines per record.
  async searchContent(term, tables, scope) {
    const selected = TABLES.filter((t) => !tables?.length || tables.includes(t.table));
    const lower = term.toLowerCase();
    const per = await Promise.allSettled(
      selected.map(async (t) => {
        const q = t.fields.map((f) => `${f}LIKE${term}`).join('^OR');
        const rows = await this.api(`/api/now/table/${t.table}`, {
          query: {
            sysparm_query: (scope ? `sys_scope=${scope}^` : '') + q,
            sysparm_fields: ['sys_id', 'name', ...t.fields].join(','),
            sysparm_limit: 100,
          },
        });
        return rows.map((r) => {
          const hits = [];
          for (const f of t.fields) {
            String(r[f] || '').split('\n').forEach((line, i) => {
              if (line.toLowerCase().includes(lower) && hits.length < 50) hits.push({ field: f, line: i + 1, text: line.trim().slice(0, 200) });
            });
          }
          return { table: t.table, label: t.label, sys_id: r.sys_id, name: r.name, hits };
        });
      })
    );
    const errors = per.filter((p) => p.status === 'rejected').map((p) => p.reason.message);
    return { results: per.flatMap((p) => (p.status === 'fulfilled' ? p.value : [])), errors };
  }

  // --- Create records ---------------------------------------------------------
  createRecord(table, fields) {
    checkTable(table);
    return this.api(`/api/now/table/${table}`, { method: 'POST', body: fields, query: { sysparm_fields: 'sys_id,name,sys_updated_on,sys_updated_by' } });
  }

  // --- System log ---------------------------------------------------------------
  // Entries from the last `minutes` (the window polls with a short window and drops duplicates).
  listLogs({ minutes = 15, levels, text, source, mine, limit = 200 } = {}) {
    const m = Math.max(1, Math.min(1440, Math.ceil(Number(minutes) || 15)));
    const q = [`sys_created_on>=javascript:gs.minutesAgoStart(${m})`];
    if (levels?.length) q.push(`levelIN${levels.map(Number).join(',')}`);
    if (text) q.push(`messageLIKE${clean(text)}`);
    if (source) q.push(`sourceLIKE${clean(source)}`);
    if (mine) q.push(`sys_created_by=${this.username}`);
    q.push('ORDERBYDESCsys_created_on');
    return this.api('/api/now/table/syslog', {
      query: { sysparm_query: q.join('^'), sysparm_fields: 'sys_id,sys_created_on,level,source,message,sys_created_by', sysparm_limit: Math.min(limit, 1000) },
    });
  }

  // --- Update sets ---------------------------------------------------------------
  // The current update set is a user preference; REST saves go into it like UI saves do.
  async updateSetPref() {
    if (!this.userId) await this.testConnection();
    const rows = await this.api('/api/now/table/sys_user_preference', {
      query: { sysparm_query: `user=${this.userId}^name=sys_update_set`, sysparm_fields: 'sys_id,value', sysparm_limit: 1 },
    });
    return rows[0] || null;
  }
  async currentUpdateSet() {
    const pref = await this.updateSetPref();
    if (pref?.value) {
      try {
        return await this.api(`/api/now/table/sys_update_set/${pref.value}`, { query: { sysparm_fields: UPDATE_SET_FIELDS } });
      } catch { /* deleted or not readable: falls back to Default */ }
    }
    return { sys_id: '', name: 'Default', state: 'in progress' };
  }
  listUpdateSets() {
    return this.api('/api/now/table/sys_update_set', {
      query: { sysparm_query: 'state=in progress^ORDERBYDESCsys_updated_on', sysparm_fields: UPDATE_SET_FIELDS, sysparm_limit: 200 },
    });
  }
  async setUpdateSet(setId) {
    if (!/^[0-9a-f]{32}$/i.test(setId)) throw new Error('Pick an update set');
    const pref = await this.updateSetPref();
    if (pref) await this.api(`/api/now/table/sys_user_preference/${pref.sys_id}`, { method: 'PATCH', body: { value: setId } });
    else await this.api('/api/now/table/sys_user_preference', { method: 'POST', body: { user: this.userId, name: 'sys_update_set', value: setId, type: 'string' } });
    return this.currentUpdateSet();
  }
  async createUpdateSet(name, description = '', application = '') {
    if (!String(name || '').trim()) throw new Error('Name the update set');
    const set = await this.api('/api/now/table/sys_update_set', {
      method: 'POST',
      body: { name: name.trim(), description, state: 'in progress', ...(application ? { application } : {}) },
      query: { sysparm_fields: 'sys_id' },
    });
    return this.setUpdateSet(set.sys_id);
  }
  updateSetContents(setId) {
    if (!/^[0-9a-f]{32}$/i.test(setId)) return [];
    return this.api('/api/now/table/sys_update_xml', {
      query: { sysparm_query: `update_set=${setId}^ORDERBYDESCsys_updated_on`, sysparm_fields: 'sys_id,name,type,target_name,action,sys_updated_on,sys_updated_by', sysparm_limit: 500 },
    });
  }
  // Which update set captured the latest change to a record.
  async lastUpdateFor(table, sysId) {
    const rows = await this.api('/api/now/table/sys_update_xml', {
      query: { sysparm_query: `name=${table}_${sysId}^ORDERBYDESCsys_updated_on`, sysparm_fields: 'update_set,update_set.name', sysparm_limit: 1 },
    });
    return rows[0] ? { sys_id: rows[0].update_set, name: rows[0]['update_set.name'] } : null;
  }

  // --- Versions -------------------------------------------------------------------
  listVersions(table, sysId) {
    checkTable(table);
    return this.api('/api/now/table/sys_update_version', {
      query: { sysparm_query: `name=${table}_${sysId}^ORDERBYDESCsys_recorded_at`, sysparm_fields: 'sys_id,sys_created_on,sys_created_by,state,action,source', sysparm_limit: 100 },
    });
  }
  async versionField(versionId, field) {
    const v = await this.api(`/api/now/table/sys_update_version/${versionId}`, { query: { sysparm_fields: 'payload' } });
    const value = fieldFromPayload(v.payload || '', field);
    if (value === null) throw new Error(`This version doesn't contain the ${field} field.`);
    return value;
  }
  // The same script on this instance: by sys_id first, then by exact name.
  async findCounterpart(table, sysId, name, field) {
    checkTable(table);
    const fields = `sys_id,name,sys_updated_on,sys_updated_by,${field}`;
    try {
      const r = await this.api(`/api/now/table/${table}/${sysId}`, { query: { sysparm_fields: fields } });
      return { ...r, content: r[field] || '', matchedBy: 'sys_id' };
    } catch (err) { if (!/no record|not found|404/i.test(err.message)) throw err; }
    if (!name || name.includes('^')) throw new Error('Not found on this instance.');
    const rows = await this.api(`/api/now/table/${table}`, { query: { sysparm_query: `name=${name}`, sysparm_fields: fields, sysparm_limit: 2 } });
    if (!rows.length) throw new Error(`No ${table} named "${name}" on this instance.`);
    return { ...rows[0], content: rows[0][field] || '', matchedBy: rows.length > 1 ? 'name (first of several)' : 'name' };
  }

  // --- Monitoring -------------------------------------------------------------------
  // Aggregate API: count plus optional avg/max of numeric fields.
  async aggregate(table, query, { avg = [], max = [] } = {}) {
    checkTable(table);
    const r = await this.api(`/api/now/stats/${table}`, {
      query: { sysparm_count: 'true', sysparm_query: query || '', sysparm_avg_fields: avg.join(','), sysparm_max_fields: max.join(',') },
    });
    const st = r?.stats || {};
    const num = (o) => Object.fromEntries(Object.entries(o || {}).map(([k, v]) => [k, Number(v)]));
    return { count: Number(st.count || 0), avg: num(st.avg), max: num(st.max) };
  }
  // xmlstats.do: the node's own counters (memory, semaphores, sessions…). Needs admin.
  async xmlStats() {
    const { res } = await this.sessionFetch('/xmlstats.do', { headers: { Accept: 'text/xml,application/xml' } });
    const text = await res.text();
    if (res.status === 401) throw new Error(this.authHelp('User Not Authenticated'));
    if (!res.ok || !/<xmlstats|<\?xml/i.test(text)) throw new Error(`xmlstats.do is not available (${res.status}); it needs the admin role.`);
    return parseStats(text);
  }

  // --- Raw requests (API explorer) --------------------------------------------------
  // Only this instance, always with this profile's credentials.
  async request(method, path, headers = {}, body = '') {
    method = String(method || 'GET').toUpperCase();
    if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'].includes(method)) throw new Error(`Unsupported method ${method}`);
    if (!/^\/(?!\/)/.test(path || '')) throw new Error('The path must start with / (for example /api/now/table/incident)');
    const url = new URL(this.base + path);
    if (url.origin !== this.base) throw new Error('Requests can only go to the connected instance');
    const h = Object.fromEntries(Object.entries(headers || {}).filter(([k]) => !/^(authorization|cookie|host)$/i.test(k)));
    const started = Date.now();
    const res = await this.send(url, {
      method,
      headers: { Accept: 'application/json', ...(body && !h['Content-Type'] && !h['content-type'] ? { 'Content-Type': 'application/json' } : {}), ...h, Authorization: this.auth },
      body: ['GET', 'HEAD'].includes(method) || !body ? undefined : body,
      signal: AbortSignal.timeout(120000),
    });
    const text = await res.text();
    return { status: res.status, statusText: res.statusText, headers: Object.fromEntries(res.headers), body: text, ms: Date.now() - started };
  }

  // --- Background scripts (sys.scripts.do) ---------------------------------
  // There is no REST API for this; the UI form is driven with a session cookie,
  // the same way the "Scripts - Background" page does it. Requires admin.

  async sessionFetch(path, init = {}, jar = new Map()) {
    let url = new URL(this.base + path);
    let res;
    for (let hop = 0; hop < 6; hop++) {
      res = await this.send(url, {
        ...init,
        redirect: 'manual',
        headers: {
          Authorization: this.auth,
          Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '),
          ...(init.headers || {}),
        },
        signal: AbortSignal.timeout(300000),
      });
      for (const c of res.headers.getSetCookie?.() || []) {
        const [pair] = c.split(';');
        const i = pair.indexOf('=');
        jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
      }
      const loc = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && loc) {
        url = new URL(loc, url);
        if (/login|saml|sso/i.test(url.pathname)) throw new Error('Instance redirected to a login/SSO page; basic auth is not accepted for UI pages on this instance.');
        init = { ...init, method: 'GET', body: undefined };
        continue;
      }
      break;
    }
    return { res, jar };
  }

  async runBackgroundScript(script, scope = 'global') {
    const { res: page, jar } = await this.sessionFetch('/sys.scripts.do');
    const html = await page.text();
    if (page.status === 401) throw new Error(this.authHelp('User Not Authenticated'));
    const ck = html.match(/sysparm_ck[^>]*?value="([^"]+)"/i)?.[1] || html.match(/g_ck\s*=\s*['"]([^'"]+)['"]/)?.[1];
    if (!ck) throw new Error('Could not open Scripts - Background (user needs the admin role, or the instance requires SSO).');

    const form = new URLSearchParams({
      script,
      runscript: 'Run script',
      sysparm_ck: ck,
      sys_scope: scope || 'global',
      record_for_rollback: 'on',
      quota_managed_transaction: 'on',
    });
    const started = Date.now();
    const { res } = await this.sessionFetch(
      '/sys.scripts.do',
      { method: 'POST', body: form.toString(), headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-UserToken': ck } },
      jar
    );
    const out = await res.text();
    if (!res.ok) throw new Error(`Background script failed: ${res.status} ${res.statusText}`);
    const pre = out.match(/<pre[^>]*>([\s\S]*?)<\/pre>/i)?.[1] ?? out.replace(/^[\s\S]*?<body[^>]*>/i, '');
    const text = decodeEntities(pre.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '')).trim();
    return { output: text || '(no output)', ms: Date.now() - started };
  }
}

module.exports = { ServiceNowClient, normalizeInstance, fieldFromPayload };
