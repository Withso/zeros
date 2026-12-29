// A retry is appended under the Bot lock only for the latest turn. Its
// server-only request key links it to the immediately preceding attempt.
// Page the original sends first, so neither a long chain nor the byte cap
// can split one question. $1 is the Bot and $2 is the physical page cursor
// or the turn that must stay out of its own handoff.
export function turnGroups(view: "page" | "handoff" | "latest") {
  const range = view === "page" ? "AND ordinal>$2 ORDER BY ordinal LIMIT 52"
    : view === "handoff" ? "AND ordinal<=$2 ORDER BY ordinal DESC LIMIT 2049"
    : "ORDER BY ordinal DESC LIMIT 1";
  return `SELECT roots.first_id,roots.sent_at,attempt.id,attempt.last_ordinal
    FROM (
      SELECT id AS first_id,sent_at,ordinal,lead(ordinal) OVER (ORDER BY ordinal) AS next_root
      FROM (SELECT id,ordinal,sent_at FROM cloud_v2_bot_turns
        WHERE bot_id=$1 AND request_id NOT LIKE 'retry/%' ${range}) starts
      ORDER BY ordinal ${view === "page" ? "LIMIT 51" : "DESC"}
    ) roots
    CROSS JOIN LATERAL (
      SELECT id,max(ordinal) OVER () AS last_ordinal
      FROM cloud_v2_bot_turns
      WHERE bot_id=$1 AND ordinal>=roots.ordinal AND ordinal<=coalesce(roots.next_root-1,2147483647)
        ${view === "handoff" ? "AND ordinal<=$2" : ""}
      ORDER BY (reply IS NOT NULL) DESC,ordinal DESC LIMIT 1
    ) attempt`;
}
