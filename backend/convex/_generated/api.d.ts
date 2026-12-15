/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as auth from "../auth.js";
import type * as captures from "../captures.js";
import type * as relay from "../relay.js";
import type * as relayBatching from "../relayBatching.js";
import type * as relayBench from "../relayBench.js";
import type * as relayModel from "../relayModel.js";
import type * as relayProbe from "../relayProbe.js";
import type * as relayWorker from "../relayWorker.js";
import type * as sync from "../sync.js";
import type * as uploads from "../uploads.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  auth: typeof auth;
  captures: typeof captures;
  relay: typeof relay;
  relayBatching: typeof relayBatching;
  relayBench: typeof relayBench;
  relayModel: typeof relayModel;
  relayProbe: typeof relayProbe;
  relayWorker: typeof relayWorker;
  sync: typeof sync;
  uploads: typeof uploads;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {};
