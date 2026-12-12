// Health-scan report: one self-contained HTML page (light theme, print-ready) that also becomes the PDF.
// Everything from the instance or the AI summary is escaped; the AI summary's Markdown is converted here.
const { SEVERITY } = require('./scan');

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// Status colours checked for contrast on white; each always ships with an icon and a label.
const STATUS = {
  pass: { label: 'Pass', color: '#0b7a1e', mark: '✓' },
  warn: { label: 'Warning', color: '#a15c00', mark: '!' },
  fail: { label: 'Fail', color: '#c0262d', mark: '✕' },
  info: { label: 'Info', color: '#4a5568', mark: 'i' },
  na: { label: 'Not available', color: '#6b7280', mark: '–' },
};
const GRADE = { good: ['Healthy', '#0b7a1e'], warning: ['Needs attention', '#a15c00'], critical: ['At risk', '#c0262d'], unknown: ['No data', '#6b7280'] };

function markdown(md) {
  const lines = String(md || '').split('\n');
  const out = [];
  let list = null;
  const inline = (t) => esc(t).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/`([^`]+)`/g, '<code>$1</code>');
  const close = () => { if (list) { out.push(`</${list}>`); list = null; } };
  for (const l of lines) {
    let m;
    if ((m = /^(#{1,4})\s+(.*)/.exec(l))) { close(); out.push(`<h${Math.min(4, m[1].length + 2)}>${inline(m[2])}</h${Math.min(4, m[1].length + 2)}>`); }
    else if ((m = /^\s*[-*]\s+(.*)/.exec(l))) { if (list !== 'ul') { close(); out.push('<ul>'); list = 'ul'; } out.push(`<li>${inline(m[1])}</li>`); }
    else if ((m = /^\s*\d+[.)]\s+(.*)/.exec(l))) { if (list !== 'ol') { close(); out.push('<ol>'); list = 'ol'; } out.push(`<li>${inline(m[1])}</li>`); }
    else if (!l.trim()) close();
    else { close(); out.push(`<p>${inline(l)}</p>`); }
  }
  close();
  return out.join('\n');
}

function trendSvg(history) {
  const pts = history.filter((h) => h.score != null).slice(-12);
  if (pts.length < 2) return '';
  const W = 520, H = 120, L = 28, B = 22, T = 8;
  const x = (i) => L + (i * (W - L - 10)) / (pts.length - 1);
  const y = (v) => T + (1 - v / 100) * (H - T - B);
  const grid = [0, 50, 100].map((v) => `<line x1="${L}" x2="${W - 10}" y1="${y(v)}" y2="${y(v)}" stroke="#e5e7eb"/><text x="${L - 6}" y="${y(v) + 4}" text-anchor="end" font-size="10" fill="#6b7280">${v}</text>`).join('');
  const path = pts.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.score).toFixed(1)}`).join(' ');
  const dots = pts.map((p, i) => `<circle cx="${x(i)}" cy="${y(p.score)}" r="4" fill="#1f6fd1" stroke="#fff" stroke-width="2"/>`).join('');
  const labels = [0, pts.length - 1].map((i) => `<text x="${x(i)}" y="${H - 6}" text-anchor="${i ? 'end' : 'start'}" font-size="10" fill="#6b7280">${esc(new Date(pts[i].at).toLocaleDateString())}</text>`).join('');
  const last = pts[pts.length - 1];
  return `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Score over the last ${pts.length} scans">${grid}<path d="${path}" fill="none" stroke="#1f6fd1" stroke-width="2"/>${dots}<text x="${x(pts.length - 1) - 8}" y="${y(last.score) - 8}" text-anchor="end" font-size="11" font-weight="600" fill="#111827">${last.score}</text>${labels}</svg>`;
}

function html(scan, { history = [], summary = '' } = {}) {
  const host = (() => { try { return new URL(scan.instance).host; } catch { return scan.instance; } })();
  const [gLabel, gColor] = GRADE[scan.grade] || GRADE.unknown;
  const sorted = [...scan.checks].sort((a, b) => ['fail', 'warn', 'info', 'na', 'pass'].indexOf(a.status) - ['fail', 'warn', 'info', 'na', 'pass'].indexOf(b.status) || SEVERITY[b.severity] - SEVERITY[a.severity]);
  const findings = sorted.filter((c) => c.status === 'fail' || c.status === 'warn');
  const badge = (s) => `<span class="st" style="color:${STATUS[s].color};border-color:${STATUS[s].color}55"><b>${STATUS[s].mark}</b> ${STATUS[s].label}</span>`;
  const unitOf = (c) => (c.unit && c.value === 1 ? c.unit.replace(/(?<=[a-z])s$/, '') : c.unit);
  const val = (c) => (c.value == null ? '' : `${esc(typeof c.value === 'number' ? c.value.toLocaleString() : c.value)}${c.unit ? ` ${esc(unitOf(c))}` : ''}`);
  const catRows = scan.categories.map((c) => {
    const [l, col] = GRADE[c.grade] || GRADE.unknown;
    return `<tr><td>${esc(c.label)}</td><td class="bar"><div class="track"><div style="width:${c.score ?? 0}%;background:${col}"></div></div></td><td class="num"><b>${c.score ?? '–'}</b></td><td>${l}</td><td class="num">${c.counts.fail}</td><td class="num">${c.counts.warn}</td><td class="num">${c.counts.pass}</td></tr>`;
  }).join('');
  const finding = (c) => `<div class="finding"><div class="fh">${badge(c.status)}<span class="sev ${c.severity}">${esc(c.severity)}</span><b>${esc(c.title)}</b><span class="val">${val(c)}</span></div>
    ${c.detail ? `<div class="muted">${esc(c.detail)}</div>` : ''}
    <div class="rec"><b>Recommendation.</b> ${esc(c.recommendation)}</div>
    ${c.evidence?.length ? `<div class="ev"><b>Examples:</b> ${c.evidence.map((e) => `<code>${esc(e.table)}</code> ${esc(e.name)}`).join(' · ')}</div>` : ''}
    ${c.link ? `<div class="muted small">On the instance: ${esc(scan.instance + c.link)}</div>` : ''}</div>`;
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Health scan — ${esc(host)} — ${esc(scan.at.slice(0, 10))}</title>
<style>
  :root { color-scheme: light; }
  body { font: 13px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #111827; margin: 32px auto; max-width: 940px; padding: 0 24px; }
  h1 { font-size: 24px; margin: 0 0 4px; } h2 { font-size: 17px; margin: 28px 0 10px; border-bottom: 1px solid #e5e7eb; padding-bottom: 6px; } h3, h4 { margin: 14px 0 6px; }
  .muted { color: #4b5563; } .small { font-size: 11px; }
  .hero { display: flex; gap: 16px; align-items: stretch; margin-top: 18px; flex-wrap: wrap; }
  .score { border: 1px solid #e5e7eb; border-radius: 12px; padding: 14px 20px; min-width: 170px; }
  .score .n { font-size: 44px; font-weight: 700; line-height: 1; } .score .of { color: #6b7280; font-size: 16px; }
  .tiles { display: grid; grid-template-columns: repeat(4, 110px); gap: 10px; }
  .tile { border: 1px solid #e5e7eb; border-radius: 12px; padding: 10px 12px; } .tile .n { font-size: 22px; font-weight: 600; }
  table { width: 100%; border-collapse: collapse; } th { text-align: left; font-weight: 600; color: #4b5563; font-size: 11px; border-bottom: 1px solid #d1d5db; padding: 6px; } td { padding: 6px; border-bottom: 1px solid #f0f1f3; vertical-align: middle; }
  .num { text-align: right; font-variant-numeric: tabular-nums; } .bar { width: 38%; }
  .track { height: 8px; background: #f0f1f3; border-radius: 4px; overflow: hidden; } .track div { height: 100%; border-radius: 0 4px 4px 0; }
  .st { display: inline-flex; align-items: center; gap: 4px; border: 1px solid; border-radius: 999px; padding: 0 8px; font-size: 11px; font-weight: 600; white-space: nowrap; }
  .sev { font-size: 10px; text-transform: uppercase; letter-spacing: .04em; color: #4b5563; background: #f3f4f6; border-radius: 4px; padding: 1px 6px; }
  .sev.critical, .sev.high { color: #7f1d1d; background: #fde8e8; }
  .finding { border: 1px solid #e5e7eb; border-radius: 10px; padding: 10px 14px; margin: 8px 0; page-break-inside: avoid; }
  .fh { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; } .fh .val { margin-left: auto; font-variant-numeric: tabular-nums; color: #374151; }
  .rec { margin-top: 6px; } .ev { margin-top: 4px; font-size: 12px; color: #374151; } code { background: #f3f4f6; border-radius: 4px; padding: 0 4px; font-size: 11.5px; }
  .summary { border-left: 3px solid #1f6fd1; padding: 2px 16px; background: #f8fafc; border-radius: 0 8px 8px 0; }
  .passed td { font-size: 12px; }
  @media print { body { margin: 0 auto; } h2 { page-break-after: avoid; } }
</style></head><body>
<h1>Platform health scan</h1>
<div class="muted">${esc(host)}${scan.build ? ` · ${esc(scan.build)}` : ''} · scanned ${esc(new Date(scan.at).toLocaleString())} by ${esc(scan.user || 'unknown')} · ${scan.checks.length} checks in ${(scan.ms / 1000).toFixed(1)} s</div>
<div class="hero">
  <div class="score"><div class="muted small">Overall score</div><div><span class="n" style="color:${gColor}">${scan.score ?? '–'}</span><span class="of"> / 100</span></div><div style="color:${gColor};font-weight:600">${gLabel}</div></div>
  <div class="tiles">
    <div class="tile"><div class="muted small">Failed</div><div class="n" style="color:${STATUS.fail.color}">${scan.counts.fail}</div></div>
    <div class="tile"><div class="muted small">Warnings</div><div class="n" style="color:${STATUS.warn.color}">${scan.counts.warn}</div></div>
    <div class="tile"><div class="muted small">Passed</div><div class="n" style="color:${STATUS.pass.color}">${scan.counts.pass}</div></div>
    <div class="tile"><div class="muted small">Not checked</div><div class="n">${scan.counts.na + scan.counts.info}</div></div>
  </div>
  ${trendSvg(history) ? `<div><div class="muted small">Score over recent scans</div>${trendSvg(history)}</div>` : ''}
</div>
${summary ? `<h2>Executive summary</h2><div class="summary">${markdown(summary)}</div><p class="muted small">Written by Claude from the scan results. Check it before acting on it.</p>` : ''}
<h2>Scores by area</h2>
<table><thead><tr><th>Area</th><th>Score</th><th class="num">/100</th><th>Status</th><th class="num">Fail</th><th class="num">Warn</th><th class="num">Pass</th></tr></thead><tbody>${catRows}</tbody></table>
<h2>Findings (${findings.length})</h2>
${findings.length ? findings.map(finding).join('') : '<p>No failed checks or warnings.</p>'}
<h2>All checks</h2>
<table class="passed"><thead><tr><th>Check</th><th>Area</th><th>Severity</th><th>Result</th><th class="num">Value</th></tr></thead><tbody>
${sorted.map((c) => `<tr><td>${esc(c.title)}${c.status === 'na' || c.status === 'info' ? `<div class="muted small">${esc(c.detail || '')}</div>` : ''}</td><td>${esc((scan.categories.find((x) => x.id === c.category) || {}).label || c.category)}</td><td>${esc(c.severity)}</td><td>${badge(c.status)}</td><td class="num">${val(c)}</td></tr>`).join('')}
</tbody></table>
<h2>How the score works</h2>
<p class="muted">Each check has a weight by severity (critical 10, high 6, medium 3, low 1). A pass earns its full weight, a warning half, a failure nothing; checks that couldn't run or have no recommended value are left out. Area and overall scores are the earned share of the possible weight. 85 or more is Healthy, 60–84 Needs attention, below 60 At risk. All checks are read-only queries made by SN Editor with the scanning user's access.</p>
</body></html>`;
}

function csv(scan) {
  const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const rows = [['area', 'check', 'severity', 'result', 'value', 'unit', 'detail', 'recommendation', 'examples', 'link']];
  for (const c of scan.checks) rows.push([c.category, c.title, c.severity, c.status, c.value, c.unit, c.detail, c.recommendation, (c.evidence || []).map((e) => `${e.table}:${e.name}`).join('; '), c.link ? scan.instance + c.link : '']);
  return rows.map((r) => r.map(q).join(',')).join('\n');
}

module.exports = { html, csv, markdown };
