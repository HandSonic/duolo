import { createContext, useContext } from "react";
import type { DatabaseApi } from "./api";

/** The plugin's commands, called as the plugin drawing this page. */
export const Db = createContext<DatabaseApi | null>(null);

export function useDatabase(): DatabaseApi {
  const db = useContext(Db);
  if (!db) throw new Error("the database page draws its parts");
  return db;
}
