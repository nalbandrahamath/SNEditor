// Claude best-practice review of one script, returned as structured, line-anchored findings.
const Anthropic = require('@anthropic-ai/sdk').default;
const { MODEL } = require('./agent');

const SYSTEM = `You are a senior ServiceNow developer reviewing one script for best practices while a colleague writes it.

Report only concrete, actionable issues you can tie to specific lines: performance (queries in loops, unbounded queries, missing setLimit), correctness (null/empty checks, wrong API use, scope problems, recursion), security (injection, ACL bypass with GlideRecord vs GlideRecordSecure, exposing data to the client), maintainability (hard-coded values that belong in properties, dead code), and upgrade safety (DOM access, undocumented APIs, deprecated calls). Match the script type: business rules, Script Includes, client scripts, UI policies, Service Portal widgets and UI pages each have their own conventions.

The editor's built-in rule checker already reports the issues listed in the request; do not repeat those. Skip style nitpicks and personal preference. If the script is fine, return an empty findings list — that is a good outcome. At most 8 findings, most important first. Line numbers refer to the numbered listing.`;

const SCHEMA = {
  type: 'object',
  properties: {
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          line: { type: 'integer', description: 'First line of the issue' },
          end_line: { type: 'integer', description: 'Last line of the issue (same as line for one line)' },
          severity: { type: 'string', enum: ['high', 'medium', 'low'] },
          category: { type: 'string', enum: ['performance', 'correctness', 'security', 'maintainability', 'upgrade-safety'] },
          title: { type: 'string', description: 'Short headline, under 70 characters' },
          advice: { type: 'string', description: 'Why it matters and what to do instead, 1-3 sentences' },
        },
        required: ['line', 'end_line', 'severity', 'category', 'title', 'advice'],
        additionalProperties: false,
      },
    },
  },
  required: ['findings'],
  additionalProperties: false,
};

async function reviewScript(anthropic, { code, label, name, field, kind, ruleFindings }) {
  const numbered = code.split('\n').map((l, i) => `${String(i + 1).padStart(4)}  ${l}`).join('\n');
  const known = ruleFindings?.length ? ruleFindings.map((f) => `- line ${f.line}: ${f.title}`).join('\n') : '(none)';
  const response = await anthropic.beta.messages.create({
    model: MODEL,
    max_tokens: 16000,
    system: SYSTEM,
    // Quick feedback while typing: low effort keeps reviews fast and cheap.
    output_config: { effort: 'low', format: { type: 'json_schema', schema: SCHEMA } },
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    messages: [{
      role: 'user',
      content: `Script: ${label} "${name}", field ${field}, runs on the ${kind}.\n\nAlready reported by the rule checker:\n${known}\n\n<script>\n${numbered}\n</script>`,
    }],
  });
  if (response.stop_reason === 'refusal') throw new Error('Claude declined to review this script.');
  if (response.stop_reason === 'max_tokens') throw new Error('The review was cut off. Try a smaller script.');
  const text = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  const lines = code.split('\n').length;
  const { findings } = JSON.parse(text);
  // Keep line numbers inside the script even if the model is off by a little.
  return findings.map((f) => {
    const line = Math.min(Math.max(1, f.line), lines);
    return { ...f, line, end_line: Math.min(Math.max(line, f.end_line || line), lines) };
  });
}

module.exports = { reviewScript, Anthropic };
