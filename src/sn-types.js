// Minimal type declarations for ServiceNow globals, used for autocomplete and hover docs in Monaco.
window.SN_TYPES = `
/** Server-side record access. */
declare class GlideRecord {
  constructor(tableName: string);
  /** Adds a filter condition. */
  addQuery(field: string, value: any): GlideQueryCondition;
  addQuery(field: string, operator: string, value: any): GlideQueryCondition;
  /** Adds an encoded query string, e.g. 'active=true^priority=1'. */
  addEncodedQuery(query: string): void;
  addActiveQuery(): GlideQueryCondition;
  addNullQuery(field: string): GlideQueryCondition;
  addNotNullQuery(field: string): GlideQueryCondition;
  orderBy(field: string): void;
  orderByDesc(field: string): void;
  setLimit(n: number): void;
  /** Runs the query. */
  query(): void;
  /** Moves to the next record; returns false when there are no more. */
  next(): boolean;
  hasNext(): boolean;
  /** Loads one record by sys_id, or by field/value. */
  get(sysIdOrField: string, value?: any): boolean;
  getValue(field: string): string;
  setValue(field: string, value: any): void;
  getDisplayValue(field?: string): string;
  getUniqueValue(): string;
  getTableName(): string;
  getRowCount(): number;
  getEncodedQuery(): string;
  getLink(noStack?: boolean): string;
  initialize(): void;
  newRecord(): void;
  insert(): string;
  update(reason?: string): string;
  updateMultiple(): void;
  deleteRecord(): boolean;
  deleteMultiple(): void;
  isNewRecord(): boolean;
  isValidRecord(): boolean;
  isValidField(field: string): boolean;
  canRead(): boolean; canWrite(): boolean; canCreate(): boolean; canDelete(): boolean;
  setWorkflow(enabled: boolean): void;
  autoSysFields(enabled: boolean): void;
  setAbortAction(abort: boolean): void;
  chooseWindow(first: number, last: number): void;
  operation(): string;
  changes(): boolean;
  sys_id: any;
  [field: string]: any;
}
declare class GlideRecordSecure extends GlideRecord {}
declare interface GlideQueryCondition {
  addCondition(field: string, operator: string, value?: any): GlideQueryCondition;
  addOrCondition(field: string, operator: string, value?: any): GlideQueryCondition;
}
declare class GlideAggregate extends GlideRecord {
  addAggregate(agg: 'COUNT' | 'SUM' | 'MIN' | 'MAX' | 'AVG', field?: string): void;
  getAggregate(agg: string, field?: string): string;
  groupBy(field: string): void;
}
declare class GlideDateTime {
  constructor(value?: string | GlideDateTime);
  getValue(): string; getDisplayValue(): string; getNumericValue(): number;
  addSeconds(n: number): void; addDaysUTC(n: number): void; addMonthsUTC(n: number): void;
  before(gdt: GlideDateTime): boolean; after(gdt: GlideDateTime): boolean; compareTo(gdt: GlideDateTime): number;
  getDate(): any; setValue(v: any): void;
}
declare class GlideDuration { constructor(v?: any); getDisplayValue(): string; }
declare class GlideElement { getValue(): string; getDisplayValue(): string; changes(): boolean; changesTo(v: any): boolean; changesFrom(v: any): boolean; nil(): boolean; toString(): string; getRefRecord(): GlideRecord; }
declare interface GlideSystem {
  /** Writes to the system log (and to the background script output). */
  info(message: string, ...args: any[]): void;
  warn(message: string, ...args: any[]): void;
  error(message: string, ...args: any[]): void;
  debug(message: string, ...args: any[]): void;
  /** Prints to background script output. */
  print(message: any): void;
  log(message: string, source?: string): void;
  addInfoMessage(message: string): void;
  addErrorMessage(message: string): void;
  getProperty(name: string, fallback?: any): string;
  setProperty(name: string, value: string): void;
  getUserID(): string; getUserName(): string; getUserDisplayName(): string; getUser(): any;
  hasRole(role: string): boolean;
  nil(value: any): boolean;
  now(): string; nowDateTime(): string; nowNoTZ(): string;
  getMessage(key: string, args?: any[]): string;
  eventQueue(name: string, record: GlideRecord, parm1?: string, parm2?: string, queue?: string): void;
  include(name: string): void;
  generateGUID(): string;
  getSession(): any;
  tableExists(table: string): boolean;
  sleep(ms: number): void;
  urlEncode(s: string): string; urlDecode(s: string): string;
  base64Encode(s: string): string; base64Decode(s: string): string;
}
declare const gs: GlideSystem;
/** The record being processed (business rules, UI actions). */
declare const current: GlideRecord;
/** The record before the current change (update business rules). */
declare const previous: GlideRecord;
declare const action: any;
declare const g_scratchpad: any;
declare const request: any, response: any;
declare const answer: any;
declare const email: any, template: any, email_action: any, event: any;
declare const $sp: any;
declare const data: any, input: any, options: any;

declare const Class: { create(): any };
declare class AbstractAjaxProcessor {
  getParameter(name: string): string;
  newItem(name: string): any;
}
declare namespace global { const AbstractAjaxProcessor: any; }
declare class GlideAjax {
  constructor(scriptInclude: string);
  addParam(name: string, value: any): void;
  getXML(callback: (response: any) => void): void;
  getXMLAnswer(callback: (answer: string) => void): void;
}
declare class JSUtil { static nil(v: any): boolean; static notNil(v: any): boolean; static has(v: any): boolean; }
declare class ArrayUtil { contains(a: any[], v: any): boolean; unique(a: any[]): any[]; indexOf(a: any[], v: any): number; }
declare class GlideFilter { static checkRecord(gr: GlideRecord, filter: string): boolean; }
declare namespace sn_ws {
  class RESTMessageV2 {
    constructor(name?: string, method?: string);
    setEndpoint(url: string): void; setHttpMethod(m: string): void;
    setRequestHeader(n: string, v: string): void; setRequestBody(b: string): void;
    setBasicAuth(u: string, p: string): void; setStringParameterNoEscape(n: string, v: string): void;
    execute(): RESTResponseV2; executeAsync(): RESTResponseV2;
  }
  interface RESTResponseV2 { getStatusCode(): number; getBody(): string; getHeader(n: string): string; haveError(): boolean; getErrorMessage(): string; }
}

/* ---- Client side ---- */
declare interface GlideForm {
  getValue(field: string): string;
  setValue(field: string, value: any, displayValue?: string): void;
  clearValue(field: string): void;
  setMandatory(field: string, mandatory: boolean): void;
  setDisplay(field: string, display: boolean): void;
  setVisible(field: string, visible: boolean): void;
  setReadOnly(field: string, readOnly: boolean): void;
  showFieldMsg(field: string, message: string, type?: 'info' | 'error', scroll?: boolean): void;
  hideFieldMsg(field: string, clearAll?: boolean): void;
  addInfoMessage(message: string): void;
  addErrorMessage(message: string): void;
  clearMessages(): void;
  getReference(field: string, callback: (gr: any) => void): void;
  getTableName(): string;
  getUniqueValue(): string;
  isNewRecord(): boolean;
  save(): void; submit(action?: string): void;
  addOption(field: string, value: string, label: string, index?: number): void;
  clearOptions(field: string): void;
  removeOption(field: string, value: string): void;
  getActionName(): string;
}
declare const g_form: GlideForm;
declare const g_user: { userName: string; userID: string; firstName: string; lastName: string; hasRole(role: string): boolean; hasRoleExactly(role: string): boolean };
declare const g_list: any;
declare const isLoading: boolean;
declare const newValue: string, oldValue: string;
declare const control: any;
declare function getMessage(key: string): string;
`;
