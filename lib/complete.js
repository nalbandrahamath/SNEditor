// Inline AI completions (ghost text): the code around the cursor goes to a small, fast Claude model,
// which returns only the text to insert at the cursor. Off unless the developer turns it on.
const COMPLETION_MODEL = 'claude-haiku-5-5';

const SYSTEM = `You complete code inside SN Editor, an editor for ServiceNow developers. You get the text before the cursor (<prefix>) and after it (<suffix>) and return ONLY the text to insert at the cursor: no explanations, no markdown fences, no repetition of the prefix or the suffix.

Rules:
- Continue the current statement or block; stop at a natural boundary (end of statement, end of block, or a few lines at most).
- Match the file's indentation and style.
- ServiceNow server scripts: GlideRecord/GlideAggregate with addQuery and setLimit, gs.* APIs, current/previous in business rules, Class.create() for Script Includes.
- Client scripts: g_form, g_user, GlideAjax with getXMLAnswer; never GlideRecord on the client.
- Fluent (.now.ts) files: use the @servicenow/sdk/core APIs already imported in the file.
- If nothing sensible fits, return an empty response.`;

async function complete(anthropic, { prefix, suffix, language, filename, kind }) {
  const pre = String(prefix || '').slice(-6000);
  const suf = String(suffix || '').slice(0, 2000);
  const res = await anthropic.messages.create({
    model: COMPLETION_MODEL,
    max_tokens: 1024,
    system: SYSTEM,
    output_config: { effort: 'low' },
    messages: [{
      role: 'user',
      content: `File: ${filename || 'untitled'} (${language || 'javascript'}${kind ? `, ${kind}` : ''})\n<prefix>${pre}</prefix>\n<suffix>${suf}</suffix>\n\nReply with only <insert>TEXT</insert>, where TEXT is exactly what goes at the cursor (may be empty).`,
    }],
  });
  const raw = res.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  const m = /<insert>([\s\S]*?)(?:<\/insert>|$)/.exec(raw);
  let text = m ? m[1] : '';
  text = text.replace(/^\n?```[\w-]*\n?|```\s*$/g, '');
  // Don't echo what is already after the cursor.
  const sufStart = suf.trimStart().slice(0, 40);
  if (sufStart && text.trimEnd().endsWith(sufStart)) text = text.trimEnd().slice(0, -sufStart.length);
  return { text };
}

module.exports = { complete, COMPLETION_MODEL };
