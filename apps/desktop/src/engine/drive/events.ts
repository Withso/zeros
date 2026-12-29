// Publish only the invalidation. The window fetches the deltas for its own project.
const listeners = new Set<() => void>();
export function driveChanged() {
  for (const listener of listeners) listener();
}
export function watchDrive(notify: () => void) {
  let timer: NodeJS.Timeout | undefined;
  const schedule = () => {
    timer ??= setTimeout(() => {
      timer = undefined;
      notify();
    }, 500);
  };
  listeners.add(schedule);
  return () => {
    listeners.delete(schedule);
    clearTimeout(timer);
  };
}
