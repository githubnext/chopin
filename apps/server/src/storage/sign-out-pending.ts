/**
 * What storage keeps as the time a person was signed out everywhere while that sign-out is still
 * being finished (`SessionStore.deleteForUser`, `finishSignOutEverywhere`): later than any launch's
 * start, so every launch of theirs is refused meanwhile, by any release that compares with it. It
 * never leaves storage: `signedOutEverywhereAt` says `"pending"` for it.
 */
export const SIGN_OUT_PENDING = new Date("9999-12-31T00:00:00.000Z");
