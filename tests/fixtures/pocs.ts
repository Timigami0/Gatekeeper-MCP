/** Queries that reviews broke the gateway with. */

// The two queries a review ran out of memory with. Both must stay refused.

const columns = Array.from(
  { length: 19 },
  (_, i) => `CASE WHEN o.id>250 THEN ${i % 2 === 0 ? 's.comment' : 'o.memo'} END AS c${i}`,
).join(', ');
const FROM = 'FROM customers c JOIN orders o ON o.customer_id = c.id JOIN support_metrics s ON s.customer_id = c.id';

/** A sort that keeps 25000 rows of 19 text cells each. */
export const SORT_WITH_LARGE_LIMIT = `SELECT ${columns} ${FROM} ORDER BY o.id+0 DESC LIMIT 25000`;

/** ON conditions that leave the planner a join of two tables to hash. */
export const DUPLICATED_HEAVY_JOIN =
  'SELECT count(o.memo) a, count(s.comment) c FROM orders o JOIN support_metrics s ON s.customer_id = o.customer_id AND nullif(o.id,0)=o.id AND nullif(s.id,0)=s.id JOIN daily_revenue d ON d.order_count = o.customer_id';

// Accepted by the guard. Under a linguistic collation each comparison of these two parameters is
// quadratic in their length and statement_timeout does not interrupt it: 25 s on en_US.UTF-8.
const DASHES = '\u2010'.repeat(1999);
export const SLOW_TEXT_COMPARISON = {
  sql: `SELECT ${Array.from({ length: 20 }, (_, i) => `$1>$2 AS c${i}`).join(', ')}`,
  params: [`${DASHES}.`, `${DASHES},`],
};
