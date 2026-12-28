const event = "duolo:task-panel";

export function toggleTaskPanel(task: number, action: string) {
  window.dispatchEvent(new CustomEvent(event, { detail: { task, action, open: false } }));
}

/** Shows what a plugin has for the task; stays when it is there already. */
export function openTaskPanel(task: number, action: string) {
  window.dispatchEvent(new CustomEvent(event, { detail: { task, action, open: true } }));
}

export function onTaskPanel(task: number, show: (action: string, open: boolean) => void) {
  const receive = (e: Event) => {
    const detail = (e as CustomEvent<{ task: number; action: string; open: boolean }>).detail;
    if (detail.task === task) show(detail.action, detail.open);
  };
  window.addEventListener(event, receive);
  return () => window.removeEventListener(event, receive);
}
