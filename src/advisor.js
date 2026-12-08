/* global monaco, sn, state, editor, el, icon, $, debounce, cfgOf, commands, keymap, setStatus, selectPanelTab,
   analyzeScript, scriptKind, sendToAssistant */
'use strict';

// ===================== Best-practice advisor =====================
// Instant rule checks on every edit, plus an optional Claude review. Findings show as squiggles
// with hover explanations, in the Advice tab, and as quick fixes (⌘. on a squiggle).

const RULE_OWNER = 'sn-rules';
const AI_OWNER = 'sn-claude';
const SEV = { high: 'Warning', medium: 'Warning', low: 'Info' };
const adv = { aiBusy: false };

const activeTab = () => (state.active?.model ? state.active : null);
const ctxFor = (tab) => ({
  kind: scriptKind(tab.kind === 'bg' ? 'background' : tab.table, tab.field, tab.model.getLanguageId()),
  table: tab.kind === 'bg' ? 'background' : tab.table,
  field: tab.field,
});

// ---------- rule checks ----------
function runRules(tab) {
  if (!tab || tab.model.isDisposed()) return;
  const model = tab.model;
  const findings = analyzeScript(model.getValue(), ctxFor(tab));
  tab.ruleFindings = findings.map((f) => {
    const s = model.getPositionAt(f.start), e = model.getPositionAt(Math.max(f.end, f.start + 1));
    return { ...f, source: 'rule', range: new monaco.Range(s.lineNumber, s.column, e.lineNumber, e.column) };
  });
  monaco.editor.setModelMarkers(model, RULE_OWNER, tab.ruleFindings.map(toMarker));
}

function toMarker(f) {
  return {
    severity: monaco.MarkerSeverity[SEV[f.severity]],
    message: `${f.title}\n\n${f.advice}`,
    source: f.source === 'claude' ? 'Claude review' : 'SN best practice',
    code: f.rule || f.category,
    startLineNumber: f.range.startLineNumber, startColumn: f.range.startColumn,
    endLineNumber: f.range.endLineNumber, endColumn: f.range.endColumn,
  };
}

// ---------- Claude review ----------
// Findings are tracked with decorations so they stay on the right lines while you keep typing.
function aiFindingsNow(tab) {
  if (!tab.aiFindings) return [];
  return tab.aiFindings.flatMap((f) => {
    const r = tab.model.getDecorationRange(f.deco);
    if (!r) return [];
    const line = r.startLineNumber, endLine = Math.max(line, r.endLineNumber);
    const range = new monaco.Range(line, tab.model.getLineFirstNonWhitespaceColumn(line) || 1, endLine, tab.model.getLineMaxColumn(endLine));
    return [{ ...f, range }];
  });
}
function refreshAiMarkers(tab) {
  if (!tab || tab.model.isDisposed()) return;
  monaco.editor.setModelMarkers(tab.model, AI_OWNER, aiFindingsNow(tab).map(toMarker));
}

async function reviewWithClaude(auto = false) {
  const tab = activeTab();
  if (!tab || adv.aiBusy) return;
  const ctx = ctxFor(tab);
  if (ctx.kind === 'none') { if (!auto) setStatus('Claude reviews JavaScript fields', 'error'); return; }
  const code = tab.model.getValue();
  if (!code.trim()) return;
  if (auto && code === tab.aiReviewedText) return;
  if (code.length > 60000) { if (!auto) setStatus('Script too long for a review (60,000 characters max)', 'error'); return; }
  adv.aiBusy = true; adv.aiError = null; tab.aiReviewedText = code;
  renderAdvice();
  try {
    const findings = await sn.reviewScript({
      code,
      label: tab.kind === 'bg' ? 'Background script' : (cfgOf(tab.table)?.label || tab.table).replace(/s$/, ''),
      name: tab.name, field: tab.field || 'script', kind: ctx.kind,
      ruleFindings: (tab.ruleFindings || []).map((f) => ({ line: f.range.startLineNumber, title: f.title })),
    });
    if (tab.model.isDisposed()) return;
    const old = (tab.aiFindings || []).map((f) => f.deco);
    const decos = tab.model.deltaDecorations(old, findings.map((f) => ({
      range: new monaco.Range(f.line, 1, f.end_line, 1),
      options: { stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges },
    })));
    tab.aiFindings = findings.map((f, i) => ({ ...f, source: 'claude', deco: decos[i] }));
    tab.aiReviewedAt = new Date();
    refreshAiMarkers(tab);
    if (!auto) setStatus(findings.length ? `Claude found ${findings.length} thing${findings.length > 1 ? 's' : ''} to improve` : 'Claude found nothing to improve', 'ok');
  } catch (err) {
    adv.aiError = err.message;
    tab.aiReviewedText = null;
    if (!auto) setStatus('Claude review failed', 'error');
  } finally {
    adv.aiBusy = false;
    renderAdvice();
  }
}
commands.review = () => { selectPanelTab('advice'); reviewWithClaude(false); };
keymap['shift+r'] = 'review';

// ---------- Advice tab ----------
function allFindings(tab) {
  if (!tab) return [];
  const list = [...(tab.ruleFindings || []), ...aiFindingsNow(tab)];
  const rank = { high: 0, medium: 1, low: 2 };
  return list.sort((a, b) => a.range.startLineNumber - b.range.startLineNumber || rank[a.severity] - rank[b.severity]);
}

function applyFix(tab, f) {
  const m = tab.model;
  const s = m.getPositionAt(f.fix.start), e = m.getPositionAt(f.fix.end);
  m.pushStackElement();
  m.pushEditOperations([], [{ range: new monaco.Range(s.lineNumber, s.column, e.lineNumber, e.column), text: f.fix.text }], () => null);
  m.pushStackElement();
  editor.focus();
}
function askAssistant(f) {
  const lines = f.range.startLineNumber === f.range.endLineNumber ? `line ${f.range.startLineNumber}` : `lines ${f.range.startLineNumber}-${f.range.endLineNumber}`;
  sendToAssistant(`Fix this best-practice issue in my active tab (${lines}): ${f.title}. ${f.advice}`);
}
function reveal(f) {
  editor.revealRangeInCenter(f.range);
  editor.setSelection(f.range);
  editor.focus();
}

function renderAdvice() {
  const tab = activeTab();
  const list = allFindings(tab);
  const box = $('#advice');
  const sevIcon = { high: 'warning', medium: 'warning', low: 'info' };
  const kind = tab ? ctxFor(tab).kind : 'none';

  const head = el('div', { class: 'adv-head' },
    tab ? el('span', {}, el('b', {}, tab.name), kind !== 'none' ? ` · ${kind}-side script` : ' · not JavaScript') : el('span', { class: 'muted' }, 'Open a script to get best-practice advice as you type.'),
    adv.aiBusy ? el('span', { class: 'adv-busy' }, icon('loading', 'codicon-modifier-spin'), ' Claude is reviewing…')
      : tab?.aiReviewedAt ? el('span', { class: 'muted small' }, `Claude reviewed at ${tab.aiReviewedAt.toLocaleTimeString()}`) : null);
  const rows = list.map((f) =>
    el('div', { class: `adv-item sev-${f.severity}`, onclick: () => reveal(f) },
      el('div', { class: 'adv-line' },
        icon(sevIcon[f.severity], 'sev'),
        el('span', { class: 'ln' }, `Ln ${f.range.startLineNumber}`),
        el('span', { class: 'title' }, f.title),
        el('span', { class: `src ${f.source}` }, f.source === 'claude' ? 'Claude' : 'Rule'),
        el('span', { class: 'adv-actions' },
          f.fix ? el('button', { title: 'Apply the suggested fix', onclick: (e) => { e.stopPropagation(); applyFix(tab, f); } }, icon('lightbulb-autofix'), ' Fix') : null,
          el('button', { title: 'Ask the assistant to fix it', onclick: (e) => { e.stopPropagation(); askAssistant(f); } }, icon('sparkle'), ' Ask'))),
      el('div', { class: 'adv-text' }, f.advice)));
  const empty = tab && !list.length && kind !== 'none'
    ? el('div', { class: 'adv-empty' }, icon('pass'), ' No best-practice issues found by the rule checker.', el('span', { class: 'muted' }, tab.aiReviewedAt ? ' Claude agrees.' : ' Press Review with Claude for a deeper look.'))
    : null;
  box.replaceChildren(...[head, adv.aiError ? el('div', { class: 'ai-error' }, adv.aiError) : null, ...rows, empty].filter(Boolean));

  const n = list.length;
  $('#advice-count').textContent = n ? n : '';
  const sb = $('#sb-advice');
  sb.hidden = !tab || kind === 'none';
  const high = list.filter((f) => f.severity === 'high').length;
  sb.replaceChildren(icon(n ? 'lightbulb' : 'pass'), n ? ` ${n} tip${n > 1 ? 's' : ''}` : ' Best practices OK');
  sb.classList.toggle('has-high', high > 0);
}

// ---------- editor hooks ----------
const autoReview = debounce(() => { if ($('#ai-advice-auto').checked) reviewWithClaude(true); }, 5000);
const onEdit = debounce(() => { runRules(activeTab()); refreshAiMarkers(activeTab()); renderAdvice(); }, 300);

function hookEditor() {
  if (!editor) return setTimeout(hookEditor, 300);
  editor.onDidChangeModel(() => { const t = activeTab(); runRules(t); refreshAiMarkers(t); renderAdvice(); });
  editor.onDidChangeModelContent(() => { onEdit(); autoReview(); });

  // Quick fixes (⌘. or the light bulb) for the squiggles.
  const askCmd = editor.addCommand(0, (_accessor, f) => askAssistant(f));
  for (const lang of ['javascript', 'html', 'xml', 'scss']) {
    monaco.languages.registerCodeActionProvider(lang, {
      provideCodeActions(model, range, context) {
        const tab = state.tabs.find((t) => t.model === model);
        if (!tab) return { actions: [], dispose() {} };
        const actions = [];
        for (const f of allFindings(tab)) {
          const hit = context.markers.some((m) => m.startLineNumber === f.range.startLineNumber && m.code === (f.rule || f.category));
          if (!hit) continue;
          if (f.fix) {
            const s = model.getPositionAt(f.fix.start), e = model.getPositionAt(f.fix.end);
            actions.push({ title: `Fix: ${f.title}`, kind: 'quickfix', isPreferred: true, diagnostics: [toMarker(f)],
              edit: { edits: [{ resource: model.uri, versionId: model.getVersionId(), textEdit: { range: new monaco.Range(s.lineNumber, s.column, e.lineNumber, e.column), text: f.fix.text } }] } });
          }
          actions.push({ title: `Ask Assistant to fix: ${f.title}`, kind: 'quickfix', command: { id: askCmd, title: 'Ask Assistant', arguments: [f] } });
        }
        return { actions, dispose() {} };
      },
    });
  }
  renderAdvice();
}

// ---------- wiring ----------
document.querySelectorAll('[data-ptab]').forEach((b) => b.addEventListener('click', () => selectPanelTab(b.dataset.ptab)));
$('#btn-ai-review').addEventListener('click', () => reviewWithClaude(false));
$('#sb-advice').addEventListener('click', () => ($('#panel').hidden || $('#advice').hidden ? selectPanelTab('advice') : selectPanelTab('output')));
$('#ai-advice-auto').checked = localStorage.getItem('aiAdviceAuto') === '1';
$('#ai-advice-auto').addEventListener('change', (e) => {
  localStorage.setItem('aiAdviceAuto', e.target.checked ? '1' : '0');
  if (e.target.checked) reviewWithClaude(true);
});
hookEditor();
