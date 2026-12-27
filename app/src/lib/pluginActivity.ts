import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";

/** Changes when `plugin` did something for `task`, or the window is shown again. */
export function useActivityRevision(plugin: string, task: number | null) {
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (task === null) return;
    let timer: number | undefined;
    let live = true;
    const refresh = () => {
      if (!live || document.hidden || timer !== undefined) return;
      timer = window.setTimeout(() => {
        timer = undefined;
        if (live) setRevision((n) => n + 1);
      }, 80);
    };
    const off = listen<[number, string]>("plugin-task-activity", ({ payload }) => {
      if (payload[0] === task && payload[1] === plugin) refresh();
    });
    document.addEventListener("visibilitychange", refresh);
    return () => {
      live = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", refresh);
      void off.then((stop) => stop());
    };
  }, [plugin, task]);
  return revision;
}
