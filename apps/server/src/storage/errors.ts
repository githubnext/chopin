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

export class WriterLeaseLost extends StorageError {
	constructor(lease: string) {
		super("conflict", `storage lease ${lease} is no longer held`);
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
