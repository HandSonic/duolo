import { DatabaseTask } from "./DatabaseTask";
import { Workspace } from "./Workspace";

/** What this plugin draws, by the name its manifest gives it (`plugins/views.tsx`): a page for every connection, a
 *  project's or beside a task, and what a task can refer to. */
export const pages = { database: Workspace };
export const taskViews = { database: DatabaseTask };
