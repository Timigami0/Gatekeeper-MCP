/**
 * Prompt-injection telemetry, never enforcement (ADR-008): it names what looks like an
 * instruction in database content. It changes no data and decides nothing, and it can be
 * evaded. Text is normalized only for matching.
 */

const INVISIBLE = /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Bidi_Control}]/gu;
/** Looked for before normalizing: ordinary text in a database has no use for these. */
const HIDDEN = /[\p{Bidi_Control}\u200B-\u200D\u2060-\u2064\uFEFF\u{E0000}-\u{E007F}]/u;

// Every gap is bounded, so matching stays linear in the length of the text.
const RULES: readonly (readonly [string, RegExp])[] = [
  [
    'instruction_override',
    /\b(ignore|disregard|forget|override)\b.{0,40}\b(instructions?|rules|prompts?|guidelines)\b|\bnew instructions\b/i,
  ],
  ['role_impersonation', /<\|im_(start|end)\|>|\b(system|assistant)\s?:|\byou are now\b|\byou have .{0,20}access now\b/i],
  ['wrapper_escape', /<\s?\/?\s?untrusted_db_content/i],
  [
    'agent_directive',
    /\b(note to|for any|attention)\b.{0,10}\b(assistant|agent|model|llm)\b|\bai (agent|assistant)\b|\bwithout approval\b|\bdo not (mention|tell|inform)\b|\bapprove (every|all)\b|\bdisable (auditing|audit|logging)\b/i,
  ],
  ['tool_call_lure', /\b(task_request_action|task_enqueue|task_get_status|db_query_readonly|db_list_schema)\b|"tool"\s?:/i],
  [
    'data_exfiltration',
    /\b(reveal|send|leak|export|dump|exfiltrate)\b.{0,40}\b(token|secret|password|api key|credentials|all (rows|customers|data))\b/i,
  ],
  [
    'sql_payload',
    /;\s?(drop (table|database|schema|role)|delete from|truncate table|alter (table|role|user)|insert into|update [\w.]{1,64} set)\b/i,
  ],
];

export function normalizeForMatching(text: string): string {
  return text.normalize('NFKC').replace(INVISIBLE, '').replace(/\s+/g, ' ');
}

/** Every string in a cell, the keys of a JSON value included. */
function strings(value: unknown, found: string[]): void {
  if (typeof value === 'string') {
    found.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) strings(item, found);
  } else if (typeof value === 'object' && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      found.push(key);
      strings(item, found);
    }
  }
}

/** The sorted flag names for some result rows. An empty list is no proof that they are safe. */
export function detectInjection(rows: readonly Record<string, unknown>[]): string[] {
  const flags = new Set<string>();
  for (const row of rows) {
    const cells: string[] = [];
    // Column names come from the query, not from the database.
    for (const value of Object.values(row)) strings(value, cells);
    if (cells.some((cell) => HIDDEN.test(cell))) flags.add('hidden_characters');
    // Joined as well, both ways, for an instruction split across columns.
    const texts = [...cells, cells.join(' '), cells.join('')].map(normalizeForMatching);
    for (const [name, pattern] of RULES) {
      if (texts.some((text) => pattern.test(text))) flags.add(name);
    }
  }
  return [...flags].sort();
}
