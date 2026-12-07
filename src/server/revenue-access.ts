import type { User } from "../lib/types";
import { HttpError } from "./auth";

// A deployment-controlled, exact UUID. Admin membership alone never grants access.
export function isFinanceOwner(user: User) {
  return (
    Boolean(process.env.FINANCE_OWNER_USER_ID) &&
    user.role === "admin" &&
    user.id === process.env.FINANCE_OWNER_USER_ID
  );
}
export function requireFinanceOwner(user: User) {
  if (!isFinanceOwner(user)) throw new HttpError(404, "Route not found.");
}
