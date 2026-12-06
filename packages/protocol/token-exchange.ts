/**
 * Token exchange (RFC 8693) at a Chopin server's `/oauth/token`: the grant, and the types of the
 * tokens a pool machine exchanges and is issued.
 */

export const TOKEN_EXCHANGE = "urn:ietf:params:oauth:grant-type:token-exchange";
/** The only kind of token an exchange issues. */
export const ACCESS_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:access_token";
/** A Planner's credential, exchanged for a token for `<origin>/mcp`. */
export const PLANNER_CREDENTIAL_TYPE = "urn:chopin:params:oauth:token-type:planner-credential";
/** A run's credential, exchanged for a token for `<origin>/mcp`. */
export const RUN_CREDENTIAL_TYPE = "urn:chopin:params:oauth:token-type:run-credential";
/** An AI launch's own credential, exchanged for a token for `<origin>/api/v1/ai`. */
export const AI_LAUNCH_CREDENTIAL_TYPE = "urn:chopin:params:oauth:token-type:ai-launch-credential";
/** The machine's own token: the actor every exchange needs. */
export const MACHINE_TOKEN_TYPE = "urn:chopin:params:oauth:token-type:machine-token";
