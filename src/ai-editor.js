/* global monaco, sn, state, editor, $, setStatus, sendToAssistant, toggleAssistant, hooks, sdkState, typeLabel */
'use strict';

// ===================== AI in the editor =====================
// 1) Inline ghost-text completions (opt-in; a small fast model; Tab accepts).
// 2) Right-click AI actions that hand a focused task to the assistant.
const aiInline = { on: false, allowed: true, inflight: 0, lastError: 0 };

async function refreshInlineSetting() {
  try {
    const s = await sn.agent.settings();
    aiInline.allowed = !!s.inlineAllowed;
    aiInline.on = !!s.inline && aiInline.allowed;
    const box = $('#ai-inline');
    box.checked = aiInline.on;
    box.disabled = !aiInline.allowed;
    $('#ai-policy-note').textContent = !s.aiEnabled ? 'AI features are turned off by your organization’s policy.'
      : !s.inlineAllowed ? 'Inline completions are turned off by your organization’s policy.' : 'Completions use Claude Haiku and send the code around the cursor.';
  } catch { /* ignore */ }
}

function tabKindLabel(t) {
  if (!t) return '';
  if (t.kind === 'local') return /\.now\.ts$/.test(t.path) ? 'ServiceNow SDK Fluent metadata file' : 'ServiceNow SDK project source file';
  if (t.kind === 'bg') return 'background script';
  if (t.kind === 'record') return `${typeLabel(t.table)} (${t.table}.${t.field})`;
  return '';
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function registerInline() {
  const provider = {
    async provideInlineCompletions(model, position, context, token) {
      const forced = aiInline.force;
      aiInline.force = false;
      if (!aiInline.on && !forced) return { items: [] };
      const t = state.tabs.find((x) => x.model === model);
      if (!t || t.kind === 'resp' || t.kind === 'rest') return { items: [] };
      // Automatic triggers wait for a pause in typing; explicit ones (⌥\) go at once.
      if (!forced && context.triggerKind === monaco.languages.InlineCompletionTriggerKind.Automatic) {
        await sleep(650);
        if (token.isCancellationRequested) return { items: [] };
        const line = model.getLineContent(position.lineNumber);
        if (line.slice(position.column - 1).trim().length > 2) return { items: [] }; // mid-line: stay quiet
        if (!line.slice(0, position.column - 1).trim() && position.lineNumber > 1 && !model.getLineContent(position.lineNumber - 1).trim()) return { items: [] };
      }
      const full = model.getFullModelRange();
      const prefix = model.getValueInRange({ startLineNumber: 1, startColumn: 1, endLineNumber: position.lineNumber, endColumn: position.column });
      const suffix = model.getValueInRange({ startLineNumber: position.lineNumber, startColumn: position.column, endLineNumber: full.endLineNumber, endColumn: full.endColumn });
      aiInline.inflight++;
      try {
        const r = await sn.complete({ prefix, suffix, language: model.getLanguageId(), filename: t.path || t.name, kind: tabKindLabel(t) });
        if (token.isCancellationRequested || !r?.text) return { items: [] };
        return { items: [{ insertText: r.text, range: new monaco.Range(position.lineNumber, position.column, position.lineNumber, position.column) }] };
      } catch (err) {
        if (Date.now() - aiInline.lastError > 30000) { setStatus(`AI completion: ${err.message}`, 'error'); aiInline.lastError = Date.now(); }
        return { items: [] };
      } finally { aiInline.inflight--; }
    },
    freeInlineCompletions() {},
    disposeInlineCompletions() {},
  };
  monaco.languages.registerInlineCompletionsProvider(['javascript', 'typescript', 'html', 'xml', 'css', 'scss', 'json'], provider);
  editor.updateOptions({ inlineSuggest: { enabled: true, mode: 'subwordSmart' } });
}

// ---------- right-click AI actions ----------
function selectionRef(ed) {
  const sel = ed.getSelection();
  const t = state.active;
  const where = t?.kind === 'local' ? `the SDK project file ${t.path}` : 'my active tab';
  return sel && !sel.isEmpty() ? `lines ${sel.startLineNumber}-${sel.endLineNumber} of ${where}` : where;
}
const AI_ACTIONS = [
  { id: 'explain', label: 'AI: Explain', prompt: (r) => `Explain ${r} step by step. Point out anything surprising or risky.` },
  { id: 'fix', label: 'AI: Fix or Improve', prompt: (r) => `Find bugs, performance problems and ServiceNow anti-patterns in ${r}, then fix them in the editor. Keep behavior the same unless something is clearly a bug, and list what you changed.` },
  { id: 'security', label: 'AI: Security Review', prompt: (r) => `Do a security review of ${r}: injection (encoded queries built from input, gs.eval, GlideRecord with user input), ACL bypass (GlideRecord vs GlideRecordSecure, setWorkflow(false)), client-callable exposure, secrets in code, and data leaks in logs. Rank findings by severity with concrete fixes.` },
  { id: 'jsdoc', label: 'AI: Add Documentation', prompt: (r) => `Add clear JSDoc comments to the functions in ${r}. Don't change the code itself.` },
  { id: 'test', label: 'AI: Generate Tests', prompt: (r) => `Write tests for ${r}. For an SDK project, follow the SDK's documented way to write ATF tests in Fluent (look it up with sdk_docs) and add them as a new .now.ts file. Otherwise write an ATF "Run Server Side Validation Script" test script that covers the main paths and edge cases, and show it to me.` },
  { id: 'fluent', label: 'AI: Convert to Fluent (SDK)', prompt: () => 'Convert the script in my active tab into Fluent source in my open ServiceNow SDK project. Look up the matching Fluent API with sdk_docs first, read the project structure, then write the new .now.ts file (and a server module if the script is long). Run a build and fix any errors.', when: () => state.active?.kind === 'record' && !!sdkState.project },
];
function registerActions() {
  AI_ACTIONS.forEach((a, i) => {
    editor.addAction({
      id: `sn.ai.${a.id}`,
      label: a.label,
      contextMenuGroupId: '0_ai',
      contextMenuOrder: i,
      run: (ed) => {
        if (a.when && !a.when()) { setStatus(a.id === 'fluent' ? 'Open a record script and an SDK project first' : 'Not available here', 'error'); return; }
        toggleAssistant(true);
        sendToAssistant(a.prompt(selectionRef(ed)));
      },
    });
  });
  // ⌥\ asks for a completion right now, even with automatic completions off.
  editor.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.Backslash, async () => {
    if (!aiInline.allowed) { setStatus('Inline completions are turned off by policy', 'error'); return; }
    aiInline.force = true;
    editor.trigger('ai', 'editor.action.inlineSuggest.trigger', {});
  });
}

$('#ai-inline').addEventListener('change', async (e) => {
  try { await sn.setInline(e.target.checked); aiInline.on = e.target.checked; setStatus(e.target.checked ? 'Inline AI completions on' : 'Inline AI completions off', 'ok'); } catch (err) { setStatus(err.message, 'error'); }
});
$('#ai-gear').addEventListener('click', refreshInlineSetting);
hooks.init.push(() => { registerInline(); registerActions(); refreshInlineSetting(); });
