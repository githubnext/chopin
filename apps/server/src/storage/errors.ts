export type StorageFailure = "conflict" | "corrupt" | "missing" | "unavailable";

/** A provider-independent failure that domain services can handle deliberately. */
export class StorageError extends Error {
	readonly failure: StorageFailure;

	constructor(failure: StorageFailure, message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "StorageError";
		this.failure = failure;
	}
}

/**
 * A job enqueued only while its target's latest generation was the one it named
 * (`EnqueueBackgroundJob.whileGeneration`) found a newer one: nothing was written.
 */
export class TargetMovedOn extends StorageError {
	constructor(message: string) {
		super("conflict", message);
		this.name = "TargetMovedOn";
	}
}

export class WriterLeaseLost extends StorageError {
	constructor(lease: string) {
		super("conflict", `storage lease ${lease} is no longer held`);
	}
}

/**
 * A write its caller stopped waiting for at its bound. Where its transaction had begun, `ended`
 * settles once that transaction ends: until then the write may still land, so what storage holds
 * isn't known. Without `ended`, nothing was written.
 */
export class WriteGivenUp extends StorageError {
	constructor(message: string, readonly ended?: Promise<void>) {
		super("unavailable", message);
		this.name = "WriteGivenUp";
	}
}

/**
 * The database could not be reached, or ended the connection under the request: what a failover
 * or a restart of the database looks like from here. It passes, so the same request may succeed
 * when it is tried again.
 */
export class StorageUnreachable extends StorageError {
	/**
	 * What happened to the connection, in a fixed phrase such as "connection refused" or "server
	 * shutting down (57P01)": what a log may say of it, where the driver's own message may not.
	 */
	readonly reason: string;

	constructor(message: string, reason: string, cause: unknown) {
		super("unavailable", message, { cause });
		this.reason = reason;
	}
}

/**
 * A sealed credential's form is fenced as an operator retires it (`CredentialFormStore.fence`):
 * nothing was written. Its writer seals the value again under the form it seals new ones under,
 * and writes again; an attempt refused before it asked a provider anything asks nothing.
 */
export class CredentialFormFenced extends StorageError {
	constructor(message: string, options?: ErrorOptions) {
		super("conflict", message, options);
		this.name = "CredentialFormFenced";
	}
}

export class PoolVmMappingMissing extends StorageError {
	constructor() {
		super("conflict", "The Azure VM is not registered for pairing");
	}
}

export class PoolImageProofRequired extends StorageError {
	constructor() {
		super("conflict", "The registered Linux resource requires image pairing");
	}
}

/**
 * A write targeted an archived channel without `allowArchived`: nothing was written, and only that
 * document's request is refused (never a writer-wide failure).
 */
export class ChannelArchived extends StorageError {
	constructor(readonly channelId: string) {
		super("conflict", `channel ${channelId} is archived`);
		this.name = "ChannelArchived";
	}
}

/**
 * A write targeted a channel that no longer exists (deleted or unknown): nothing was written, and
 * only that document's request is refused (never a writer-wide failure).
 */
export class ChannelMissing extends StorageError {
	constructor(readonly channelId: string) {
		super("missing", `channel ${channelId} does not exist`);
		this.name = "ChannelMissing";
	}
}

/**
 * A collaboration commit or checkpoint targeted a channel whose collaboration epoch rotated (for
 * example across an archive or restore transition): nothing was written, and only that document's
 * live room is discarded (never a writer-wide failure).
 */
export class ChannelEpochChanged extends StorageError {
	constructor(readonly channelId: string) {
		super("conflict", `channel ${channelId} epoch changed`);
		this.name = "ChannelEpochChanged";
	}
}

export function conflict(message: string): StorageError {
	return new StorageError("conflict", message);
}

export function corrupt(message: string, cause?: unknown): StorageError {
	return new StorageError("corrupt", message, { cause });
}

export function missing(message: string): StorageError {
	return new StorageError("missing", message);
}

export function unavailable(message: string, cause?: unknown): StorageError {
	return new StorageError("unavailable", message, { cause });
}
