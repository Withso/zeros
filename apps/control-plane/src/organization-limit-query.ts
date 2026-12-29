// PostgreSQL calls ROLLBACK TO a ROLLBACK. Both cost observers must keep the
// outer transaction open for this exact read-only batch from OrganizationLimits.
// Match only literal arguments, never arbitrary SQL between the savepoints.
export function isLimitCheckQuery(text: unknown): boolean {
  if (typeof text !== "string" || !text.startsWith("SAVEPOINT limit_check;")) return false;
  const parts = text.split(";").map(part => part.trim());
  return parts.length === 5 && /^SET LOCAL statement_timeout='\d+ms'$/.test(parts[1]!) &&
    /^SELECT public\.organization_work_check\('[0-9a-f-]{36}','[a-z0-9":{},]+','[0-9":{},]+'\) AS reply$/.test(parts[2]!) &&
    parts[3] === "ROLLBACK TO SAVEPOINT limit_check" && parts[4] === "RELEASE SAVEPOINT limit_check";
}
