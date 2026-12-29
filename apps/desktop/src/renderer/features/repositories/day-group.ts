/** Day bucket for a newest-first list: Today / Yesterday / "N days ago", then
 *  coarser recency like the Commits tab. Clock skew clamps to Today. */
export function dayGroupLabel(ms: number, now: number): string {
  const startOfDay = (t: number) => {
    const d = new Date(t);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  };
  const dayDiff = Math.round((startOfDay(now) - startOfDay(ms)) / 86_400_000);
  if (dayDiff <= 0) return "Today";
  if (dayDiff === 1) return "Yesterday";
  if (dayDiff < 7) return `${dayDiff} days ago`;
  if (dayDiff < 30) return "Last 30 days";
  const d = new Date(ms);
  const month = d.toLocaleDateString("en-US", { month: "long" });
  return d.getFullYear() === new Date(now).getFullYear()
    ? month
    : `${month} ${d.getFullYear()}`;
}
