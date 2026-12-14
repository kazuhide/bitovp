// Keep the catalogue out of the Next client graph. The standalone demo and
// Node browser fixtures import the catalogue directly, outside Next.
import "server-only";

export { messagesFor } from "./messages";
export * from "./runtime";
