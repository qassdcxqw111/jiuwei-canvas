// The integrated 3D director's desk talks to the SAME action endpoint as
// the rest of this space — its actions are the dd-prefixed ones in
// server/src/directorActions.ts, spread into the space's Actions
// map. This shim just re-exports the shared typed client so the
// ported files keep their original `./api` import.
export { api } from "../api";
export type { ApiRequest, ApiResponse } from "../api";
