import { config } from "zod/v4/core";

// Run before the first client schema is constructed. Even a caught
// Function constructor probe generates a violation under script-src.
config({ jitless: true });
